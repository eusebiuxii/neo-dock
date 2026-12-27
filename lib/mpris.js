// SPDX-License-Identifier: GPL-2.0-or-later
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import {startsBrowser, webAppId} from './webApps.js';

const PREFIX = 'org.mpris.MediaPlayer2.';
const PATH = '/org/mpris/MediaPlayer2';
// Mirrors whichever player was used last, so it would show up twice.
const IGNORED = `${PREFIX}playerctld`;

const RootProxy = Gio.DBusProxy.makeProxyWrapper(`
<node><interface name="org.mpris.MediaPlayer2">
  <method name="Raise"/>
  <property name="CanRaise" type="b" access="read"/>
  <property name="Identity" type="s" access="read"/>
  <property name="DesktopEntry" type="s" access="read"/>
</interface></node>`);

const PlayerProxy = Gio.DBusProxy.makeProxyWrapper(`
<node><interface name="org.mpris.MediaPlayer2.Player">
  <method name="Next"/>
  <method name="Previous"/>
  <method name="PlayPause"/>
  <method name="Seek"><arg direction="in" type="x"/></method>
  <method name="SetPosition">
    <arg direction="in" type="o"/><arg direction="in" type="x"/>
  </method>
  <property name="PlaybackStatus" type="s" access="read"/>
  <property name="LoopStatus" type="s" access="readwrite"/>
  <property name="Shuffle" type="b" access="readwrite"/>
  <property name="Volume" type="d" access="readwrite"/>
  <property name="Metadata" type="a{sv}" access="read"/>
  <property name="CanGoNext" type="b" access="read"/>
  <property name="CanGoPrevious" type="b" access="read"/>
  <property name="CanSeek" type="b" access="read"/>
</interface></node>`);

const VOLUME_CHECK_MS = 700;

const NEXT_LOOP = {None: 'Playlist', Playlist: 'Track', Track: 'None'};

function ignoreErrors(promise) {
    // The player may quit or refuse at any time; there is nothing to recover.
    promise.catch(error => console.debug(`Neo Dock: ${error.message}`));
}

/**
 * A web app picked as the music app. Browsers have a single player for all of
 * their pages and do not tell which page it is, so its windows have to do.
 */
class WebApp {
    static lookup(id) {
        const app = id ? Shell.AppSystem.get_default().lookup_app(`${id}.desktop`) : null;
        const command = app?.get_app_info()?.get_commandline();
        return webAppId(command) ? new WebApp(app, command) : null;
    }

    constructor(app, command) {
        this.app = app;
        this._command = command;
        this._id = webAppId(command);
    }

    _hasWindow(window) {
        return Shell.WindowTracker.get_default().get_window_app(window) === this.app ||
            (window.get_wm_class() ?? '').includes(this._id);
    }

    get isOpen() {
        return global.get_window_actors().some(actor => this._hasWindow(actor.meta_window));
    }

    runsIn(player) {
        return startsBrowser(this._command, player.browserNames);
    }

    /** Whether the sound comes from this web app rather than another page. */
    isPlaying(player) {
        const windows = global.get_window_actors().map(actor => actor.meta_window);
        const own = windows.filter(window => this._hasWindow(window));
        if (own.length === 0)
            return false;
        const {title} = player;
        const shows = window => title !== '' && (window.title ?? '').includes(title);
        // Some web apps never show the title, so only another window can rule it out.
        return own.some(shows) || !windows.some(window => !own.includes(window) && shows(window));
    }
}

