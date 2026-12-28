// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Widgets in dock order. Settings starting with `prefix` only affect that widget.
 * Their code is only loaded once it is needed, so that it never holds up the dock.
 */
export const WIDGETS = [
    {
        name: 'music',
        enabledKey: 'music-enabled',
        prefix: 'music-',
        load: async () => (await import('./music.js')).MusicWidget,
    },
];

/**
 * Loads the widgets that are turned on. After that, they have a `Widget` class.
 * Those that cannot be loaded are left out and passed to `onError`.
 */
export async function loadWidgets(settings, onError) {
    await Promise.all(WIDGETS.map(async widget => {
        if (widget.Widget || !settings.get_boolean(widget.enabledKey))
            return;
        try {
            widget.Widget = await widget.load();
        } catch (error) {
            onError(error, widget.name);
        }
    }));
}
