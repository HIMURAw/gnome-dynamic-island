import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GnomeDesktop from 'gi://GnomeDesktop';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import UPower from 'gi://UPowerGlib';

import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {BarLevel} from 'resource:///org/gnome/shell/ui/barLevel.js';
import {Urgency} from 'resource:///org/gnome/shell/ui/messageTray.js';
import {PopupAnimation} from 'resource:///org/gnome/shell/ui/boxpointer.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';
import {getMixerControl} from 'resource:///org/gnome/shell/ui/status/volume.js';
import {loadInterfaceXML} from 'resource:///org/gnome/shell/misc/fileUtils.js';

import {Activities, ActivitiesCard} from './activities.js';
import {AppsCard} from './apps.js';
import {ChargeIndicator} from './charge.js';
import {ClipboardWatch, HeadphonesWatch, ScreenshotWatch} from './moments.js';
import {PhoneLink} from './phone.js';
import {FileShelf} from './shelf.js';
import {Waveform} from './wave.js';
import {StatusRow} from './status.js';
import {Glass, RoundedMask, dropRoom, holdSnapshots, setBlurEnabled, snapshotExclude} from './glass.js';
import {NotificationCenter, bellIcon} from './center.js';
import {TileGridLayout, TopCenterLayout} from './layouts.js';
import {MediaWatcher, squareArt} from './media.js';
import {ThemedStylesheet, currentPalette} from './theme.js';
import {Palette} from './palette.js';
import {PrivacyWatcher} from './privacy.js';
import {GlassMenus} from './menus.js';
import {QuickSettingsAdopter} from './quicksettings.js';
import {MediaCard, RoundGrid} from './roundcc.js';
import {ControlCenterGrid} from './ccgrid.js';
import {spring, stopAllSprings, stopSpring} from './spring.js';
import {clearSmoke, conceal, easeSafe, iosOn, reveal, revealAll, smokeOn} from './motion.js';

const TOP_MARGIN = 6;
// ios theme: the island hangs from the top edge as one drop (glass.js shape()), the values Umut
// tuned in the web sketch (2026-11-27): fillet 25, length 3.1, corner 26, all 1.15x larger.
const IOS_SCALE = 1.15;
// alongMax: how far the wings stretch under the pointer (Umut: the island must not grow, only its
// joins lengthen and the glass at its edges frosts, 2026-11-27).
const IOS_DROP = {k: 25 * 0.6 * IOS_SCALE, along: 3.1, alongMax: 4.2};
const IOS_PILL = Math.round(40 * IOS_SCALE);
// The bell, music and phone sit free (no glass) over the drop's wings: from the body's edge,
// 0.42 of the wing's reach out, minus Umut's -23 px nudge.
const IOS_WING_GAP = -23 * IOS_SCALE;
const IOS_WING_SIZE = Math.round(48 * IOS_SCALE);
const IOS_GLYPH = Math.round(20 * IOS_SCALE);
const PILL_HEIGHT = 38;
const BORDER = 1;
const BUBBLE_GAP = 8;
const EXPANDED_RADIUS = 34;
// Room an expanded view must leave: the view's own padding (stylesheet, .dynada-expanded) and a
// gap above the screen's bottom edge. Taller content scrolls (see _scrollBox).
const EXPANDED_PADDING = 42;
const BOTTOM_GAP = 24;
// How long to wait after the pointer leaves before collapsing (ms).
const COLLAPSE_DELAY = 700;
// In fullscreen, hide again once the pointer is this far below the island (px).
const REVEAL_SLACK = 60;
const ART_SIZE = 72;
// Height of a toggle tile in the control center.
const TILE_HEIGHT = 58;
// iOS control center: a round button and its name under it.
const ROUND_HEIGHT = 86;
// How far pages slide when moving to and from a toggle's menu (px).
const PAGE_SLIDE = 48;
const NOTIFICATION_ICON = 44;
// How long a notification stays in the island (ms). Critical ones stay until dismissed.
const NOTIFICATION_DURATION = 5000;
// System OSDs (volume, brightness, keyboard layout…) in the island: a narrower card that
// stays while keys keep coming and leaves this long after the last one.
const OSD_WIDTH = 340;
const OSD_DURATION = 1600;
// Panel indicators that are not moved into the island: GNOME's calendar menu is
// replaced by the island's own notification center, and media controls would
// only repeat the right bubble.
const SKIPPED_ROLES = ['dateMenu', 'media-controls'];
// Auto-hide: how long the pointer rests on the top edge before the island comes
// back (ms), and how far outside the island it may go before it hides again (px).
const REVEAL_DELAY = 180;
// Desktop Icons NG (and forks) let other extensions reserve room on the desktop
// through an object tagged with this id, the same way Dash to Dock does.
const DESKTOP_ICONS_ID = '130cbc66-235c-4bd6-8571-98d2d8bba5e2';

const DisplayDeviceProxy = Gio.DBusProxy.makeProxyWrapper(
    loadInterfaceXML('org.freedesktop.UPower.Device'));

// Minimal printf for translated strings: %d and %s in order, %% for a literal percent.
function fmt(str, ...args) {
    return str.replace(/%([ds%])/g, (m, c) => (c === '%' ? '%' : String(args.shift())));
}

function formatTime(microseconds) {
    const total = Math.max(0, Math.floor(microseconds / 1e6));
    const h = Math.floor(total / 3600);
    const m = Math.floor(total / 60) % 60;
    const s = String(total % 60).padStart(2, '0');
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}


// An empty actor that only holds a container's first or last place (see where it is used).
function styleAnchor() {
    const anchor = new Clutter.Actor({reactive: false, width: 0, height: 0});
    anchor._styleAnchor = true;
    return anchor;
}


// The pointer, read every `interval` ms; calls back when it moved. GNOME's PointerWatcher stops
// polling while the session counts as idle and over a fullscreen video the edge reveal never came
// (Umut, 2026-12-05: "tam ekrandayken mouse adanın ve dock'un üstüne gittiğimde görünür olmuyor"),
// so the auto-hide keeps its own clock. Only while auto-hide is on.
function pollPointer(interval, callback) {
    let lastX = NaN;
    let lastY = NaN;
    let id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, interval, () => {
        const [x, y] = global.get_pointer();
        if (x !== lastX || y !== lastY) {
            lastX = x;
            lastY = y;
            callback(x, y);
        }
        return GLib.SOURCE_CONTINUE;
    });
    return {
        remove() {
            if (id)
                GLib.source_remove(id);
            id = 0;
        },
    };
}

