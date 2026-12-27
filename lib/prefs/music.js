// SPDX-License-Identifier: GPL-2.0-or-later
import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {findCava} from '../cavaPath.js';
import {webAppId} from '../webApps.js';
import {comboRow, newGroup, spinRow, switchRow} from './rows.js';

const PREFIX = 'org.mpris.MediaPlayer2.';

function enableWith(settings, key, rows) {
    rows.forEach(row => settings.bind(key, row, 'sensitive', Gio.SettingsBindFlags.GET));
}

function playerProperty(busName, property) {
    try {
        return Gio.DBus.session.call_sync(busName, '/org/mpris/MediaPlayer2',
            'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', ['org.mpris.MediaPlayer2', property]),
            null, Gio.DBusCallFlags.NONE, 300, null).recursiveUnpack()[0];
    } catch {
        return '';
    }
}

// Offers the players that are open right now, installed web apps and the saved choice.
function playerRow(settings) {
    const options = [['', _('Any app')]];
    const [names] = Gio.DBus.session.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus',
        'org.freedesktop.DBus', 'ListNames', null, null,
        Gio.DBusCallFlags.NONE, -1, null).deepUnpack();
    for (const name of names) {
        if (!name.startsWith(PREFIX) || name === `${PREFIX}playerctld`)
            continue;
        const identity = playerProperty(name, 'Identity');
        const id = playerProperty(name, 'DesktopEntry') || identity || name.slice(PREFIX.length);
        if (!options.some(([value]) => value === id))
            options.push([id, identity || id]);
    }
    const installed = Gio.AppInfo.get_all().map(
        info => [info.get_id()?.replace(/\.desktop$/, ''), info.get_name(), info.get_commandline()]);
    const webApps = installed.filter(([, , command]) => webAppId(command));
    webApps.sort(([, a], [, b]) => a.localeCompare(b));
    options.push(...webApps.map(([id, name]) => [id, name]));
    const saved = settings.get_string('music-player');
    if (!options.some(([value]) => value === saved))
        options.push([saved, installed.find(([id]) => id === saved)?.[1] ?? saved]);
    return comboRow(settings, 'music-player', _('Music app'), options,
        _('Not listed? Play something in it, then reopen this page.'));
}

function behaviorGroup(settings) {
    const group = newGroup(_('Behavior'));
    const timeout = spinRow(settings, 'music-pause-timeout',
        _('Stay after pausing (seconds)'), 0, 600, 5);
    group.add(comboRow(settings, 'music-visibility', _('Show it'), [
        ['playing', _('While something plays')],
        ['open', _('While a player is open')],
    ]));
    group.add(timeout);
    group.add(playerRow(settings));

    const sync = () => (timeout.visible = settings.get_string('music-visibility') === 'playing');
    settings.connect('changed::music-visibility', sync);
    sync();
    return group;
}

function contentsGroup(settings) {
    const group = newGroup(_('Contents'));
    const width = spinRow(settings, 'music-title-width', _('Title width'), 60, 400, 10);
    const missing = comboRow(settings, 'music-missing-cover', _('While a cover is loading'), [
        ['keep', _('Keep the last cover')],
        ['default', _('Show a music note')],
        ['player', _("Show the player's icon")],
    ], _('Songs without a cover get the music note or icon'));
    group.add(switchRow(settings, 'music-show-cover', _('Album cover')));
    group.add(missing);
    group.add(switchRow(settings, 'music-show-title', _('Title and artist')));
    group.add(width);
    group.add(switchRow(settings, 'music-show-controls', _('Playback buttons')));
    enableWith(settings, 'music-show-cover', [missing]);
    enableWith(settings, 'music-show-title', [width]);
    return group;
}

function visualizerGroup(settings) {
    const group = newGroup(_('Visualizer'),
        _('Reacts to everything you hear, or only to the music app if you picked one.'));
    if (!findCava()) {
        const missing = new Adw.ActionRow({
            title: _('The bars cannot move: cava is not installed'),
            subtitle: _('Install the “cava” package, then pause and resume the music.'),
        });
        missing.add_prefix(new Gtk.Image({icon_name: 'dialog-warning-symbolic'}));
        missing.add_css_class('warning');
        group.add(missing);
    }
    const rows = [
        comboRow(settings, 'music-visualizer-style', _('Style'), [
            ['mirrored', _('Centered bars')], ['bars', _('Bars')], ['wave', _('Wave')],
        ]),
        comboRow(settings, 'music-visualizer-response', _('Response'), [
            ['snappy', _('Fast')], ['balanced', _('Balanced')], ['smooth', _('Smooth')],
        ]),
        comboRow(settings, 'music-visualizer-frame-rate', _('Frame rate'), [
            ['fps-60', _('60 per second')], ['fps-30', _('30 per second')],
        ], _('30 uses less processor time')),
        comboRow(settings, 'music-visualizer-color', _('Color'), [
            ['cover', _('From the cover')], ['accent', _('Accent color')], ['text', _('White')],
        ]),
        spinRow(settings, 'music-visualizer-bars', _('Bars'), 4, 32, 1),
    ];
    group.add(switchRow(settings, 'music-show-visualizer', _('Visualizer')));
    rows.forEach(row => group.add(row));
    enableWith(settings, 'music-show-visualizer', rows);
    return group;
}

function actionsGroup(settings) {
    const group = newGroup(_('Actions'), _('A long press always opens the menu.'));
    const clicks = [
        ['play-pause', _('Play or pause')], ['next', _('Next track')],
        ['open-app', _('Open the player')], ['menu', _('Open the menu')],
        ['none', _('Do nothing')],
    ];
    group.add(comboRow(settings, 'music-click', _('Click'), clicks));
    group.add(comboRow(settings, 'music-right-click', _('Right-click'), clicks));
    group.add(comboRow(settings, 'music-middle-click', _('Middle-click'), clicks));
    group.add(comboRow(settings, 'music-scroll', _('Scroll'), [
        ['volume', _('Change the volume')], ['track', _('Change the track')],
        ['dock', _('Same as the rest of the dock')],
    ]));
    group.add(spinRow(settings, 'music-seek-step', _('Seek step (seconds)'), 1, 120, 5));
    return group;
}

export function buildMusicSettings(settings) {
    return [
        behaviorGroup(settings), contentsGroup(settings),
        visualizerGroup(settings), actionsGroup(settings),
    ];
}
