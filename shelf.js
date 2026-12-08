import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {snapshotExclude} from './glass.js';

// The island's file shelf (ios theme). GNOME Shell cannot take file drops from apps on Wayland,
// so a small transparent GTK window (bin/ada-raf) does, placed inside the open island; it runs
// only while the shelf is open. Here: when a drag enters the screen the island opens as the
// shelf, the window is placed over it, and it goes away when the shelf closes. The items live in
// ~/.cache/dynamic-island/shelf.json, watched for the count.
const APP_ID = 'io.github.himuraw.AdaRaf';
const STORE = GLib.build_filenamev([GLib.get_user_cache_dir(), 'dynamic-island', 'shelf.json']);

export function isShelfWindow(win) {
    return win?.get_gtk_application_id?.() === APP_ID || win?.get_title?.() === 'ada-raf';
}

export class FileShelf {
    // path: the extension's folder. onDragBegin(), onDragEnd(), onCount(n), onPointer(inside):
    // callbacks (onPointer: the pointer entered / left the shelf window).
    constructor({path, onDragBegin, onDragEnd, onCount, onPointer}) {
        this._onPointer = onPointer;
        this._bin = GLib.build_filenamev([path, 'bin', 'ada-raf']);
        this._onCount = onCount;
        this.count = this._readCount();
        this._ids = [
            [Main.xdndHandler, Main.xdndHandler.connect('drag-begin', () => onDragBegin())],
            [Main.xdndHandler, Main.xdndHandler.connect('drag-end', () => onDragEnd())],
            [global.display, global.display.connect('window-created', (_d, win) => this._adopt(win))],
        ];
        try {
            GLib.mkdir_with_parents(GLib.path_get_dirname(STORE), 0o700);
            this._monitor = Gio.File.new_for_path(STORE).monitor_file(Gio.FileMonitorFlags.NONE, null);
            this._monitorId = this._monitor.connect('changed', () => {
                const n = this._readCount();
                if (n !== this.count) {
                    this.count = n;
                    this._onCount(n);
                }
            });
        } catch (e) {
            console.warn('Dynamic Island: shelf store not watched', e.message);
        }
    }

    _readCount() {
        try {
            const [, bytes] = GLib.file_get_contents(STORE);
            const list = JSON.parse(new TextDecoder().decode(bytes));
            return Array.isArray(list) ? list.length : 0;
        } catch {
            return 0;
        }
    }

    // Opens the window over rect {x, y, width, height} (stage coordinates).
    show(rect) {
        this._rect = rect;
        if (this._proc) {
            this._place();
            return;
        }
        try {
            // On this compositor's own Wayland display (the shell's environment may name another
            // one, e.g. in a nested test session).
            const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
            const display = global.context?.get_wayland_compositor?.()?.get_display_name?.();
            if (display)
                launcher.setenv('WAYLAND_DISPLAY', display, true);
            launcher.setenv('GDK_BACKEND', 'wayland', true);
            launcher.set_flags(Gio.SubprocessFlags.STDOUT_PIPE);
            this._proc = launcher.spawnv(['python3', this._bin, `${Math.round(rect.width)}`, `${Math.round(rect.height)}`]);
            const proc = this._proc;
            this._readLines(proc);
            proc.wait_async(null, () => {
                if (this._proc === proc)
                    this._proc = null;
            });
        } catch (e) {
            console.warn('Dynamic Island: shelf window could not start', e.message);
        }
    }

    // The window tells us when the pointer enters or leaves it ("enter" / "leave" lines).
    _readLines(proc) {
        const stream = new Gio.DataInputStream({base_stream: proc.get_stdout_pipe()});
        const next = () => stream.read_line_async(GLib.PRIORITY_DEFAULT, null, (_s, res) => {
            let line;
            try {
                [line] = stream.read_line_finish_utf8(res);
            } catch {
                return;
            }
            if (line === null || this._proc !== proc)
                return;
            if (line === 'enter' || line === 'leave')
                this._onPointer?.(line === 'enter');
            next();
        });
        next();
    }

    hide() {
        this._rect = null;
        this._proc?.send_signal(15);
        this._proc = null;
        this._dropActor();
    }

    get open() {
        return Boolean(this._proc);
    }

    _adopt(win) {
        // Ours: by its process (the title and app id may not be set yet when it is created).
        const pid = Number(this._proc?.get_identifier() ?? 0);
        if (!isShelfWindow(win) && !(pid && win.get_pid?.() === pid))
            return;
        this._win = win;
        const actor = win.get_compositor_private();
        if (actor) {
            this._actor = actor;
            // Never in the glass's own picture of what is behind it.
            snapshotExclude.add(actor);
            actor.connect('first-frame', () => this._place());
            // Windows always draw under the shell's own layer, so under the island's glass: a live
            // copy of it is shown on top instead. The copy takes no input; the island lets the
            // pointer through while the shelf is open, so drops reach the real window below.
            this._clone = new Clutter.Clone({source: actor, reactive: false});
            Main.layoutManager.uiGroup.add_child(this._clone);
            const follow = () => this._clone?.set_position(actor.x, actor.y);
            this._cloneIds = ['notify::x', 'notify::y'].map(sig => actor.connect(sig, follow));
            follow();
        }
        win.connect('unmanaged', () => {
            if (this._win === win)
                this._win = null;
            this._dropActor();
        });
        this._place();
    }

    _place() {
        const win = this._win;
        const r = this._rect;
        if (!win || !r)
            return;
        win.make_above();
        win.stick();
        win.move_resize_frame(false, Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height));
    }

    _dropActor() {
        if (this._actor) {
            snapshotExclude.delete(this._actor);
            this._cloneIds?.forEach(id => this._actor.disconnect(id));
        }
        this._cloneIds = null;
        this._clone?.destroy();
        this._clone = null;
        this._actor = null;
    }

    destroy() {
        this.hide();
        for (const [obj, id] of this._ids)
            obj.disconnect(id);
        this._monitor?.disconnect(this._monitorId);
        this._monitor?.cancel();
    }
}