export default class DynamicIslandExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        // The colour theme (tema-rengi), live: the stylesheet is violet, a recoloured copy is loaded.
        // A switch into or out of the ios theme changes the island's layout (drops hanging from the
        // top edge), not only its colours: rebuild then, like a settings change.
        this._theme = new ThemedStylesheet(this, () => {
            if (Boolean(currentPalette().liquid) !== this._ios)
                this._settings.emit('changed::expanded-width', 'expanded-width');
        });
        this._activities = new Activities({
            onChanged: () => this._syncActivities(),
            onBench: opts => this._bench(opts),
            onState: () => this._autoHideState(),
        });
        // Any change rebuilds the island: disable() puts everything back, so
        // building again with the new settings is the simplest safe way.
        this._settingsId = this._settings.connect('changed', (_s, key) => {
            // Remembered values that change nothing on screen.
            // cc-layout: the control center's grid follows it by itself (ccgrid.js).
            if (key === 'charge-limit' || key === 'cc-layout' || this._rebuildId)
                return;
            this._rebuildId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                this._rebuildId = 0;
                this._teardown();
                this._start();
                return GLib.SOURCE_REMOVE;
            });
        });
        this._start();
    }

    // If even the core cannot be built, undo what was done and leave GNOME's
    // own top bar in place rather than half an island.
    _start() {
        try {
            this._build();
        } catch (e) {
            console.error('Dynamic Island: could not start, keeping the normal top bar', e);
            this._teardown();
        }
    }

    disable() {
        this._theme?.destroy();
        this._theme = null;
        if (this._rebuildId)
            GLib.source_remove(this._rebuildId);
        this._rebuildId = 0;
        this._settings.disconnect(this._settingsId);
        this._teardown();
        this._activities.destroy();
        this._activities = null;
        this._settings = null;
    }

    // Also used after a failed start, so everything here copes with parts
    // that were never set up.

    // Each part is set up on its own: GNOME's internals change between
    // versions, and one part failing should not take the island down with it.
    _safely(what, fn) {
        try {
            fn();
        } catch (e) {
            console.error(`Dynamic Island: ${what} failed, carrying on without it`, e);
        }
    }

    _build() {
        this._signals = [];
        this._slots = [];
        this._timeouts = new Set();
        this._mode = null;
        this._hidden = false;
        this._ios = Boolean(currentPalette().liquid);
        this._topMargin = this._ios ? 0 : TOP_MARGIN;
        this._drop = this._ios ? IOS_DROP : null;
        this._flare = this._ios ? dropRoom(IOS_DROP) : 0;
        this._pill = this._ios ? IOS_PILL : PILL_HEIGHT;
        this._expandedWidth = this._settings.get_int('expanded-width');
        this._contentWidth = this._expandedWidth - 2 * BORDER;
        setBlurEnabled(this._settings.get_boolean('blur'));

        this._buildUi();
        this._setupClock();
        this._safely('battery', () => this._setupBattery());
        this._safely('volume', () => this._setupVolume());
        this._safely('media', () => this._setupMedia());
        this._glassMenus = new GlassMenus();
        this._safely('charge limit', () => (this._charge = new ChargeIndicator(this._settings)));
        this._safely('quick settings', () => this._adoptQuickSettings());
        this._safely('panel icons', () => this._adoptPanel());
        this._safely('calendar menu', () => this._takeOverDateMenu());
        this._safely('notifications', () => this._setupNotifications());
        if (this._settings.get_boolean('osd'))
            this._safely('system OSD', () => this._takeOverOsd());
        this._safely('auto-hide', () => this._setupAutoHide());
        this._safely('desktop icons', () => this._setupDesktopIcons());
        this._safely('palette shortcut', () => this._setupPaletteShortcut());
        if (this._settings.get_boolean('show-privacy-bubble'))
            this._safely('privacy bubble', () => {
                this._privacyWatcher = new PrivacyWatcher(() => this._syncPrivacy());
                // Its first state arrived while it was still being made.
                this._syncPrivacy();
            });
        this._syncModules();
        this._syncActivities();
    }

    _teardown() {
        this._morphHold?.();
        this._morphHold = null;
        this._mousePull?.grab?.dismiss();
        this._mousePull = null;
        this._pull = null;
        this._swipe3 = null;
        stopAllSprings();
        for (const id of this._timeouts)
            GLib.source_remove(id);
        this._timeouts.clear();
        this._unstickId = 0;
        // A new build has new views to warm (a warm-up cut off here never resumes: its timers
        // are gone).
        this._warmed = this._warmRunning = false;
        this._warmLeft = null;
        this._collapseTimeout = this._adoptIdle = this._panelIdle = this._positionTimeout = 0;
        this._notificationTimeout = this._revealTimeout = this._overlapIdle = 0;
        this._centerIdle = 0;
        this._safely('compositing', () => this._keepComposited(false));

        if (this._warmIdle)
            GLib.source_remove(this._warmIdle);
        this._warmIdle = 0;
        this._glowTimeline?.stop();
        this._glowTimeline = null;
        this._dropTimeline?.stop();
        this._dropTimeline = null;
        this._dropHover = 0;
        this._lowPulse = this._chargeTimeout = this._holdTimeout = this._peekTimeout = 0;
        for (const w of ['_clipWatch', '_shotWatch', '_podsWatch']) {
            this._safely(w, () => this[w]?.destroy());
            this[w] = null;
        }
        this._safely('screenshot preview', () => this._shot?.destroy());
        this._momentTimeout = this._shotTimeout = this._shelfPlace = this._shelfClose = 0;
        this._safely('shelf', () => this._fileShelf?.destroy());
        this._fileShelf = null;
        this._safely('phone', () => this._phone?.destroy());
        this._safely('status row', () => this._status?.destroy());
        this._phone = this._status = null;
        this._safely('releasing palette', () => this._releasePalette());
        this._safely('releasing privacy bubble', () => this._privacyWatcher?.destroy());
        this._privacyWatcher = null;
        this._safely('releasing desktop icons', () => this._releaseDesktopIcons());
        this._safely('releasing auto-hide', () => this._releaseAutoHide());
        this._safely('releasing calendar menu', () => this._releaseDateMenu());
        this._safely('releasing notifications', () => this._releaseNotifications());
        this._safely('releasing system OSD', () => this._releaseOsd());
        // The round buttons let go of GNOME's toggles before the toggles go back to GNOME.
        this._safely('round buttons', () => {
            this._connectRound?.destroy();
            this._tilesRound?.destroy();
            this._slidersRound?.destroy();
        });
        this._connectRound = this._tilesRound = this._slidersRound = null;
        this._safely('releasing quick settings', () => this._releaseQuickSettings());
        this._safely('releasing charge limit', () => this._charge?.destroy());
        this._charge = null;

        this._pointerWatch?.remove();
        this._pointerWatch = null;

        for (const [obj, id] of this._signals ?? [])
            obj.disconnect(id);
        this._signals = [];
        this._unbindSink();

        this._media?.destroy();
        this._media = null;
        this._apps?.destroy();
        this._apps = null;
        this._center?.destroy();
        this._center = null;
        this._palette?.destroy();
        this._palette = null;
        this._activitiesCard = null;

        this._glassMenus?.destroy();
        this._glassMenus = null;
        this._safely('releasing panel icons', () => this._releasePanel());

        if (this._strip) {
            Main.layoutManager.removeChrome(this._strip);
            this._strip.destroy();
        }
        snapshotExclude.clear();
        this._strip = this._island = this._left = this._right = this._privacy = null;
        this._scrolls = this._controlsBox = null;

        this._power = null;
        this._clock = null;
        this._interfaceSettings = null;
    }

    _connect(obj, signal, handler) {
        this._signals.push([obj, obj.connect(signal, handler)]);
    }

    _timeout(ms, callback) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            const result = callback();
            if (result !== GLib.SOURCE_CONTINUE)
                this._timeouts.delete(id);
            return result;
        });
        this._timeouts.add(id);
        return id;
    }

    _clearTimeout(id) {
        if (id && this._timeouts.delete(id))
            GLib.source_remove(id);
        return 0;
    }

    // ---------- Layout ----------

    _buildUi() {
        // Full-monitor, non-reactive layer: clicks fall through to the windows below
        // except on the island and its bubbles. It reserves no screen space.
        // Drops: their fillets overlap, so they flow into each other along the edge.
        this._layout = new TopCenterLayout(this._topMargin, BUBBLE_GAP);
        // ios: the bell / music / phone sit over the drop's wings, not beside it.
        if (this._ios)
            // the icons sit where Umut placed them, on the resting wing (not the stretched one)
            this._layout.wings = {room: this._flare, offset: 0.42 * dropRoom({k: IOS_DROP.k, along: IOS_DROP.along}) + IOS_WING_GAP};
        this._strip = new St.Widget({layout_manager: this._layout});
        this._stripGone = false;
        this._strip.connect('destroy', () => (this._stripGone = true));
        Main.layoutManager.addChrome(this._strip, {affectsStruts: false, trackFullscreen: false});
        // The whole strip is blanked out of the glass snapshots (glass.js), icons and all.
        snapshotExclude.add(this._strip);
        // Below the panel menus, so menus opened from the island are not covered by it.
        Main.layoutManager.uiGroup.set_child_above_sibling(this._strip, Main.layoutManager.panelBox);
        this._syncStripGeometry();
        this._connect(Main.layoutManager, 'monitors-changed', () => this._syncStripGeometry());

        this._island = new Glass({
            style_class: 'dynada-island',
            radius: this._ios ? Math.round(26 * IOS_SCALE) : EXPANDED_RADIUS,
            drop: this._drop,
            reactive: true,
            track_hover: true,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
        });
        this._compact = this._buildCompact();
        this._controls = this._buildControls();
        this._detail = this._buildDetail();
        this._mediaView = this._buildMediaView();
        this._notificationView = this._buildNotificationView();
        this._osdView = this._buildOsdView();
        this._center = new NotificationCenter({
            width: this._contentWidth,
            dir: this.dir,
            onActivated: () => this._close(),
        });
        this._palette = new Palette({
            settings: this._settings,
            activities: this._activities,
            width: this._contentWidth,
            onClose: () => this._close(),
        });
        this._phoneView = this._ios ? this._buildPhoneView() : null;
        this._chargeView = this._ios ? this._buildChargeView() : null;
        this._peekView = this._ios ? this._buildPeekView() : null;
        this._momentView = this._ios ? this._buildMomentView() : null;
        this._shelfView = this._ios ? this._buildShelfView() : null;
        this._extraViews = [this._phoneView, this._chargeView, this._peekView, this._momentView, this._shelfView].filter(Boolean);
        for (const view of [this._compact, this._controls, this._detail, this._mediaView, this._notificationView, this._osdView, this._center.actor, this._palette.actor, ...this._extraViews]) {
            this._island.add_child(view);
            // ios: the island's box is bigger than its shape while it morphs (and until the jelly
            // settles); the content stays at the top of the shape instead of the middle of the
            // box (the text came in late, then jumped, Umut 2026-12-02).
            if (this._ios)
                view.y_align = Clutter.ActorAlign.START;
        }
        // St gives the first and last visible child of a container :first-child / :last-child.
        // Views showing and hiding (and siblings of the island coming and going) flipped those
        // on the island and its views, and St then worked out the style of everything inside
        // again: 250 ms on the control center's next showing (2026-12-02). Empty, always
        // visible actors at both ends keep them from ever changing.
        this._island.add_child(styleAnchor());

        this._left = this._buildCenterBubble();
        this._right = this._buildMediaBubble();

        this._privacy = this._buildPrivacyBubble();

        this._left.visible = this._settings.get_boolean('show-notification-bubble');
        this._right.visible = this._settings.get_boolean('show-media-bubble');
        this._strip.add_child(this._left);
        this._strip.add_child(this._island);
        this._strip.add_child(this._right);
        this._strip.add_child(this._privacy);
        this._layout.left = this._left;
        this._layout.center = this._island;
        this._layout.right = this._right;
        this._layout.extraRight = [this._privacy];
        if (this._ios) {
            this._phoneWing = this._buildPhoneWing();
            this._strip.add_child(this._phoneWing);
            this._layout.extraRight = [this._phoneWing, this._privacy];
        }
        if (this._ios) {
            this._shelfWing = this._buildShelfWing();
            this._strip.add_child(this._shelfWing);
            this._layout.extraLeft = [this._shelfWing];
            // The wing icons sit on the drop's glass wings: draw them above the island.
            for (const wing of [this._left, this._right, this._shelfWing, this._phoneWing])
                this._strip.set_child_above_sibling(wing, null);
        }
        this._strip.insert_child_at_index(styleAnchor(), 0);
        this._strip.add_child(styleAnchor());

        this._connect(this._compact, 'clicked', () => {
            // A long press already opened its card; the release is not a click.
            if (this._longPressed) {
                this._longPressed = false;
                return;
            }
            this._open('controls');
        });
        if (this._ios) {
            this._setupIosGestures();
            this._setupMoments();
            this._setupShelf();
            this._warmViews();
        }
        this._connect(this._controlsHeader, 'clicked', () => this._close());
        this._connect(this._notificationView, 'clicked', () => this._activateNotification());
        this._connect(this._compact, 'notify::pressed', () => this._syncLift());
        // Smoke: the resting pill swells a little under the pointer, as if it were picked up.
        this._connect(this._island, 'notify::hover', () => this._syncLift());
        for (const actor of [this._island, this._left, this._right, this._privacy]) {
            this._connect(actor, 'notify::hover', () => {
                if (this._mode && !this._anyHover())
                    this._scheduleCollapse();
            });
        }
        // The blur behind the glass follows layout; moving the whole layer needs a nudge.
        this._connect(this._strip, 'notify::translation-y', () => {
            for (const glass of [this._island, this._left, this._right, this._privacy])
                glass.syncBackdrop();
        });
    }

    // The pill's scale: pressed in, lifted under the pointer (smoke), or at rest; open is always 1.
    _syncLift() {
        const lifted = !this._mode && this._island.hover && smokeOn() && !this._ios;
        // Liquid glass lights up from inside while pressed (Apple: touch "illuminates" it).
        this._island._lensSet({rim: this._compact.pressed ? 1.4 : 0.7});
        const scale = this._compact.pressed ? 0.95 : lifted ? 1.045 : 1;
        if (this._island.scale_x === scale)
            return;
        this._island.ease({
            scale_x: scale,
            scale_y: scale,
            duration: lifted ? 320 : 160,
            mode: lifted ? Clutter.AnimationMode.EASE_OUT_BACK : Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    // The monitor chosen in the settings, or the primary one.
    _monitorIndex() {
        const index = this._settings.get_int('monitor');
        return Main.layoutManager.monitors[index] ? index : Main.layoutManager.primaryIndex;
    }

    _monitor() {
        return Main.layoutManager.monitors[this._monitorIndex()] ?? Main.layoutManager.primaryMonitor;
    }

    _syncStripGeometry() {
        const monitor = this._monitor();
        if (!monitor)
            return;
        this._strip.set_position(monitor.x, monitor.y);
        this._strip.set_size(monitor.width, monitor.height);
    }

    _buildCompact() {
        const box = new St.BoxLayout({style_class: 'dynada-compact-row', y_align: Clutter.ActorAlign.CENTER});
        const button = new St.Button({
            style_class: 'dynada-compact',
            can_focus: true,
            accessible_name: _('Open Dynamic Island'),
            height: this._pill - 2 * BORDER,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.START,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
            child: box,
        });
        this._compactTime = new St.Label({style_class: 'dynada-compact-time', y_align: Clutter.ActorAlign.CENTER});
        this._compactDate = new St.Label({style_class: 'dynada-compact-date', y_align: Clutter.ActorAlign.CENTER});

        this._compactBattery = new St.BoxLayout({style_class: 'dynada-battery', y_align: Clutter.ActorAlign.CENTER});
        this._compactBatteryIcon = new St.Icon({style_class: 'dynada-battery-icon'});
        this._compactBatteryLabel = new St.Label({y_align: Clutter.ActorAlign.CENTER});
        this._compactBattery.add_child(this._compactBatteryIcon);
        this._compactBattery.add_child(this._compactBatteryLabel);

        this._compactActivity = new St.BoxLayout({
            style_class: 'dynada-compact-activity',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._compactActivityIcon = new St.Icon({style_class: 'dynada-compact-activity-icon'});
        this._compactActivityLabel = new St.Label({y_align: Clutter.ActorAlign.CENTER});
        this._compactActivity.add_child(this._compactActivityIcon);
        this._compactActivity.add_child(this._compactActivityLabel);

        box.add_child(this._compactActivity);
        box.add_child(this._compactTime);
        box.add_child(this._compactDate);
        // ios: time, date (or a live activity), the state icons, privacy dots, battery
        // (a sketch, 2026-11-27).
        if (this._ios) {
            this._phone = new PhoneLink(() => this._syncPhone());
            this._status = new StatusRow(() => this._controls, this._phone);
            box.remove_child(this._compactActivity);
            box.insert_child_above(this._compactActivity, this._compactTime);
            box.add_child(this._status.actor);
            box.add_child(this._status.dots);
        }
        box.add_child(this._compactBattery);
        return button;
    }

    _expandedView() {
        return new St.BoxLayout({
            style_class: 'dynada-expanded',
            orientation: Clutter.Orientation.VERTICAL,
            width: this._contentWidth,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.START,
            pivot_point: new Graphene.Point({x: 0.5, y: 0}),
            opacity: 0,
            visible: false,
        });
    }

    // The scrolling body of an expanded view. A 1080-row monitor holds less than the laptop's
    // 1200 logical rows, and the control center ran off its bottom edge (2026-11-03): the body
    // scrolls instead, capped to the island's monitor in _fitToMonitor at every open.
    _scrollBox(view) {
        const box = new St.BoxLayout({
            style_class: 'dynada-expanded-box',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        const scroll = new St.ScrollView({
            style_class: 'dynada-expanded-scroll vfade',
            hscrollbar_policy: St.PolicyType.NEVER,
            // Wheel and touchpad only; a bar would sit on the tiles.
            vscrollbar_policy: St.PolicyType.EXTERNAL,
            x_expand: true,
            child: box,
        });
        view.add_child(scroll);
        (this._scrolls ??= []).push(scroll);
        return box;
    }

    _fitToMonitor() {
        const monitor = this._monitor();
        if (!monitor || !this._scrolls)
            return;
        const room = monitor.height - this._topMargin - 2 * BORDER - EXPANDED_PADDING - BOTTOM_GAP;
        for (const scroll of this._scrolls)
            scroll.style = `max-height: ${Math.max(200, room)}px;`;
    }

    _buildControls() {
        const view = this._expandedView();
        const box = this._controlsBox = this._scrollBox(view);

        // Header: big time and date on the left, battery on the right. Clicking it collapses.
        const header = new St.BoxLayout({x_expand: true});
        this._controlsHeader = new St.Button({
            style_class: 'dynada-header',
            can_focus: true,
            accessible_name: _('Close Dynamic Island'),
            x_expand: true,
            child: header,
        });
        const left = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        this._bigTime = new St.Label({style_class: 'dynada-big-time'});
        this._longDate = new St.Label({style_class: 'dynada-long-date'});
        left.add_child(this._bigTime);
        left.add_child(this._longDate);

        this._batteryColumn = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._bigBattery = new St.Label({style_class: 'dynada-big-battery', x_align: Clutter.ActorAlign.END});
        this._batteryState = new St.Label({style_class: 'dynada-battery-state', x_align: Clutter.ActorAlign.END});
        this._batteryColumn.add_child(this._bigBattery);
        this._batteryColumn.add_child(this._batteryState);

        header.add_child(left);
        header.add_child(this._batteryColumn);
        box.add_child(this._controlsHeader);

        this._activitiesCard = new ActivitiesCard(this._activities);
        box.add_child(this._activitiesCard.actor);

        // Volume
        this._volumeRow = new St.BoxLayout({style_class: 'dynada-volume dynada-chip', x_expand: true});
        this._muteButton = new St.Button({
            style_class: 'dynada-round-button',
            can_focus: true,
            accessible_name: _('Mute or unmute'),
            child: new St.Icon({style_class: 'dynada-volume-icon', icon_name: 'audio-volume-high-symbolic'}),
        });
        this._slider = new Slider(0);
        this._slider.x_expand = true;
        this._slider.y_align = Clutter.ActorAlign.CENTER;
        this._slider.accessible_name = _('Volume');
        this._volumeLabel = new St.Label({style_class: 'dynada-volume-label', y_align: Clutter.ActorAlign.CENTER});
        this._volumeRow.add_child(this._muteButton);
        this._volumeRow.add_child(this._slider);
        this._volumeRow.add_child(this._volumeLabel);
        box.add_child(this._volumeRow);

        // Control center: GNOME's quick settings, sorted into modules (see
        // _adoptQuickSettings). Connectivity and what is playing share the top row.
        this._ccTop = new St.BoxLayout({style_class: 'dynada-cc-top', x_expand: true});
        this._ccTop.layout_manager.homogeneous = true;
        this._ccConnect = new St.BoxLayout({
            style_class: 'dynada-card dynada-cc-connect',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            visible: false,
        });
        this._ccTop.add_child(this._ccConnect);
        if (this._ios) {
            // iOS layout (roundcc.js): GNOME's toggles wait in hidden holders, round buttons mirror
            // them; what is playing takes the open apps card's place.
            this._ccConnectHolder = new St.BoxLayout({visible: false});
            this._ccTilesHolder = new St.BoxLayout({visible: false});
            box.add_child(this._ccConnectHolder);
            box.add_child(this._ccTilesHolder);
            const connectGrid = new St.Widget({
                style_class: 'dynada-rt-grid',
                x_expand: true,
                layout_manager: new TileGridLayout(2, ROUND_HEIGHT, 4, 1, {fill: false, center: false}),
            });
            this._ccConnect.add_style_class_name('dynada-cc-round');
            this._ccConnect.add_child(connectGrid);
            this._connectRound = new RoundGrid(this._ccConnectHolder, connectGrid);
            const withPlayer = fn => () => {
                const entry = this._media?.current();
                if (entry)
                    fn(entry);
            };
            this._mediaCard = new MediaCard({
                onPlayPause: withPlayer(e => this._media.playPause(e)),
                onNext: withPlayer(e => this._media.next(e)),
                onPrevious: withPlayer(e => this._media.previous(e)),
                onRaise: withPlayer(e => {
                    this._media.raise(e);
                    this._close();
                }),
            });
            this._ccTop.add_child(this._mediaCard.actor);
        } else {
            this._apps = new AppsCard({onActivated: () => this._close()});
            this._ccTop.add_child(this._apps.actor);
        }
        box.add_child(this._ccTop);

        this._ccSliders = new St.BoxLayout({
            style_class: 'dynada-cc-sliders',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            visible: false,
        });
        box.add_child(this._ccSliders);
        if (this._ios) {
            this._ccSlidersHolder = new St.BoxLayout({visible: false});
            box.add_child(this._ccSlidersHolder);
            this._slidersRound = new RoundGrid(this._ccSlidersHolder, this._ccSliders, {sliders: true});
        }

        // The edit mode's one-line guide, over the controls it is about.
        this._ccEditHint = new St.Label({
            style_class: 'dynada-cc-edit-hint',
            text: _('Tap to resize · drag to move · drop onto another to group'),
            x_expand: true,
            visible: false,
        });
        box.add_child(this._ccEditHint);

        this._ccTiles = new St.Widget({
            style_class: this._ios ? 'dynada-cc-tiles dynada-rt-grid' : 'dynada-cc-tiles',
            x_expand: true,
            layout_manager: new TileGridLayout(2, TILE_HEIGHT, 10),
            visible: false,
        });
        box.add_child(this._ccTiles);
        if (this._ios) {
            // ccgrid.js: sizes, folders and the edit mode, kept in cc-layout.
            this._tilesRound = new ControlCenterGrid({
                holder: this._ccTilesHolder,
                grid: this._ccTiles,
                settings: this._settings,
                rowHeight: ROUND_HEIGHT,
                gap: 8,
                onOpenFolder: page => this._openFolder(page),
                onEditing: on => this._syncEditing(on),
            });
        }

        // Panel indicators, including other extensions', are moved here.
        this._tray = new St.Widget({
            style_class: 'dynada-tray',
            x_expand: true,
            layout_manager: this._ios
                ? new TileGridLayout(8, 46, 8, 4, {fill: false})
                : new TileGridLayout(6, 44, 8, 3),
            visible: false,
        });
        box.add_child(this._tray);

        // GNOME's background apps list is left out; it only holds its place so it
        // goes back to GNOME on disable.
        this._ccExtra = new St.BoxLayout({
            style_class: 'dynada-cc-extra',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            visible: false,
        });
        box.add_child(this._ccExtra);

        this._ccSystem = new St.BoxLayout({style_class: 'dynada-cc-system', x_expand: true, visible: false});
        box.add_child(this._ccSystem);
        if (this._tilesRound) {
            // Edit (pencil) / Done (check): the grid's edit mode, beside GNOME's system buttons.
            this._ccEditButton = new St.Button({
                style_class: 'icon-button dynada-cc-edit',
                can_focus: true,
                accessible_name: _('Edit controls'),
                child: new St.Icon({icon_name: 'document-edit-symbolic'}),
            });
            this._connect(this._ccEditButton, 'clicked', () => this._tilesRound?.setEditing(!this._tilesRound.editing));
            this._ccSystem.add_child(this._ccEditButton);
            // Closing the control center ends the edit mode.
            this._connect(view, 'hide', () => this._tilesRound?.setEditing(false));
        }

        return view;
    }

    // A toggle's menu (Wi-Fi networks, power options) gets a page of its own,
    // with a way back to the control center.
    _buildDetail() {
        const view = this._expandedView();
        view.add_style_class_name('dynada-detail');
        const box = this._scrollBox(view);
        const content = new St.BoxLayout({style_class: 'dynada-back-content'});
        content.add_child(new St.Icon({icon_name: 'go-previous-symbolic', style_class: 'dynada-back-icon'}));
        content.add_child(new St.Label({text: _('Back'), y_align: Clutter.ActorAlign.CENTER}));
        this._backButton = new St.Button({
            style_class: 'dynada-back',
            can_focus: true,
            x_align: Clutter.ActorAlign.START,
            child: content,
        });
        box.add_child(this._backButton);
        this._detailBox = new St.BoxLayout({
            style_class: 'dynada-detail-box',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        box.add_child(this._detailBox);

        this._connect(this._backButton, 'clicked', () => {
            if (this._folderPage)
                this._closeFolder(true);
            else
                this._qsAdopter?.closeMenu();
        });
        // A menu left open would pop up again next time.
        this._connect(view, 'hide', () => {
            this._qsAdopter?.closeMenu(PopupAnimation.NONE);
            this._closeFolder(false);
        });
        return view;
    }

    _syncEditing(on) {
        this._ccEditHint.visible = on;
        this._ccEditButton.child.icon_name = on ? 'object-select-symbolic' : 'document-edit-symbolic';
        this._ccEditButton.accessible_name = on ? _('Done') : _('Edit controls');
        if (on)
            this._ccEditButton.add_style_pseudo_class('checked');
        else
            this._ccEditButton.remove_style_pseudo_class('checked');
    }

    // A control center folder (ccgrid.js) opens on the detail page, like a toggle's menu.
    _openFolder(page) {
        this._closeFolder(false);
        this._qsAdopter?.closeMenu(PopupAnimation.NONE);
        this._folderPage = page;
        this._detailBox.add_child(page);
        this._open('detail');
    }

    _closeFolder(back) {
        const page = this._folderPage;
        if (!page)
            return;
        this._folderPage = null;
        if (page.get_parent() === this._detailBox)
            this._detailBox.remove_child(page);
        if (back && this._mode === 'detail')
            this._open('controls');
    }

    _buildMediaView() {
        const view = this._expandedView();

        const top = new St.BoxLayout({style_class: 'dynada-media-top', x_expand: true});
        this._artButton = new St.Button({
            style_class: 'dynada-art-button',
            can_focus: true,
            width: ART_SIZE,
            height: ART_SIZE,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const artMask = new RoundedMask();
        artMask.setGeometry(ART_SIZE, ART_SIZE, 14);
        this._artButton.add_effect(artMask);
        this._art = new St.Icon({style_class: 'dynada-art', icon_size: ART_SIZE});
        this._artButton.set_child(this._art);

        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._mediaTitle = new St.Label({style_class: 'dynada-media-title'});
        this._mediaArtist = new St.Label({style_class: 'dynada-media-artist'});
        this._mediaApp = new St.Label({style_class: 'dynada-media-app'});
        text.add_child(this._mediaTitle);
        text.add_child(this._mediaArtist);
        text.add_child(this._mediaApp);

        top.add_child(this._artButton);
        top.add_child(text);
        view.add_child(top);

        this._progressRow = new St.BoxLayout({style_class: 'dynada-progress-row', x_expand: true});
        this._elapsed = new St.Label({style_class: 'dynada-time-label', y_align: Clutter.ActorAlign.CENTER});
        this._progress = new BarLevel({style_class: 'dynada-progress', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this._remaining = new St.Label({style_class: 'dynada-time-label', y_align: Clutter.ActorAlign.CENTER});
        this._progressRow.add_child(this._elapsed);
        this._progressRow.add_child(this._progress);
        this._progressRow.add_child(this._remaining);
        view.add_child(this._progressRow);

        this._transport = new St.BoxLayout({style_class: 'dynada-transport', x_align: Clutter.ActorAlign.CENTER});
        const button = (icon, name, big = false) => new St.Button({
            style_class: big ? 'dynada-round-button dynada-play' : 'dynada-round-button',
            can_focus: true,
            accessible_name: name,
            child: new St.Icon({icon_name: icon, style_class: big ? 'dynada-play-icon' : 'dynada-transport-icon'}),
        });
        this._prevButton = button('media-skip-backward-symbolic', _('Previous'));
        this._playButton = button('media-playback-start-symbolic', _('Play or pause'), true);
        this._nextButton = button('media-skip-forward-symbolic', _('Next'));
        this._transport.add_child(this._prevButton);
        this._transport.add_child(this._playButton);
        this._transport.add_child(this._nextButton);
        view.add_child(this._transport);

        // The system volume, right under what is playing (the same sink as the control center's).
        this._mediaVolumeRow = new St.BoxLayout({style_class: 'dynada-volume dynada-media-volume', x_expand: true});
        this._mediaMuteButton = new St.Button({
            style_class: 'dynada-round-button',
            can_focus: true,
            accessible_name: _('Mute or unmute'),
            child: new St.Icon({style_class: 'dynada-volume-icon', icon_name: 'audio-volume-high-symbolic'}),
        });
        this._mediaSlider = new Slider(0);
        this._mediaSlider.x_expand = true;
        this._mediaSlider.y_align = Clutter.ActorAlign.CENTER;
        this._mediaSlider.accessible_name = _('Volume');
        this._mediaVolumeLabel = new St.Label({style_class: 'dynada-volume-label', y_align: Clutter.ActorAlign.CENTER});
        this._mediaVolumeRow.add_child(this._mediaMuteButton);
        this._mediaVolumeRow.add_child(this._mediaSlider);
        this._mediaVolumeRow.add_child(this._mediaVolumeLabel);
        view.add_child(this._mediaVolumeRow);

        return view;
    }

    _buildNotificationView() {
        const row = new St.BoxLayout({style_class: 'dynada-notification-row', x_expand: true});
        const button = new St.Button({
            style_class: 'dynada-notification',
            can_focus: true,
            accessible_name: _('Open notification'),
            width: this._contentWidth,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.START,
            pivot_point: new Graphene.Point({x: 0.5, y: 0}),
            opacity: 0,
            visible: false,
            child: row,
        });

        const iconBin = new St.Bin({
            style_class: 'dynada-notification-icon-bin',
            width: NOTIFICATION_ICON,
            height: NOTIFICATION_ICON,
            y_align: Clutter.ActorAlign.START,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
        });
        this._notificationIconBin = iconBin;
        const iconMask = new RoundedMask();
        iconMask.setGeometry(NOTIFICATION_ICON, NOTIFICATION_ICON, 11);
        iconBin.add_effect(iconMask);
        this._notificationIcon = new St.Icon({icon_size: NOTIFICATION_ICON});
        iconBin.set_child(this._notificationIcon);

        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._notificationApp = new St.Label({style_class: 'dynada-notification-app'});
        this._notificationTitle = new St.Label({style_class: 'dynada-notification-title'});
        this._notificationBody = new St.Label({style_class: 'dynada-notification-body'});
        this._notificationBody.clutter_text.line_wrap = true;
        text.add_child(this._notificationApp);
        text.add_child(this._notificationTitle);
        text.add_child(this._notificationBody);
        this._notificationText = text;

        row.add_child(iconBin);
        row.add_child(text);
        return button;
    }

    _bubble() {
        // ios: no glass of its own, a plain icon over the island's wing (Umut's sketch, 2026-11-27).
        if (this._ios) {
            const wing = new St.Widget({
                style_class: 'dynada-bubble dynada-wing',
                layout_manager: new Clutter.BinLayout(),
                reactive: true,
                track_hover: true,
                width: IOS_WING_SIZE,
                height: this._pill,
            });
            wing.syncBackdrop = () => {};
            // a little lower than the pill's middle, where Umut set it (8 px, 1.15x)
            wing.translation_y = Math.round(8 * IOS_SCALE);
            return wing;
        }
        return new Glass({
            style_class: 'dynada-bubble',
            radius: PILL_HEIGHT / 2,
            reactive: true,
            track_hover: true,
            width: PILL_HEIGHT,
            height: PILL_HEIGHT,
        });
    }

    // Left bubble: a bell that opens the notification center, with a dot for
    // notifications not seen yet.
    _buildCenterBubble() {
        const bubble = this._bubble();
        // Placed by hand: BinLayout centres its children whatever their alignment.
        const size = this._pill - 2 * BORDER;
        const content = new St.Widget({width: size, height: size});
        const glyph = this._ios ? IOS_GLYPH : 16;
        const width = this._ios ? IOS_WING_SIZE : size;
        this._bellIcon = new St.Icon({gicon: bellIcon(this.dir), icon_size: glyph});
        this._bellIcon.set_position((width - glyph) / 2, (size - glyph) / 2);
        // ios: a red count of the unread ones, like an app badge.
        this._badge = this._ios
            ? new St.Label({style_class: 'dynada-badge dynada-badge-count', visible: false})
            : new St.Widget({style_class: 'dynada-badge', visible: false});
        this._badge.set_position(this._ios ? width / 2 + 3 : size - 7 - 10, this._ios ? 7 : 9);
        content.add_child(this._bellIcon);
        content.add_child(this._badge);
        const button = new St.Button({
            style_class: 'dynada-bubble-button',
            can_focus: true,
            accessible_name: _('Notifications'),
            x_expand: true,
            y_expand: true,
            child: content,
        });
        bubble.add_child(button);
        this._connect(button, 'clicked', () => this._toggleCenter());
        this._center.onDndChanged = () => this._syncBell();
        return bubble;
    }

    _toggleCenter() {
        if (this._mode === 'center')
            this._close();
        else
            this._open('center');
    }

    _syncBell() {
        if (!this._bellIcon)
            return;
        const dnd = this._center.dndActive;
        this._bellIcon.gicon = bellIcon(this.dir, dnd);
        const unread = dnd ? 0 : NotificationCenter.notifications().filter(n => !n.acknowledged).length;
        const unseen = unread > 0;
        const appeared = unseen && !this._badge.visible;
        this._badge.visible = unseen;
        if (this._ios)
            this._badge.text = unread > 99 ? '99+' : `${unread}`;
        if (appeared)
            this._ringBell();
    }

    _buildMediaBubble() {
        const bubble = this._bubble();
        this._bubbleIcon = new St.Icon({icon_name: 'audio-x-generic-symbolic', icon_size: this._ios ? IOS_GLYPH : 16});
        let child = this._bubbleIcon;
        // ios: a plain note, and while something plays a small wave of bars in its place.
        if (this._ios) {
            child = new St.Widget({layout_manager: new Clutter.BinLayout()});
            child.add_child(this._bubbleIcon);
            this._musicWave = new Waveform({height: Math.round(18 * IOS_SCALE), barWidth: 3, styleClass: 'dynada-music-wave'});
            this._musicWave.actor.x_align = Clutter.ActorAlign.CENTER;
            child.add_child(this._musicWave.actor);
        }
        this._bubbleButton = new St.Button({
            style_class: 'dynada-bubble-button',
            can_focus: true,
            accessible_name: _('Now playing'),
            x_expand: true,
            y_expand: true,
            child,
        });
        bubble.add_child(this._bubbleButton);
        this._connect(this._bubbleButton, 'clicked', () => {
            if (this._mode === 'media')
                this._close();
            else
                this._open('media');
        });
        return bubble;
    }

    // Right of the media bubble: a microphone that shows while something records
    // (orange, green while you talk, dim for an always-listening wake word) and a
    // camera that shows while one is on. Like the dots on an iPhone.
    _buildPrivacyBubble() {
        const bubble = new Glass({
            style_class: 'dynada-bubble dynada-privacy',
            radius: this._pill / 2,
            reactive: true,
            track_hover: true,
            height: this._pill,
            visible: false,
        });
        // Padding on the box, not on the glass: the glass lays its children out
        // inside its padding, which would leave the blur short of the edges.
        const box = new St.BoxLayout({
            style_class: 'dynada-privacy-box',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._micIcon = new St.Icon({
            icon_name: 'audio-input-microphone-symbolic',
            style_class: 'dynada-privacy-icon',
            visible: false,
        });
        // Shipped like the bell: some icon themes have no webcam icon.
        this._cameraIcon = new St.Icon({
            gicon: new Gio.FileIcon({file: this.dir.get_child('icons').get_child('dynada-camera-symbolic.svg')}),
            style_class: 'dynada-privacy-icon dynada-camera-on',
            visible: false,
        });
        box.add_child(this._micIcon);
        box.add_child(this._cameraIcon);
        bubble.add_child(box);
        return bubble;
    }

    // The phone (GSConnect): its battery in the state row and a button next to the music while
    // one is connected; the button opens everything the phone can do, in the island.
    _syncPhone() {
        if (this._stripGone)
            return;
        this._status?.syncPhone();
        const p = this._phone;
        if (this._phoneWing)
            this._phoneWing.visible = Boolean(p?.connected);
        if (this._phoneTitle) {
            this._phoneTitle.text = p?.name || _('Phone');
            const battery = p?.battery ? `${p.battery.level}%${p.battery.charging ? ` · ${_('charging')}` : ''}` : '';
            this._phoneState.text = [_('Connected'), battery].filter(Boolean).join(' · ');
            for (const tile of this._phoneTiles ?? [])
                tile.reactive = tile.can();
        }
        if (!p?.connected && this._mode === 'phone')
            this._close();
    }

    // ---------- Light on the rim (ios) ----------

    // The island's glass rim lights up in a colour and fades: rise ms up, then fade ms down.
    _glow(rgb, {rise = 250, fade = 1100} = {}) {
        const lens = this._island?.backdrop?.lens;
        if (!lens || !St.Settings.get().enable_animations)
            return;
        this._glowTimeline?.stop();
        lens.set({glow_r: rgb[0], glow_g: rgb[1], glow_b: rgb[2]});
        const timeline = new Clutter.Timeline({actor: this._island, duration: rise + fade});
        timeline.connect('new-frame', () => {
            const t = timeline.get_elapsed_time();
            lens.set({glow: t < rise ? t / rise : Math.max(0, 1 - (t - rise) / fade)});
        });
        timeline.connect('stopped', () => lens.set({glow: 0}));
        this._glowTimeline = timeline;
        timeline.start();
    }

    // Plugged in: the island widens for a moment, a battery fills up in green and the rim glows
    // green, then it draws back in (iOS's charging moment, Umut's web sketch).
    _buildChargeView() {
        const view = this._expandedView();
        view.add_style_class_name('dynada-charge');
        const row = new St.BoxLayout({style_class: 'dynada-charge-row', x_expand: true});
        const battery = new St.Widget({style_class: 'dynada-charge-battery', layout_manager: new Clutter.BinLayout(),
            y_align: Clutter.ActorAlign.CENTER});
        this._chargeFill = new St.Widget({style_class: 'dynada-charge-fill', x_align: Clutter.ActorAlign.START,
            y_expand: true, width: 0});
        battery.add_child(this._chargeFill);
        this._chargeBolt = new St.Icon({icon_name: 'battery-level-100-charging-symbolic', style_class: 'dynada-charge-bolt',
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
        battery.add_child(this._chargeBolt);
        row.add_child(battery);
        row.add_child(new St.Widget({x_expand: true}));
        row.add_child(new St.Label({text: _('Charging'), style_class: 'dynada-charge-label', y_align: Clutter.ActorAlign.CENTER}));
        this._chargePct = new St.Label({style_class: 'dynada-charge-pct', y_align: Clutter.ActorAlign.CENTER});
        row.add_child(this._chargePct);
        view.add_child(row);
        return view;
    }

    _showCharging(pct) {
        if (!this._chargeView || (this._mode && this._mode !== 'charge') || this._hidden)
            return;
        this._chargePct.text = `${pct}%`;
        this._chargeFill.width = 0;
        this._open('charge');
        this._glow([0.19, 0.82, 0.35], {rise: 300, fade: 1900});
        const full = Math.round(52 * IOS_SCALE * pct / 100);
        this._chargeFill.ease({width: full, delay: 150, duration: 1200, mode: Clutter.AnimationMode.EASE_OUT_EXPO});
        this._chargeTimeout = this._clearTimeout(this._chargeTimeout);
        this._chargeTimeout = this._timeout(2400, () => {
            this._chargeTimeout = 0;
            if (this._mode === 'charge')
                this._close();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Under 20 % and not charging: a red pulse on the rim every 4 s until it is plugged in.
    _syncLowPulse(low) {
        if (!this._ios)
            return;
        if (low && !this._lowPulse) {
            this._glow([1, 0.27, 0.23], {rise: 250, fade: 900});
            this._lowPulse = this._timeout(4000, () => {
                this._glow([1, 0.27, 0.23], {rise: 250, fade: 900});
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!low && this._lowPulse) {
            this._lowPulse = this._clearTimeout(this._lowPulse);
        }
    }

    // The first time a view is shown, St works out the style and text layout of everything in it:
    // 150-300 ms for the control center, a frozen frame right as the island starts to open. Do it
    // once, a little after login, one view per idle while nothing else is going on.
    _warmViews() {
        const views = [this._controls, this._center?.actor, this._mediaView, this._notificationView,
            this._osdView, this._detail, ...this._extraViews];
        const next = () => {
            this._warmIdle = 0;
            const view = views.shift();
            if (this._stripGone)
                return GLib.SOURCE_REMOVE;
            if (!view) {
                this._paintWarm();
                return GLib.SOURCE_REMOVE;
            }
            if (!this._mode && !view.visible) {
                view.opacity = 0;
                view.show();
                view.get_preferred_height(this._contentWidth);
                view.hide();
            }
            this._warmIdle = GLib.idle_add(GLib.PRIORITY_LOW, next);
            return GLib.SOURCE_REMOVE;
        };
        // After the login rush (themes, quick settings, other extensions settling).
        this._timeout(8000, () => {
            this._warmIdle = GLib.idle_add(GLib.PRIORITY_LOW, next);
            return GLib.SOURCE_REMOVE;
        });
    }

    // Measuring a view is not enough: the first real opening still stalled 150-280 ms (its
    // text drawn for the first time, the big glass surfaces made for the first time). So, after
    // login, the island opens and closes each big view once while it is all but transparent
    // (opacity 1/255 still paints). Skipped, or stopped, if anything else is going on.
    async _paintWarm() {
        if (this._warmed || this._warmRunning)
            return;
        this._warmRunning = true;
        const strip = this._strip;
        const wait = ms => new Promise(r => this._timeout(ms, () => {
            r();
            return GLib.SOURCE_REMOVE;
        }));
        const busy = () => this._stripGone || this._strip !== strip || Main.overview.visible ||
            this._island.hover || this._left?.hover || this._right?.hover || this._pull;
        // Anything going on (a notification at login, the pointer on the island) puts it off
        // a little, instead of skipping it: unwarmed, the first opening froze ~200 ms (2026-12-08).
        const later = () => {
            if (this._stripGone || this._strip !== strip)
                return;
            this._timeout(10000, () => {
                this._paintWarm();
                return GLib.SOURCE_REMOVE;
            });
        };
        const modes = this._warmLeft ??= ['controls', 'center', 'media'];
        try {
            while (modes.length) {
                const mode = modes[0];
                if (busy() || this._mode) {
                    later();
                    return;
                }
                this._warming = true;
                strip.opacity = 1;
                this._open(mode);
                await wait(650);
                if (this._mode !== mode) {
                    later();
                    return;
                }
                this._close();
                await wait(900);
                modes.shift();
                if (busy()) {
                    later();
                    return;
                }
                strip.opacity = 255;
                this._warming = false;
                // Let the session breathe between them.
                await wait(400);
            }
            this._warmed = true;
        } finally {
            this._warmRunning = false;
            this._warming = false;
            if (this._strip === strip && !this._stripGone)
                strip.opacity = 255;
        }
    }

    // Opens and closes the island through each mode and measures the frames (after-paint
    // intervals): {mode: {frames, median, p90, max, over}} in ms; over = frames longer than two
    // refreshes of the monitor. `dynada bench`.
    _bench({modes = ['center', 'controls', 'media'], hold = 900} = {}) {
        return new Promise(resolve => {
            const wait = ms => new Promise(r => this._timeout(ms, () => {
                r();
                return GLib.SOURCE_REMOVE;
            }));
            let stamps = [];
            const id = global.stage.connect('after-paint', () => stamps.push(GLib.get_monotonic_time()));
            const stat = () => {
                const d = stamps.slice(1).map((v, i) => (v - stamps[i]) / 1000).sort((a, b) => a - b);
                const refresh = 1000 / (global.display.get_monitor_refresh_rate?.(this._monitorIndex()) || 60);
                return d.length ? {frames: d.length, median: +d[d.length >> 1].toFixed(1),
                    p90: +d[Math.floor(d.length * 0.9)].toFixed(1), max: +d[d.length - 1].toFixed(1),
                    over: d.filter(x => x > 2 * refresh).length} : {};
            };
            const out = {};
            (async () => {
                for (const mode of modes) {
                    this._close();
                    await wait(700);
                    stamps = [];
                    const t = GLib.get_monotonic_time();
                    this._open(mode);
                    const call = (GLib.get_monotonic_time() - t) / 1000;
                    await wait(hold);
                    out[`open ${mode}`] = {...stat(), call: +call.toFixed(1)};
                    stamps = [];
                    this._close();
                    await wait(hold);
                    out[`close ${mode}`] = stat();
                }
                global.stage.disconnect(id);
                resolve(out);
            })();
        });
    }

    // ---------- Gestures on the closed island (ios) ----------

    _setupIosGestures() {
        // Press and hold 0.4 s: the music card if something plays, else the control center's
        // live activities.
        this._connect(this._compact, 'notify::pressed', () => {
            this._holdTimeout = this._clearTimeout(this._holdTimeout);
            if (!this._compact.pressed || this._mode)
                return;
            this._holdTimeout = this._timeout(400, () => {
                this._holdTimeout = 0;
                if (!this._compact.pressed)
                    return GLib.SOURCE_REMOVE;
                this._longPressed = true;
                const playing = this._media?.current() && this._media.info(this._media.current())?.playing;
                this._open(playing ? 'media' : 'controls');
                return GLib.SOURCE_REMOVE;
            });
        });
        // The wheel over the island: volume (shown in the island, as the keys do); sideways: the
        // next or previous song.
        this._connect(this._island, 'scroll-event', (_a, event) => {
            if (this._mode && this._mode !== 'osd' && this._mode !== 'peek')
                return Clutter.EVENT_PROPAGATE;
            const dir = event.get_scroll_direction();
            let dy = 0, dx = 0;
            if (dir === Clutter.ScrollDirection.SMOOTH)
                [dx, dy] = event.get_scroll_delta();
            else if (dir === Clutter.ScrollDirection.UP)
                dy = -1;
            else if (dir === Clutter.ScrollDirection.DOWN)
                dy = 1;
            else if (dir === Clutter.ScrollDirection.LEFT)
                dx = -1;
            else if (dir === Clutter.ScrollDirection.RIGHT)
                dx = 1;
            if (Math.abs(dx) > Math.abs(dy)) {
                this._swipe = (this._swipe ?? 0) + dx;
                if (Math.abs(this._swipe) > 3) {
                    const entry = this._media?.current();
                    if (entry)
                        (this._swipe > 0 ? this._media.next(entry) : this._media.previous(entry));
                    this._swipe = 0;
                }
                return Clutter.EVENT_STOP;
            }
            this._stepVolume(-dy * 0.05);
            return Clutter.EVENT_STOP;
        });
        // Under the pointer the island does not grow: its joins with the edge stretch out and the
        // glass on its rim frosts (Umut, 2026-11-27), and both settle back when it leaves.
        this._connect(this._island, 'notify::hover', () => this._hoverDrop(this._island.hover && !this._mode));
        // Live glass: the rim's light follows the pointer, a press lights the glass from there.
        this._island.followLight(true);
        // Login and unlock (the extension is rebuilt then): the light travels round the rim once.
        this._island.sweepLight(900);
        // Pull it open (Umut, 2026-12-02): hold the closed island and drag down, or swipe down with
        // three fingers on the touchpad. It stretches under the pointer and opens past a
        // threshold; like iOS, the left half brings the notifications, the right half the
        // controls. Three fingers up close it again.
        this._connect(global.stage, 'captured-event', (_s, event) => this._pullEvent(event));
        this._connect(this._compact, 'captured-event', (_a, event) => this._pullMotion(event));
    }

    // ---------- Pull to open (ios) ----------

    _pullEvent(event) {
        const type = event.type();
        if (type === Clutter.EventType.TOUCHPAD_SWIPE)
            return this._swipeEvent(event);
        if (type === Clutter.EventType.BUTTON_PRESS) {
            const source = global.stage.get_event_actor(event);
            if (event.get_button() !== 1 || !source || !this._island.contains(source))
                return Clutter.EVENT_PROPAGATE;
            const [x, y] = event.get_coords();
            this._island.pressAt(x, y);
            if (!this._mode && !Main.overview.visible)
                this._mousePull = {x, y, active: false};
            return Clutter.EVENT_PROPAGATE;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    // The pill is a button: it holds the pointer from the press on, so the drag reaches it, not
    // the stage.
    _pullMotion(event) {
        const type = event.type();
        const pull = this._mousePull;
        if (!pull)
            return Clutter.EVENT_PROPAGATE;
        if (type === Clutter.EventType.MOTION) {
            const [, y] = event.get_coords();
            const dy = y - pull.y;
            if (!pull.active) {
                if (dy < 8 * IOS_SCALE)
                    return Clutter.EVENT_PROPAGATE;
                pull.active = this._pullBegin(pull.x);
                if (!pull.active) {
                    this._mousePull = null;
                    return Clutter.EVENT_PROPAGATE;
                }
                // Keep the pointer's events whatever happens to the button's own hold on it.
                pull.grab = global.stage.grab(this._compact);
            }
            this._pullTo(dy);
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.BUTTON_RELEASE) {
            this._mousePull = null;
            pull.grab?.dismiss();
            if (pull.active) {
                // The release is not a click on the pill.
                this._longPressed = true;
                const [, y] = event.get_coords();
                this._pullEnd(y - pull.y > 46 * IOS_SCALE);
            }
        }
        return Clutter.EVENT_PROPAGATE;
    }

    // Three fingers: GNOME's own swipes (overview, workspaces) read the same events later, in the
    // bubbling phase; until the gesture's direction is clear everything passes on, and once it
    // is ours (down on a closed island, up on an open one) they no longer see it.
    _swipeEvent(event) {
        const phase = event.get_gesture_phase();
        if (event.get_touchpad_gesture_finger_count() !== 3)
            return Clutter.EVENT_PROPAGATE;
        if (phase === Clutter.TouchpadGesturePhase.BEGIN) {
            this._swipe3 = {dx: 0, dy: 0, state: 'pending'};
            return Clutter.EVENT_PROPAGATE;
        }
        const g = this._swipe3;
        if (!g || g.state === 'ignored') {
            if (phase === Clutter.TouchpadGesturePhase.END || phase === Clutter.TouchpadGesturePhase.CANCEL)
                this._swipe3 = null;
            return Clutter.EVENT_PROPAGATE;
        }
        const [dx, dy] = event.get_gesture_motion_delta_unaccelerated();
        g.dx += dx;
        g.dy += dy;
        if (phase === Clutter.TouchpadGesturePhase.UPDATE) {
            if (g.state === 'pending') {
                // GNOME decides at 16 units; this decides a little earlier.
                if (Math.hypot(g.dx, g.dy) < 10)
                    return Clutter.EVENT_PROPAGATE;
                const down = g.dy > Math.abs(g.dx);
                const up = -g.dy > Math.abs(g.dx);
                if (down && !this._mode && !Main.overview.visible) {
                    const [px] = global.get_pointer();
                    g.state = this._pullBegin(px, true) ? 'pull' : 'ignored';
                } else if (up && this._mode && !this._typing(this._mode)) {
                    g.state = 'closed';
                    this._close();
                } else {
                    g.state = 'ignored';
                }
                if (g.state === 'ignored')
                    return Clutter.EVENT_PROPAGATE;
            }
            if (g.state === 'pull')
                this._pullTo(g.dy * 2.2);
            return Clutter.EVENT_STOP;
        }
        // END or CANCEL
        this._swipe3 = null;
        if (g.state === 'pull')
            this._pullEnd(phase === Clutter.TouchpadGesturePhase.END && g.dy * 2.2 > 46 * IOS_SCALE);
        return g.state === 'pending' ? Clutter.EVENT_PROPAGATE : Clutter.EVENT_STOP;
    }

    // The pull starts: which view it will open (by the side, as iOS) and room to stretch.
    _pullBegin(stageX, byScreen = false) {
        if (!this._drop || this._mode || this._pull)
            return false;
        // Over a fullscreen or maximized window the island is tucked away; the swipe brings it
        // down with it (the pull stretched an island off screen: nothing seemed to happen).
        if (this._hidden)
            this._setHidden(false);
        this._holdTimeout = this._clearTimeout(this._holdTimeout);
        const island = this._island;
        let mid;
        if (byScreen) {
            const monitor = Main.layoutManager.monitors[this._monitorIndex()] ?? Main.layoutManager.primaryMonitor;
            mid = monitor.x + monitor.width / 2;
        } else {
            const [ix] = island.get_transformed_position();
            mid = ix + island.get_transformed_size()[0] / 2;
        }
        const [w, h] = island.get_size();
        const fromW = island.shapeWidth;
        const fromH = island.shapeHeight;
        this._morphId = (this._morphId ?? 0) + 1;
        const boxH = h + Math.round(200 * IOS_SCALE);
        island.set_size(w, boxH);
        island.shapeWidth = fromW;
        island.shapeHeight = fromH;
        this._pull = {mode: stageX < mid ? 'center' : 'controls', w, h, boxH, shapeW: fromW};
        if (this._dropHover)
            this._hoverDrop(false);
        return true;
    }

    // Follows the pointer with rubber-band resistance, a little wider as it comes down.
    _pullTo(dy) {
        const pull = this._pull;
        if (!pull)
            return;
        const max = 170 * IOS_SCALE;
        const d = Math.max(0, dy);
        const stretch = max * (1 - Math.exp(-d / (max * 1.3)));
        this._island.shapeHeight = pull.h + stretch;
        this._island.shapeWidth = pull.shapeW + stretch * 0.25;
        // The pill's row stays in the middle of the stretched shape, coming down with it.
        this._compact.translation_y = Math.round(stretch / 2);
    }

    _pullEnd(open) {
        const pull = this._pull;
        this._pull = null;
        if (!pull)
            return;
        if (open) {
            this._open(pull.mode);
            return;
        }
        // Not far enough: it springs back into the pill.
        const island = this._island;
        this._compact.ease({translation_y: 0, duration: 320,
            mode: Clutter.AnimationMode.EASE_OUT_BACK});
        const morph = this._morphId = (this._morphId ?? 0) + 1;
        spring(island, {shapeWidth: pull.shapeW, shapeHeight: pull.h}, {
            response: 0.38,
            damping: 0.7,
            onComplete: () => island.afterJelly(() => {
                if (this._morphId !== morph || this._mode)
                    return;
                island.set_size(-1, -1);
                island.shapeWidth = null;
                island.shapeHeight = null;
                this._compact.translation_y = 0;
                // A swipe that brought it out over a fullscreen window puts it back.
                this._maybeHide();
            }),
        });
    }

    _hoverDrop(on) {
        const glass = this._island;
        if (!glass?.setDropShape || !this._drop)
            return;
        this._dropTimeline?.stop();
        const from = this._dropHover ?? 0;
        const to = on ? 1 : 0;
        const apply = x => {
            this._dropHover = x;
            glass.setDropShape(this._drop.along + (this._drop.alongMax - this._drop.along) * x, x);
        };
        if (!St.Settings.get().enable_animations) {
            apply(to);
            return;
        }
        const timeline = new Clutter.Timeline({actor: glass, duration: on ? 380 : 300});
        timeline.connect('new-frame', () => {
            const t = timeline.get_progress();
            // ease out, with a touch of spring on the way out
            const e = on ? 1 - Math.pow(1 - t, 3) * Math.cos(t * 1.6) : 1 - Math.pow(1 - t, 3);
            apply(from + (to - from) * e);
        });
        timeline.connect('stopped', (_t, finished) => {
            if (finished)
                apply(to);
        });
        this._dropTimeline = timeline;
        timeline.start();
    }

    _stepVolume(delta) {
        const sink = this._control?.get_default_sink();
        if (!sink || !delta)
            return;
        const max = this._control.get_vol_max_norm();
        const volume = Math.max(0, Math.min(max, sink.volume + delta * max));
        sink.volume = volume;
        if (sink.is_muted && volume > 0)
            sink.change_is_muted(false);
        sink.push_volume();
        const level = volume / max;
        const icon = level === 0 ? 'audio-volume-muted-symbolic'
            : level < 0.34 ? 'audio-volume-low-symbolic'
                : level < 0.67 ? 'audio-volume-medium-symbolic' : 'audio-volume-high-symbolic';
        this._showOsd(new Gio.ThemedIcon({name: icon}), null, level, 1);
    }

    _buildPeekView() {
        const view = this._expandedView();
        view.add_style_class_name('dynada-peek');
        const event = new St.BoxLayout({style_class: 'dynada-peek-event', x_expand: true});
        event.add_child(new St.Widget({style_class: 'dynada-peek-bar'}));
        const text = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL});
        this._peekTitle = new St.Label({style_class: 'dynada-peek-title'});
        this._peekWhen = new St.Label({style_class: 'dynada-peek-muted'});
        text.add_child(this._peekTitle);
        text.add_child(this._peekWhen);
        event.add_child(text);
        this._peekEvent = event;
        view.add_child(event);
        this._peekWeather = new St.Label({style_class: 'dynada-peek-muted'});
        view.add_child(this._peekWeather);
        return view;
    }

    // Fills the peek from GNOME's own calendar and weather (the date menu's sources); false if
    // there is nothing to show.
    _syncPeek() {
        const dateMenu = Main.panel.statusArea?.dateMenu;
        const now = new Date();
        const until = new Date(now.getTime() + 36 * 3600 * 1000);
        let next = null;
        try {
            const events = dateMenu?._eventSource?.getEvents(now, until) ?? [];
            next = events.filter(e => e.end > now).sort((a, b) => a.date - b.date)[0] ?? null;
        } catch {
            next = null;
        }
        this._peekEvent.visible = Boolean(next);
        if (next) {
            this._peekTitle.text = next.summary ?? '';
            const mins = Math.round((next.date - now) / 60000);
            const hhmm = next.date.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
            this._peekWhen.text = mins <= 0 ? _('Now')
                : mins < 60 ? fmt(_('%s · in %d min'), hhmm, mins) : hhmm;
        }
        let weather = '';
        try {
            const client = dateMenu?._weatherItem?._weatherClient;
            if (client?.available && client.hasLocation && !client.loading) {
                const info = client.info;
                weather = [info.get_location_name(), info.get_temp_summary(), info.get_sky()].filter(Boolean).join(' · ');
            }
        } catch {
            weather = '';
        }
        this._peekWeather.text = weather;
        this._peekWeather.visible = Boolean(weather);
        return Boolean(next || weather);
    }

    // ---------- Moments (ios): copied, screenshot, headphones ----------

    _setupMoments() {
        this._clipWatch = new ClipboardWatch(text => this._showMoment('edit-copy-symbolic', _('Copied'),
            text === null ? '' : text.replace(/\s+/g, ' ').trim().slice(0, 48)));
        this._shotWatch = new ScreenshotWatch(file => this._showShot(file));
        this._podsWatch = new HeadphonesWatch(({name, battery}) => this._showMoment('audio-headphones-symbolic',
            name || _('Headphones'), battery === null ? _('Connected') : fmt(_('Connected · %d%%'), battery), 3500));
    }

    // A one-line moment in the island: an icon, a word, a short muted text; it closes by itself.
    _buildMomentView() {
        const view = this._expandedView();
        view.add_style_class_name('dynada-moment');
        const row = new St.BoxLayout({style_class: 'dynada-moment-row', x_expand: true});
        this._momentIcon = new St.Icon({style_class: 'dynada-moment-icon', y_align: Clutter.ActorAlign.CENTER});
        this._momentTitle = new St.Label({style_class: 'dynada-moment-title', y_align: Clutter.ActorAlign.CENTER});
        this._momentText = new St.Label({style_class: 'dynada-moment-text', y_align: Clutter.ActorAlign.CENTER, x_expand: true});
        this._momentText.clutter_text.ellipsize = 3; // END
        row.add_child(this._momentIcon);
        row.add_child(this._momentTitle);
        row.add_child(this._momentText);
        view.add_child(row);
        return view;
    }

    _showMoment(icon, title, text, ms = 1600) {
        if (this._stripGone || this._hidden || (this._mode && this._mode !== 'moment' && this._mode !== 'peek'))
            return;
        this._momentIcon.icon_name = icon;
        this._momentTitle.text = title;
        this._momentText.text = text ?? '';
        this._momentText.visible = Boolean(text);
        if (this._mode === 'moment')
            this._mode = null; // reopen: the size follows the new text
        this._open('moment');
        this._momentTimeout = this._clearTimeout(this._momentTimeout);
        this._momentTimeout = this._timeout(ms, () => {
            this._momentTimeout = 0;
            if (this._mode === 'moment')
                this._close();
            return GLib.SOURCE_REMOVE;
        });
    }

    // A screenshot: the shutter flashes on the rim and a small preview drops out of the island;
    // click it to open the picture. It goes away by itself after 6 s.
    _showShot(file) {
        if (this._stripGone)
            return;
        this._glow([1, 1, 1], {rise: 80, fade: 260});
        this._shot?.destroy();
        const width = Math.round(230 * IOS_SCALE);
        const shot = new St.Button({style_class: 'dynada-shot', can_focus: true, accessible_name: _('Screenshot'),
            width, height: Math.round(width * 10 / 16), opacity: 0,
            pivot_point: new Graphene.Point({x: 0.5, y: 0})});
        shot.set_style(`background-image: url("${file.get_uri()}");`);
        this._connect(shot, 'clicked', () => {
            Gio.AppInfo.launch_default_for_uri_async(file.get_uri(), null, null, null);
            shot.destroy();
        });
        shot.connect('destroy', () => {
            if (this._shot === shot)
                this._shot = null;
        });
        this._shot = shot;
        Main.layoutManager.addTopChrome(shot);
        const [ix, iy] = this._island.get_transformed_position();
        const [iw, ih] = this._island.get_transformed_size();
        shot.set_position(Math.round(ix + (iw - width) / 2), Math.round(iy + ih + 14));
        shot.set({scale_x: 0.4, scale_y: 0.4, translation_y: -40});
        shot.ease({opacity: 255, duration: 200, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        spring(shot, {scale_x: 1, scale_y: 1, translation_y: 0}, {response: 0.5, damping: 0.66});
        this._shotTimeout = this._clearTimeout(this._shotTimeout);
        this._shotTimeout = this._timeout(6000, () => {
            this._shotTimeout = 0;
            shot.ease({opacity: 0, scale_x: 0.8, scale_y: 0.8, duration: 220, onStopped: () => shot.destroy()});
            return GLib.SOURCE_REMOVE;
        });
    }

    // ---------- File shelf (ios) ----------

    _setupShelf() {
        this._fileShelf = new FileShelf({
            path: this.path,
            // A drag comes onto the screen: the island opens as the shelf to drop it on.
            onDragBegin: () => {
                this._dragging = true;
                if (!this._hidden && (!this._mode || this._mode === 'peek'))
                    this._openShelf();
            },
            // Dropped (or let go elsewhere): close unless the pointer is on the shelf.
            onDragEnd: () => {
                this._dragging = false;
                this._shelfLeave();
            },
            onCount: n => this._syncShelfWing(n),
            onPointer: inside => {
                this._shelfInside = inside;
                if (!inside)
                    this._shelfLeave();
            },
        });
        this._syncShelfWing(this._fileShelf.count);
    }

    _buildShelfView() {
        const view = this._expandedView();
        view.add_style_class_name('dynada-shelf');
        view.add_child(new St.Widget({height: Math.round(120 * IOS_SCALE), x_expand: true}));
        return view;
    }

    // The pointer left the shelf (or a drag ended): close it after a beat unless it came back.
    _shelfLeave() {
        this._shelfClose = this._clearTimeout(this._shelfClose);
        this._shelfClose = this._timeout(900, () => {
            this._shelfClose = 0;
            if (this._mode === 'shelf' && !this._shelfInside && !this._dragging)
                this._close();
            return GLib.SOURCE_REMOVE;
        });
    }

    _openShelf() {
        this._shelfInside = false;
        this._open('shelf');
        // The island lets the pointer through to the shelf window below its copy (shelf.js).
        this._island.reactive = false;
        this._shelfLeave();
        // Once the glass has opened, the shelf window goes over its content area.
        this._shelfPlace = this._clearTimeout(this._shelfPlace);
        this._shelfPlace = this._timeout(260, () => {
            this._shelfPlace = 0;
            if (this._mode !== 'shelf')
                return GLib.SOURCE_REMOVE;
            const [x, y] = this._island.get_transformed_position();
            const [w, h] = this._island.get_transformed_size();
            const pad = 18 * IOS_SCALE;
            this._fileShelf.show({x: x + this._flare + pad, y: y + pad, width: w - 2 * this._flare - 2 * pad, height: h - 2 * pad});
            return GLib.SOURCE_REMOVE;
        });
    }

    _buildShelfWing() {
        const wing = this._bubble();
        const box = new St.BoxLayout({x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
        box.add_child(new St.Icon({icon_name: 'folder-documents-symbolic', icon_size: IOS_GLYPH}));
        this._shelfCount = new St.Label({style_class: 'dynada-shelf-count', y_align: Clutter.ActorAlign.START});
        box.add_child(this._shelfCount);
        const button = new St.Button({style_class: 'dynada-bubble-button', can_focus: true, accessible_name: _('Shelf'),
            x_expand: true, y_expand: true, child: box});
        wing.add_child(button);
        wing.visible = false;
        this._connect(button, 'clicked', () => (this._mode === 'shelf' ? this._close() : this._openShelf()));
        return wing;
    }

    _syncShelfWing(n) {
        if (!this._shelfWing || this._stripGone)
            return;
        this._shelfWing.visible = n > 0;
        this._shelfCount.text = n > 1 ? `${n}` : '';
    }

    _buildPhoneWing() {
        const wing = this._bubble();
        const button = new St.Button({
            style_class: 'dynada-bubble-button',
            can_focus: true,
            accessible_name: _('Phone'),
            x_expand: true,
            y_expand: true,
            child: new St.Icon({icon_name: 'phone-symbolic', icon_size: IOS_GLYPH}),
        });
        wing.add_child(button);
        wing.visible = false;
        this._connect(button, 'clicked', () => (this._mode === 'phone' ? this._close() : this._open('phone')));
        return wing;
    }

    // Everything GSConnect lets the desktop do with the phone, as a grid of tiles.
    _buildPhoneView() {
        const view = this._expandedView();
        view.add_style_class_name('dynada-phone');
        const box = this._scrollBox(view);
        const head = new St.BoxLayout({style_class: 'dynada-phone-head', x_expand: true});
        head.add_child(new St.Icon({icon_name: 'phone-symbolic', style_class: 'dynada-phone-device'}));
        const text = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true,
            y_align: Clutter.ActorAlign.CENTER});
        this._phoneTitle = new St.Label({style_class: 'dynada-phone-title', text: _('Phone')});
        this._phoneState = new St.Label({style_class: 'dynada-phone-state'});
        text.add_child(this._phoneTitle);
        text.add_child(this._phoneState);
        head.add_child(text);
        box.add_child(head);

        const tiles = [
            ['ring', 'find-location-symbolic', _('Find phone')],
            ['share', 'document-send-symbolic', _('Send file')],
            ['mount', 'folder-remote-symbolic', _('Browse files')],
            ['clipboardPush', 'edit-copy-symbolic', _('Send clipboard')],
            ['clipboardPull', 'edit-paste-symbolic', _('Get clipboard')],
            ['sms', 'mail-unread-symbolic', _('Messages')],
            ['music', 'audio-x-generic-symbolic', _('Phone music')],
            ['keyboard', 'input-keyboard-symbolic', _('Keyboard')],
            ['muteCall', 'audio-volume-muted-symbolic', _('Mute call')],
            ['ping', 'network-transmit-receive-symbolic', _('Ping')],
        ];
        const grid = new St.Widget({style_class: 'dynada-phone-tiles', x_expand: true,
            layout_manager: new TileGridLayout(5, Math.round(74 * IOS_SCALE), 8)});
        this._phoneTiles = tiles.map(([action, icon, label]) => {
            const content = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL,
                x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
            content.add_child(new St.Icon({icon_name: icon, style_class: 'dynada-phone-tile-icon',
                x_align: Clutter.ActorAlign.CENTER}));
            content.add_child(new St.Label({text: label, style_class: 'dynada-phone-tile-label',
                x_align: Clutter.ActorAlign.CENTER}));
            const tile = new St.Button({style_class: 'dynada-phone-tile', can_focus: true, x_expand: true,
                accessible_name: label, child: content});
            tile.can = () => (action === 'music' ? Boolean(this._media?.current()) : Boolean(this._phone?.can(action)));
            this._connect(tile, 'clicked', () => {
                if (action === 'music') {
                    this._open('media');
                    return;
                }
                const ok = this._phone?.activate(action, action === 'ping' ? new GLib.Variant('s', '') : null);
                if (ok) {
                    tile.add_style_pseudo_class('active');
                    this._timeout(700, () => {
                        tile.remove_style_pseudo_class('active');
                        return GLib.SOURCE_REMOVE;
                    });
                }
                // Those that open a window of their own (messages, file chooser) close the island.
                if (ok && ['share', 'sms', 'keyboard', 'mount'].includes(action))
                    this._close();
            });
            grid.add_child(tile);
            return tile;
        });
        box.add_child(grid);
        return view;
    }

    _syncPrivacy() {
        const watcher = this._privacyWatcher;
        if (!watcher || !this._privacy || this._stripGone)
            return;
        const icon = this._micIcon;
        icon.visible = watcher.mic !== 'off';
        for (const state of ['standby', 'on'])
            (watcher.mic === state ? icon.add_style_class_name : icon.remove_style_class_name).call(icon, `dynada-mic-${state}`);
        (watcher.speaking ? icon.add_style_pseudo_class : icon.remove_style_pseudo_class).call(icon, 'speaking');
        this._cameraIcon.visible = watcher.camera;
        this._privacy.visible = icon.visible || watcher.camera;
        // ios: the dots live in the pill's state row instead of a bubble of their own.
        if (this._status) {
            this._status.syncPrivacy(watcher.mic, watcher.camera);
            this._privacy.visible = false;
        }
    }

    // ---------- Open / close ----------

    _viewFor(mode) {
        switch (mode) {
        case 'detail':
            return this._detail;
        case 'media':
            return this._mediaView;
        case 'notification':
            return this._notificationView;
        case 'osd':
            return this._osdView;
        case 'center':
            return this._center.actor;
        case 'palette':
            return this._palette.actor;
        case 'phone':
            return this._phoneView;
        case 'charge':
            return this._chargeView;
        case 'peek':
            return this._peekView;
        case 'moment':
            return this._momentView;
        case 'shelf':
            return this._shelfView;
        default:
            return this._controls;
        }
    }

    _freezeSize() {
        const [w, h] = this._island.get_size();
        this._island.set_size(w, h);
    }

    // A relayout lost in the first opening of a view (St styles it for the first time while
    // it is being allocated, the request lands on a parent already done): the strip then keeps
    // its old allocation for good, and the glass's picture stays the size of the pill: no
    // glass behind the open island (seen after every rebuild, 2026-12-08). One relayout of the
    // chrome layer, only when stuck, sets it right.
    _unstickLayout() {
        if (this._unstickId)
            return;
        this._unstickId = this._timeout(50, () => {
            this._unstickId = 0;
            const strip = this._strip;
            if (strip && !this._stripGone && strip.visible && !strip.has_allocation())
                strip.get_parent()?.queue_relayout();
            return GLib.SOURCE_REMOVE;
        });
    }

    _open(mode) {
        if (this._mode === mode)
            return;
        const previous = this._mode;
        this._mode = mode;
        this._collapseTimeout = this._clearTimeout(this._collapseTimeout);
        this._shrinkTimeout = this._clearTimeout(this._shrinkTimeout);
        if (this._typing(previous))
            this._releaseKeyboard();
        if (mode === 'controls')
            this._activitiesCard?.sync();
        if (previous === 'notification')
            this._finishNotification();
        if (previous === 'osd')
            this._osdTimeout = this._clearTimeout(this._osdTimeout);
        if (previous === 'shelf') {
            this._fileShelf?.hide();
            this._island.reactive = true;
        }

        this._fitToMonitor();
        const view = this._viewFor(mode);
        const outgoing = previous ? this._viewFor(previous) : this._compact;
        // A view still fading out from an earlier close would keep its height.
        for (const other of [...this._extraViews, this._controls, this._detail, this._mediaView, this._notificationView, this._osdView,
            this._center.actor, this._palette.actor]) {
            if (other !== view && other !== outgoing)
                other.hide();
        }

        if (mode === 'media') {
            this._syncMedia();
            this._startPositionPolling();
        } else {
            this._positionTimeout = this._clearTimeout(this._positionTimeout);
        }
        if (mode === 'center') {
            this._center.refresh({animate: true});
            // The invisible warm-up opening (_paintWarm) has not shown anything to anyone.
            if (!this._warming)
                this._center.acknowledgeAll();
            this._syncBell();
        }

        this._freezeSize();
        // Not in ios: toggling a pseudo class on the island makes St recompute the style of
        // everything inside it (300 ms for the control center on the next show, 2026-12-02);
        // the drop's corner comes from code instead.
        if (!this._ios)
            this._island.add_style_pseudo_class('expanded');
        if (this._dropHover)
            this._hoverDrop(false);
        // ios: a click anywhere else closes it (Umut: "açıldığında bazen kapanması zor oluyor").
        if (this._ios && !this._typing(mode) && mode !== 'shelf')
            this._watchOutside();

        // Into a toggle's menu the pages slide sideways, like going one level
        // deeper; everything else zooms in place.
        const nav = mode === 'detail' ? 1 : previous === 'detail' ? -1 : 0;
        // Smoke (fume theme): the old view dissolves into a blur, the new one's rows arrive out
        // of one, top to bottom. Sideways page moves keep their slide.
        const smoke = smokeOn() && !nav;
        const scale = nav || smoke ? 1 : 0.94;
        if (smoke && this._ios) {
            // ios: the old view just fades (no blur texture per frame).
            outgoing.ease({
                opacity: 0,
                duration: 130,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onStopped: () => {
                    if (outgoing !== this._currentView())
                        outgoing.hide();
                },
            });
        } else if (smoke) {
            outgoing.set_scale(1, 1);
            conceal(outgoing, {
                duration: 150,
                onStopped: () => {
                    if (outgoing !== this._currentView())
                        outgoing.hide();
                },
            });
        } else {
            clearSmoke(outgoing);
            outgoing.ease({
                opacity: 0,
                scale_x: scale,
                scale_y: scale,
                translation_x: -nav * PAGE_SLIDE,
                duration: nav ? 200 : 140,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    outgoing.translation_x = 0;
                    if (outgoing !== this._currentView())
                        outgoing.hide();
                },
            });
        }

        view.show();
        view.opacity = 0;
        view.set_scale(scale, scale);
        view.translation_x = nav * PAGE_SLIDE;
        const [, height] = view.get_preferred_height(this._contentWidth);

        if (smoke)
            this._syncLift();
        this._morph({
            width: (mode === 'osd' ? OSD_WIDTH : mode === 'charge' ? Math.round(470 * IOS_SCALE)
                : mode === 'peek' || mode === 'moment' ? Math.round(440 * IOS_SCALE)
                    : mode === 'shelf' ? Math.round(540 * IOS_SCALE) : this._expandedWidth) + 2 * this._flare,
            height: height + 2 * BORDER,
        }, {
            // Smoke: a calmer glass, one soft overshoot instead of a wobble. iOS: the Dynamic
            // Island's own spring, quick with one clear bounce.
            // A notification drips out of the island: a softer, bouncier spring, it stretches past
            // its size and settles back, like a drop.
            response: iosOn() ? (mode === 'notification' || mode === 'charge' ? 0.56 : 0.5) : smoke ? 0.56 : 0.5,
            damping: iosOn() ? (mode === 'notification' || mode === 'charge' ? 0.6 : 0.72) : smoke ? 0.84 : 0.76,
            onComplete: () => {
                // Natural size from here on, so the island follows content changes.
                if (this._mode === mode)
                    this._island.set_size(-1, -1);
            },
        });
        if (smoke) {
            // From the pill the glass opens first; from another view there is a beat of empty glass,
            // the old page gone before the new one comes (as in the dashboard Umut liked).
            this._smokeIn(view, mode, iosOn() ? (previous ? 60 : 20) : previous ? 190 : 130);
            if (mode === 'controls' && iosOn())
                this._iosModulesIn();
            return;
        }
        clearSmoke(view);
        view.ease({
            opacity: 255,
            scale_x: 1,
            scale_y: 1,
            translation_x: 0,
            delay: nav ? 60 : 90,
            duration: nav ? 340 : 320,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });

        // The control center's modules drift up one after another.
        if (mode === 'controls' && !nav) {
            this._controlsBox.get_children().filter(c => c.visible).forEach((child, i) => {
                child.opacity = 0;
                child.translation_y = 14;
                child.ease({
                    opacity: 255,
                    translation_y: 0,
                    delay: 80 + i * 45,
                    duration: 420,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
            });
        }
    }

    // iOS: the control center's modules grow into place from the island, row by row,
    // with a little spring (as Control Center does when it comes down).
    _iosModulesIn() {
        this._controlsBox.get_children().filter(c => c.visible).forEach((child, i) => {
            child.set_pivot_point(0.5, 0);
            child.set({opacity: 0, scale_x: 0.86, scale_y: 0.86, translation_y: -10});
            easeSafe(child, {
                opacity: 255,
                scale_x: 1,
                scale_y: 1,
                translation_y: 0,
                delay: 60 + i * 32,
                duration: 460,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
            });
        });
    }

    // The view's rows arrive out of a blur one after another; a quick view (a volume OSD, a
    // notification) arrives whole, without the wait.
    _smokeIn(view, mode, delay) {
        view.set({opacity: 255, scale_x: 1, scale_y: 1, translation_x: 0});
        const rows = view.get_children().filter(c => c.visible);
        // iOS: the content grows out of the island with the glass, as one piece. Opacity and
        // scale only (no blur effect on the content: that was a texture per view per frame).
        if (iosOn()) {
            clearSmoke(view);
            const grow = mode === 'controls' ? 1 : 0.92;
            view.set_pivot_point(0.5, 0);
            view.set({opacity: 0, scale_x: grow, scale_y: grow});
            view.ease({opacity: 255, scale_x: 1, scale_y: 1, delay, duration: mode === 'osd' ? 200 : 260,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
            return;
        }
        if (mode === 'osd' || mode === 'notification' || rows.length < 2) {
            reveal(view, {delay: 60, duration: mode === 'osd' ? 260 : 380, rise: 8, grow: 0.97});
            return;
        }
        clearSmoke(view);
        revealAll(rows, {delay, step: 50, duration: 480, rise: 14, grow: 0.97});
    }

    _close() {
        if (!this._mode)
            return;
        // A pull to open may have moved the pill's row.
        this._compact.remove_transition('translation-y');
        this._compact.translation_y = 0;
        if (this._mode === 'shelf') {
            this._fileShelf?.hide();
            this._island.reactive = true;
        }
        const fromNotification = this._mode === 'notification';
        const view = this._viewFor(this._mode);
        if (this._mode === 'notification')
            this._finishNotification();
        this._osdTimeout = this._clearTimeout(this._osdTimeout);
        if (this._typing(this._mode))
            this._releaseKeyboard();
        this._mode = null;
        this._collapseTimeout = this._clearTimeout(this._collapseTimeout);
        this._positionTimeout = this._clearTimeout(this._positionTimeout);

        this._freezeSize();
        this._compact.show();
        const [, width] = this._compact.get_preferred_width(-1);

        const smoke = smokeOn();
        if (smoke && this._ios) {
            view.ease({opacity: 0, scale_x: 0.96, scale_y: 0.96, duration: 120, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        } else if (smoke) {
            conceal(view, {duration: 140});
        } else {
            view.ease({
                opacity: 0,
                scale_x: 0.94,
                scale_y: 0.94,
                duration: 120,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
        const shrink = () => this._morph({
            width: width + 2 * BORDER + 2 * this._flare,
            height: this._pill,
        }, {
            // iOS: a notification is pulled back into the edge and lands with one small bounce.
            response: iosOn() ? (fromNotification ? 0.38 : 0.42) : smoke ? 0.46 : 0.42,
            damping: iosOn() ? (fromNotification ? 0.68 : 0.84) : smoke ? 0.88 : 0.86,
            onComplete: () => {
                if (this._mode)
                    return;
                view.hide();
                this._island.remove_style_pseudo_class('expanded');
                this._island.set_size(-1, -1);
                this._maybeHide();
                // Still under the pointer: back to the lifted pill.
                this._syncLift();
            },
        });
        // Smoke: the content softens away first, then the glass draws in around nothing. iOS:
        // the glass draws in at once, the content fading as it goes.
        if (smoke && !this._ios)
            this._shrinkTimeout = this._timeout(70, () => {
                this._shrinkTimeout = 0;
                if (!this._mode)
                    shrink();
                return GLib.SOURCE_REMOVE;
            });
        else
            shrink();
        if (smoke) {
            this._compact.set_scale(1, 1);
            if (this._ios) {
                clearSmoke(this._compact);
                this._compact.set_pivot_point(0.5, 0.5);
                this._compact.set({opacity: 0, scale_x: 0.9, scale_y: 0.9});
                this._compact.ease({opacity: 255, scale_x: 1, scale_y: 1, delay: 90, duration: 220,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
            } else {
                reveal(this._compact, {delay: 230, duration: 320, rise: 0, soft: 8, grow: 0.92});
            }
            return;
        }
        clearSmoke(this._compact);
        this._compact.ease({
            opacity: 255,
            scale_x: 1,
            scale_y: 1,
            delay: 100,
            duration: 220,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    // Moves the island to a new size ({width, height}: the actor's, drop margins included) on a
    // spring. ios: the actor takes a box big enough for the whole motion once, and the spring only
    // moves the drop's body size (shader uniforms): no texture is reallocated or blurred again per
    // frame, which is what made the old spring stutter (Umut, 2026-12-02). Other themes: the
    // actor's own size, as before.
    _morph({width, height}, {response, damping, onComplete}) {
        const island = this._island;
        if (!this._ios || !this._drop)
            return spring(island, {width, height}, {response, damping, onComplete});
        const room = this._flare;
        const [cw, ch] = island.get_size();
        const fromW = island.shapeWidth;
        const fromH = island.shapeHeight;
        // Room for the spring's overshoot too.
        const boxW = Math.ceil(Math.max(cw, width) + 0.15 * Math.abs(width - cw));
        // + room for the jelly's bulge (glass.js _runJelly).
        const boxH = Math.ceil(Math.max(ch, height) + 0.18 * Math.abs(height - ch) + 16 * IOS_SCALE);
        island.set_size(boxW, boxH);
        island.shapeWidth = fromW;
        island.shapeHeight = fromH;
        // The scene behind refreshes only now and then while it moves (each capture re-blurs the
        // whole big box: capturing at full rate mid-morph cost 30-75 ms frames, 2026-12-06).
        const morph = this._morphId = (this._morphId ?? 0) + 1;
        this._morphHold?.();
        this._morphHold = holdSnapshots();
        return spring(island, {shapeWidth: width - 2 * room, shapeHeight: height}, {
            response,
            damping,
            onComplete: () => {
                // The big box stays until the jelly settles (its last wobble is not cut off),
                // unless another morph took over meanwhile.
                island.afterJelly(() => {
                    if (this._morphId !== morph || !this._island)
                        return;
                    this._morphHold?.();
                    this._morphHold = null;
                    island.set_size(width, height);
                    island.shapeWidth = null;
                    island.shapeHeight = null;
                    onComplete?.();
                    this._unstickLayout();
                });
            },
        });
    }

    _currentView() {
        return this._mode ? this._viewFor(this._mode) : this._compact;
    }

    _anyHover() {
        return [this._island, this._left, this._right, this._privacy].some(a => a?.hover);
    }

    _anyMenuOpen() {
        return !!this._qsAdopter?.openMenu || Object.values(Main.panel.statusArea).some(i => i?.menu?.isOpen);
    }

    _scheduleCollapse() {
        // The palette stays until Escape or a click elsewhere while it holds the keyboard.
        if (this._collapseTimeout || (this._typing(this._mode) && this._grab))
            return;
        // Collapse once the pointer is outside and no menu is open.
        // While a menu is open keep waiting and check again when it closes.
        this._collapseTimeout = this._timeout(COLLAPSE_DELAY, () => {
            if (!this._mode) {
                this._collapseTimeout = 0;
                return GLib.SOURCE_REMOVE;
            }
            if (this._anyHover() || this._anyMenuOpen())
                return GLib.SOURCE_CONTINUE;
            this._collapseTimeout = 0;
            this._close();
            return GLib.SOURCE_REMOVE;
        });
    }

    // ---------- Command palette ----------

    _setupPaletteShortcut() {
        Main.wm.addKeybinding('palette-shortcut', this._settings, Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW, () => this._togglePalette());
        this._paletteBound = true;
    }

    _releasePalette() {
        this._releaseKeyboard();
        if (this._paletteBound)
            Main.wm.removeKeybinding('palette-shortcut');
        this._paletteBound = false;
    }

    _togglePalette() {
        if (this._mode === 'palette') {
            this._close();
            return;
        }
        if (Main.overview.visible)
            Main.overview.hide();
        if (this._hidden)
            this._setHidden(false);
        this._palette.reset();
        this._open('palette');
        this._grabKeyboard();
        this._palette.focus();
    }

    // Views that take the keyboard while open.
    _typing(mode) {
        return mode === 'palette';
    }

    // A click elsewhere (another window, the desktop) or switching windows closes an
    // open view that holds no keyboard.
    _watchOutside() {
        this._unwatchOutside();
        this._outsideId = global.stage.connect('captured-event', (_stage, event) => {
            const type = event.type();
            if (type !== Clutter.EventType.BUTTON_PRESS && type !== Clutter.EventType.TOUCH_BEGIN)
                return Clutter.EVENT_PROPAGATE;
            const source = global.stage.get_event_actor(event);
            // The wing icons (bell, music, phone, shelf) count as the island too.
            const inside = [this._island, this._left, this._right, this._phoneWing, this._shelfWing]
                .some(a => a && source && a.contains(source));
            if (!inside)
                this._closeOutside();
            return Clutter.EVENT_PROPAGATE;
        });
        this._focusId = global.display.connect('notify::focus-window', () => this._closeOutside());
    }

    _closeOutside() {
        this._unwatchOutside();
        if (this._ios && this._mode && !this._typing(this._mode) && !this._anyMenuOpen())
            this._close();
    }

    _unwatchOutside() {
        if (this._outsideId)
            global.stage.disconnect(this._outsideId);
        if (this._focusId)
            global.display.disconnect(this._focusId);
        this._outsideId = this._focusId = 0;
    }

    // While the palette is open, keys go to it, and a click anywhere else closes it.
    _grabKeyboard() {
        if (this._grab)
            return;
        this._grab = Main.pushModal(this._island, {actionMode: Shell.ActionMode.POPUP});
        // While the island holds the grab, every click comes to it, even one far
        // outside; the actor really under the pointer tells which (GNOME's
        // GrabHelper does the same).
        this._grabEventId = this._island.connect('captured-event', (_actor, event) => {
            const type = event.type();
            if (type !== Clutter.EventType.BUTTON_PRESS && type !== Clutter.EventType.TOUCH_BEGIN)
                return Clutter.EVENT_PROPAGATE;
            const source = global.stage.get_event_actor(event);
            if (source && this._island.contains(source) && source !== this._island)
                return Clutter.EVENT_PROPAGATE;
            // On the island's own glass, outside its content, also counts as outside.
            if (source === this._island && this._pointerOnContent(event))
                return Clutter.EVENT_PROPAGATE;
            this._close();
            return Clutter.EVENT_STOP;
        });
        this._stageEventId = global.stage.connect('captured-event', (_stage, event) => {
            const type = event.type();
            if (type !== Clutter.EventType.BUTTON_PRESS && type !== Clutter.EventType.TOUCH_BEGIN)
                return Clutter.EVENT_PROPAGATE;
            const source = global.stage.get_event_actor(event);
            if (source && this._island.contains(source))
                return Clutter.EVENT_PROPAGATE;
            this._close();
            return Clutter.EVENT_STOP;
        });
    }

    _pointerOnContent(event) {
        const [x, y] = event.get_coords();
        const [ix, iy] = this._island.get_transformed_position();
        const [w, h] = this._island.get_transformed_size();
        return x >= ix && x <= ix + w && y >= iy && y <= iy + h;
    }

    _releaseKeyboard() {
        if (this._grabEventId)
            this._island?.disconnect(this._grabEventId);
        this._grabEventId = 0;
        if (this._stageEventId)
            global.stage.disconnect(this._stageEventId);
        this._stageEventId = 0;
        if (this._grab)
            Main.popModal(this._grab);
        this._grab = null;
    }

    // ---------- Live activities ----------

    // The first activity shows in the collapsed island; all of them on the
    // control center's card.
    _syncActivities() {
        // Also called by the activities' clock, which outlives a torn-down island.
        if (!this._compactActivity || this._stripGone)
            return;
        const [first] = this._activities.items;
        this._compactActivity.visible = !!first;
        // ios: a live activity takes the date's place, the state icons stay.
        if (this._ios)
            this._compactDate.visible = !first;
        if (first) {
            this._compactActivityIcon.icon_name = first.icon;
            this._compactActivityLabel.text = Activities.short(first);
            if (first.timer)
                this._compactActivity.add_style_class_name('dynada-timer');
            else
                this._compactActivity.remove_style_class_name('dynada-timer');
        }
        if (this._mode === 'controls')
            this._activitiesCard?.sync();
    }

    // ---------- Notifications ----------

    // GNOME's own banners are switched off and every notification that would have
    // shown one appears in the island instead, with the same rules: Do Not Disturb,
    // per-app banner settings, low urgency and critical urgency all behave as before.
    _setupNotifications() {
        const tray = Main.messageTray;
        this._sourceIds = new Map();
        tray.getSources().forEach(source => this._watchSource(source));
        this._connect(tray, 'source-added', (_tray, source) => this._watchSource(source));
        this._connect(tray, 'source-removed', (_tray, source) => {
            this._unwatchSource(source);
            this._queueCenterSync();
        });
        this._syncBell();

        if (this._settings.get_boolean('notifications'))
            this._takeOverBanners();
    }

    _takeOverBanners() {
        const tray = Main.messageTray;
        let proto = Object.getPrototypeOf(tray);
        let desc = null;
        while (proto && !(desc = Object.getOwnPropertyDescriptor(proto, 'bannerBlocked')))
            proto = Object.getPrototypeOf(proto);
        this._bannerSetter = desc?.set;
        if (!this._bannerSetter)
            return;

        // The shell blocks banners itself while the notification list is open;
        // remember what it asks for and keep the real flag on.
        this._bannerRequested = tray._bannerBlocked ?? false;
        this._bannerSetter.call(tray, true);
        Object.defineProperty(tray, 'bannerBlocked', {
            configurable: true,
            get: () => this._bannerRequested,
            set: value => {
                this._bannerRequested = value;
            },
        });
    }

    _watchSource(source) {
        if (this._sourceIds.has(source))
            return;
        this._sourceIds.set(source, [
            source.connect('notification-request-banner',
                (_source, notification) => this._onBannerRequest(notification)),
            // Emitted when a notification is added, removed or seen.
            source.connect('notify::count', () => this._queueCenterSync()),
        ]);
        this._queueCenterSync();
    }

    _unwatchSource(source) {
        this._sourceIds.get(source)?.forEach(id => source.disconnect(id));
        this._sourceIds.delete(source);
    }

    // Several notifications often change at once (Clear, an app closing), so the
    // cards and the bell are updated once afterwards.
    _queueCenterSync() {
        if (this._centerIdle || !this._center)
            return;
        this._centerIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._timeouts.delete(this._centerIdle);
            this._centerIdle = 0;
            if (this._mode === 'center') {
                this._center.refresh();
                this._center.acknowledgeAll();
            }
            this._syncBell();
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.add(this._centerIdle);
    }

    // GNOME's calendar menu stays in the hidden panel. Anything that opens it
    // (Super+V, other extensions) opens the island's notification center instead.
    _takeOverDateMenu() {
        const menu = Main.panel.statusArea.dateMenu?.menu;
        if (!menu)
            return;
        this._dateMenu = menu;
        menu.open = () => {
            if (this._hidden)
                this._setHidden(false);
            this._open('center');
        };
        menu.toggle = () => this._toggleCenter();
    }

    _releaseDateMenu() {
        if (!this._dateMenu)
            return;
        delete this._dateMenu.open;
        delete this._dateMenu.toggle;
        this._dateMenu = null;
    }

    _releaseNotifications() {
        for (const source of [...(this._sourceIds?.keys() ?? [])])
            this._unwatchSource(source);
        if (!this._bannerSetter)
            return;
        const tray = Main.messageTray;
        delete tray.bannerBlocked;
        // Drop banners that queued up while we had them blocked, so they do not all
        // pop up at once when GNOME takes over again.
        if (Array.isArray(tray._notificationQueue) && tray._notificationQueue.length) {
            tray._notificationQueue.splice(0);
            tray.emit('queue-changed');
        }
        this._bannerSetter.call(tray, this._bannerRequested);
        this._bannerSetter = null;
    }

    _onBannerRequest(notification) {
        // GNOME shows its own banners.
        if (!this._bannerSetter)
            return;
        if (notification.acknowledged || notification.urgency === Urgency.LOW)
            return;
        const critical = notification.urgency === Urgency.CRITICAL;
        if (!notification.source.policy.showBanners && !critical)
            return;
        // Not while the island is hidden in fullscreen, or while the person is
        // using the island for something else.
        if (this._bannerRequested || (this._hidden && this._fullscreen && !critical))
            return;
        if (this._mode && this._mode !== 'notification')
            return;
        this._showNotification(notification);
    }

    _showNotification(notification) {
        if (this._notification && this._notification !== notification)
            this._finishNotification();
        this._notification = notification;
        this._notificationDestroyId = notification.connect('destroy', () => {
            this._notificationDestroyId = 0;
            if (this._notification === notification && this._mode === 'notification')
                this._close();
        });

        const plain = text => (text ?? '').replace(/<[^>]*>/g, '').trim();
        const gicon = notification.gicon ?? notification.source.icon ??
            new Gio.ThemedIcon({name: 'dialog-information-symbolic'});
        // App icons fill the tile; single-colour symbolic icons sit smaller on it.
        const symbolic = gicon instanceof Gio.ThemedIcon &&
            gicon.get_names().some(n => n.endsWith('-symbolic'));
        this._notificationIcon.gicon = gicon;
        this._notificationIcon.icon_size = symbolic ? 24 : NOTIFICATION_ICON;
        this._notificationApp.text = plain(notification.source.title);
        this._notificationTitle.text = plain(notification.title);
        this._notificationBody.text = plain(notification.body);
        this._notificationBody.visible = !!this._notificationBody.text;
        notification.playSound?.();

        if (this._hidden)
            this._setHidden(false);
        this._open('notification');
        this._animateNotification();

        this._notificationTimeout = this._clearTimeout(this._notificationTimeout);
        if (notification.urgency !== Urgency.CRITICAL) {
            this._notificationTimeout = this._timeout(NOTIFICATION_DURATION, () => {
                this._notificationTimeout = 0;
                // If the pointer is on it, leaving will close it.
                if (this._mode === 'notification' && !this._anyHover())
                    this._close();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    // The icon pops in with a little overshoot, the text slides in after it.
    _animateNotification() {
        const icon = this._notificationIconBin;
        const text = this._notificationText;
        if (!icon || !text)
            return;
        icon.remove_all_transitions();
        text.remove_all_transitions();
        // iOS: the app icon swells in as the drop opens, the text runs down into place after it.
        if (iosOn()) {
            icon.set_pivot_point(0.5, 0.5);
            icon.set({scale_x: 0.5, scale_y: 0.5, opacity: 0});
            easeSafe(icon, {scale_x: 1, scale_y: 1, opacity: 255, duration: 460, delay: 110,
                mode: Clutter.AnimationMode.EASE_OUT_BACK});
            text.set({translation_x: 0, translation_y: -10, opacity: 0});
            text.ease({translation_y: 0, opacity: 255, duration: 380, delay: 170,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
            return;
        }
        icon.set({scale_x: 0.4, scale_y: 0.4, opacity: 0});
        easeSafe(icon, {scale_x: 1, scale_y: 1, opacity: 255, duration: 420, delay: 60,
            mode: Clutter.AnimationMode.EASE_OUT_BACK});
        text.set({translation_x: Clutter.get_default_text_direction() === Clutter.TextDirection.RTL ? -16 : 16, opacity: 0});
        text.ease({translation_x: 0, opacity: 255, duration: 340, delay: 140,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
    }

    // A new notification nobody has seen: the bell rings and the dot pops in.
    _ringBell() {
        const bell = this._bellIcon;
        if (!bell)
            return;
        bell.remove_all_transitions();
        bell.set_pivot_point(0.5, 0.15);
        const swings = [16, -13, 9, -6, 3, 0];
        const swing = i => {
            if (i >= swings.length || !bell.mapped) {
                bell.rotation_angle_z = 0;
                return;
            }
            bell.ease({rotation_angle_z: swings[i], duration: i === 0 ? 90 : 110,
                mode: Clutter.AnimationMode.EASE_IN_OUT_SINE, onComplete: () => swing(i + 1)});
        };
        swing(0);
        this._badge.remove_all_transitions();
        this._badge.set_pivot_point(0.5, 0.5);
        this._badge.set({scale_x: 0, scale_y: 0});
        this._badge.ease({scale_x: 1, scale_y: 1, duration: 360, mode: Clutter.AnimationMode.EASE_OUT_BACK});
    }

    // Called when the notification leaves the island, whatever the reason.
    _finishNotification() {
        this._notificationTimeout = this._clearTimeout(this._notificationTimeout);
        const notification = this._notification;
        this._notification = null;
        if (!notification)
            return;
        if (this._notificationDestroyId) {
            notification.disconnect(this._notificationDestroyId);
            this._notificationDestroyId = 0;
            // Seen it, like when a GNOME banner times out. It stays in the list.
            notification.acknowledged = true;
        }
    }

    _activateNotification() {
        const notification = this._notification;
        if (!notification)
            return;
        this._close();
        notification.activate();
    }


    // ---------- System OSD ----------

    // Volume, brightness and the other on-screen displays as a small card in the
    // island: icon, a level bar that glides to the new value, and the percent.
    _buildOsdView() {
        const row = new St.BoxLayout({style_class: 'dynada-osd-row', x_expand: true});
        const view = new St.Bin({
            style_class: 'dynada-osd',
            width: OSD_WIDTH - 2 * BORDER,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.START,
            pivot_point: new Graphene.Point({x: 0.5, y: 0}),
            opacity: 0,
            visible: false,
            child: row,
        });
        this._osdIcon = new St.Icon({style_class: 'dynada-osd-icon', icon_size: 20,
            y_align: Clutter.ActorAlign.CENTER, pivot_point: new Graphene.Point({x: 0.5, y: 0.5})});
        const middle = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true,
            y_align: Clutter.ActorAlign.CENTER});
        this._osdLabel = new St.Label({style_class: 'dynada-osd-label'});
        this._osdTrack = new St.Widget({style_class: 'dynada-osd-track', x_expand: true,
            layout_manager: new Clutter.BinLayout()});
        // Scaled, not sized: it needs no laid-out width, so the first value glides in too.
        this._osdFill = new St.Widget({style_class: 'dynada-osd-fill', x_expand: true, y_expand: true,
            scale_x: 0, pivot_point: new Graphene.Point({x: 0, y: 0.5})});
        this._osdTrack.add_child(this._osdFill);
        middle.add_child(this._osdLabel);
        middle.add_child(this._osdTrack);
        this._osdValue = new St.Label({style_class: 'dynada-osd-value', y_align: Clutter.ActorAlign.CENTER});
        row.add_child(this._osdIcon);
        row.add_child(middle);
        row.add_child(this._osdValue);
        return view;
    }

    _takeOverOsd() {
        const manager = Main.osdWindowManager;
        this._osdOriginal = {show: manager.show, showAll: manager.showAll};
        const original = this._osdOriginal;
        const island = this;
        // showOne goes through show; levels is per monitor.
        manager.show = function (icon, label, levels) {
            const own = levels?.[island._monitorIndex()] ?? Object.values(levels ?? {}).find(Boolean);
            if (!own || !island._showOsd(icon, label, own.level, own.maxLevel))
                return original.show.call(this, icon, label, levels);
            return undefined;
        };
        manager.showAll = function (icon, label, level, maxLevel) {
            if (!island._showOsd(icon, label, level, maxLevel))
                return original.showAll.call(this, icon, label, level, maxLevel);
            return undefined;
        };
    }

    _releaseOsd() {
        if (!this._osdOriginal)
            return;
        // Ours are own properties shadowing the prototype's methods: dropping them restores GNOME's.
        delete Main.osdWindowManager.show;
        delete Main.osdWindowManager.showAll;
        this._osdOriginal = null;
    }

    // False: GNOME should show it itself (the island is busy or hidden in fullscreen).
    _showOsd(icon, label, level, maxLevel) {
        if (!this._island || !icon)
            return false;
        if (this._mode && this._mode !== 'osd' && this._mode !== 'notification')
            return false;
        if (this._hidden && this._fullscreen)
            return false;

        const max = maxLevel > 0 ? maxLevel : 1;
        const hasLevel = typeof level === 'number' && Number.isFinite(level);
        const fraction = hasLevel ? Math.max(0, Math.min(level / max, 1)) : 0;
        const fresh = this._mode !== 'osd';
        const sameIcon = !fresh && this._osdIcon.gicon?.equal?.(icon);
        this._osdIcon.gicon = icon;
        this._osdLabel.text = label ?? '';
        this._osdLabel.visible = !!label;
        this._osdTrack.visible = hasLevel;
        this._osdValue.visible = hasLevel;
        // Past 100 % (volume boost) the number says so, the bar stays full.
        this._osdValue.text = hasLevel ? `${Math.round(level * 100)}%` : '';
        if (hasLevel && max > 1 && level > 1)
            this._osdView.add_style_pseudo_class('boost');
        else
            this._osdView.remove_style_pseudo_class('boost');

        if (this._hidden)
            this._setHidden(false);
        if (fresh) {
            this._osdFill.scale_x = 0;
            this._open('osd');
        }
        this._osdFill.remove_transition('scale-x');
        this._osdFill.ease({scale_x: fraction, duration: fresh ? 420 : 160, delay: fresh ? 120 : 0,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
        if (fresh || !sameIcon) {
            this._osdIcon.remove_all_transitions();
            this._osdIcon.set({scale_x: 0.5, scale_y: 0.5});
            this._osdIcon.ease({scale_x: 1, scale_y: 1, duration: 360, delay: fresh ? 60 : 0,
                mode: Clutter.AnimationMode.EASE_OUT_BACK});
        }

        this._osdTimeout = this._clearTimeout(this._osdTimeout);
        this._osdTimeout = this._timeout(OSD_DURATION, () => {
            this._osdTimeout = 0;
            if (this._mode === 'osd' && !this._anyHover())
                this._close();
            return GLib.SOURCE_REMOVE;
        });
        return true;
    }

    // ---------- Auto-hide ----------

    // The island slides up out of the way when it would cover something: a
    // fullscreen window, or any window reaching up under it. Resting the pointer
    // on the top edge brings it back; moving away hides it again.
    _setupAutoHide() {
        this._autoHide = false;
        this._fullscreen = false;
        this._windowIds = new Map();
        for (const actor of global.get_window_actors())
            this._watchWindow(actor.meta_window);

        const queue = () => this._queueOverlapCheck();
        this._connect(global.display, 'window-created', (_d, window) => {
            this._watchWindow(window);
            queue();
        });
        this._connect(global.display, 'restacked', queue);
        this._connect(global.display, 'in-fullscreen-changed', queue);
        this._connect(global.workspace_manager, 'active-workspace-changed', queue);
        this._connect(Main.overview, 'showing', queue);
        this._connect(Main.overview, 'hidden', queue);
        this._checkOverlap();
    }

    _releaseAutoHide() {
        for (const [window, ids] of this._windowIds)
            ids.forEach(id => window.disconnect(id));
        this._windowIds.clear();
        this._pointerWatch?.remove();
        this._pointerWatch = null;
    }

    _watchWindow(window) {
        if (!window || this._windowIds.has(window))
            return;
        const queue = () => this._queueOverlapCheck();
        const ids = ['position-changed', 'size-changed', 'notify::minimized', 'workspace-changed']
            .map(signal => window.connect(signal, queue));
        ids.push(window.connect('unmanaged', () => {
            this._windowIds.get(window)?.forEach(id => window.disconnect(id));
            this._windowIds.delete(window);
            queue();
        }));
        this._windowIds.set(window, ids);
    }

    // Window moves come in bursts while dragging; check once per burst.
    _queueOverlapCheck() {
        if (this._overlapIdle)
            return;
        this._overlapIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._timeouts.delete(this._overlapIdle);
            this._overlapIdle = 0;
            this._checkOverlap();
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.add(this._overlapIdle);
    }

    // Where the collapsed island and its bubbles sit, in screen coordinates.
    _restingRect() {
        const monitor = this._monitor();
        const [, compact] = this._compact.get_preferred_width(-1);
        const bubbles = [this._left, this._right].filter(b => b.visible).length;
        const width = this._ios ? compact + 2 * BORDER + 2 * this._flare
            : compact + 2 * BORDER + bubbles * (BUBBLE_GAP + this._pill);
        const x = monitor.x + Math.round((monitor.width - width) / 2);
        return {x, y: monitor.y, width, height: this._topMargin + this._pill + 4};
    }

    _checkOverlap() {
        const monitor = this._monitor();
        if (!monitor || !this._island)
            return;
        const mode = this._settings.get_string('auto-hide');
        if (mode === 'never') {
            this._setAutoHide(false, false);
            return;
        }
        const fullscreen = !!monitor.inFullscreen;
        let covered = false;
        if (mode === 'smart' && !Main.overview.visible && !fullscreen) {
            const rect = this._restingRect();
            const workspace = global.workspace_manager.get_active_workspace();
            const types = [Meta.WindowType.NORMAL, Meta.WindowType.DIALOG,
                Meta.WindowType.MODAL_DIALOG, Meta.WindowType.UTILITY];
            covered = global.get_window_actors().some(actor => {
                const w = actor.meta_window;
                if (!w || w.minimized || !types.includes(w.get_window_type()) ||
                    w.is_skip_taskbar() || !w.located_on_workspace(workspace) ||
                    !w.showing_on_its_workspace())
                    return false;
                const f = w.get_frame_rect();
                return f.x < rect.x + rect.width && f.x + f.width > rect.x &&
                    f.y < rect.y + rect.height && f.y + f.height > rect.y;
            });
        }
        this._setAutoHide(fullscreen || covered, fullscreen);
    }

    _setAutoHide(on, fullscreen) {
        const wasFullscreen = this._fullscreen;
        this._fullscreen = fullscreen;
        // Out of fullscreen, let full-screen windows scan out directly again.
        // Not only in fullscreen: a maximized window that fills the whole screen (Zen
        // without F11) is scanned out straight to the display as well, and then the
        // shown island was not drawn over it (2026-10-13). Keep the compositor in the way
        // whenever it shows over a window; when nothing is under it, let it go.
        // Hidden too: a fully opaque fullscreen window left alone is scanned out past the
        // shell, and the edge reveal then never showed (2026-11-07, Blur my Shell made the
        // focused window opaque). Compositing stays on for as long as auto-hide is.
        this._keepComposited(on);
        if (on && !this._pointerWatch)
            this._pointerWatch = pollPointer(100, (x, y) => this._onPointerMove(x, y));
        else if (!on && this._pointerWatch) {
            this._pointerWatch.remove();
            this._pointerWatch = null;
        }
        const changed = this._autoHide !== on;
        this._autoHide = on;
        if (!on) {
            this._revealTimeout = this._clearTimeout(this._revealTimeout);
            this._setHidden(false);
        } else if (fullscreen && !wasFullscreen) {
            // Fullscreen (a video, a game) takes the island away straight away.
            this._setHidden(true);
        } else if (changed) {
            this._maybeHide();
        }
    }

    _pointerNear(x, y) {
        const rect = this._restingRect();
        const [, islandHeight] = this._island.get_size();
        const slack = REVEAL_SLACK / 2;
        return x >= rect.x - slack && x <= rect.x + rect.width + slack &&
            y <= rect.y + this._topMargin + Math.max(islandHeight, this._pill) + slack;
    }

    // Hide unless the island is in use: open, a menu from it is open, or the
    // pointer is on or near it.
    _maybeHide() {
        if (!this._autoHide || this._hidden || this._mode || this._pull || this._anyMenuOpen())
            return;
        const [x, y] = global.get_pointer();
        if (!this._pointerNear(x, y))
            this._setHidden(true);
    }

    _onPointerMove(x, y) {
        const monitor = this._monitor();
        if (!monitor || x < monitor.x || x >= monitor.x + monitor.width)
            return;
        // "Shown" must mean on screen: a show or hide cut short could leave the strip
        // hidden or off its place while the state said shown, and then no rest on the
        // top edge ever brought it back (over a maximized Zen, 2026-10-06).
        const onScreen = this._strip.visible && Math.abs(this._strip.translation_y) < 2;
        if (!this._hidden && onScreen) {
            this._maybeHide();
            return;
        }
        // Only a rest on the top edge reveals it, so flicking the pointer up to a
        // browser tab does not bring the island down over it.
        if (y > monitor.y + 1) {
            this._revealTimeout = this._clearTimeout(this._revealTimeout);
            return;
        }
        if (this._revealTimeout)
            return;
        this._revealTimeout = this._timeout(REVEAL_DELAY, () => {
            this._revealTimeout = 0;
            const [, py] = global.get_pointer();
            if (py <= monitor.y + 1 && (this._hidden || !this._strip.visible ||
                    Math.abs(this._strip.translation_y) >= 2)) {
                this._hidden = true; // whatever it thought, it is not on screen: show it
                this._setHidden(false);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _setHidden(hidden) {
        if (this._hidden === hidden)
            return;
        this._hidden = hidden;
        // The music wing's wave rests while the island is out of sight.
        if (this._musicWave)
            this._timeout(0, () => {
                this._syncMedia();
                return GLib.SOURCE_REMOVE;
            });
        if (hidden)
            this._close();
        const offset = -(this._topMargin + this._pill + 12);
        // The showing spring may still be running when the island has to go
        // again (the pointer leaves right after revealing it); stop it, or it
        // pulls the island back down.
        stopSpring(this._strip);
        // A fullscreen video or game is scanned out straight to the screen,
        // bypassing the shell: anything drawn over it stays invisible. While the
        // island shows over one, keep the compositor in the way (as GNOME's own
        // menus do).
        this._keepComposited(!!this._autoHide);
        if (hidden) {
            this._strip.ease({
                translation_y: offset,
                duration: 260,
                mode: Clutter.AnimationMode.EASE_IN_CUBIC,
                // Out of sight it is not drawn at all: the glass costs nothing.
                onComplete: () => {
                    if (this._hidden)
                        this._strip.hide();
                },
            });
        } else {
            this._strip.show();
            spring(this._strip, {translation_y: 0}, {response: 0.45, damping: 0.72});
            // If the spring could not run (no frame for it yet over a fullscreen window), the
            // island must still end up on screen.
            this._timeout(900, () => {
                if (!this._hidden && (!this._strip.visible || Math.abs(this._strip.translation_y) >= 2)) {
                    stopSpring(this._strip);
                    this._strip.show();
                    this._strip.translation_y = 0;
                }
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    // What the auto-hide thinks, for `dynada state` (a fullscreen reveal that never came could not
    // be seen from outside, 2026-12-05).
    _autoHideState() {
        const monitor = this._monitor();
        const [px, py] = global.get_pointer();
        const strip = this._strip;
        const dock = Main.extensionManager.lookup('glass-dock@himuraw')?.stateObj;
        const c = dock?._container;
        return {
            pointer: [px, py],
            monitor: monitor && {index: monitor.index, x: monitor.x, y: monitor.y, width: monitor.width,
                height: monitor.height, inFullscreen: !!monitor.inFullscreen},
            island: {autoHide: this._autoHide, fullscreen: this._fullscreen, hidden: this._hidden,
                mode: this._mode, watching: !!this._pointerWatch, revealPending: !!this._revealTimeout,
                composited: !!this._unredirectOff, visible: strip?.visible, mapped: strip?.mapped,
                opacity: strip?.opacity, translationY: strip?.translation_y},
            dock: dock && {autoHide: dock._autoHide, fullscreen: dock._fullscreen, hidden: dock._hidden,
                inOverview: dock._inOverview, watching: !!dock._pointerWatch, revealPending: !!dock._revealTimeout,
                composited: !!dock._unredirectOff, visible: c?.visible, mapped: c?.mapped, opacity: c?.opacity,
                translationY: c?.translation_y, monitor: dock._monitor?.()?.index},
        };
    }

    _keepComposited(on) {
        if (on === !!this._unredirectOff)
            return;
        this._unredirectOff = on;
        if (on)
            global.compositor.disable_unredirect();
        else
            global.compositor.enable_unredirect();
    }

    // ---------- Desktop icons ----------

    // Windows may pass under the island, but desktop icons should not hide
    // behind it: ask the desktop icons extension to keep the top row free.
    _setupDesktopIcons() {
        this._desktopAreas = new Set();
        this._syncDesktopIcons();
        this._connect(Main.extensionManager, 'extension-state-changed', () => this._syncDesktopIcons());
        this._connect(Main.layoutManager, 'monitors-changed', () => this._syncDesktopIcons(true));
    }

    _syncDesktopIcons(force = false) {
        const top = this._topMargin + this._pill + 4;
        for (const uuid of Main.extensionManager.getUuids()) {
            const area = Main.extensionManager.lookup(uuid)?.stateObj?.DesktopIconsUsableArea;
            if (area?._extensionUUID !== DESKTOP_ICONS_ID || (this._desktopAreas.has(area) && !force))
                continue;
            // Keyed by monitor index. Some versions also accept -1 for the
            // primary monitor, but not all of them.
            area.setMarginsForExtension(this.uuid, {
                [this._monitorIndex()]: {top, bottom: 0, left: 0, right: 0},
            });
            this._desktopAreas.add(area);
        }
    }

    _releaseDesktopIcons() {
        for (const area of this._desktopAreas ?? [])
            area.setMarginsForExtension(this.uuid, null);
        this._desktopAreas = null;
    }

    // ---------- Clock ----------

    _setupClock() {
        this._interfaceSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._clock = new GnomeDesktop.WallClock();
        this._connect(this._clock, 'notify::clock', () => this._syncClock());
        this._connect(this._interfaceSettings, 'changed::clock-format', () => this._syncClock());
        this._syncClock();
    }

    _syncClock() {
        const now = GLib.DateTime.new_now_local();
        const is12h = this._interfaceSettings.get_string('clock-format') === '12h';
        const time = now.format(is12h ? '%-l:%M %p' : '%H:%M');
        this._compactTime.text = time;
        this._bigTime.text = time;
        this._compactDate.text = now.format('%a %-d %b');
        this._longDate.text = now.format('%A, %-d %B');
    }

    // ---------- Battery ----------

    _setupBattery() {
        this._compactBattery.hide();
        this._batteryColumn.hide();
        this._power = new DisplayDeviceProxy(
            Gio.DBus.system,
            'org.freedesktop.UPower',
            '/org/freedesktop/UPower/devices/DisplayDevice',
            (proxy, error) => {
                if (error) {
                    console.error(`Dynamic Island: could not connect to UPower: ${error.message}`);
                    return;
                }
                if (!this._island)
                    return;
                this._connect(proxy, 'g-properties-changed', () => this._syncBattery());
                this._syncBattery();
            });
    }

    _syncBattery() {
        const p = this._power;
        if (!p || !this._island)
            return;

        const present = p.IsPresent && p.Type === UPower.DeviceKind.BATTERY;
        this._compactBattery.visible = present;
        this._batteryColumn.visible = present;
        if (!present)
            return;

        const pct = Math.round(p.Percentage);
        const charging = p.State === UPower.DeviceState.CHARGING;
        const full = p.State === UPower.DeviceState.FULLY_CHARGED ||
            (charging && pct === 100);
        const low = !charging && !full && pct <= 20;
        // ios: the moment it is plugged in, and the low-battery pulse.
        if (this._ios) {
            if (charging && this._wasCharging === false)
                this._showCharging(pct);
            this._wasCharging = charging;
            this._syncLowPulse(low);
        }

        const level = Math.min(100, 10 * Math.floor(pct / 10));
        let suffix = '';
        if (full)
            suffix = '-charged';
        else if (charging)
            suffix = '-charging';
        this._compactBatteryIcon.icon_name = `battery-level-${full ? 100 : level}${suffix}-symbolic`;
        // ios (Umut's sketch): only the green percentage; a bolt in front while charging.
        if (this._ios) {
            this._compactBatteryIcon.visible = charging;
            this._compactBatteryIcon.icon_name = 'battery-level-100-charging-symbolic';
        }
        // Translators: battery percentage, e.g. "78%". Use %% for the percent sign.
        const pctText = fmt(_('%d%%'), pct);
        this._compactBatteryLabel.text = pctText;
        this._bigBattery.text = pctText;

        for (const actor of [this._compactBattery, this._bigBattery]) {
            actor.remove_style_class_name('dynada-low');
            actor.remove_style_class_name('dynada-charging');
            if (low)
                actor.add_style_class_name('dynada-low');
            else if (charging)
                actor.add_style_class_name('dynada-charging');
        }

        this._batteryState.text = this._batteryStateText(p, charging, full);
    }

    _batteryStateText(p, charging, full) {
        if (full)
            return _('Fully charged');
        if (charging) {
            return p.TimeToFull > 0
                ? fmt(_('Charging, full in %s'), this._formatDuration(p.TimeToFull))
                : _('Charging');
        }
        if (p.State === UPower.DeviceState.PENDING_CHARGE)
            return _('Plugged in, not charging');
        return p.TimeToEmpty > 0
            ? fmt(_('%s left'), this._formatDuration(p.TimeToEmpty))
            : _('On battery');
    }

    _formatDuration(seconds) {
        const minutes = Math.round(seconds / 60);
        const h = Math.floor(minutes / 60);
        const m = minutes % 60;
        if (h === 0)
            return fmt(_('%d min'), m);
        return m === 0 ? fmt(_('%d h'), h) : fmt(_('%d h %d min'), h, m);
    }

    // ---------- Volume ----------

    _setupVolume() {
        this._control = getMixerControl();
        this._connect(this._control, 'default-sink-changed', () => this._bindSink());
        this._connect(this._control, 'state-changed', () => this._bindSink());
        const toggleMute = () => {
            if (this._sink)
                this._sink.change_is_muted(!this._sink.is_muted);
        };
        // Two sliders drive the same sink: the control center's and the one under the music.
        this._volumeControls = [
            {row: this._volumeRow, slider: this._slider, mute: this._muteButton, label: this._volumeLabel},
            {row: this._mediaVolumeRow, slider: this._mediaSlider, mute: this._mediaMuteButton, label: this._mediaVolumeLabel},
        ].filter(c => c.slider);
        for (const c of this._volumeControls) {
            this._connect(c.slider, 'notify::value', () => this._onSliderChanged(c.slider));
            this._connect(c.mute, 'clicked', toggleMute);
        }
        this._bindSink();
    }

    _bindSink() {
        this._unbindSink();
        this._sink = this._control.get_default_sink();
        // Quick settings bring their own volume slider.
        this._volumeRow.visible = !!this._sink && !this._qsAdopter;
        if (this._mediaVolumeRow)
            this._mediaVolumeRow.visible = !!this._sink;
        if (!this._sink)
            return;
        this._sinkIds = [
            this._sink.connect('notify::volume', () => this._syncVolume()),
            this._sink.connect('notify::is-muted', () => this._syncVolume()),
        ];
        this._syncVolume();
    }

    _unbindSink() {
        if (this._sink && this._sinkIds)
            this._sinkIds.forEach(id => this._sink.disconnect(id));
        this._sink = null;
        this._sinkIds = null;
    }

    _syncVolume() {
        const max = this._control.get_vol_max_norm();
        const value = this._sink.is_muted ? 0 : Math.min(1, this._sink.volume / max);

        this._syncingVolume = true;
        for (const c of this._volumeControls)
            c.slider.value = value;
        this._syncingVolume = false;

        let icon = 'audio-volume-muted-symbolic';
        if (value > 0.66)
            icon = 'audio-volume-high-symbolic';
        else if (value > 0.33)
            icon = 'audio-volume-medium-symbolic';
        else if (value > 0)
            icon = 'audio-volume-low-symbolic';
        for (const c of this._volumeControls) {
            c.mute.child.icon_name = icon;
            c.label.text = `${Math.round(value * 100)}`;
        }
    }

    _onSliderChanged(slider = this._slider) {
        if (this._syncingVolume || !this._sink)
            return;
        const volume = slider.value * this._control.get_vol_max_norm();
        this._sink.volume = volume;
        if (volume < 1) {
            if (!this._sink.is_muted)
                this._sink.change_is_muted(true);
        } else if (this._sink.is_muted) {
            this._sink.change_is_muted(false);
        }
        this._sink.push_volume();
    }

    // ---------- Media ----------

    _setupMedia() {
        this._media = new MediaWatcher(() => this._syncMedia());
        const withPlayer = action => () => {
            const entry = this._media.current();
            if (entry)
                action(entry);
        };
        this._connect(this._playButton, 'clicked', withPlayer(e => this._media.playPause(e)));
        this._connect(this._nextButton, 'clicked', withPlayer(e => this._media.next(e)));
        this._connect(this._prevButton, 'clicked', withPlayer(e => this._media.previous(e)));
        this._connect(this._artButton, 'clicked', withPlayer(e => this._media.raise(e)));
        this._syncMedia();
    }

    _syncMedia() {
        if (!this._island || !this._media)
            return;
        const entry = this._media.current();
        const info = entry ? this._media.info(entry) : null;
        this._mediaEntry = entry;
        this._mediaLength = info?.length ?? 0;

        const artIcon = info?.artUrl
            ? new Gio.FileIcon({file: Gio.File.new_for_uri(squareArt(info.artUrl))})
            : null;
        this._mediaCard?.sync(info, artIcon);

        // ios: the wing shows a note, or the wave while playing (it stops when nothing plays, or
        // while the island is hidden, so it never keeps the shell busy for nothing).
        if (this._musicWave) {
            const playing = Boolean(info?.playing) && !this._hidden;
            this._bubbleIcon.visible = !playing;
            if (playing && !this._musicWave._frameId)
                this._musicWave.start(() => 0.75);
            else if (!playing)
                this._musicWave.stop();
        } else if (artIcon) {
            this._bubbleIcon.gicon = artIcon;
            this._bubbleIcon.icon_size = this._pill - 2 * BORDER;
        } else if (info?.app) {
            this._bubbleIcon.gicon = info.app.get_icon();
            this._bubbleIcon.icon_size = 20;
        } else {
            this._bubbleIcon.gicon = null;
            this._bubbleIcon.icon_name = 'audio-x-generic-symbolic';
            this._bubbleIcon.icon_size = 16;
        }
        if (info?.playing)
            this._right.add_style_pseudo_class('playing');
        else
            this._right.remove_style_pseudo_class('playing');

        // Media view: cover art fills the square; otherwise a smaller icon on a tile.
        if (artIcon)
            this._art.gicon = artIcon;
        else if (info?.app)
            this._art.gicon = info.app.get_icon();
        else
            this._art.gicon = new Gio.ThemedIcon({name: 'audio-x-generic-symbolic'});
        this._art.icon_size = artIcon ? ART_SIZE : 36;
        if (artIcon)
            this._artButton.remove_style_class_name('dynada-art-empty');
        else
            this._artButton.add_style_class_name('dynada-art-empty');

        // Rows fade instead of hiding, so the view keeps one height whatever is
        // playing and the island does not resize when the track changes.
        const show = (actor, visible) => {
            actor.opacity = visible ? 255 : 0;
            actor.reactive = visible;
        };
        this._mediaTitle.text = info ? info.title || info.appName : _('Nothing is playing');
        this._mediaArtist.text = info?.artist || ' ';
        this._mediaApp.text = (info && info.title && info.appName) || ' ';

        // Nothing to control: the buttons stay, dimmed, so the view keeps its shape.
        this._transport.opacity = info ? 255 : 90;
        this._transport.reactive = !!info;
        this._prevButton.reactive = !!info?.canPrevious;
        this._nextButton.reactive = !!info?.canNext;
        this._prevButton.opacity = info?.canPrevious ? 255 : 90;
        this._nextButton.opacity = info?.canNext ? 255 : 90;
        this._playButton.child.icon_name = info?.playing
            ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';

        show(this._progressRow, this._mediaLength > 0);
        this._syncPosition();
    }

    _startPositionPolling() {
        if (this._positionTimeout)
            return;
        this._positionTimeout = this._timeout(1000, () => {
            this._syncPosition();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _syncPosition() {
        const entry = this._mediaEntry;
        if (!entry || this._mediaLength <= 0 || this._mode !== 'media')
            return;
        this._media.position(entry, position => {
            if (!this._island || entry !== this._mediaEntry)
                return;
            if (position < 0) {
                this._progressRow.opacity = 0;
                return;
            }
            this._progress.value = Math.min(1, position / this._mediaLength);
            this._elapsed.text = formatTime(position);
            this._remaining.text = `-${formatTime(this._mediaLength - position)}`;
        });
    }

    // ---------- Quick settings ----------

    // GNOME's quick settings become the island's control center: every item
    // (GNOME's and other extensions') is sorted into a module, and a toggle's
    // menu opens as a page of its own. See quicksettings.js.
    _adoptQuickSettings() {
        const adopter = new QuickSettingsAdopter({
            containers: {
                system: this._ccSystem,
                sliders: this._ccSlidersHolder ?? this._ccSliders,
                connectivity: this._ccConnectHolder ?? this._ccConnect,
                tiles: this._ccTilesHolder ?? this._ccTiles,
                extra: this._ccExtra,
            },
            detail: this._detailBox,
            onMenuOpened: () => {
                if (this._hidden)
                    this._setHidden(false);
                this._open('detail');
            },
            onMenuClosed: () => {
                if (this._mode !== 'detail')
                    return;
                this._open('controls');
                if (!this._anyHover())
                    this._scheduleCollapse();
            },
            onChanged: () => this._syncModules(),
        });
        if (!adopter.available)
            return;
        this._qsAdopter = adopter;
        this._volumeRow.hide();

        // Anything that opens or closes quick settings (Super+S, the settings
        // and lock buttons) opens or closes the island instead. The indicator
        // stays in the hidden panel, so the panel's own calls would do nothing.
        const menu = adopter.menu;
        const open = () => {
            if (this._hidden)
                this._setHidden(false);
            this._open('controls');
        };
        menu.open = open;
        menu.toggle = () => (this._mode === 'controls' || this._mode === 'detail' ? this._close() : open());
        menu.close = animate => {
            adopter.closeMenu(animate);
            if (this._mode === 'controls' || this._mode === 'detail')
                this._close();
        };
        Main.panel.toggleQuickSettings = () => menu.toggle();
        Main.panel.closeQuickSettings = () => menu.close();
    }

    // Empty modules take no room.
    _syncModules() {
        this._status?.rescan();
        const on = key => this._settings.get_boolean(key);
        const used = box => box.get_children().some(c => c.visible);
        this._connectRound?.sync();
        this._tilesRound?.sync();
        this._ccConnect.visible = on('show-connectivity') &&
            (this._connectRound ? this._connectRound.used : used(this._ccConnect));
        this._slidersRound?.sync();
        this._ccSliders.visible = on('show-sliders') &&
            (this._slidersRound ? this._slidersRound.used : used(this._ccSliders));
        this._ccTiles.visible = on('show-tiles') && (this._tilesRound ? this._tilesRound.used : used(this._ccTiles));
        this._ccSystem.visible = used(this._ccSystem);
        const side = this._mediaCard?.actor ?? this._apps.actor;
        side.visible = this._mediaCard ? true : on('show-apps');
        this._ccTop.visible = this._ccConnect.visible || side.visible;
    }

    _releaseQuickSettings() {
        const adopter = this._qsAdopter;
        if (!adopter)
            return;
        this._qsAdopter = null;
        adopter.destroy();
        delete adopter.menu.open;
        delete adopter.menu.toggle;
        delete adopter.menu.close;
        delete Main.panel.toggleQuickSettings;
        delete Main.panel.closeQuickSettings;
    }

    // ---------- Panel indicators ----------

    _panelBoxes() {
        return [Main.panel._leftBox, Main.panel._centerBox, Main.panel._rightBox];
    }

    _adoptPanel() {
        this._panelAdopted = true;
        Main.panel.hide();
        // Other extensions (e.g. Blur my Shell) put their own actors in the panel box.
        // Collapse it to zero height and clip it, so nothing is left on screen and no
        // space is reserved at the top.
        const panelBox = Main.layoutManager.panelBox;
        this._panelBoxClip = panelBox.clip_to_allocation;
        panelBox.clip_to_allocation = true;
        panelBox.height = 0;
        // The layout manager resets the panel box size when monitors change.
        this._connect(Main.layoutManager, 'monitors-changed', () => {
            panelBox.height = 0;
        });
        // If another extension shows the panel again, hide it again.
        this._connect(Main.panel, 'notify::visible', () => {
            if (Main.panel.visible && !this._panelIdle) {
                this._panelIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                    this._timeouts.delete(this._panelIdle);
                    this._panelIdle = 0;
                    Main.panel.hide();
                    return GLib.SOURCE_REMOVE;
                });
                this._timeouts.add(this._panelIdle);
            }
        });

        for (const box of this._panelBoxes()) {
            box.get_children().forEach((child, i) => this._adopt(child, box, i));
            // Extensions enabled after us land in the island too.
            this._connect(box, 'child-added', () => this._queueAdopt());
        }
    }

    _queueAdopt() {
        if (this._adoptIdle)
            return;
        this._adoptIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._timeouts.delete(this._adoptIdle);
            this._adoptIdle = 0;
            for (const box of this._panelBoxes()) {
                for (const child of box.get_children())
                    this._adopt(child, box, box.get_children().indexOf(child));
            }
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.add(this._adoptIdle);
    }

    // index: position in the panel box, used to put it back in order on disable.
    _adopt(container, box, index) {
        const [role, indicator] = Object.entries(Main.panel.statusArea)
            .find(([, i]) => i?.container === container) ?? [];
        if (SKIPPED_ROLES.includes(role) || (role === 'quickSettings' && this._qsAdopter))
            return;

        // Adding an actor to a new parent shows it; keep hidden indicators hidden.
        const visible = container.visible;
        box.remove_child(container);

        // Naming the slot "panel" keeps the theme's #panel .panel-button icon and
        // label styles. The tile look (background, hover, open menu) is the slot's;
        // the button's own theme background is switched off with an inline style,
        // which beats every theme rule, hover included.
        const slot = new St.Bin({name: 'panel', style_class: 'dynada-slot', child: container,
            clip_to_allocation: true});
        container.visible = visible;
        const record = {container, box, index, slot, ids: []};
        this._slots.push(record);
        this._tray.add_child(slot);
        record.ids.push([container, container.connect('notify::visible', () => this._syncTray())]);
        this._syncTray();

        const button = indicator ?? container.get_child?.();
        if (button instanceof St.Widget) {
            record.button = button;
            record.buttonStyle = button.style;
            button.style = `${button.style ?? ''} background-color: transparent; box-shadow: none; ` +
                'border: none; border-radius: 14px; transition-duration: 0;';
            const syncHover = () => {
                if (button.hover)
                    slot.add_style_pseudo_class('hover');
                else
                    slot.remove_style_pseudo_class('hover');
            };
            record.ids.push([button, button.connect('notify::hover', syncHover)]);
        }

        // Its menu, and any menu it swaps in later, gets the glass look, and the
        // tile stays lit while the menu is open.
        if (indicator) {
            const watchMenu = () => {
                const menu = indicator.menu;
                if (!menu?.connect)
                    return;
                this._glassMenus?.add(menu);
                record.menu?.disconnect(record.menuOpenId);
                record.menu = menu;
                record.menuOpenId = menu.connect('open-state-changed', (_m, open) => {
                    if (open)
                        slot.add_style_pseudo_class('active');
                    else
                        slot.remove_style_pseudo_class('active');
                });
            };
            watchMenu();
            record.indicator = indicator;
            record.menuSetId = indicator.connect('menu-set', watchMenu);
            record.indicatorDestroyId = indicator.connect('destroy', () => {
                record.indicator = null;
                record.button = null;
                record.menu = null;
            });
        }

        // Drop the empty slot if the indicator is moved elsewhere or destroyed.
        record.removedId = slot.connect('child-removed', () => {
            // At shell shutdown the island is destroyed with the indicators in
            // it; they are gone too, so there is nothing to disconnect.
            if (this._releasing || this._stripGone)
                return;
            this._disconnectSlot(record);
            this._slots = this._slots.filter(r => r !== record);
            slot.destroy();
            this._syncTray();
        });
    }

    // An empty tray would still leave a gap in the view.
    _syncTray() {
        this._tray.visible = this._settings.get_boolean('show-tray') &&
            this._slots.some(r => r.container.visible);
    }

    _disconnectSlot(record) {
        for (const [obj, id] of record.ids)
            obj.disconnect(id);
        record.ids = [];
        if (record.button)
            record.button.style = record.buttonStyle;
        if (record.menu) {
            record.menu.disconnect(record.menuOpenId);
            record.menu = null;
        }
        if (record.indicator) {
            record.indicator.disconnect(record.menuSetId);
            record.indicator.disconnect(record.indicatorDestroyId);
            record.indicator = null;
        }
    }

    _releasePanel() {
        if (!this._panelAdopted)
            return;
        this._panelAdopted = false;
        this._releasing = true;
        for (const r of this._slots) {
            r.slot.disconnect(r.removedId);
            this._disconnectSlot(r);
            const visible = r.container.visible;
            r.slot.set_child(null);
            const index = Math.min(r.index, r.box.get_n_children());
            r.box.insert_child_at_index(r.container, index);
            r.container.visible = visible;
        }
        this._slots = [];
        this._releasing = false;
        const panelBox = Main.layoutManager.panelBox;
        panelBox.height = -1;
        panelBox.clip_to_allocation = this._panelBoxClip;
        Main.panel.show();
    }
}
