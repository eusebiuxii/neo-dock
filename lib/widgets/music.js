// SPDX-License-Identifier: GPL-2.0-or-later
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';

import {concentricRadii} from '../background.js';
import {findAudioStream} from '../appAudio.js';
import {CoverLoader} from '../cover.js';
import {MediaPlayers} from '../mpris.js';
import {ALL_AUDIO, TRACK_FADE_MS, Visualizer} from '../visualizer.js';

const MENU_COVER_SIZE = 72;
const MENU_COVER_RADIUS = 10;
// App icons rarely fill their whole square, so a full-size cover would look too big.
const COVER_SCALE = 0.9;
const VOLUME_STEP = 0.05;
const MIN_TITLE_WIDTH = 60;
// Between two tracks, many players stop, pause or even disappear for a moment,
// and send the new cover late. Changes only count when they last longer than this.
const TRACK_CHANGE_MS = 3000;
const QUIT_CHECK_MS = 250;
const LATE_DETAILS_MS = 800;
// Web players can take seconds to send a cover. A song that still has none by
// then really has none, and must not keep the cover of the song before it.
const KEEP_COVER_MS = 10000;
const VISUALIZER_STOP_MS = 1500;
const AUDIO_SOURCE_DELAY_MS = 100;
const LOOP_ICONS = {
    None: 'media-playlist-repeat-symbolic',
    Playlist: 'media-playlist-repeat-symbolic',
    Track: 'media-playlist-repeat-song-symbolic',
};

// Shared by the docks on all monitors, and kept while the screen is locked, so
// that every problem is only announced once until the visualizer works again.
const announcedProblems = new Set();

function announceProblem(problem, details, notify) {
    console.warn(`Neo Dock: visualizer: cava ${problem}${details ? `: ${details}` : ''}`);
    if (announcedProblems.has(problem))
        return;
    announcedProblems.add(problem);
    // After a refresh, it should be known whether that helped.
    const retry = () => announcedProblems.clear();
    if (problem === 'missing') {
        notify(_('The music visualizer needs cava'),
            _('Install the “cava” package, then refresh the dock.'), retry);
    } else {
        notify(_('The music visualizer stopped working'), details
            ? _('cava reported: %s').replace('%s', () => details)
            : _('cava quit without giving a reason.'), retry);
    }
}

function formatTime(microseconds) {
    const total = Math.max(0, Math.floor(microseconds / 1000000));
    const pad = value => String(value).padStart(2, '0');
    const [hours, minutes, seconds] =
        [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60];
    return hours ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

function iconButton(iconName, name, onClick, styleClass = '') {
    const button = new St.Button({
        style_class: `neo-dock-media-button ${styleClass}`,
        child: new St.Icon({icon_name: iconName}),
        accessible_name: name,
        can_focus: true,
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
    });
    button.connect('clicked', onClick);
    return button;
}

/** One picture of a cover: an image, or else an app's icon or a music note. */
const CoverLayer = GObject.registerClass(
class NeoDockCoverLayer extends St.Bin {
    _init(path, app) {
        super._init({
            style_class: 'neo-dock-cover',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                gicon: app?.get_icon() ?? null,
                fallback_icon_name: 'audio-x-generic-symbolic',
                visible: !path,
            }),
        });
        this.path = path;
    }

    setShape({size, radius, margin}) {
        const image = this.path
            ? `background-image: url("file://${this.path}"); background-size: cover;` : '';
        this.child.icon_size = Math.round(size * 0.7);
        this.style = `width: ${size}px; height: ${size}px; ` +
            `margin: ${margin}px; border-radius: ${radius}px; ${image}`;
    }
});

