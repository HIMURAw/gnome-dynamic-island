import Gio from 'gi://Gio';

// The phone, through GSConnect (KDE Connect for GNOME): whether one is connected, its name and
// battery, and the things it can do (GSConnect's device actions: ring, share, mount, sms...).
// Everything comes from D-Bus signals, nothing is polled. Without GSConnect it simply stays
// disconnected.
const BUS = 'org.gnome.Shell.Extensions.GSConnect';
const ROOT = '/org/gnome/Shell/Extensions/GSConnect';
const DEVICE = 'org.gnome.Shell.Extensions.GSConnect.Device';

export class PhoneLink {
    // onChanged(): connected / name / battery changed.
    constructor(onChanged) {
        this._onChanged = onChanged;
        this._cancel = new Gio.Cancellable();
        this.connected = false;
        this.name = '';
        this.battery = null; // {level 0..100, charging}
        this._device = null; // {path, proxy, actions}
        Gio.DBusObjectManagerClient.new_for_bus(Gio.BusType.SESSION,
            Gio.DBusObjectManagerClientFlags.DO_NOT_AUTO_START, BUS, ROOT, null, this._cancel,
            (_o, res) => {
                try {
                    this._manager = Gio.DBusObjectManagerClient.new_for_bus_finish(res);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.log('Dynamic Island: no GSConnect, no phone');
                    return;
                }
                this._ids = [
                    this._manager.connect('object-added', () => this._pick()),
                    this._manager.connect('object-removed', () => this._pick()),
                    this._manager.connect('interface-proxy-properties-changed', () => this._pick()),
                ];
                this._pick();
            });
    }

    // The first paired device that is connected (or the first paired one, shown as disconnected).
    _pick() {
        const devices = (this._manager?.get_objects() ?? [])
            .map(o => o.get_interface(DEVICE)).filter(Boolean);
        const value = (p, k) => p.get_cached_property(k)?.unpack();
        const best = devices.find(p => value(p, 'Connected')) ?? null;
        const path = best?.get_object_path() ?? null;
        if (path !== this._device?.path) {
            this._dropActions();
            this._device = path ? {path, proxy: best, actions: null} : null;
            if (path)
                this._watchActions(path);
        }
        const connected = Boolean(best);
        const name = best ? value(best, 'Name') ?? '' : '';
        if (connected !== this.connected || name !== this.name) {
            this.connected = connected;
            this.name = name;
            if (!connected)
                this.battery = null;
            this._onChanged?.();
        }
    }

    _watchActions(path) {
        const actions = Gio.DBusActionGroup.get(Gio.DBus.session, BUS, path);
        this._device.actions = actions;
        this._actionIds = [
            actions.connect('action-state-changed', (_g, name) => {
                if (name === 'battery')
                    this._readBattery();
            }),
            actions.connect('action-added', (_g, name) => {
                if (name === 'battery')
                    this._readBattery();
            }),
        ];
        // The group fills itself in asynchronously; list once to start it.
        actions.list_actions();
        this._readBattery();
    }

    _readBattery() {
        const state = this._device?.actions?.get_action_state('battery');
        if (!state)
            return;
        const [charging, , level] = state.deepUnpack();
        const battery = level >= 0 ? {level, charging} : null;
        if (JSON.stringify(battery) !== JSON.stringify(this.battery)) {
            this.battery = battery;
            this._onChanged?.();
        }
    }

    _dropActions() {
        if (this._device?.actions)
            this._actionIds?.forEach(id => this._device.actions.disconnect(id));
        this._actionIds = null;
    }

    // Runs one of the device's GSConnect actions ('ring', 'share', 'mount', 'clipboardPush',
    // 'sms', 'muteCall', 'commands', 'keyboard', 'ping'); false if it is not there now.
    activate(name, parameter = null) {
        const actions = this._device?.actions;
        if (!actions?.has_action(name) || !actions.get_action_enabled(name))
            return false;
        actions.activate_action(name, parameter);
        return true;
    }

    can(name) {
        const actions = this._device?.actions;
        return Boolean(actions?.has_action(name) && actions.get_action_enabled(name));
    }

    destroy() {
        this._cancel.cancel();
        this._dropActions();
        this._ids?.forEach(id => this._manager.disconnect(id));
        this._manager = null;
        this._device = null;
    }
}
