import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// Short moments the ios island shows (after the web sketch of 2026-11-27): something was copied, a
// screenshot was taken, headphones connected. All of them follow signals; nothing is polled.

// ---------- Clipboard ----------

// A password manager marks what it copies; it is never shown (KeePassXC, Bitwarden...).
const SECRET_MIME = /passwordmanagerhint|x-kde-passwordManagerHint/i;

// Calls onCopied(textOrNull) when the clipboard gets new text; null for what looks like a secret.
export class ClipboardWatch {
    constructor(onCopied) {
        this._selection = global.display.get_selection();
        this._id = this._selection.connect('owner-changed', (_s, type, source) => {
            if (type !== Meta.SelectionType.SELECTION_CLIPBOARD || !source)
                return;
            const mimes = source.get_mimetypes?.() ?? [];
            if (!mimes.some(m => m.startsWith('text/') || m === 'UTF8_STRING'))
                return;
            if (mimes.some(m => SECRET_MIME.test(m))) {
                onCopied(null);
                return;
            }
            St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD, (_c, text) => {
                if (!text)
                    return;
                onCopied(looksSecret(text) ? null : text);
            });
        });
    }

    destroy() {
        this._selection.disconnect(this._id);
    }
}

// One long word mixing letters, digits and symbols: probably a password or a token.
function looksSecret(text) {
    const t = text.trim();
    return !/\s/.test(t) && t.length >= 14 && /\d/.test(t) && /[A-Za-z]/.test(t) && /[^A-Za-z0-9]/.test(t) &&
        !/^https?:\/\//.test(t);
}

// ---------- Screenshots ----------

export class ScreenshotWatch {
    // onTaken(Gio.File)
    constructor(onTaken) {
        this._ui = Main.screenshotUI;
        this._id = this._ui?.connect('screenshot-taken', (_ui, file) => onTaken(file)) ?? 0;
    }

    destroy() {
        if (this._id)
            this._ui.disconnect(this._id);
    }
}

// ---------- Headphones (BlueZ) ----------

const AUDIO_ICON = /^audio-(headset|headphones|card)/;

// Calls onConnected({name, battery}) when a Bluetooth audio device connects (not for the ones
// already connected at start). battery: 0..100 or null (BlueZ reports one level).
export class HeadphonesWatch {
    constructor(onConnected) {
        this._onConnected = onConnected;
        this._cancel = new Gio.Cancellable();
        this._seen = new Map(); // path -> connected
        Gio.DBusObjectManagerClient.new_for_bus(Gio.BusType.SYSTEM, Gio.DBusObjectManagerClientFlags.NONE,
            'org.bluez', '/', null, this._cancel, (_o, res) => {
                try {
                    this._manager = Gio.DBusObjectManagerClient.new_for_bus_finish(res);
                } catch {
                    return; // no Bluetooth
                }
                for (const obj of this._manager.get_objects())
                    this._note(obj, false);
                this._id = this._manager.connect('interface-proxy-properties-changed', (_m, obj) => this._note(obj, true));
            });
    }

    _note(obj, announce) {
        const device = obj.get_interface('org.bluez.Device1');
        if (!device)
            return;
        const value = k => device.get_cached_property(k)?.unpack();
        const connected = Boolean(value('Connected'));
        const path = obj.get_object_path();
        const was = this._seen.get(path);
        this._seen.set(path, connected);
        if (!announce || !connected || was || !AUDIO_ICON.test(value('Icon') ?? ''))
            return;
        // The battery level arrives a moment after the connection; give it a beat.
        this._wait = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
            this._wait = 0;
            const battery = obj.get_interface('org.bluez.Battery1')?.get_cached_property('Percentage')?.unpack();
            this._onConnected({name: value('Alias') ?? value('Name') ?? '', battery: battery ?? null});
            return GLib.SOURCE_REMOVE;
        });
    }

    destroy() {
        this._cancel.cancel();
        if (this._wait)
            GLib.source_remove(this._wait);
        if (this._id)
            this._manager.disconnect(this._id);
        this._manager = null;
    }
}