/** Album cover with rounded corners. New pictures fade in over the last one. */
const Cover = GObject.registerClass(
class NeoDockCover extends St.Widget {
    _init() {
        super._init({layout_manager: new Clutter.BinLayout()});
        this._shape = {size: 0, radius: 0, margin: 0};
        this._path = null;
        this._app = null;
        this._layer = new CoverLayer(null, null);
        this.add_child(this._layer);
    }

    setShape(size, radius, margin = 0) {
        this._shape = {size, radius, margin};
        this._removeOldLayers();
        this._layer.setShape(this._shape);
    }

    setImage(path, app) {
        if (path === this._path && app === this._app)
            return;
        this._path = path;
        this._app = app;

        this._removeOldLayers();
        const old = this._layer;
        this._layer = new CoverLayer(path, app);
        this._layer.setShape(this._shape);
        this.add_child(this._layer);
        if (!this.mapped) {
            this._removeOldLayers();
            return;
        }

        this._layer.opacity = 0;
        this._layer.ease({
            opacity: 255,
            duration: TRACK_FADE_MS,
            mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
            onComplete: () => this._removeOldLayers(),
        });
        // An image hides what is below it, but an icon does not.
        if (!path) {
            old.ease({
                opacity: 0,
                duration: TRACK_FADE_MS,
                mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
            });
        }
    }

    _removeOldLayers() {
        for (const layer of this.get_children()) {
            if (layer !== this._layer)
                layer.destroy();
        }
        this._layer.remove_transition('opacity');
        this._layer.opacity = 255;
    }
});