class Player {
    constructor(busName, onChanged, webApp = null) {
        this._webApp = webApp;
        this.busName = busName;
        this.lastPlayed = 0;
        this.ready = false;
        this._onChanged = onChanged;
        this._cancellable = new Gio.Cancellable();
        this.pid = 0;
        this._hadWindows = false;
        Gio.DBus.session.call('org.freedesktop.DBus', '/org/freedesktop/DBus',
            'org.freedesktop.DBus', 'GetConnectionUnixProcessID',
            new GLib.Variant('(s)', [busName]), new GLib.VariantType('(u)'),
            Gio.DBusCallFlags.NONE, -1, this._cancellable, (connection, result) => {
                try {
                    [this.pid] = connection.call_finish(result).deepUnpack();
                } catch {
                    // Gone again already, or not telling.
                }
            });

        this._volumeCheckId = 0;
        this._volumeBefore = null;
        this._volumeWorks = false;
        this._checkVolumeSupport();

        let pending = 2;
        const onReady = (_proxy, error) => {
            if (error || this._cancellable.is_cancelled())
                return;
            if (--pending > 0)
                return;
            this.ready = true;
            this._player.connectObject('g-properties-changed', () => this._changed(), this);
            this._changed();
        };
        this._root = new RootProxy(Gio.DBus.session, busName, PATH, onReady, this._cancellable);
        this._player = new PlayerProxy(Gio.DBus.session, busName, PATH, onReady, this._cancellable);
    }

    destroy() {
        this._cancellable.cancel();
        this._player.disconnectObject(this);
        if (this._volumeCheckId)
            GLib.source_remove(this._volumeCheckId);
        this._volumeCheckId = 0;
        this._onChanged = null;
    }

    _changed() {
        this._syncWindows();
        if (this.isPlaying)
            this.lastPlayed = GLib.get_monotonic_time();
        this._onChanged?.();
    }

    // Players send all kinds of malformed metadata, so check every type.
    _meta(key, type) {
        const value = this._player.Metadata?.[key]?.recursiveUnpack?.();
        return typeof value === type ? value : null;
    }

    get isPlaying() {
        return this._player.PlaybackStatus === 'Playing';
    }

    get isStopped() {
        // Browsers go on being "paused", but with nothing, after closing a tab.
        return !this.isPlaying && (this._player.PlaybackStatus !== 'Paused' ||
            !(this.title || this.artist || this.coverUrl));
    }

    /** Whether the app itself was closed, or closed all of its windows. */
    get hasQuit() {
        if (this.pid && !GLib.file_test(`/proc/${this.pid}`, GLib.FileTest.EXISTS))
            return true;
        return !this._syncWindows() && this._hadWindows;
    }

    _syncWindows() {
        const hasWindows = this._webApp?.isOpen ?? (this.app?.get_n_windows() ?? 0) > 0;
        this._hadWindows ||= hasWindows;
        return hasWindows;
    }

    get browserNames() {
        return [this._root.DesktopEntry, this.busName.slice(PREFIX.length).split('.')[0]];
    }

    /** Names the app may use for its audio. */
    get audioNames() {
        return [this._root.Identity, this._root.DesktopEntry, this.app?.get_name(),
            this.busName.slice(PREFIX.length).split('.')[0]].filter(Boolean);
    }

    get title() {
        return this._meta('xesam:title', 'string') ?? '';
    }

    get artist() {
        const artists = this._meta('xesam:artist', 'object');
        if (Array.isArray(artists))
            return artists.filter(artist => typeof artist === 'string' && artist).join(', ');
        return this._meta('xesam:artist', 'string') ?? '';
    }

    get album() {
        return this._meta('xesam:album', 'string') ?? '';
    }

    get coverUrl() {
        return this._meta('mpris:artUrl', 'string') ?? '';
    }

    /** Track length in microseconds, or 0 when unknown. */
    get length() {
        return Math.max(0, Number(this._meta('mpris:length', 'number') ?? 0));
    }

    get id() {
        return this._root.DesktopEntry || this._root.Identity || this.busName.slice(PREFIX.length);
    }

    get app() {
        if (this._webApp)
            return this._webApp.app;
        const entry = this._root.DesktopEntry;
        return entry ? Shell.AppSystem.get_default().lookup_app(`${entry}.desktop`) : null;
    }

    get name() {
        return this.app?.get_name() ?? this._root.Identity ?? this.id;
    }

    get canGoNext() {
        return this._player.CanGoNext ?? false;
    }

    get canGoPrevious() {
        return this._player.CanGoPrevious ?? false;
    }

    get canSeek() {
        return this._player.CanSeek ?? false;
    }

    /** true, false, or null when the player has no shuffle. */
    get shuffle() {
        return this._player.Shuffle ?? null;
    }

