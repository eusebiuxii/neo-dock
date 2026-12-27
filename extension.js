// SPDX-License-Identifier: GPL-2.0-or-later
import GLib from 'gi://GLib';

import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {ExtensionState} from 'resource:///org/gnome/shell/misc/extensionUtils.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Dock} from './lib/dock.js';
import {OverviewIntegration} from './lib/overview.js';
import {WIDGETS} from './lib/widgets/index.js';

// These draw their own dock in the same place, and also replace the overview's dash.
const OTHER_DOCKS = [
    'dash-to-dock@micxgx.gmail.com',
    'ubuntu-dock@ubuntu.com',
    'dash-to-panel@jderose9.github.com',
];

const APPEARANCE_KEYS = new Set([
    'custom-opacity', 'opacity', 'custom-color', 'color',
    'corner-shape', 'custom-radius', 'radius',
]);
// Read when they are needed, so changing them needs no rebuild.
const LIVE_KEYS = new Set([
    'apps-button-return', 'click-action', 'scroll-action', 'show-delay', 'hide-delay', 'animation-time',
]);

export default class NeoDockExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._docks = [];
        this._rebuildId = 0;
        this._widgetRebuildId = 0;
        this._notified = false;

        this._settings.connectObject('changed', (_settings, key) => {
            if (APPEARANCE_KEYS.has(key))
                this._docks.forEach(dock => dock.syncAppearance());
            else if (WIDGETS.some(({prefix}) => key.startsWith(prefix)))
                this._queueWidgetRebuild();
            else if (!LIVE_KEYS.has(key))
                this._queueRebuild();
        }, this);
        Main.layoutManager.connectObject(
            'monitors-changed', () => {
                // Also emitted when nothing changed, for one while logging in.
                if (this._monitorsKey !== this._describeMonitors())
                    this._queueRebuild();
            }, this);
        Main.extensionManager.connectObject('extension-state-changed', (_manager, extension) => {
            // Merely being installed also counts as a change, so check what it means.
            if (OTHER_DOCKS.includes(extension.uuid) && this._otherDock !== this._findOtherDock())
                this._queueRebuild();
        }, this);

        this._rebuild(true);
    }

    disable() {
        this._settings.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        Main.extensionManager.disconnectObject(this);
        if (this._rebuildId)
            GLib.source_remove(this._rebuildId);
        this._rebuildId = 0;
        if (this._widgetRebuildId)
            GLib.source_remove(this._widgetRebuildId);
        this._widgetRebuildId = 0;
        this._destroyDocks();
        this._docks = null;
        this._settings = null;
    }

    _destroyDocks() {
        this._overview?.destroy();
        this._overview = null;
        this._docks.forEach(dock => dock.destroy());
        this._docks = [];
    }

    _queueRebuild() {
        if (this._rebuildId)
            return;
        this._rebuildId = GLib.idle_add_once(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._rebuildId = 0;
            this._rebuild();
        });
    }

    // Delayed a little, because sliders in the settings change many times a second.
    _queueWidgetRebuild() {
        if (this._widgetRebuildId)
            GLib.source_remove(this._widgetRebuildId);
        this._widgetRebuildId = GLib.timeout_add_once(GLib.PRIORITY_DEFAULT, 150, () => {
            this._widgetRebuildId = 0;
            this._docks.forEach(dock => dock.loadWidgets());
        });
    }

    _rebuild(slideIn = false) {
        this._destroyDocks();
        this._monitorsKey = this._describeMonitors();

        const other = this._otherDock = this._findOtherDock();
        if (other) {
            if (!this._notified) {
                this._notified = true;
                Main.notify(_('Neo Dock is waiting'),
                    _('Turn off %s to use Neo Dock.').replace('%s', other.metadata.name));
            }
            return;
        }
        this._notified = false;

        this._docks = this._pickMonitors().map(
            monitor => new Dock(this._settings, monitor, {
                slideIn, openPreferences: () => this.openPreferences(),
            }));
        if (this._docks.length > 0)
            this._overview = new OverviewIntegration(this._docks);
    }

    _findOtherDock() {
        return OTHER_DOCKS
            .map(uuid => Main.extensionManager.lookup(uuid))
            .find(extension => extension?.state === ExtensionState.ACTIVE);
    }

    _describeMonitors() {
        const {monitors, primaryIndex} = Main.layoutManager;
        return JSON.stringify([primaryIndex, monitors.map(
            ({x, y, width, height}) => [x, y, width, height]), this._pickMonitors().map(({index}) => index)]);
    }

    _pickMonitors() {
        const {monitors, primaryMonitor} = Main.layoutManager;
        if (this._settings.get_boolean('all-monitors'))
            return [...monitors];

        const connector = this._settings.get_string('monitor');
        const index = connector
            ? global.backend.get_monitor_manager().get_monitor_for_connector(connector) : -1;
        const monitor = monitors[index] ?? primaryMonitor;
        return monitor ? [monitor] : [];
    }
}
