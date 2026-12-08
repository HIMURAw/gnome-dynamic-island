import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {RoundToggle, SIZES, addBadge, setBadge} from './roundcc.js';

// The customisable part of the iOS control center (Umut, 2026-12-08: "make it adjustable like
// Apple's: big or small, stack them, a stack opens like a folder"). Every quick toggle is a tile
// (roundcc.js RoundToggle) in one of three sizes; tiles can be gathered into folders; the layout is
// kept in the cc-layout setting as JSON:
//   {"items": [{"id": "NightLightToggle", "size": "wide"},
//              {"folder": "f1", "name": "System", "size": "small", "items": ["KeyboardToggle", ...]}],
//    "hidden": ["AutoRotateToggle"]}
// A toggle the layout does not know yet (a new extension's) is added at the end, small.

const SPANS = {small: [1, 1], wide: [2, 1], large: [2, 2]};

// A grid of square-ish cells; each child takes child._ccSpan = [columns, rows] cells and is placed
// first-fit, in order, like iOS's Control Center. Hidden children take no cell.
export const CellGridLayout = GObject.registerClass(
class CellGridLayout extends Clutter.LayoutManager {
    _init(columns, rowHeight, gap) {
        super._init();
        this._columns = columns;
        this._rowHeight = rowHeight;
        this._gap = gap;
    }

    _place(container) {
        const cols = this._columns;
        const taken = [];
        const free = (r, c, w, h) => {
            if (c + w > cols)
                return false;
            for (let y = r; y < r + h; y++) {
                for (let x = c; x < c + w; x++) {
                    if (taken[y]?.[x])
                        return false;
                }
            }
            return true;
        };
        const out = [];
        let rows = 0;
        for (const child of container.get_children()) {
            if (!child.visible)
                continue;
            const [w, h] = child._ccSpan ?? [1, 1];
            const cw = Math.min(w, cols);
            let r = 0, c = 0;
            // First free spot, row by row.
            for (;; r++) {
                for (c = 0; c < cols; c++) {
                    if (free(r, c, cw, h))
                        break;
                }
                if (c < cols)
                    break;
            }
            for (let y = r; y < r + h; y++) {
                taken[y] ??= [];
                for (let x = c; x < c + cw; x++)
                    taken[y][x] = true;
            }
            rows = Math.max(rows, r + h);
            out.push({child, r, c, w: cw, h});
        }
        return {cells: out, rows};
    }

    vfunc_get_preferred_width(_container, _forHeight) {
        return [0, 0];
    }

    vfunc_get_preferred_height(container, _forWidth) {
        const {rows} = this._place(container);
        const h = Math.max(0, rows * (this._rowHeight + this._gap) - this._gap);
        return [h, h];
    }

    vfunc_allocate(container, box) {
        const width = box.get_width();
        const cell = (width - this._gap * (this._columns - 1)) / this._columns;
        const placed = new Set();
        for (const {child, r, c, w, h} of this._place(container).cells) {
            const x = box.x1 + c * (cell + this._gap);
            const y = box.y1 + r * (this._rowHeight + this._gap);
            // Clutter expects a child to be measured before it is allocated (an unmeasured one
            // keeps asking for a relayout and the stage never settles).
            const cw = w * cell + (w - 1) * this._gap;
            child.get_preferred_width(-1);
            child.get_preferred_height(cw);
            child.allocate(new Clutter.ActorBox({
                x1: Math.round(x), y1: Math.round(y),
                x2: Math.round(x + w * cell + (w - 1) * this._gap),
                y2: Math.round(y + h * this._rowHeight + (h - 1) * this._gap),
            }));
            placed.add(child);
        }
        for (const child of container.get_children()) {
            if (!placed.has(child))
                child.allocate(new Clutter.ActorBox());
        }
    }
});

