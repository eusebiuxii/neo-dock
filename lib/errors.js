// SPDX-License-Identifier: GPL-2.0-or-later
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

/**
 * Logs problems and tells the user about them, with a button to start afresh.
 * Problems tend to repeat, so each one is only announced once until clear().
 */
export class ErrorReporter {
    constructor(onRefresh) {
        this._onRefresh = onRefresh;
        this._announced = new Set();
        this._notifications = new Map();
    }

    /** `widgetName` is the widget that failed, or null for the dock itself. */
    report(error, widgetName = null) {
        logError(error, `Neo Dock: ${widgetName ?? 'dock'}`);
        const message = String(error?.message ?? error);
        const key = `${widgetName}\n${message}`;
        if (this._announced.has(key))
            return;
        this._announced.add(key);
        try {
            if (widgetName) {
                this.notify(
                    _('Neo Dock hid the %s widget').replace('%s', () => widgetName),
                    _('It stopped working: %s').replace('%s', () => message));
            } else {
                this.notify(_('Neo Dock ran into a problem'), message);
            }
        } catch (notifyError) {
            logError(notifyError, 'Neo Dock: cannot show a notification');
        }
    }

    /** Shows a notification with the button, in place of an earlier one with this title. */
    notify(title, body, onRefresh = null) {
        this._notifications.get(title)?.destroy();

        const source = MessageTray.getSystemSource();
        const notification = new MessageTray.Notification({
            source,
            title,
            body,
            iconName: 'dialog-warning-symbolic',
        });
        notification.connect('destroy', () => {
            if (this._notifications.get(title) === notification)
                this._notifications.delete(title);
        });
        notification.addAction(_('Refresh Dock'), () => {
            // It closes by itself after this, so clear() must not do that as well.
            this._notifications.delete(title);
            onRefresh?.();
            this._onRefresh();
        });
        this._notifications.set(title, notification);
        source.addNotification(notification);
    }

    /** Forgets all problems, and takes back their notifications. */
    clear() {
        this._announced.clear();
        [...this._notifications.values()].forEach(notification => notification.destroy());
        this._notifications.clear();
    }
}