    /** 'None', 'Playlist', 'Track', or null when the player cannot repeat. */
    get loop() {
        return this._player.LoopStatus ?? null;
    }

    /** The player's own volume from 0 to 1, or null when it cannot be changed. */
    get volume() {
        const volume = this._player.Volume;
        return this._volumeWorks && typeof volume === 'number' ? Math.clamp(volume, 0, 1) : null;
    }

    /** Whether a new volume was sent and may not be confirmed yet. */
    get isChangingVolume() {
        return this._volumeCheckId !== 0;
    }

    // Browsers always claim to be at full volume. What gives them away is that
    // they do not describe the property as one that can be written.
    _checkVolumeSupport() {
        Gio.DBus.session.call(this.busName, PATH, 'org.freedesktop.DBus.Introspectable',
            'Introspect', null, new GLib.VariantType('(s)'), Gio.DBusCallFlags.NONE, -1,
            this._cancellable, (connection, result) => {
                try {
                    const [xml] = connection.call_finish(result).deepUnpack();
                    const property = Gio.DBusNodeInfo.new_for_xml(xml)
                        .lookup_interface('org.mpris.MediaPlayer2.Player')?.lookup_property('Volume');
                    this._volumeWorks = Boolean(
                        property?.flags & Gio.DBusPropertyInfoFlags.WRITABLE);
                } catch {
                    this._volumeWorks = false;
                }
                if (this.ready && this._volumeWorks)
                    this._onChanged?.();
            });
    }

    setVolume(volume) {
        this._volumeBefore ??= this.volume;
        const value = new GLib.Variant('d', volume);
        this._player.set_cached_property('Volume', value);
        this._callProperties('Set', new GLib.Variant('(ssv)',
            ['org.mpris.MediaPlayer2.Player', 'Volume', value]), () => {});

        if (this._volumeCheckId)
            GLib.source_remove(this._volumeCheckId);
        this._volumeCheckId = GLib.timeout_add_once(GLib.PRIORITY_DEFAULT, VOLUME_CHECK_MS, () => {
            this._volumeCheckId = 0;
            this._confirmVolume(volume, this._volumeBefore);
            this._volumeBefore = null;
        });
    }

    // Some players accept a new volume and then ignore it, or do not announce it.
    _confirmVolume(wanted, before) {
        this._callProperties('Get', new GLib.Variant('(ss)',
            ['org.mpris.MediaPlayer2.Player', 'Volume']), reply => {
            const actual = reply?.recursiveUnpack()[0];
            // Another change is under way by now.
            if (this.isChangingVolume)
                return;
            if (typeof actual !== 'number') {
                this._volumeWorks = false;
            } else {
                const ignored = Math.abs(actual - before) < 0.005 && Math.abs(wanted - before) > 0.02;
                this._volumeWorks = !ignored;
                this._player.set_cached_property('Volume', new GLib.Variant('d', actual));
            }
            this._onChanged?.();
        });
    }

    /** Calls back with the reply, or null if there is none. */
    _callProperties(method, parameters, callback) {
        Gio.DBus.session.call(this.busName, PATH, 'org.freedesktop.DBus.Properties', method,
            parameters, null, Gio.DBusCallFlags.NONE, 1000, this._cancellable,
            (connection, result) => {
                let reply = null;
                try {
                    reply = connection.call_finish(result);
                } catch {
                    // The player quit or refused.
                }
                if (!this._cancellable.is_cancelled())
                    callback(reply);
            });
    }

    playPause() {
        ignoreErrors(this._player.PlayPauseAsync());
    }

    next() {
        ignoreErrors(this._player.NextAsync());
    }

    previous() {
        ignoreErrors(this._player.PreviousAsync());
    }

    seekBy(seconds) {
        ignoreErrors(this._player.SeekAsync(seconds * 1000000));
    }

    setPosition(microseconds) {
        const track = this._meta('mpris:trackid', 'string');
        if (track && GLib.Variant.is_object_path(track)) {
            ignoreErrors(this._player.SetPositionAsync(track, Math.round(microseconds)));
        } else {
            this.getPosition().then(now =>
                ignoreErrors(this._player.SeekAsync(Math.round(microseconds - now))));
        }
    }

