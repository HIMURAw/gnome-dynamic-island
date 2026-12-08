import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

// The iOS control center (theme ios): GNOME's quick toggles are shown as round buttons with a
// short name under them, like iOS's Control Center. The toggles themselves stay alive in a hidden
// holder (quicksettings.js still adopts them, so disable puts them back); each round button only
// mirrors one: icon, name, on/off, sensitivity, visibility. A click does what a click on the toggle
// does; a long press or a right click opens the toggle's menu (Wi-Fi networks, power modes) on the
// island's detail page. Mirroring instead of restyling GNOME's actors keeps it working whatever
// the shell version builds inside a toggle.

const LONG_PRESS_MS = 450;

// sizes: small (a circle, its name under it), wide (a glass pill: circle, name and state beside it),
// large (a square card: circle at the top, name and state at the bottom). The whole tile is the
// button; the circle carries the on/off colour.
export const SIZES = ['small', 'wide', 'large'];

// The edit mode's corner badge on a circle: − (hide, or undo a group) or + (show again).
export function addBadge(circle) {
    const badge = new St.Icon({
        style_class: 'dynada-rt-badge',
        x_expand: true,
        y_expand: true,
        x_align: Clutter.ActorAlign.START,
        y_align: Clutter.ActorAlign.START,
        visible: false,
    });
    // Half out of the circle's corner (a margin there gave it a 0x0 box).
    badge.set_translation(-5, -5, 0);
    circle.add_child(badge);
    return badge;
}

export function setBadge(badge, kind) {
    badge.visible = Boolean(kind);
    if (kind)
        badge.icon_name = kind === 'add' ? 'list-add-symbolic' : 'list-remove-symbolic';
}

