import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedMask} from './glass.js';

const ICON_SIZE = 36;

// The bell ships with the extension: icon themes disagree on what
// "notifications" looks like, and some draw a screen instead of a bell.
export function bellIcon(dir, off = false) {
    const name = off ? 'dynada-bell-off-symbolic.svg' : 'dynada-bell-symbolic.svg';
    return new Gio.FileIcon({file: dir.get_child('icons').get_child(name)});
}
const MAX_ROWS = 30;
// About two lines of body text on a card.
const MAX_BODY = 110;
// Opening the center: each of the first cards comes in this much (ms) after the one above.
const STAGGER = 35;
const STAGGER_ROWS = 8;

// Minimal printf for translated strings: %d and %s in order.
function fmt(str, ...args) {
    return str.replace(/%([ds%])/g, (m, c) => (c === '%' ? '%' : String(args.shift())));
}

const plain = text => (text ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();

// The island's own notification center, shown when the left bubble is clicked.
// It replaces GNOME's calendar menu: a strip with this week, Do Not Disturb,
// and every notification in the message tray as a card, newest first.
export class NotificationCenter {
    constructor({width, dir, onActivated}) {
        this._onActivated = onActivated;
        this._dir = dir;
        this._settings = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});

        this.actor = new St.BoxLayout({
            style_class: 'dynada-expanded dynada-center',
            orientation: Clutter.Orientation.VERTICAL,
            width,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.START,
            opacity: 0,
            visible: false,
        });

        // Month and Do Not Disturb
        const top = new St.BoxLayout({x_expand: true});
        this._month = new St.Label({
            style_class: 'dynada-center-month',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._dndIcon = new St.Icon({icon_size: 16});
        const dndContent = new St.BoxLayout({style_class: 'dynada-pill-content'});
        dndContent.add_child(this._dndIcon);
        dndContent.add_child(new St.Label({text: _('Do Not Disturb'), y_align: Clutter.ActorAlign.CENTER}));
        this._dndButton = new St.Button({
            style_class: 'dynada-pill-button',
            can_focus: true,
            toggle_mode: true,
            accessible_name: _('Do Not Disturb'),
            child: dndContent,
        });
        this._dndButton.connect('clicked', () => {
            this._settings.set_boolean('show-banners', !this._dndButton.checked);
        });
        this._settingsId = this._settings.connect('changed::show-banners', () => this._syncDnd());
        top.add_child(this._month);
        top.add_child(this._dndButton);
        this.actor.add_child(top);

        // This week
        this._week = new St.BoxLayout({style_class: 'dynada-week dynada-chip', x_expand: true});
        this._days = [];
        for (let i = 0; i < 7; i++) {
            const name = new St.Label({style_class: 'dynada-day-name', x_align: Clutter.ActorAlign.CENTER});
            const number = new St.Label({style_class: 'dynada-day-number', x_align: Clutter.ActorAlign.CENTER});
            const day = new St.BoxLayout({
                style_class: 'dynada-day',
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
            });
            day.add_child(name);
            day.add_child(number);
            this._days.push({day, name, number});
            this._week.add_child(day);
        }
        this.actor.add_child(this._week);

        // Notifications header
        const header = new St.BoxLayout({style_class: 'dynada-center-header', x_expand: true});
        this._heading = new St.Label({
            style_class: 'dynada-center-heading',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._clearButton = new St.Button({
            style_class: 'dynada-pill-button dynada-clear',
            can_focus: true,
            label: _('Clear'),
        });
        this._clearButton.connect('clicked', () => this._clear());
        header.add_child(this._heading);
        header.add_child(this._clearButton);
        this.actor.add_child(header);

        // Cards
        this._list = new St.BoxLayout({
            style_class: 'dynada-center-list',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this._scroll = new St.ScrollView({
            style_class: 'dynada-center-scroll vfade',
            hscrollbar_policy: St.PolicyType.NEVER,
            // Scrolls with the wheel or touchpad; a bar would sit on the close buttons.
            vscrollbar_policy: St.PolicyType.EXTERNAL,
            x_expand: true,
            child: this._list,
        });
        this.actor.add_child(this._scroll);

        this._empty = new St.BoxLayout({
            style_class: 'dynada-center-empty',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this._empty.add_child(new St.Icon({
            gicon: bellIcon(dir, true),
            icon_size: 28,
            x_align: Clutter.ActorAlign.CENTER,
        }));
        this._empty.add_child(new St.Label({text: _('No notifications'), x_align: Clutter.ActorAlign.CENTER}));
        this.actor.add_child(this._empty);

        this._syncDnd();
        this.refresh();
    }

    destroy() {
        this._settings.disconnect(this._settingsId);
        this._settings = null;
        this.actor.destroy();
    }

    get dndActive() {
        return !this._settings.get_boolean('show-banners');
    }

    _syncDnd() {
        const dnd = this.dndActive;
        this._dndButton.checked = dnd;
        this._dndIcon.gicon = bellIcon(this._dir, dnd);
        this.onDndChanged?.(dnd);
    }

    // An empty list if GNOME's message tray is not what we expect, so the
    // center still opens.
    static notifications() {
        try {
            return Main.messageTray.getSources()
                .flatMap(source => source.notifications ?? [])
                .sort((a, b) => b.datetime.compare(a.datetime));
        } catch (e) {
            console.error('Dynamic Island: could not read notifications', e);
            return [];
        }
    }

    // animate: the center is opening, the cards come in one after another. Otherwise
    // only cards that were not on screen before slide in.
    refresh({animate = false} = {}) {
        this._syncWeek();
        const all = NotificationCenter.notifications();
        const rows = all.slice(0, MAX_ROWS);
        // Nothing new: keep the cards (and any animation still running on them). Opening with the
        // same list only replays the entrance on the cards already there: rebuilding them on every
        // open cost ~70 ms of new actors and styles and made the island stutter (2026-12-02).
        const same = this._shownList && rows.length === this._shownList.length &&
            rows.every((n, i) => n === this._shownList[i]);
        if (same && !animate)
            return;
        if (same) {
            this._list.get_children().slice(0, STAGGER_ROWS).forEach((card, i) => this._enter(card, i * STAGGER, 8));
            return;
        }
        this._shownList = rows;
        this._list.destroy_all_children();
        const before = this._shown ?? new Set();
        this._shown = new Set();
        let order = 0;
        for (const notification of rows) {
            const card = this._card(notification);
            this._list.add_child(card);
            this._shown.add(notification);
            if (animate && order < STAGGER_ROWS)
                this._enter(card, order++ * STAGGER, 8);
            else if (!animate && !before.has(notification))
                this._enter(card, 0, -10);
        }

        this._heading.text = all.length
            ? fmt(_('Notifications · %d'), all.length) : _('Notifications');
        this._clearButton.visible = all.some(n => !n.resident);
        this._scroll.visible = all.length > 0;
        this._empty.visible = all.length === 0;
    }

    // Everything on screen has now been seen.
    acknowledgeAll() {
        for (const notification of NotificationCenter.notifications()) {
            if (!notification.acknowledged)
                notification.acknowledged = true;
        }
    }

    _syncWeek() {
        const now = GLib.DateTime.new_now_local();
        this._month.text = now.format('%B %Y');
        // 0 = Sunday, like GLib's day of week modulo 7.
        const weekStart = Shell.util_get_week_start();
        const offset = (now.get_day_of_week() % 7 - weekStart + 7) % 7;
        const first = now.add_days(-offset);
        this._days.forEach(({day, name, number}, i) => {
            const date = first.add_days(i);
            name.text = date.format('%a');
            number.text = String(date.get_day_of_month());
            if (i === offset)
                day.add_style_pseudo_class('today');
            else
                day.remove_style_pseudo_class('today');
        });
    }

    // GNOME skips the animation of an actor that is not on screen yet (the center is
    // filled just before it is shown): the cards wait hidden until it is.
    _enter(card, delay, fromY) {
        card.set({opacity: 0, translation_y: fromY});
        const go = () => card.ease({opacity: 255, translation_y: 0, duration: 280, delay,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
        if (card.mapped) {
            go();
            return;
        }
        const id = card.connect('notify::mapped', () => {
            if (!card.mapped)
                return;
            card.disconnect(id);
            go();
        });
    }

    // The card slides out sideways and fades, then the notification goes.
    _dismiss(card, notification, delay = 0, onDone = null) {
        card.reactive = false;
        card.remove_all_transitions();
        const away = (Clutter.get_default_text_direction() === Clutter.TextDirection.RTL ? -1 : 1) * Math.max(card.width, 120) * 0.6;
        card.ease({translation_x: away, opacity: 0, duration: 220, delay,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onStopped: () => {
                if (onDone)
                    onDone();
                else
                    notification.destroy();
            }});
    }

    _card(notification) {
        const button = new St.Button({
            style_class: 'dynada-card',
            can_focus: true,
            x_expand: true,
        });
        const row = new St.BoxLayout({style_class: 'dynada-card-row', x_expand: true});
        button.set_child(row);

        const gicon = notification.gicon ?? notification.source.icon ??
            new Gio.ThemedIcon({name: 'dialog-information-symbolic'});
        const symbolic = gicon instanceof Gio.ThemedIcon &&
            gicon.get_names().some(n => n.endsWith('-symbolic'));
        const iconBin = new St.Bin({
            style_class: 'dynada-card-icon',
            width: ICON_SIZE,
            height: ICON_SIZE,
            y_align: Clutter.ActorAlign.START,
            child: new St.Icon({gicon, icon_size: symbolic ? 20 : ICON_SIZE}),
        });
        const mask = new RoundedMask();
        mask.setGeometry(ICON_SIZE, ICON_SIZE, 10);
        iconBin.add_effect(mask);

        const text = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        const meta = new St.BoxLayout({x_expand: true});
        meta.add_child(new St.Label({
            style_class: 'dynada-card-app',
            text: plain(notification.source.title),
            x_expand: true,
        }));
        meta.add_child(new St.Label({style_class: 'dynada-card-time', text: this._when(notification.datetime)}));
        text.add_child(meta);
        text.add_child(new St.Label({style_class: 'dynada-card-title', text: plain(notification.title)}));
        let bodyText = plain(notification.body);
        if (bodyText) {
            // The list lays cards out at their minimum height, and an ellipsizing
            // label's minimum is one line. So the text is shortened here and
            // wrapped in full instead.
            if (bodyText.length > MAX_BODY)
                bodyText = `${bodyText.slice(0, MAX_BODY - 1).trimEnd()}…`;
            const body = new St.Label({style_class: 'dynada-card-body', text: bodyText});
            body.clutter_text.line_wrap = true;
            body.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
            body.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            text.add_child(body);
        }

        row.add_child(iconBin);
        row.add_child(text);

        if (!notification.resident) {
            const close = new St.Button({
                style_class: 'dynada-card-close',
                can_focus: true,
                accessible_name: _('Dismiss'),
                y_align: Clutter.ActorAlign.START,
                child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
            });
            close.connect('clicked', () => this._dismiss(button, notification));
            row.add_child(close);
        }

        button.connect('clicked', () => {
            this._onActivated();
            notification.activate();
        });
        return button;
    }

    _when(datetime) {
        const now = GLib.DateTime.new_now_local();
        const minutes = Math.floor(now.difference(datetime) / 60e6);
        if (minutes < 1)
            return _('now');
        if (minutes < 60)
            return fmt(_('%d min'), minutes);
        const today = now.get_day_of_year() === datetime.get_day_of_year() &&
            now.get_year() === datetime.get_year();
        if (today)
            return datetime.format('%H:%M');
        return datetime.format('%-d %b');
    }

    // The cards leave one after another, then the notifications are removed together.
    _clear() {
        const going = NotificationCenter.notifications().filter(n => !n.resident);
        const cards = this._list.get_children();
        const visible = cards.filter((card, i) => i < STAGGER_ROWS && card.mapped);
        if (!visible.length) {
            going.forEach(n => n.destroy());
            return;
        }
        let left = visible.length;
        visible.forEach((card, i) => this._dismiss(card, null, i * STAGGER, () => {
            if (--left === 0)
                going.forEach(n => n.destroy());
        }));
    }
}