class MusicMenu extends PopupMenu.PopupMenu {
    constructor(source, settings, openPreferences, onBeforeOpen) {
        super(source, 0.5, St.Side.BOTTOM);
        this.actor.add_style_class_name('neo-dock-music-menu');
        this._settings = settings;
        this._onBeforeOpen = onBeforeOpen;
        this._player = null;
        this._tickId = 0;
        this._dragging = false;

        const step = settings.get_int('music-seek-step');
        this._cover = new Cover();
        this._cover.setShape(MENU_COVER_SIZE, MENU_COVER_RADIUS);
        this._title = new St.Label({style_class: 'neo-dock-menu-title'});
        this._artist = new St.Label({style_class: 'neo-dock-menu-artist'});
        this._album = new St.Label({style_class: 'neo-dock-menu-artist'});
        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        for (const label of [this._title, this._artist, this._album]) {
            label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            text.add_child(label);
        }
        this._addRow([this._cover, text], 'neo-dock-menu-header');

        this._elapsed = new St.Label({style_class: 'neo-dock-menu-time'});
        this._total = new St.Label({style_class: 'neo-dock-menu-time'});
        this._elapsed.y_align = this._total.y_align = Clutter.ActorAlign.CENTER;
        this._slider = new Slider(0);
        this._slider.x_expand = true;
        this._slider.connect('drag-begin', () => (this._dragging = true));
        this._slider.connect('drag-end', () => {
            this._dragging = false;
            this._player?.setPosition(this._slider.value * this._player.length);
        });
        this._sliderChangedId = this._slider.connect('notify::value', () => {
            if (!this._player)
                return;
            const position = this._slider.value * this._player.length;
            this._elapsed.text = formatTime(position);
            // Scrolling and arrow keys move the slider without a drag.
            if (!this._dragging)
                this._player.setPosition(position);
        });
        this._progress = this._addRow([this._elapsed, this._slider, this._total]);

        this._shuffle = iconButton('media-playlist-shuffle-symbolic', _('Shuffle'),
            () => this._player?.toggleShuffle());
        this._back = iconButton('media-seek-backward-symbolic',
            _('Back %d seconds').replace('%d', step), () => this._seek(-step));
        this._previous = iconButton('media-skip-backward-symbolic', _('Previous'),
            () => this._player?.previous());
        this._play = iconButton('media-playback-start-symbolic', _('Play'),
            () => this._player?.playPause(), 'primary');
        this._next = iconButton('media-skip-forward-symbolic', _('Next'),
            () => this._player?.next());
        this._forward = iconButton('media-seek-forward-symbolic',
            _('Forward %d seconds').replace('%d', step), () => this._seek(step));
        this._loop = iconButton(LOOP_ICONS.None, _('Repeat'), () => this._player?.cycleLoop());
        this._addRow([
            this._shuffle, this._back, this._previous, this._play,
            this._next, this._forward, this._loop,
        ], 'neo-dock-menu-controls').child.x_align = Clutter.ActorAlign.CENTER;

        this._volumeIcon = new St.Icon({
            style_class: 'neo-dock-menu-volume-icon', y_align: Clutter.ActorAlign.CENTER,
        });
        this._volumeSlider = new Slider(0);
        this._volumeSlider.x_expand = true;
        this._volumeSlider.accessible_name = _('Volume');
        this._volumeDragging = false;
        this._volumeSlider.connect('drag-begin', () => (this._volumeDragging = true));
        this._volumeSlider.connect('drag-end', () => (this._volumeDragging = false));
        this._volumeChangedId = this._volumeSlider.connect('notify::value', () => {
            this._player?.setVolume(this._volumeSlider.value);
            this._syncVolumeIcon();
        });
        this._volumeRow = this._addRow([this._volumeIcon, this._volumeSlider]);

        this._playersHeader = new PopupMenu.PopupSeparatorMenuItem(_('Players'));
        this.addMenuItem(this._playersHeader);
        this._playersSection = new PopupMenu.PopupMenuSection();
        this.addMenuItem(this._playersSection);

        this.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._openItem = this.addAction('', () => this._player?.raise());
        this.addAction(_('Widget Settings'), openPreferences);

        this.connect('open-state-changed', (_menu, open) => {
            this._stopTicking();
            if (!open)
                return;
            this._updatePosition();
            this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                this._updatePosition();
                return GLib.SOURCE_CONTINUE;
            });
        });
        Main.uiGroup.add_child(this.actor);
        this.actor.hide();
    }

    open(animate) {
        // Not kept up to date while it is closed.
        this._onBeforeOpen();
        super.open(animate);
    }

    _addRow(children, styleClass = '') {
        const item = new PopupMenu.PopupBaseMenuItem({
            activate: false, hover: false, can_focus: false,
        });
        const box = new St.BoxLayout({
            style_class: `neo-dock-menu-row ${styleClass}`,
            x_expand: true,
        });
        children.forEach(child => box.add_child(child));
        item.add_child(box);
        item.child = box;
        this.addMenuItem(item);
        return item;
    }

    _seek(seconds) {
        this._player?.seekBy(seconds);
        this._updatePosition();
    }

    // Only there for players whose own volume can be changed.
    _syncVolume() {
        const volume = this._player?.volume ?? null;
        this._volumeRow.visible = volume !== null;
        if (volume === null || this._volumeDragging || this._player.isChangingVolume)
            return;
        this._volumeSlider.block_signal_handler(this._volumeChangedId);
        this._volumeSlider.value = volume;
        this._volumeSlider.unblock_signal_handler(this._volumeChangedId);
        this._syncVolumeIcon();
    }

    _syncVolumeIcon() {
        const {value} = this._volumeSlider;
        const level = ['muted', 'low', 'medium', 'high'][Math.ceil(value * 3)];
        this._volumeIcon.icon_name = `audio-volume-${level}-symbolic`;
    }

    _setSlider(value) {
        this._slider.block_signal_handler(this._sliderChangedId);
        this._slider.value = value;
        this._slider.unblock_signal_handler(this._sliderChangedId);
    }

    async _updatePosition() {
        const player = this._player;
        if (!player?.length || this._dragging)
            return;
        const position = await player.getPosition();
        // The menu may have closed or moved to another player in the meantime.
        if (!this._tickId || player !== this._player || this._dragging)
            return;
        this._setSlider(Math.clamp(position / player.length, 0, 1));
        this._elapsed.text = formatTime(position);
    }

    sync(players, coverPath, fallbackApp) {
        const player = this._player = players.current;
        if (!player || player.isStopped) {
            // Stays as it is until the user closes it, but there is nothing left to control.
            for (const button of [this._shuffle, this._back, this._previous, this._play,
                this._next, this._forward, this._loop])
                this._setEnabled(button, false);
            this._slider.reactive = false;
            this._volumeRow.visible = false;
            if (player)
                this._syncPlayers(players);
            return;
        }
        for (const button of [this._shuffle, this._play, this._loop])
            this._setEnabled(button, true);

        this._cover.setImage(coverPath, fallbackApp);
        this._title.text = player.title || player.name;
        this._artist.text = player.artist;
        this._artist.visible = player.artist !== '';
        this._album.text = player.album;
        this._album.visible = player.album !== '';

        this._progress.visible = player.length > 0;
        this._slider.reactive = player.canSeek;
        this._total.text = formatTime(player.length);
        this._syncVolume();

        this._play.child.icon_name = player.isPlaying
            ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
        this._play.accessible_name = player.isPlaying ? _('Pause') : _('Play');
        this._setEnabled(this._previous, player.canGoPrevious);
        this._setEnabled(this._next, player.canGoNext);
        this._setEnabled(this._back, player.canSeek);
        this._setEnabled(this._forward, player.canSeek);
        this._setToggle(this._shuffle, player.shuffle !== null, player.shuffle);
        this._setToggle(this._loop, player.loop !== null, player.loop !== 'None');
        this._loop.child.icon_name = LOOP_ICONS[player.loop] ?? LOOP_ICONS.None;

        this._openItem.label.text = _('Open %s').replace('%s', player.name);
        this._syncPlayers(players);
        if (this._tickId)
            this._updatePosition();
    }

    _setEnabled(button, enabled) {
        button.reactive = enabled;
        button.can_focus = enabled;
        button.opacity = enabled ? 255 : 90;
    }

    _setToggle(button, available, on) {
        button.visible = available;
        button.checked = available && on;
    }

    _syncPlayers(players) {
        const all = players.all;
        this._playersHeader.visible = this._playersSection.actor.visible = all.length > 1;
        const key = all.map(player => `${player.busName}${player === this._player}`).join();
        if (key === this._playersKey)
            return;
        this._playersKey = key;
        this._playersSection.removeAll();
        for (const player of all) {
            const item = this._playersSection.addAction(player.name, () => players.choose(player));
            item.setOrnament(player === this._player
                ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
        }
    }

    _stopTicking() {
        if (this._tickId)
            GLib.source_remove(this._tickId);
        this._tickId = 0;
    }

    destroy() {
        this._stopTicking();
        super.destroy();
    }
}

