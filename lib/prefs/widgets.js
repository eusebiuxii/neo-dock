// SPDX-License-Identifier: GPL-2.0-or-later
import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {buildMusicSettings} from './music.js';

/**
 * The widgets in the settings window. `build(settings)` returns the groups for
 * the widget's own page. The widgets themselves are listed in ../widgets/index.js.
 */
export function widgetPages() {
    return [
        {
            title: _('Music'),
            description: _('Album cover, visualizer and playback controls'),
            icon: 'audio-x-generic-symbolic',
            enabledKey: 'music-enabled',
            build: buildMusicSettings,
        },
    ];
}
