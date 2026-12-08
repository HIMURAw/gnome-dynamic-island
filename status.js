import Clutter from 'gi://Clutter';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// ios theme: the little row of states in the closed island, next to the date (Umut, 2026-11-27):
// Wi-Fi, Bluetooth, Caffeine, Do Not Disturb, VPN, the phone's battery while one is connected,
// and dots for the microphone (orange), the camera (green) and a screen recording (red).
// Each icon mirrors one of GNOME's own quick settings toggles (already moved into the island) and
// clicking it clicks that toggle, so nothing is queried: it all follows the toggles' signals.
const TOGGLES = [
    {name: 'NMWirelessToggle', style: 'wifi'},
    {name: 'BluetoothToggle', style: 'bt'},
    {name: 'CaffeineToggle', style: 'cup'},
    {name: 'DoNotDisturbToggle', style: 'moon'},
    {name: 'NMVpnToggle', style: 'vpn'},
];

function findToggle(root, name) {
    for (const child of root.get_children()) {
        if (child.constructor.name === name)
            return child;
        const found = findToggle(child, name);
        if (found)
            return found;
    }
    return null;
}

export class StatusRow {
    // root(): where GNOME's toggles live now (the island's control center). phone: a PhoneLink.
    constructor(root, phone) {
        this._root = root;
        this._phone = phone;
        this.actor = new St.BoxLayout({style_class: 'dynada-status', y_align: Clutter.ActorAlign.CENTER});
        this._icons = TOGGLES.map(t => {
            const icon = new St.Icon({style_class: `dynada-status-icon dynada-status-${t.style}`});
            const button = new St.Button({style_class: 'dynada-status-button', child: icon, can_focus: true,
                visible: false, y_align: Clutter.ActorAlign.CENTER});
            // A click clicks GNOME's own toggle, so it does exactly what the toggle does.
            button.connect('clicked', () => item.toggle?.emit('clicked', 1));
            this.actor.add_child(button);
            const item = {...t, icon, button, toggle: null, ids: []};
            return item;
        });
        // The phone: an icon and its battery, only while one is connected.
        this._phoneBox = new St.BoxLayout({style_class: 'dynada-status-phone', visible: false,
            y_align: Clutter.ActorAlign.CENTER});
        this._phoneBox.add_child(new St.Icon({icon_name: 'phone-symbolic', style_class: 'dynada-status-icon'}));
        this._phoneLabel = new St.Label({y_align: Clutter.ActorAlign.CENTER});
        this._phoneBox.add_child(this._phoneLabel);
        this.actor.add_child(this._phoneBox);
        // Privacy dots.
        this.dots = new St.BoxLayout({style_class: 'dynada-status-dots', y_align: Clutter.ActorAlign.CENTER});
        this._dot = {};
        for (const k of ['mic', 'cam', 'rec']) {
            this._dot[k] = new St.Widget({style_class: `dynada-status-dot dynada-dot-${k}`, visible: false});
            this.dots.add_child(this._dot[k]);
        }
        this.dots.visible = false;
        this._watchRecording();
    }

    // Toggles arrive in the island when the quick settings are adopted (and when extensions add
    // theirs later): look them up again then.
    rescan() {
        for (const item of this._icons) {
            const root = this._root();
            const toggle = root ? findToggle(root, item.name) : null;
            if (toggle === item.toggle)
                continue;
            item.ids.forEach(([o, id]) => o.disconnect(id));
            item.ids = [];
            item.toggle = toggle;
            if (toggle) {
                for (const signal of ['notify::checked', 'notify::visible', 'notify::gicon', 'notify::icon-name'])
                    item.ids.push([toggle, toggle.connect(signal, () => this._sync(item))]);
            }
            this._sync(item);
        }
    }

    _sync(item) {
        const t = item.toggle;
        // A toggle GNOME hides (no VPN set up, no Wi-Fi adapter) is not shown either.
        item.button.visible = Boolean(t?.visible);
        if (!t)
            return;
        if (t.gicon)
            item.icon.gicon = t.gicon;
        else if (t.iconName)
            item.icon.icon_name = t.iconName;
        (t.checked ? item.button.remove_style_pseudo_class : item.button.add_style_pseudo_class)
            .call(item.button, 'off');
        item.button.accessible_name = `${t.title ?? ''}`;
    }

    syncPhone() {
        const p = this._phone;
        this._phoneBox.visible = Boolean(p?.connected);
        this._phoneLabel.text = p?.battery ? `${p.battery.level}%` : '';
    }

    // mic: 'off' | 'standby' | 'on'; camera: bool.
    syncPrivacy(mic, camera) {
        this._dot.mic.visible = mic === 'on';
        this._dot.cam.visible = Boolean(camera);
        this._syncDots();
    }

    _watchRecording() {
        const indicator = Main.panel.statusArea?.screenRecording;
        if (!indicator)
            return;
        const sync = () => {
            this._dot.rec.visible = Boolean(indicator.visible);
            this._syncDots();
        };
        this._recId = indicator.connect('notify::visible', sync);
        this._recIndicator = indicator;
        sync();
    }

    _syncDots() {
        this.dots.visible = Object.values(this._dot).some(d => d.visible);
    }

    destroy() {
        for (const item of this._icons)
            item.ids.forEach(([o, id]) => o.disconnect(id));
        if (this._recId)
            this._recIndicator.disconnect(this._recId);
        this.actor.destroy();
        this.dots.destroy();
    }
}
