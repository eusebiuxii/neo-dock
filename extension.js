// SPDX-License-Identifier: GPL-2.0-or-later
import GLib from 'gi://GLib';

import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {ExtensionState} from 'resource:///org/gnome/shell/misc/extensionUtils.js';
import {getLoginManager} from 'resource:///org/gnome/shell/misc/loginManager.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Dock} from './lib/dock.js';
import {ErrorReporter} from './lib/errors.js';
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

const RETRY_DELAY_MS = 1000;
const MAX_RETRIES = 5;

export default class NeoDockExtension extends Extension {
    enable() {
        // GNOME disables extensions while the screen is locked, and does not wait for
        // one round to finish before the next, so either call may come twice in a row.
        if (this._settings)
            this.disable();

        this._settings = this.getSettings();
        this._docks = [];
        this._rebuildId = 0;
        this._widgetRebuildId = 0;
        this._retryId = 0;
        this._retries = 0;
        this._notified = false;
        this._errors = new ErrorReporter(() => this._startAfresh());

        this._settings.connectObject('changed', (_settings, key) => {
            if (APPEARANCE_KEYS.has(key))
                this._docks.forEach(dock => dock.syncAppearance());
            else if (key === 'widgets-main-only' || WIDGETS.some(({prefix}) => key.startsWith(prefix)))
                this._queueWidgetRebuild();
            else if (!LIVE_KEYS.has(key))
                this._queueRebuild();
        }, this);
        Main.layoutManager.connectObject(
            'monitors-changed', () => {
                // Also emitted when nothing changed, for one while logging in.
                if (this._monitorsKey !== this._describeMonitors())
                    this._queueRebuild();
                else
                    this._refreshDocks();
            }, this);
        this._loginManager = getLoginManager();
        this._loginManager.connectObject('prepare-for-sleep', (_manager, aboutToSuspend) => {
            if (!aboutToSuspend)
                this._refreshDocks();
        }, this);
        Main.extensionManager.connectObject('extension-state-changed', (_manager, extension) => {
            // Merely being installed also counts as a change, so check what it means.
            if (OTHER_DOCKS.includes(extension.uuid) && this._otherDock !== this._findOtherDock())
                this._queueRebuild();
        }, this);

        this._rebuild(true);
    }

    // An error in here would keep GNOME from enabling the extension again on unlock.
    disable() {
        if (!this._settings)
            return;
        this._settings.disconnectObject(this);
        this._loginManager.disconnectObject(this);
        this._loginManager = null;
        Main.layoutManager.disconnectObject(this);
        Main.extensionManager.disconnectObject(this);
        if (this._rebuildId)
            GLib.source_remove(this._rebuildId);
        this._rebuildId = 0;
        if (this._widgetRebuildId)
            GLib.source_remove(this._widgetRebuildId);
        this._widgetRebuildId = 0;
        this._cancelRetry();
        this._destroyDocks();
        this._errors.clear();
        this._errors = null;
        this._docks = null;
        this._settings = null;
    }

    _destroyDocks() {
        const old = [this._overview, ...this._docks];
        this._overview = null;
        this._docks = [];
        for (const object of old) {
            try {
                object?.destroy();
            } catch (error) {
                this._errors.report(error);
            }
        }
    }

    /** Puts right whatever the docks may have missed while the screen was off. */
    _refreshDocks() {
        this._docks.forEach(dock => dock.refresh());
    }

    // The button in the notifications about problems.
    _startAfresh() {
        this._errors.clear();
        this._retries = 0;
        this._queueRebuild();
    }

    _cancelRetry() {
        if (this._retryId)
            GLib.source_remove(this._retryId);
        this._retryId = 0;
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
        this._cancelRetry();
        try {
            this._buildDocks(slideIn);
            // It worked after all, so there is nothing left to do for the user.
            if (this._retries > 0)
                this._errors.clear();
            this._retries = 0;
        } catch (error) {
            // Monitors come and go while waking up, so this may work in a moment.
            this._destroyDocks();
            this._errors.report(error);
            // Makes the next change of the monitors count, whatever it is.
            this._monitorsKey = null;
            if (this._retries++ >= MAX_RETRIES) {
                this._retries = 0;
                return;
            }
            this._retryId = GLib.timeout_add_once(GLib.PRIORITY_DEFAULT, RETRY_DELAY_MS, () => {
                this._retryId = 0;
                this._rebuild(slideIn);
            });
        }
    }

    _buildDocks(slideIn) {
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

        // One by one, so that the finished ones are cleaned up if a later one fails.
        const monitors = this._pickMonitors();
        for (const monitor of monitors) {
            this._docks.push(new Dock(this._settings, monitor, {
                // A dock that is the only one is the main one, wherever it is.
                isMain: monitors.length === 1 ||
                    monitor.index === Main.layoutManager.primaryIndex,
                slideIn,
                openPreferences: () => this.openPreferences(),
                onError: (error, widgetName) => this._errors?.report(error, widgetName),
                onNotice: (...notice) => this._errors?.notify(...notice),
            }));
        }
        if (this._docks.length === 0)
            return;
        try {
            this._overview = new OverviewIntegration(this._docks);
        } catch (error) {
            // The dock itself works without it.
            this._errors.report(error);
        }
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
