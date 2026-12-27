// SPDX-License-Identifier: GPL-2.0-or-later
import {MusicWidget} from './music.js';

/** Widgets in dock order. Settings starting with `prefix` only affect that widget. */
export const WIDGETS = [
    {enabledKey: 'music-enabled', prefix: 'music-', Widget: MusicWidget},
];
