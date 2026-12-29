// SPDX-License-Identifier: GPL-2.0-or-later
import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
    addGroup, colorPickerRow, comboRow, expanderRow, percentRow, spinRow, switchRow,
} from './lib/prefs/rows.js';
import {widgetPages} from './lib/prefs/widgets.js';

export default class NeoDockPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;
        window.add(this._layoutPage(settings));
        window.add(this._hidingPage(settings));
        window.add(this._appsPage(settings));
        window.add(this._appearancePage(settings));
        window.add(this._widgetsPage(settings, window));
    }

    _layoutPage(settings) {
        const page = new Adw.PreferencesPage({
            title: _('Layout'), icon_name: 'view-grid-symbolic',
        });

        const place = addGroup(page, _('Monitor'));
        const monitor = this._monitorRow(settings);
        settings.bind('all-monitors', monitor, 'sensitive',
            Gio.SettingsBindFlags.GET | Gio.SettingsBindFlags.INVERT_BOOLEAN);
        place.add(switchRow(settings, 'all-monitors', _('Show on all monitors')));
        place.add(monitor);

        const size = addGroup(page, _('Size'));
        size.add(spinRow(settings, 'icon-size', _('Icon size'), 16, 128, 4,
            _('Icons shrink on each screen where the dock runs out of space')));
        const limit = percentRow(settings, 'length-limit', _('Length limit'), 30);
        settings.bind('extend', limit, 'sensitive',
            Gio.SettingsBindFlags.GET | Gio.SettingsBindFlags.INVERT_BOOLEAN);
        size.add(switchRow(settings, 'extend', _('Extend to the screen edges')));
        size.add(limit);
        return page;
    }

    _hidingPage(settings) {
        const page = new Adw.PreferencesPage({
            title: _('Hiding'), icon_name: 'view-reveal-symbolic',
        });

        const mode = addGroup(page, _('Visibility'));
        mode.add(comboRow(settings, 'visibility', _('Show the dock'), [
            ['smart', _('Unless a window covers it')],
            ['auto-hide', _('Only when revealed')],
            ['always', _('Always')],
        ]));
        const overlap = comboRow(settings, 'overlap', _('Hide for'), [
            ['all-windows', _('Any window')],
            ['focused-app', _('Windows of the focused app')],
            ['maximized', _('Maximized windows')],
        ]);
        mode.add(overlap);

        const reveal = addGroup(page, _('Revealing'));
        reveal.add(switchRow(settings, 'require-pressure', _('Push against the edge to reveal'),
            _('Avoids revealing the dock by accident')));
        const pressure = spinRow(settings, 'pressure-threshold', _('Pressure needed'), 10, 500, 10);
        const showDelay = spinRow(settings, 'show-delay', _('Reveal delay (ms)'), 0, 2000, 50);
        reveal.add(pressure);
        reveal.add(showDelay);
        reveal.add(switchRow(settings, 'reveal-in-fullscreen', _('Reveal over fullscreen windows')));

        const timing = addGroup(page, _('Timing'));
        timing.add(spinRow(settings, 'hide-delay', _('Hide delay (ms)'), 0, 2000, 50));
        timing.add(spinRow(settings, 'animation-time', _('Animation length (ms)'), 0, 1000, 50));

        const sync = () => {
            const visibility = settings.get_string('visibility');
            const needsPressure = settings.get_boolean('require-pressure');
            overlap.visible = visibility === 'smart';
            reveal.sensitive = visibility !== 'always';
            timing.sensitive = visibility !== 'always';
            pressure.visible = needsPressure;
            showDelay.visible = !needsPressure;
        };
        settings.connect('changed', sync);
        sync();
        return page;
    }

    _appsPage(settings) {
        const page = new Adw.PreferencesPage({
            title: _('Apps'), icon_name: 'view-app-grid-symbolic',
        });

        const shown = addGroup(page, _('Shown in the dock'));
        shown.add(switchRow(settings, 'show-pinned', _('Pinned apps')));
        shown.add(switchRow(settings, 'show-running', _('Running apps')));
        shown.add(switchRow(settings, 'show-labels', _('App names on hover')));

        const button = addGroup(page, _('App grid button'));
        button.add(switchRow(settings, 'show-apps-button', _('Show the button')));
        const first = switchRow(settings, 'apps-button-first', _('Put it first'));
        const back = comboRow(settings, 'apps-button-return', _('Clicking it again goes to'), [
            ['previous', _('Where you came from')],
            ['overview', _('The overview')],
            ['desktop', _('The desktop')],
        ]);
        for (const row of [first, back]) {
            settings.bind('show-apps-button', row, 'sensitive', Gio.SettingsBindFlags.GET);
            button.add(row);
        }

        const windows = addGroup(page, _('Windows'));
        windows.add(switchRow(settings, 'isolate-workspaces', _('Current workspace only')));
        windows.add(switchRow(settings, 'isolate-monitors', _("The dock's monitor only")));

        const actions = addGroup(page, _('Actions'),
            _('Middle-click or Ctrl+click opens a new window. Shift+click minimizes.'));
        actions.add(comboRow(settings, 'click-action', _('Click on the focused app'), [
            ['cycle', _('Switch between its windows')],
            ['minimize', _('Minimize')],
            ['focus', _('Do nothing')],
            ['new-window', _('Open a new window')],
        ]));
        actions.add(comboRow(settings, 'scroll-action', _('Scroll on the dock'), [
            ['workspace', _('Switch workspace')],
            ['cycle', _("Switch between an app's windows")],
            ['none', _('Do nothing')],
        ]));
        return page;
    }

    _appearancePage(settings) {
        const page = new Adw.PreferencesPage({
            title: _('Appearance'), icon_name: 'applications-graphics-symbolic',
        });

        const icons = addGroup(page, _('Icons'));
        icons.add(comboRow(settings, 'indicator', _('Running indicator'), [
            ['dots', _('Dots')], ['dashes', _('Dashes')],
            ['line', _('Line')], ['none', _('None')],
        ]));

        const sections = addGroup(page, _('Sections'));
        sections.add(switchRow(settings, 'show-separators', _('Lines between sections'),
            _('Separates pinned apps, running apps and widgets')));

        const corners = addGroup(page, _('Corners'),
            _('Without a custom radius, the corners follow the curve of the icons inside.'));
        corners.add(comboRow(settings, 'corner-shape', _('Shape'), [
            ['squircle', _('Squircle')], ['round', _('Round')],
        ]));
        const radiusRow = expanderRow(settings, 'custom-radius', _('Custom radius'));
        radiusRow.add_row(spinRow(settings, 'radius', _('Radius'), 0, 48, 1));
        corners.add(radiusRow);

        const background = addGroup(page, _('Background'),
            _('Leave both off to follow your shell theme or Blur My Shell.'));
        const opacityRow = expanderRow(settings, 'custom-opacity', _('Custom opacity'));
        opacityRow.add_row(percentRow(settings, 'opacity', _('Opacity'), 0));
        background.add(opacityRow);

        const colorRow = expanderRow(settings, 'custom-color', _('Custom color'));
        colorRow.add_row(colorPickerRow(settings, 'color', _('Color')));
        background.add(colorRow);
        return page;
    }

    // One entry per widget, each opening a page with that widget's settings.
    _widgetsPage(settings, window) {
        const page = new Adw.PreferencesPage({
            title: _('Widgets'), icon_name: 'application-x-addon-symbolic',
        });
        // Applies to all widgets.
        const place = addGroup(page, null);
        const mainOnly = switchRow(settings, 'widgets-main-only', _('Main monitor only'),
            _('When the dock is on all monitors, only show widgets on the primary one'));
        settings.bind('all-monitors', mainOnly, 'sensitive', Gio.SettingsBindFlags.GET);
        place.add(mainOnly);

        const list = addGroup(page, null, _('Widgets sit at the end of the dock.'));
        for (const widget of widgetPages()) {
            const row = new Adw.ActionRow({
                title: widget.title, subtitle: widget.description, activatable: true,
            });
            const state = new Gtk.Label({css_classes: ['dim-label']});
            const sync = () => (state.label = settings.get_boolean(widget.enabledKey)
                ? _('On') : _('Off'));
            settings.connect(`changed::${widget.enabledKey}`, sync);
            sync();
            row.add_prefix(new Gtk.Image({icon_name: widget.icon}));
            row.add_suffix(state);
            row.add_suffix(new Gtk.Image({icon_name: 'go-next-symbolic'}));
            row.connect('activated', () => window.push_subpage(this._widgetSubpage(widget)));
            list.add(row);
        }
        return page;
    }

    _widgetSubpage(widget) {
        // With its own settings object, so that nothing of the page stays behind when it closes.
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage();
        const main = addGroup(page, null);
        main.add(switchRow(settings, widget.enabledKey, _('Show in the dock')));
        for (const group of widget.build(settings)) {
            settings.bind(widget.enabledKey, group, 'sensitive', Gio.SettingsBindFlags.GET);
            page.add(group);
        }
        const view = new Adw.ToolbarView({content: page});
        view.add_top_bar(new Adw.HeaderBar());
        return new Adw.NavigationPage({title: widget.title, child: view});
    }

    _monitorRow(settings) {
        const options = [['', _('Primary monitor')]];
        const monitors = Gdk.Display.get_default().get_monitors();
        for (let i = 0; i < monitors.get_n_items(); i++) {
            const monitor = monitors.get_item(i);
            options.push([monitor.connector, monitor.description ?? monitor.connector]);
        }
        // Keep a monitor that is currently unplugged selectable.
        const saved = settings.get_string('monitor');
        if (!options.some(([value]) => value === saved))
            options.push([saved, _('%s (disconnected)').replace('%s', saved)]);
        return comboRow(settings, 'monitor', _('Monitor'), options);
    }
}