    toggleShuffle() {
        this._player.Shuffle = !this.shuffle;
    }

    cycleLoop() {
        this._player.LoopStatus = NEXT_LOOP[this.loop] ?? 'None';
    }

    raise() {
        if (this.app)
            this.app.activate();
        else if (this._root.CanRaise)
            ignoreErrors(this._root.RaiseAsync());
    }

    /** Position is never announced over D-Bus, so it has to be asked for. */
    getPosition() {
        return new Promise(resolve => {
            Gio.DBus.session.call(this.busName, PATH,
                'org.freedesktop.DBus.Properties', 'Get',
                new GLib.Variant('(ss)', ['org.mpris.MediaPlayer2.Player', 'Position']),
                new GLib.VariantType('(v)'), Gio.DBusCallFlags.NONE, 1000, this._cancellable,
                (connection, result) => {
                    try {
                        const [position] = connection.call_finish(result).recursiveUnpack();
                        resolve(Number(position) || 0);
                    } catch {
                        resolve(0);
                    }
                });
        });
    }
}

/** Follows every media player on the session bus and picks the one to show. */
export class MediaPlayers {
    constructor(onlyId, onChanged) {
        this._onlyId = onlyId;
        this._webApp = WebApp.lookup(onlyId);
        this._onChanged = onChanged;
        this._players = new Map();
        this._chosen = null;
        this._cancellable = new Gio.Cancellable();

        this._ownerId = Gio.DBus.session.signal_subscribe(
            'org.freedesktop.DBus', 'org.freedesktop.DBus', 'NameOwnerChanged',
            '/org/freedesktop/DBus', 'org.mpris.MediaPlayer2',
            Gio.DBusSignalFlags.MATCH_ARG0_NAMESPACE,
            (_connection, _sender, _path, _iface, _signal, parameters) => {
                const [name, , newOwner] = parameters.deepUnpack();
                this._remove(name);
                if (newOwner)
                    this._add(name);
                this._onChanged?.();
            });
        Gio.DBus.session.call('org.freedesktop.DBus', '/org/freedesktop/DBus',
            'org.freedesktop.DBus', 'ListNames', null, new GLib.VariantType('(as)'),
            Gio.DBusCallFlags.NONE, -1, this._cancellable, (connection, result) => {
                try {
                    const [names] = connection.call_finish(result).deepUnpack();
                    names.forEach(name => this._add(name));
                } catch (error) {
                    if (!error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.warn(`Neo Dock: cannot list media players: ${error.message}`);
                }
            });
    }

    destroy() {
        this._onChanged = null;
        this._cancellable.cancel();
        Gio.DBus.session.signal_unsubscribe(this._ownerId);
        this._players.forEach(player => player.destroy());
        this._players.clear();
    }

    _add(name) {
        if (!name.startsWith(PREFIX) || name === IGNORED || this._players.has(name))
            return;
        this._players.set(name, new Player(name, () => this._onChanged?.(), this._webApp));
    }

    _remove(name) {
        this._players.get(name)?.destroy();
        this._players.delete(name);
        if (this._chosen === name)
            this._chosen = null;
    }

    get all() {
        return [...this._players.values()].filter(player => player.ready && this._isWanted(player));
    }

    _isWanted(player) {
        if (this._webApp)
            return this._webApp.runsIn(player) && this._webApp.isPlaying(player);
        return !this._onlyId || player.id === this._onlyId;
    }

    /** The player picked in the menu, else a playing one, else the last one that played. */
    get current() {
        const rank = player => [
            player.busName === this._chosen, player.isPlaying, !player.isStopped, player.lastPlayed];
        return this.all.sort((a, b) => {
            const [ranksA, ranksB] = [rank(a), rank(b)];
            const index = ranksA.findIndex((value, i) => value !== ranksB[i]);
            return index === -1 ? 0 : Number(ranksB[index]) - Number(ranksA[index]);
        })[0] ?? null;
    }

    choose(player) {
        this._chosen = player.busName;
        this._onChanged?.();
    }
}