export class RoundToggle {
    constructor(item, size = 'small') {
        this.item = item;
        this._ids = [];
        this._longPressed = false;
        this._pressTimer = 0;

        this._icon = new St.Icon({style_class: 'dynada-rt-icon', x_expand: true, y_expand: true,
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
        this._circle = new St.Widget({style_class: 'dynada-rt-circle', layout_manager: new Clutter.BinLayout(),
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
        this._circle.add_child(this._icon);
        this.badge = addBadge(this._circle);
        this._label = new St.Label({style_class: 'dynada-rt-label'});
        this._label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._sub = new St.Label({style_class: 'dynada-rt-sub'});
        this._sub.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._text = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'dynada-rt-text'});
        this._text.add_child(this._label);
        this._text.add_child(this._sub);
        this._box = new St.BoxLayout({x_expand: true, y_expand: true});
        this._box.add_child(this._circle);
        this._box.add_child(this._text);
        this.actor = new St.Button({
            style_class: 'dynada-rt',
            can_focus: true,
            x_expand: true,
            y_expand: true,
            button_mask: St.ButtonMask.ONE | St.ButtonMask.THREE,
            child: this._box,
        });
        this.button = this.actor;
        this.setSize(size);

        const watch = (prop, fn) => {
            this._ids.push(item.connect(`notify::${prop}`, fn));
            fn();
        };
        watch('gicon', () => this._syncIcon());
        watch('icon-name', () => this._syncIcon());
        watch('title', () => {
            this._label.text = item.title ?? '';
            this.actor.accessible_name = item.title ?? '';
        });
        watch('subtitle', () => this._syncSub());
        watch('checked', () => {
            if (item.checked)
                this.actor.add_style_pseudo_class('checked');
            else
                this.actor.remove_style_pseudo_class('checked');
            this._syncSub();
            this.onCheckedChanged?.();
        });
        watch('reactive', () => {
            this.actor.reactive = item.reactive;
            this.actor.opacity = item.reactive ? 255 : 110;
        });
        watch('visible', () => this._syncVisible());
        // A toggle that goes (its extension disabled) takes its tile with it; the grid's next
        // sync forgets it.
        this._destroyId = item.connect('destroy', () => {
            this._ids = [];
            this._destroyId = 0;
            this._clearTimer();
            this.actor.destroy();
        });

        // The island may destroy its views (and this tile with them) before it lets go of the grid.
        this.actor.connect('destroy', () => {
            this._actorGone = true;
            this._clearTimer();
        });
        this.actor.connect('clicked', (_b, mouseButton) => this._clicked(mouseButton));
        this.actor.connect('notify::pressed', () => this._pressed());
        this.actor.connect('popup-menu', () => this._openMenu());
        this._circle.set_pivot_point(0.5, 0.5);
    }

    get id() {
        return this.item.constructor.name;
    }

    get gicon() {
        return this._icon.gicon;
    }

    get alive() {
        return Boolean(this._destroyId);
    }

    // A folder or the edit mode may keep a tile out of sight whatever its toggle says.
    set hiddenByLayout(v) {
        this._hiddenByLayout = v;
        this._syncVisible();
    }

    _syncVisible() {
        this.actor.visible = this.item.visible && !this._hiddenByLayout;
    }

    get shown() {
        return this.item.visible;
    }

    setSize(size) {
        this.size = SIZES.includes(size) ? size : 'small';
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
        this._syncSub();
    }

    _syncSub() {
        const {item} = this;
        const sub = item.subtitle || (item.checked ? _('On') : _('Off'));
        this._sub.text = sub;
        this._sub.visible = this.size !== 'small';
    }

    _syncIcon() {
        const {item} = this;
        this._icon.gicon = item.gicon ?? (item.icon_name ? new Gio.ThemedIcon({name: item.icon_name}) : null);
    }

    _hasMenu() {
        const {item} = this;
        return Boolean(item.menu?.actor) && (item.menuEnabled ?? item.menu_enabled ?? true);
    }

    _openMenu() {
        if (this._hasMenu())
            this.item.menu.open();
    }

    // What St.Button does for the toggle itself on a click: a toggle-mode button flips its own
    // checked state, then every handler on 'clicked' runs (GNOME's toggles act there). In the edit
    // mode a click belongs to the editor.
    _clicked(mouseButton) {
        if (this._longPressed) {
            this._longPressed = false;
            return;
        }
        if (this.onEditClick) {
            this.onEditClick(this);
            return;
        }
        if (mouseButton === Clutter.BUTTON_SECONDARY) {
            this._openMenu();
            return;
        }
        const {item} = this;
        if (item.toggle_mode)
            item.checked = !item.checked;
        item.emit('clicked', Clutter.BUTTON_PRIMARY);
    }

    _pressed() {
        const down = this.actor.pressed;
        this._circle.ease({
            scale_x: down ? 0.9 : 1,
            scale_y: down ? 0.9 : 1,
            duration: down ? 90 : 220,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        this._clearTimer();
        if (down && this._hasMenu() && !this.onEditClick) {
            this._pressTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LONG_PRESS_MS, () => {
                this._pressTimer = 0;
                if (this.actor.pressed) {
                    this._longPressed = true;
                    this._openMenu();
                }
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _clearTimer() {
        if (this._pressTimer)
            GLib.source_remove(this._pressTimer);
        this._pressTimer = 0;
    }

    destroy() {
        this._clearTimer();
        for (const id of this._ids)
            this.item.disconnect(id);
        this._ids = [];
        if (this._destroyId)
            this.item.disconnect(this._destroyId);
        this._destroyId = 0;
        if (!this._actorGone)
            this.actor.destroy();
    }
}

// A wide glass pill mirroring one of GNOME's quick sliders (volume, brightness, others'): the icon
// sits inside on the left, the fill grows from the left, white like iOS's; drag or scroll anywhere
// on it to set the value, click the icon to do what GNOME's icon does (mute). A long press or a
// right click opens the slider's own menu (output devices) on the island's page.
class SliderPill {
    constructor(item) {
        this.item = item;
        this._slider = item.slider;
        this._ids = [];
        this._sliderIds = [];
        this._pressTimer = 0;

        this.actor = new St.Widget({
            style_class: 'dynada-sp',
            reactive: true,
            can_focus: true,
            x_expand: true,
            track_hover: true,
            layout_manager: new Clutter.BinLayout(),
        });
        // The fill covers the whole pill and is clipped to the value (a clip never relayouts, and
        // its edge is straight, like iOS's); its own rounded corners round its left end.
        this._fill = new St.Widget({style_class: 'dynada-sp-fill', x_expand: true, y_expand: true});
        this._icon = new St.Icon({style_class: 'dynada-sp-icon', x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER});
        this._iconButton = new St.Button({style_class: 'dynada-sp-icon-button', child: this._icon,
            y_align: Clutter.ActorAlign.CENTER});
        const row = new St.BoxLayout({x_expand: true, y_expand: true});
        row.add_child(this._iconButton);
        this.actor.add_child(this._fill);
        this.actor.add_child(row);

        const watch = (obj, list, prop, fn) => {
            list.push(obj.connect(`notify::${prop}`, fn));
            fn();
        };
        watch(item, this._ids, 'gicon', () => this._syncIcon());
        watch(item, this._ids, 'icon-name', () => this._syncIcon());
        watch(item, this._ids, 'visible', () => (this.actor.visible = item.visible));
        watch(this._slider, this._sliderIds, 'value', () => {
            this._syncFill();
            this._syncFilled();
        });
        this._ids.push(item.connect('destroy', () => {
            this._ids = [];
            this._sliderIds = [];
            this._gone = true;
            this._clearTimer();
            if (!this._actorGone)
                this.actor.destroy();
        }));
        this.actor.connect('notify::allocation', () => this._syncFill());
        this.actor.connect('destroy', () => {
            this._actorGone = true;
            this._clearTimer();
        });
        this._iconButton.connect('clicked', () => item.emit('icon-clicked'));

        this.actor.connect('button-press-event', (_a, event) => this._press(event));
        this.actor.connect('touch-event', (_a, event) => this._touch(event));
        this.actor.connect('motion-event', (_a, event) => this._motion(event));
        this.actor.connect('button-release-event', (_a, event) => this._release(event));
        this.actor.connect('scroll-event', (_a, event) => this._scroll(event));
        this.actor.connect('key-press-event', (_a, event) => this._key(event));
    }

    _syncIcon() {
        const {item} = this;
        this._icon.gicon = item.gicon ?? (item.icon_name ? new Gio.ThemedIcon({name: item.icon_name}) : null);
    }

    get _max() {
        return Math.max(1, this._slider.maximumValue ?? this._slider.maximum_value ?? 1);
    }

    _syncFill() {
        // The allocation, not width/height: those ask the theme, and the pill is often off stage
        // (a hidden island's page) when the value changes.
        if (this._actorGone || !this.actor.get_stage())
            return;
        const box = this.actor.allocation;
        const w = box.get_width();
        const h = box.get_height();
        if (!w || !h)
            return;
        const f = Math.min(Math.max(this._slider.value / this._max, 0), 1);
        this._fill.set_clip(0, 0, Math.round(w * f), h);
    }

    // The icon goes dark over the fill. Not from _syncFill: that runs while the pill is being
    // allocated, and a style change there asks for a relayout Clutter then loses (2026-12-08).
    _syncFilled() {
        if (this._actorGone)
            return;
        const filled = this._slider.value / this._max > 0.02;
        if (filled !== this.actor.has_style_pseudo_class('filled')) {
            if (filled)
                this.actor.add_style_pseudo_class('filled');
            else
                this.actor.remove_style_pseudo_class('filled');
        }
    }

    _valueAt(x) {
        const [ax] = this.actor.get_transformed_position();
        const h = this.actor.height;
        const w = this.actor.width;
        const f = Math.min(Math.max((x - ax - h / 2) / Math.max(w - h, 1), 0), 1);
        return f * this._max;
    }

    _setValue(v) {
        this._slider.value = Math.min(Math.max(v, 0), this._max);
    }

    _hasMenu() {
        const {item} = this;
        return Boolean(item.menu?.actor) && (item.menuEnabled ?? item.menu_enabled ?? true);
    }

    _begin(x) {
        if (this._grab)
            return;
        this._grab = global.stage.grab(this.actor);
        this._startX = x;
        this._moved = false;
        this._slider.emit('drag-begin');
        this.actor.add_style_pseudo_class('active');
        this._clearTimer();
        if (this._hasMenu()) {
            this._pressTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LONG_PRESS_MS, () => {
                this._pressTimer = 0;
                if (this._grab && !this._moved) {
                    this._end();
                    this.item.menu.open();
                }
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _end() {
        this._clearTimer();
        if (!this._grab || this._actorGone)
            return;
        this._grab.dismiss();
        this._grab = null;
        this.actor.remove_style_pseudo_class('active');
        this._slider.emit('drag-end');
    }

    _press(event) {
        if (event.get_button() === Clutter.BUTTON_SECONDARY) {
            if (this._hasMenu())
                this.item.menu.open();
            return Clutter.EVENT_STOP;
        }
        const [x] = event.get_coords();
        this._begin(x);
        return Clutter.EVENT_STOP;
    }

    _motion(event) {
        if (!this._grab)
            return Clutter.EVENT_PROPAGATE;
        const [x] = event.get_coords();
        // A few px of slack, so a press that only meant to open the menu does not move it.
        if (!this._moved && Math.abs(x - this._startX) < 4)
            return Clutter.EVENT_STOP;
        this._moved = true;
        this._clearTimer();
        this._setValue(this._valueAt(x));
        return Clutter.EVENT_STOP;
    }

    _release(event) {
        if (!this._grab)
            return Clutter.EVENT_PROPAGATE;
        const [x] = event.get_coords();
        // A tap (no drag) jumps to where it landed, like iOS.
        if (!this._moved)
            this._setValue(this._valueAt(x));
        this._end();
        return Clutter.EVENT_STOP;
    }

    _touch(event) {
        const type = event.type();
        const [x] = event.get_coords();
        if (type === Clutter.EventType.TOUCH_BEGIN)
            this._begin(x);
        else if (type === Clutter.EventType.TOUCH_UPDATE && this._grab)
            return this._motion(event);
        else if (type === Clutter.EventType.TOUCH_END || type === Clutter.EventType.TOUCH_CANCEL)
            return this._release(event);
        return Clutter.EVENT_STOP;
    }

    _scroll(event) {
        const dir = event.get_scroll_direction();
        let delta = 0;
        if (dir === Clutter.ScrollDirection.UP || dir === Clutter.ScrollDirection.RIGHT)
            delta = 1;
        else if (dir === Clutter.ScrollDirection.DOWN || dir === Clutter.ScrollDirection.LEFT)
            delta = -1;
        else if (dir === Clutter.ScrollDirection.SMOOTH) {
            const [dx, dy] = event.get_scroll_delta();
            delta = Math.abs(dx) > Math.abs(dy) ? dx : -dy;
        }
        this._setValue(this._slider.value + delta * 0.05);
        return Clutter.EVENT_STOP;
    }

    _key(event) {
        const k = event.get_key_symbol();
        if (k === Clutter.KEY_Right || k === Clutter.KEY_Up)
            this._setValue(this._slider.value + 0.05);
        else if (k === Clutter.KEY_Left || k === Clutter.KEY_Down)
            this._setValue(this._slider.value - 0.05);
        else
            return Clutter.EVENT_PROPAGATE;
        return Clutter.EVENT_STOP;
    }

    _clearTimer() {
        if (this._pressTimer)
            GLib.source_remove(this._pressTimer);
        this._pressTimer = 0;
    }

    destroy() {
        this._end();
        if (!this._gone) {
            for (const id of this._ids)
                this.item.disconnect(id);
            for (const id of this._sliderIds)
                this._slider.disconnect(id);
        }
        this._ids = this._sliderIds = [];
        if (!this._actorGone)
            this.actor.destroy();
    }

    get alive() {
        return !this._gone;
    }
}

// Keeps a grid of round buttons (or slider pills) in step with a hidden holder of GNOME's items:
// same order, one per item, gone when the item goes.
export class RoundGrid {
    constructor(holder, grid, {sliders = false} = {}) {
        this._holder = holder;
        this.grid = grid;
        this._sliders = sliders;
        this._buttons = new Map();
    }

    sync() {
        const items = this._holder.get_children().filter(c => this._sliders
            ? c.slider && 'value' in c.slider
            : c instanceof St.Button && 'checked' in c);
        for (const [item, button] of this._buttons) {
            if (!items.includes(item)) {
                if (button.alive)
                    button.destroy();
                this._buttons.delete(item);
            }
        }
        items.forEach((item, i) => {
            let button = this._buttons.get(item);
            if (!button) {
                button = this._sliders ? new SliderPill(item) : new RoundToggle(item);
                this._buttons.set(item, button);
                this.grid.add_child(button.actor);
            }
            this.grid.set_child_at_index(button.actor, i);
        });
    }

    get used() {
        return [...this._buttons.values()].some(b => b.actor.visible);
    }

    destroy() {
        for (const button of this._buttons.values())
            button.destroy();
        this._buttons.clear();
    }
}

// What is playing, as a card beside the connectivity buttons (it takes the place of the open apps
// card in the iOS layout): the app, title and artist, and previous / play-pause / next.
export class MediaCard {
    constructor({onPlayPause, onNext, onPrevious, onRaise}) {
        this.actor = new St.BoxLayout({
            style_class: 'dynada-card dynada-mc',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        const head = new St.BoxLayout({style_class: 'dynada-mc-head'});
        this._art = new St.Icon({style_class: 'dynada-mc-art', icon_size: 40});
        this._artButton = new St.Button({style_class: 'dynada-mc-art-button', child: this._art,
            accessible_name: _('Show the player')});
        this._artButton.connect('clicked', () => onRaise());
        this._app = new St.Label({style_class: 'dynada-mc-app', y_align: Clutter.ActorAlign.CENTER, x_expand: true});
        this._app.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        head.add_child(this._artButton);
        head.add_child(this._app);

        this._title = new St.Label({style_class: 'dynada-mc-title'});
        this._title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._artist = new St.Label({style_class: 'dynada-mc-artist'});
        this._artist.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        const controls = new St.BoxLayout({style_class: 'dynada-mc-controls', x_align: Clutter.ActorAlign.CENTER,
            y_expand: true, y_align: Clutter.ActorAlign.END});
        const button = (icon, name, fn) => {
            const b = new St.Button({style_class: 'dynada-mc-button', can_focus: true, accessible_name: name,
                child: new St.Icon({icon_name: icon, style_class: 'dynada-mc-icon'})});
            b.connect('clicked', fn);
            controls.add_child(b);
            return b;
        };
        this._prev = button('media-skip-backward-symbolic', _('Previous'), onPrevious);
        this._play = button('media-playback-start-symbolic', _('Play or pause'), onPlayPause);
        this._play.add_style_class_name('dynada-mc-play');
        this._next = button('media-skip-forward-symbolic', _('Next'), onNext);

        this.actor.add_child(head);
        this.actor.add_child(this._title);
        this.actor.add_child(this._artist);
        this.actor.add_child(controls);
        this.sync(null, null);
    }

    sync(info, artIcon) {
        const playing = Boolean(info?.playing);
        this._app.text = info?.appName || _('Music');
        this._title.text = info?.title || _('Not playing');
        this._artist.text = info?.artist ?? '';
        this._artist.visible = Boolean(info?.artist);
        this._art.gicon = artIcon ?? info?.app?.get_icon() ?? new Gio.ThemedIcon({name: 'audio-x-generic-symbolic'});
        if (artIcon)
            this._artButton.remove_style_class_name('dynada-mc-art-empty');
        else
            this._artButton.add_style_class_name('dynada-mc-art-empty');
        this._play.child.icon_name = playing ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
        this._play.reactive = Boolean(info);
        this._prev.reactive = Boolean(info?.canPrevious);
        this._next.reactive = Boolean(info?.canNext);
        for (const b of [this._prev, this._play, this._next])
            b.opacity = b.reactive ? 255 : 90;
        if (info)
            this.actor.remove_style_pseudo_class('empty');
        else
            this.actor.add_style_pseudo_class('empty');
    }

    destroy() {
        this.actor.destroy();
    }
}