/**
 * A dock widget. Every widget has:
 * - `active`: whether it has something to show right now
 * - `label`: text for the hover label
 * - `iconUnits`: how many icon-sized parts it contains
 * - `setIconSize()` and `setDockShown()`
 * - `setMaxLength()`: asks it to leave out what does not fit, or Infinity for no limit
 * Errors in its own callbacks go to `onError`, after which the dock removes it.
 * Smaller problems can be shown with `onNotice(title, body, onRefresh)`.
 */
export const MusicWidget = GObject.registerClass({
    Properties: {
        'active': GObject.ParamSpec.boolean('active', null, null,
            GObject.ParamFlags.READABLE, false),
        'label': GObject.ParamSpec.string('label', null, null,
            GObject.ParamFlags.READABLE, ''),
    },
}, class NeoDockMusicWidget extends St.BoxLayout {
    _init({settings, onError, onNotice, ...options}) {
        super._init({
            style_class: 'neo-dock-widget',
            reactive: true,
            track_hover: true,
        });
        this._settings = settings;
        this._onError = onError;
        this._onNotice = onNotice;
        this._active = false;
        this._label = '';
        this._dockShown = false;
        this._timeouts = new Map();
        this._shownPlayer = null;
        this._settledDetails = null;
        this._coverFiles = null;
        this._scroll = 0;

        this.connect('destroy', () => this._onDestroy());
        try {
            this._build(options);
        } catch (error) {
            // Half-built, but it may already listen to signals.
            this.destroy();
            throw error;
        }
    }

    _build({iconSize, tileRadius, openPreferences, onMenuToggled}) {
        const {_settings: settings} = this;
        this._buildContent(tileRadius);
        this.setIconSize(iconSize);

        this._menu = new MusicMenu(
            this._button, settings, openPreferences, () => this._syncMenu());
        this._menuManager = new PopupMenu.PopupMenuManager(this._button);
        this._menuManager.addMenu(this._menu);
        this._menu.connect('open-state-changed', this._guard((_menu, open) => {
            onMenuToggled(open);
            if (!this._players)
                return;
            this._button.checked = open;
            this._sync();
        }));

        this._covers = new CoverLoader();
        this._followApp = settings.get_string('music-player') !== '';
        if (this._followApp && this._visualizer) {
            this._visualizer.setSource(null);
            Volume.getMixerControl().connectObject(
                'stream-added', this._guard(() => this._syncAudioSource()),
                'stream-removed', this._guard(() => this._syncAudioSource()), this);
        }
        // Closing the player's last window does not always end the player, and a web
        // app may open while its browser is playing already.
        Shell.AppSystem.get_default().connectObject('app-state-changed', this._guard(() => {
            if (this._active || this._followApp)
                this._sync();
        }), this);
        this._players = new MediaPlayers(
            settings.get_string('music-player'), this._guard(() => this._sync()));

        this.connect('scroll-event', this._guard((_actor, event) => this._onScroll(event)));
    }

    _guard(callback) {
        return (...args) => {
            try {
                return callback(...args);
            } catch (error) {
                this._onError(error);
                return false;
            }
        };
    }

    get active() {
        return this._active;
    }

    get label() {
        return this._label;
    }

    get iconUnits() {
        return this._cover ? 1 : 0;
    }

    _buildContent(tileRadius) {
        const get = key => this._settings.get_boolean(key);
        const box = new St.BoxLayout({style_class: 'neo-dock-widget-box'});
        this._button = new St.Button({
            style_class: 'neo-dock-widget-button',
            style: `border-radius: ${tileRadius}px;`,
            button_mask: St.ButtonMask.PRIMARY | St.ButtonMask.MIDDLE,
            can_focus: true,
            child: box,
            y_expand: true,
        });
        this.add_child(this._button);

        if (get('music-show-cover')) {
            this._cover = new Cover();
            box.add_child(this._cover);
        }
        if (get('music-show-title')) {
            this._title = new St.Label({style_class: 'neo-dock-widget-title'});
            this._artist = new St.Label({style_class: 'neo-dock-widget-artist'});
            const text = this._text = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                y_align: Clutter.ActorAlign.CENTER,
                style: `width: ${this._settings.get_int('music-title-width')}px;`,
            });
            for (const label of [this._title, this._artist]) {
                label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                text.add_child(label);
            }
            box.add_child(text);
        }
        if (get('music-show-visualizer')) {
            this._visualizer = new Visualizer({
                bars: this._settings.get_int('music-visualizer-bars'),
                style: this._settings.get_string('music-visualizer-style'),
                response: this._settings.get_string('music-visualizer-response'),
                color: this._settings.get_string('music-visualizer-color'),
                frameRate: this._settings.get_enum('music-visualizer-frame-rate'),
                onWorking: () => {
                    announcedProblems.clear();
                    this._visualizer.show();
                },
                onProblem: (...problem) => this._onVisualizerProblem(...problem).catch(this._onError),
                onError: this._onError,
            });
            this._visualizer.x_align = Clutter.ActorAlign.CENTER;
            this._visualizer.y_align = Clutter.ActorAlign.CENTER;
            box.add_child(this._visualizer);
        }
        // Never leave an empty widget behind when everything is turned off.
        if (box.get_n_children() === 0) {
            this._cover = new Cover();
            box.add_child(this._cover);
        }

        if (get('music-show-controls')) {
            this._previous = iconButton('media-skip-backward-symbolic', _('Previous'),
                () => this._players.current?.previous());
            this._play = iconButton('media-playback-start-symbolic', _('Play'),
                () => this._players.current?.playPause());
            this._next = iconButton('media-skip-forward-symbolic', _('Next'),
                () => this._players.current?.next());
            for (const button of [this._previous, this._play, this._next])
                this.add_child(button);
        }

        this._button.connect('clicked', this._guard((_button, mouseButton) =>
            this._runAction(this._settings.get_string(mouseButton === Clutter.BUTTON_MIDDLE
                ? 'music-middle-click' : 'music-click'))));
        this._button.connect('popup-menu', this._guard(() => this._menu.open()));
        const rightClick = new Clutter.ClickGesture({
            required_button: Clutter.BUTTON_SECONDARY,
            recognize_on_press: true,
        });
        rightClick.connect('recognize',
            this._guard(() => this._runAction(this._settings.get_string('music-right-click'))));
        this._button.add_action(rightClick);
        const longPress = new Clutter.LongPressGesture();
        longPress.connect('recognize', this._guard(() => this._menu.open()));
        this._button.add_action(longPress);
    }

    setIconSize(size) {
        this._iconSize = size;
        const coverSize = Math.round(size * COVER_SCALE);
        const margin = Math.floor((size - coverSize) / 2);
        const radius = Math.max(4, concentricRadii(size).icon - margin);
        this._cover?.setShape(coverSize, radius, margin);
        this._visualizer?.setHeight(Math.round(size * 0.75));
    }

    /** Shortens the title, then drops it, then the buttons. All of it is in the menu too. */
    setMaxLength(maxLength) {
        const buttons = [this._previous, this._play, this._next].filter(Boolean);
        const setTitleWidth = width => {
            this._text?.set_style(`width: ${width}px;`);
            this._text?.set({visible: width > 0});
        };
        const excess = () => this.get_preferred_width(-1)[1] - maxLength;

        const titleWidth = this._settings.get_int('music-title-width');
        setTitleWidth(titleWidth);
        buttons.forEach(button => button.show());
        if (this._text && excess() > 0) {
            const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
            const width = Math.floor(titleWidth - excess() / scale);
            setTitleWidth(width >= MIN_TITLE_WIDTH ? width : 0);
        }
        // Without a cover or visualizer, the title was the only thing to click.
        if (this._text && !this._text.visible && !this._cover && !this._visualizer)
            setTitleWidth(MIN_TITLE_WIDTH);
        if (excess() > 0)
            buttons.forEach(button => button.hide());
    }

    setDockShown(shown) {
        this._dockShown = shown;
        this._syncVisualizer();
    }

    _runAction(action) {
        const player = this._players.current;
        if (action === 'menu')
            this._menu.toggle();
        else if (action === 'play-pause')
            player?.playPause();
        else if (action === 'next')
            player?.next();
        else if (action === 'open-app')
            player?.raise();
    }

    _onScroll(event) {
        const action = this._settings.get_string('music-scroll');
        if (action === 'dock')
            return Clutter.EVENT_PROPAGATE;
        if (event.get_flags() & Clutter.EventFlags.FLAG_POINTER_EMULATED)
            return Clutter.EVENT_STOP;

        const direction = event.get_scroll_direction();
        let amount = {
            [Clutter.ScrollDirection.UP]: 1,
            [Clutter.ScrollDirection.DOWN]: -1,
        }[direction] ?? 0;
        if (direction === Clutter.ScrollDirection.SMOOTH)
            amount = -event.get_scroll_delta()[1];

        if (action === 'volume') {
            this._changeVolume(amount * VOLUME_STEP);
            return Clutter.EVENT_STOP;
        }
        this._scroll += amount;
        if (Math.abs(this._scroll) >= 1) {
            if (this._scroll > 0)
                this._players.current?.next();
            else
                this._players.current?.previous();
            this._scroll = 0;
        }
        return Clutter.EVENT_STOP;
    }

    _changeVolume(change) {
        const control = Volume.getMixerControl();
        const sink = control.get_default_sink();
        if (!sink || change === 0)
            return;
        const max = control.get_vol_max_norm();
        const volume = Math.clamp(sink.volume + change * max, 0, Math.max(max, sink.volume));
        if (change > 0 && sink.is_muted)
            sink.change_is_muted(false);
        sink.volume = volume;
        sink.push_volume();
    }

    _setTimeout(name, delay, callback) {
        if (this._timeouts.has(name))
            return;
        this._timeouts.set(name, GLib.timeout_add_once(GLib.PRIORITY_DEFAULT, delay, () => {
            this._timeouts.delete(name);
            this._guard(callback)();
        }));
    }

    _clearTimeout(name) {
        const id = this._timeouts.get(name);
        if (id)
            GLib.source_remove(id);
        this._timeouts.delete(name);
    }

    _sync() {
        // Destroying the widget also closes its menu, which ends up here.
        if (!this._players)
            return;
        const player = this._players.current;
        if (this._isChangingTrack(player)) {
            this._setTimeout('track-change', TRACK_CHANGE_MS, () => {
                this._shownPlayer = null;
                this._sync();
            });
            this._setTimeout('quit-check', QUIT_CHECK_MS, () => this._sync());
            return;
        }
        this._clearTimeout('track-change');
        this._clearTimeout('quit-check');

        const wasActive = this._active;
        this._syncActive(player);
        this._shownPlayer = this._active ? player : null;
        if (player && !player.isStopped) {
            this._syncDetails(player, wasActive);
            if (this._play) {
                this._play.child.icon_name = player.isPlaying
                    ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
                this._previous.reactive = player.canGoPrevious;
                this._previous.opacity = player.canGoPrevious ? 255 : 90;
                this._next.reactive = player.canGoNext;
                this._next.opacity = player.canGoNext ? 255 : 90;
            }
        }
        if (this._menu.isOpen)
            this._syncMenu();
        this._syncVisualizer();
    }

    _syncMenu() {
        this._menu.sync(this._players, this._coverFiles?.[this._menuCoverSize] ?? null,
            this._fallbackApp);
    }

    // The player on show stopped or went away, and nothing else took over.
    _isChangingTrack(player) {
        const shown = this._shownPlayer;
        return shown !== null && !player?.isPlaying && !shown.hasQuit &&
            (shown.isStopped || !this._players.all.includes(shown));
    }

    _syncActive(player) {
        if (player?.isPlaying) {
            this._clearTimeout('pause');
            this._setActive(true);
        } else if (!player || player.isStopped || player.hasQuit) {
            this._clearTimeout('pause');
            // The menu keeps it in place. Closing the menu comes back here.
            if (!this._menu.isOpen)
                this._setActive(false);
        } else if (this._settings.get_string('music-visibility') === 'open') {
            this._setActive(true);
        } else if (this._active && !this._menu.isOpen) {
            // Stay for a while, so that pausing does not take away the play button.
            const delay = this._settings.get_int('music-pause-timeout') * 1000;
            this._setTimeout('pause', Math.max(delay, TRACK_CHANGE_MS), () => {
                if (this._menu.isOpen)
                    return;
                this._shownPlayer = null;
                this._setActive(false);
                this._syncVisualizer();
            });
        }
    }

    // Keeps the old title and cover until the new ones are there, instead of
    // showing a placeholder in between.
    _syncDetails(player, wasActive) {
        const {title, coverUrl} = player;
        const details = [player.busName, title, player.album, coverUrl].join('\n');
        if (details !== this._pendingDetails) {
            this._clearTimeout('details');
            this._clearTimeout('cover');
            this._pendingDetails = details;
        }
        if (title || !wasActive || details === this._settledDetails) {
            this._syncText(player);
        } else {
            this._setTimeout('details', LATE_DETAILS_MS, () => {
                this._settledDetails = details;
                this._sync();
            });
        }

        if (coverUrl) {
            this._loadCover(player, details, wasActive).catch(this._onError);
        } else {
            this._coverKey = null;
            this._covers.cancel();
            this._waitForCover(wasActive);
        }
    }

    _setActive(active) {
        if (active === this._active)
            return;
        this._active = active;
        this.notify('active');
    }

    _syncText(player) {
        const title = player.title || player.name;
        if (this._title) {
            this._title.text = title;
            this._artist.text = player.artist;
            this._artist.visible = player.artist !== '';
        }
        const label = [title, player.artist].filter(Boolean).join(' – ');
        if (label !== this._label) {
            this._label = label;
            this._button.accessible_name = label;
            this.notify('label');
        }
    }

    get _fallbackApp() {
        return this._settings.get_string('music-missing-cover') === 'player'
            ? this._players.current?.app ?? null : null;
    }

    _showCover(cover) {
        this._clearTimeout('cover');
        this._coverFiles = cover?.files ?? null;
        this._cover?.setImage(cover?.files[this._coverSize] ?? null, this._fallbackApp);
        if (this._settings.get_string('music-visualizer-color') === 'cover')
            this._visualizer?.setColor(cover?.color ?? null);
        if (this._menu.isOpen)
            this._syncMenu();
    }

    // Leaves the last cover in place for a while, in case the new one is only late.
    _waitForCover(wasActive) {
        if (!wasActive || !this._coverFiles) {
            this._showCover(null);
            return;
        }
        const keep = this._settings.get_string('music-missing-cover') === 'keep';
        this._setTimeout('cover', keep ? KEEP_COVER_MS : LATE_DETAILS_MS,
            () => this._showCover(null));
    }

    async _loadCover(player, key, wasActive) {
        if (key === this._coverKey)
            return;
        this._coverKey = key;

        // In real pixels, so that covers stay sharp on scaled displays.
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor *
            Math.max(this.get_resource_scale(), 1);
        const size = this._coverSize = Math.ceil(this._iconSize * scale);
        this._menuCoverSize = Math.ceil(MENU_COVER_SIZE * scale);

        const cover = await this._covers.load(player.coverUrl, [size, this._menuCoverSize]);
        if (key !== this._coverKey || !this._players)
            return;
        if (cover)
            this._showCover(cover);
        else
            this._waitForCover(wasActive);
    }

    _syncVisualizer() {
        const visible = this._active && this._dockShown;
        if (visible && !this._players.current?.isPlaying) {
            // Without sound the bars fall on their own, so there is no rush.
            this._setTimeout('visualizer', VISUALIZER_STOP_MS,
                () => this._visualizer?.setRunning(false));
            return;
        }
        this._clearTimeout('visualizer');
        if (visible)
            this._syncAudioSource();
        this._visualizer?.setRunning(visible);
    }

    // With one app picked in the settings, the visualizer only listens to that app.
    _syncAudioSource() {
        if (!this._followApp || !this._visualizer || !this._active || !this._dockShown)
            return;
        // Apps announce several changes at once, and get their stream ready meanwhile.
        this._setTimeout('audio-source', AUDIO_SOURCE_DELAY_MS,
            () => this._findAudioSource().catch(this._onError));
    }

    async _findAudioSource() {
        this._audioCancellable?.cancel();
        const cancellable = this._audioCancellable = new Gio.Cancellable();
        const player = this._players.current;
        const source = player ? await findAudioStream(player, cancellable) : null;
        if (!cancellable.is_cancelled())
            this._visualizer.setSource(source);
    }

    async _onVisualizerProblem(problem, details, source) {
        // An app's sound may have ended before cava got to it, which is no problem.
        if (problem === 'failed' && source !== ALL_AUDIO) {
            const player = this._players?.current;
            const current = player ? await findAudioStream(player, new Gio.Cancellable()) : null;
            if (!this._players || current !== source)
                return;
        }
        if (!this._players)
            return;
        // The rest of the widget is still useful, unless there is nothing else in it.
        if (!this._cover && !this._title && !this._play) {
            this._onError(new Error(`cava ${problem}${details ? `: ${details}` : ''}`));
            return;
        }
        this._visualizer.hide();
        announceProblem(problem, details, this._onNotice);
    }

    _onDestroy() {
        for (const id of this._timeouts.values())
            GLib.source_remove(id);
        this._timeouts.clear();
        this._audioCancellable?.cancel();
        this._coverKey = null;
        // Any of these may be missing if building the widget failed.
        this._players?.destroy();
        this._players = null;
        this._covers?.destroy();
        this._menu?.destroy();
        this._menu = null;
    }
});