// A folder's tile: the first four of its controls as small icons, its name, in the same three sizes.
class FolderTile {
    constructor(entry, {onOpen}) {
        this.entry = entry;
        this._grid = new St.Widget({
            style_class: 'dynada-folder-icons',
            layout_manager: new Clutter.GridLayout({column_homogeneous: true, row_homogeneous: true}),
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._grid.x_expand = this._grid.y_expand = true;
        this._circle = new St.Widget({style_class: 'dynada-rt-circle dynada-folder-circle',
            layout_manager: new Clutter.BinLayout(),
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
        this._circle.add_child(this._grid);
        this.badge = addBadge(this._circle);
        this._label = new St.Label({style_class: 'dynada-rt-label'});
        this._label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._sub = new St.Label({style_class: 'dynada-rt-sub'});
        this._text = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'dynada-rt-text'});
        this._text.add_child(this._label);
        this._text.add_child(this._sub);
        this._box = new St.BoxLayout({x_expand: true, y_expand: true});
        this._box.add_child(this._circle);
        this._box.add_child(this._text);
        this.actor = new St.Button({
            style_class: 'dynada-rt dynada-folder',
            can_focus: true,
            x_expand: true,
            y_expand: true,
            child: this._box,
        });
        this.actor.connect('clicked', () => (this.onEditClick ? this.onEditClick(this) : onOpen(this)));
        this.actor.connect('destroy', () => (this._actorGone = true));
        this.setSize(entry.size);
    }

    get id() {
        return this.entry.folder;
    }

    setSize(size) {
        this.size = SIZES.includes(size) ? size : 'small';
        this.entry.size = this.size;
        for (const s of SIZES)
            this.actor.remove_style_class_name(`dynada-rt-${s}`);
        this.actor.add_style_class_name(`dynada-rt-${this.size}`);
        const small = this.size === 'small';
        this._box.orientation = this.size === 'wide' ? Clutter.Orientation.HORIZONTAL : Clutter.Orientation.VERTICAL;
        this._circle.x_align = this.size === 'large' ? Clutter.ActorAlign.START : Clutter.ActorAlign.CENTER;
        this._text.x_align = small ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.START;
        this._text.y_align = this.size === 'large' ? Clutter.ActorAlign.END : Clutter.ActorAlign.CENTER;
        this._text.y_expand = this.size === 'large';
        this._text.x_expand = !small;
        this._label.x_align = small ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.START;
        this._sub.visible = !small;
    }

    // tiles: the folder's tiles that are shown.
    sync(tiles) {
        this._label.text = this.entry.name || _('Folder');
        const on = tiles.filter(t => t.item.checked).length;
        this._sub.text = tiles.length ? `${on}/${tiles.length} ${_('on')}` : _('Empty');
        this.actor.accessible_name = this._label.text;
        this._grid.destroy_all_children();
        const layout = this._grid.layout_manager;
        tiles.slice(0, 4).forEach((t, i) => {
            const icon = new St.Icon({gicon: t.gicon, style_class: 'dynada-folder-icon'});
            if (t.item.checked)
                icon.add_style_class_name('dynada-folder-icon-on');
            layout.attach(icon, i % 2, Math.floor(i / 2), 1, 1);
        });
    }

    destroy() {
        if (!this._actorGone)
            this.actor.destroy();
    }
}

// The customisable grid itself: keeps tiles for the toggles in the hidden holder, lays them out
// from the cc-layout setting, builds folder tiles and folder pages.
export class ControlCenterGrid {
    // holder: where quicksettings.js put GNOME's toggles; grid: the visible St.Widget (it gets a
    // CellGridLayout); onOpenFolder(page, folder) / onCloseFolder(): the island shows a folder page.
    constructor({holder, grid, settings, rowHeight, gap, onOpenFolder, onChanged, onEditing}) {
        this._onEditing = onEditing ?? (() => {});
        this._holder = holder;
        this.grid = grid;
        this._settings = settings;
        this._rowHeight = rowHeight;
        this._gap = gap;
        this._onOpenFolder = onOpenFolder;
        this._onChanged = onChanged ?? (() => {});
        this._tiles = new Map(); // id -> RoundToggle
        this._folders = new Map(); // folder id -> FolderTile
        this._pages = new Map(); // folder id -> {page, grid, title}
        grid.layout_manager = new CellGridLayout(4, rowHeight, gap);
        this._load();
        this._settingsId = settings.connect('changed::cc-layout', () => {
            if (this._saving)
                return;
            this._load();
            this.sync();
        });
    }

    _load() {
        let config = null;
        try {
            config = JSON.parse(this._settings.get_string('cc-layout') || 'null');
        } catch {
            config = null;
        }
        this.config = {items: Array.isArray(config?.items) ? config.items : [],
            hidden: Array.isArray(config?.hidden) ? config.hidden : []};
    }

    save() {
        this._saving = true;
        this._settings.set_string('cc-layout', JSON.stringify(this.config));
        this._saving = false;
    }

    // The holder's toggles, each with an id stable across sessions (its class name; a second toggle
    // of the same class gets #2).
    _items() {
        const seen = new Map();
        const out = [];
        for (const item of this._holder.get_children()) {
            if (!(item instanceof St.Button) || !('checked' in item))
                continue;
            const base = item.constructor.name;
            const n = (seen.get(base) ?? 0) + 1;
            seen.set(base, n);
            out.push([n > 1 ? `${base}#${n}` : base, item]);
        }
        return out;
    }

    get tiles() {
        return this._tiles;
    }

    tile(id) {
        return this._tiles.get(id);
    }

    sync() {
        const items = this._items();
        const ids = new Set(items.map(([id]) => id));
        // Tiles for new toggles; gone toggles take theirs.
        for (const [id, tile] of this._tiles) {
            if (!ids.has(id) || !tile.alive) {
                if (tile.alive)
                    tile.destroy();
                this._tiles.delete(id);
            }
        }
        for (const [id, item] of items) {
            const old = this._tiles.get(id);
            if (old && old.item !== item) {
                old.destroy();
                this._tiles.delete(id);
            }
            if (!this._tiles.has(id)) {
                const tile = new RoundToggle(item);
                this._tiles.set(id, tile);
                tile.onCheckedChanged = () => this._syncFolderTiles();
            }
        }

        // Toggles the layout does not mention yet go at the end, small.
        const known = new Set(this.config.hidden);
        for (const e of this.config.items) {
            if (e.folder)
                (e.items ?? []).forEach(i => known.add(i));
            else
                known.add(e.id);
        }
        for (const [id] of items) {
            if (!known.has(id))
                this.config.items.push({id, size: 'small'});
        }

        // Main grid: entries in order; folder members go to their folder's page.
        const main = [];
        const inFolder = new Set();
        for (const e of this.config.items) {
            if (e.folder) {
                const folder = this._folder(e);
                const members = (e.items ?? []).map(i => this._tiles.get(i)).filter(Boolean);
                members.forEach(t => inFolder.add(t));
                folder.members = members;
                main.push([folder.actor, SPANS[folder.size]]);
                folder.wantVisible = members.some(t => t.shown) || Boolean(this.editing);
                this._fillPage(e, members);
            } else {
                const tile = this._tiles.get(e.id);
                if (!tile)
                    continue;
                tile.setSize(e.size);
                main.push([tile.actor, SPANS[tile.size]]);
            }
        }
        for (const [id, folder] of this._folders) {
            if (!this.config.items.some(e => e.folder === id)) {
                folder.destroy();
                this._folders.delete(id);
                // Its tiles go back to the main grid below; only the page itself goes.
                const page = this._pages.get(id);
                page?.grid.remove_all_children();
                page?.page.destroy();
                this._pages.delete(id);
            }
        }
        const hidden = new Set(this.config.hidden);
        for (const [id, tile] of this._tiles) {
            const isHidden = hidden.has(id);
            tile.hiddenByLayout = isHidden && !this.editing;
            tile.isHidden = isHidden;
        }

        // Re-order the main grid's children to the layout's order.
        const want = main.map(([a]) => a);
        for (const child of this.grid.get_children()) {
            if (!want.includes(child))
                this.grid.remove_child(child);
        }
        main.forEach(([actor, span], i) => {
            actor._ccSpan = span;
            const parent = actor.get_parent();
            if (parent !== this.grid) {
                parent?.remove_child(actor);
                this.grid.insert_child_at_index(actor, i);
            } else {
                this.grid.set_child_at_index(actor, i);
            }
        });
        // Hidden toggles (not in the layout's items, only in hidden) still need a parent while
        // editing; they go at the end.
        for (const id of this.config.hidden) {
            const tile = this._tiles.get(id);
            if (!tile || inFolder.has(tile))
                continue;
            if (tile.actor.get_parent() !== this.grid) {
                tile.actor.get_parent()?.remove_child(tile.actor);
                this.grid.add_child(tile.actor);
            }
            tile.actor._ccSpan = [1, 1];
        }
        // Visibility last: adding an actor to a parent shows it (show-on-set-parent).
        for (const tile of this._tiles.values())
            tile.hiddenByLayout = tile.isHidden && !this.editing;
        for (const folder of this._folders.values())
            folder.actor.visible = folder.wantVisible ?? true;

        // What each actor of the main grid stands for, and the edit mode's marks.
        this._keys = new Map();
        for (const e of this.config.items) {
            if (e.folder) {
                const folder = this._folders.get(e.folder);
                if (folder)
                    this._keys.set(folder.actor, {kind: 'folder', id: e.folder, obj: folder});
            } else {
                const tile = this._tiles.get(e.id);
                if (tile && !inFolder.has(tile))
                    this._keys.set(tile.actor, {kind: 'tile', id: e.id, obj: tile});
            }
        }
        for (const id of this.config.hidden) {
            const tile = this._tiles.get(id);
            if (tile && !inFolder.has(tile))
                this._keys.set(tile.actor, {kind: 'hidden', id, obj: tile});
        }
        for (const tile of inFolder)
            setBadge(tile.badge, null);
        for (const [actor, {kind, obj}] of this._keys) {
            setBadge(obj.badge, this.editing ? kind === 'hidden' ? 'add' : 'remove' : null);
            // Dimmed while waiting to be shown again (as a toggle that cannot be used is).
            if (kind !== 'folder')
                actor.opacity = (this.editing && kind === 'hidden') || !obj.item.reactive ? 110 : 255;
        }

        this._syncFolderTiles();
        this.grid.queue_relayout();
        this._onChanged();
    }

    // ---------- Edit mode ----------
    // While editing, the grid takes every press itself (the tiles do not act): a tap changes the
    // size (small → wide → large), the corner badge hides a control (−), shows a hidden one again
    // (+) or undoes a folder (−); a drag moves a control, dropped on the middle of another it makes
    // a folder of the two (or joins that folder). Hidden controls wait at the end, dimmed.

    setEditing(on) {
        on = Boolean(on);
        if (on === Boolean(this.editing))
            return;
        this.editing = on;
        if (on) {
            this.grid.add_style_class_name('dynada-cc-editing');
            this.grid.reactive = true;
            this._editId = this.grid.connect('captured-event', (_a, event) => this._editEvent(event));
        } else {
            this.grid.remove_style_class_name('dynada-cc-editing');
            this.grid.reactive = false;
            if (this._editId)
                this.grid.disconnect(this._editId);
            this._editId = 0;
            this._press = null;
            this._endDrag();
        }
        this.sync();
        this._onEditing(on);
    }

    _editEvent(event) {
        const T = Clutter.EventType;
        const type = event.type();
        const [x, y] = event.get_coords();
        if (type === T.BUTTON_PRESS || type === T.TOUCH_BEGIN) {
            if (type === T.BUTTON_PRESS && event.get_button() !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_STOP;
            const hit = this._hit(x, y);
            if (!hit)
                return Clutter.EVENT_PROPAGATE;
            this._press = {hit, x, y, dragging: false};
            this._grab ??= global.stage.grab(this.grid);
            return Clutter.EVENT_STOP;
        }
        if (!this._press)
            return Clutter.EVENT_PROPAGATE;
        if (type === T.MOTION || type === T.TOUCH_UPDATE) {
            const press = this._press;
            if (!press.dragging && press.hit.kind !== 'hidden' && Math.hypot(x - press.x, y - press.y) > 8)
                this._dragStart(press);
            if (press.dragging)
                this._dragMove(press, x, y);
            return Clutter.EVENT_STOP;
        }
        if (type === T.BUTTON_RELEASE || type === T.TOUCH_END || type === T.TOUCH_CANCEL) {
            const press = this._press;
            this._press = null;
            if (press.dragging)
                this._drop(press, x, y);
            else if (type !== T.TOUCH_CANCEL)
                this._tap(press.hit);
            this._endDrag(press);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    // The main grid's control under a stage point (not `except`), with where in it (0-1).
    _hit(x, y, except = null) {
        for (const [actor, key] of this._keys ?? []) {
            if (actor === except || !actor.mapped)
                continue;
            const [ax, ay] = actor.get_transformed_position();
            const [w, h] = actor.get_transformed_size();
            if (x < ax || y < ay || x > ax + w || y > ay + h)
                continue;
            let onBadge = false;
            const badge = key.obj.badge;
            if (badge.visible) {
                const [bx, by] = badge.get_transformed_position();
                const [bw, bh] = badge.get_transformed_size();
                onBadge = x >= bx - 8 && y >= by - 8 && x <= bx + bw + 8 && y <= by + bh + 8;
            }
            return {actor, ...key, fx: (x - ax) / w, fy: (y - ay) / h, onBadge};
        }
        return null;
    }

    _index(kind, id) {
        return this.config.items.findIndex(e => (kind === 'folder' ? e.folder === id : !e.folder && e.id === id));
    }

    _commit() {
        this.save();
        this.sync();
    }

    _tap(hit) {
        const {items, hidden} = this.config;
        const i = this._index(hit.kind, hit.id);
        if (hit.kind === 'hidden') {
            this.config.hidden = hidden.filter(h => h !== hit.id);
            items.push({id: hit.id, size: 'small'});
        } else if (i < 0) {
            return;
        } else if (hit.onBadge && hit.kind === 'folder') {
            // The folder goes; its controls take its place, in its order.
            const e = items[i];
            items.splice(i, 1, ...(e.items ?? []).map(id => ({id, size: e.sizes?.[id] ?? 'small'})));
        } else if (hit.onBadge) {
            items.splice(i, 1);
            hidden.push(hit.id);
        } else {
            const e = items[i];
            e.size = SIZES[(SIZES.indexOf(e.size ?? 'small') + 1) % SIZES.length];
        }
        this._commit();
    }

    // Dropped on a control's middle: a folder; nearer its edge: before or after it.
    _intoZone(hit) {
        return hit.fx > 0.28 && hit.fx < 0.72 && hit.fy > 0.22 && hit.fy < 0.78;
    }

    _dragStart(press) {
        const {actor} = press.hit;
        const [ax, ay] = actor.get_transformed_position();
        const [w, h] = actor.get_transformed_size();
        const clone = new Clutter.Clone({source: actor, width: w, height: h, reactive: false});
        clone.set_pivot_point(0.5, 0.5);
        Main.uiGroup.add_child(clone);
        clone.set_position(ax, ay);
        clone.ease({scale_x: 1.06, scale_y: 1.06, duration: 120, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        press.clone = clone;
        press.off = [press.x - ax, press.y - ay];
        press.dragging = true;
        actor.opacity = 60;
    }

    _dragMove(press, x, y) {
        press.clone.set_position(x - press.off[0], y - press.off[1]);
        const target = this._hit(x, y, press.hit.actor);
        const into = target && press.hit.kind === 'tile' && target.kind !== 'hidden' && this._intoZone(target)
            ? target.actor : null;
        if (into !== this._dropInto) {
            this._dropInto?.remove_style_pseudo_class('drop');
            into?.add_style_pseudo_class('drop');
            this._dropInto = into;
        }
    }

    _drop(press, x, y) {
        const s = press.hit;
        const t = this._hit(x, y, s.actor);
        const {items} = this.config;
        const from = this._index(s.kind, s.id);
        if (from < 0)
            return;
        if (!t) {
            // Below the last control (still on the grid): to the end.
            const [gx, gy] = this.grid.get_transformed_position();
            const [gw, gh] = this.grid.get_transformed_size();
            if (x < gx || y < gy || x > gx + gw || y > gy + gh)
                return;
            items.push(...items.splice(from, 1));
        } else if (t.kind === 'hidden') {
            return;
        } else if (s.kind === 'tile' && this._intoZone(t)) {
            items.splice(from, 1);
            const to = this._index(t.kind, t.id);
            if (t.kind === 'folder')
                (items[to].items ??= []).push(s.id);
            else
                items.splice(to, 1, {folder: `f${GLib.get_real_time()}`, name: '', size: 'small', items: [t.id, s.id]});
        } else {
            const [moved] = items.splice(from, 1);
            const to = this._index(t.kind, t.id);
            items.splice(t.fx > 0.5 ? to + 1 : to, 0, moved);
        }
        this._commit();
    }

    _endDrag(press = null) {
        this._grab?.dismiss();
        this._grab = null;
        this._dropInto?.remove_style_pseudo_class('drop');
        this._dropInto = null;
        if (press?.clone) {
            press.clone.destroy();
            if (!press.hit.obj._actorGone)
                press.hit.actor.opacity = 255;
        }
    }

    get used() {
        return this.grid.get_children().some(c => c.visible);
    }

    _folder(entry) {
        let folder = this._folders.get(entry.folder);
        if (!folder) {
            folder = new FolderTile(entry, {onOpen: f => this.openFolder(f.id)});
            this._folders.set(entry.folder, folder);
        }
        folder.entry = entry;
        folder.setSize(entry.size);
        return folder;
    }

    _fillPage(entry, members) {
        let page = this._pages.get(entry.folder);
        if (!page) {
            const box = new St.BoxLayout({style_class: 'dynada-folder-page', orientation: Clutter.Orientation.VERTICAL,
                x_expand: true});
            const title = new St.Label({style_class: 'dynada-folder-title'});
            const grid = new St.Widget({style_class: 'dynada-rt-grid', x_expand: true,
                layout_manager: new CellGridLayout(4, this._rowHeight, this._gap)});
            box.add_child(title);
            box.add_child(grid);
            box.connect('destroy', () => (box._gone = true));
            page = {page: box, grid, title};
            this._pages.set(entry.folder, page);
        }
        page.title.text = entry.name || _('Folder');
        for (const child of page.grid.get_children()) {
            if (!members.some(t => t.actor === child))
                page.grid.remove_child(child);
        }
        members.forEach((t, i) => {
            const size = entry.sizes?.[this._idOf(t)] ?? 'small';
            t.setSize(size);
            t.actor._ccSpan = SPANS[t.size];
            if (t.actor.get_parent() !== page.grid) {
                t.actor.get_parent()?.remove_child(t.actor);
                page.grid.insert_child_at_index(t.actor, i);
            } else {
                page.grid.set_child_at_index(t.actor, i);
            }
        });
    }

    _idOf(tile) {
        for (const [id, t] of this._tiles) {
            if (t === tile)
                return id;
        }
        return null;
    }

    _syncFolderTiles() {
        for (const folder of this._folders.values())
            folder.sync((folder.members ?? []).filter(t => t.shown));
    }

    openFolder(id) {
        const page = this._pages.get(id);
        if (page)
            this._onOpenFolder(page.page, id);
    }

    destroy() {
        if (this._editId)
            this.grid.disconnect(this._editId);
        this._editId = 0;
        this._endDrag(this._press);
        this._press = null;
        this._settings.disconnect(this._settingsId);
        for (const tile of this._tiles.values()) {
            if (tile.alive)
                tile.destroy();
        }
        this._tiles.clear();
        for (const folder of this._folders.values())
            folder.destroy();
        this._folders.clear();
        for (const {page, grid} of this._pages.values()) {
            if (!page._gone) {
                grid.remove_all_children();
                page.destroy();
            }
        }
        this._pages.clear();
    }
}
