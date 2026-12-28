// SPDX-License-Identifier: GPL-2.0-or-later
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

const CHECK_INTERVAL_MS = 100;

const WINDOW_TYPES = new Set([
    Meta.WindowType.NORMAL,
    Meta.WindowType.DIALOG,
    Meta.WindowType.MODAL_DIALOG,
    Meta.WindowType.UTILITY,
    Meta.WindowType.TOOLBAR,
    Meta.WindowType.SPLASHSCREEN,
]);

/** Tells the dock whether a window covers the area it would occupy. */
export class OverlapWatcher {
    constructor(monitorIndex, mode, onChanged, onError) {
        this._monitorIndex = monitorIndex;
        this._mode = mode;
        this._onChanged = onChanged;
        this._onError = onError;
        this._area = null;
        this._timeoutId = 0;
        this._windows = new Set();
        this.overlaps = false;

        const queue = () => this._queueCheck();
        global.display.connectObject(
            'window-created', (_display, window) => {
                this._track(window);
                queue();
            },
            'restacked', queue,
            // Monitors that went to sleep can take windows with them, and bring them back.
            'window-entered-monitor', queue,
            'window-left-monitor', queue,
            'notify::focus-window', queue,
            this);
        global.workspace_manager.connectObject(
            'active-workspace-changed', () => this.check(), this);

        for (const actor of global.get_window_actors())
            this._track(actor.meta_window);
    }

    destroy() {
        global.display.disconnectObject(this);
        global.workspace_manager.disconnectObject(this);
        for (const window of this._windows)
            window.disconnectObject(this);
        this._windows.clear();
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;
        this._onChanged = null;
        this._onError = null;
    }

    setArea(area) {
        this._area = area;
        this._queueCheck();
    }

    _track(window) {
        if (this._windows.has(window) || !WINDOW_TYPES.has(window.window_type))
            return;

        this._windows.add(window);
        const queue = () => this._queueCheck();
        window.connectObject(
            'position-changed', queue,
            'size-changed', queue,
            'workspace-changed', queue,
            'notify::minimized', queue,
            'unmanaged', () => {
                window.disconnectObject(this);
                this._windows.delete(window);
                queue();
            }, this);
    }

    // Moving a window emits a signal per frame, so checks are rate limited.
    _queueCheck() {
        if (this._timeoutId)
            return;
        this._timeoutId = GLib.timeout_add_once(GLib.PRIORITY_DEFAULT, CHECK_INTERVAL_MS, () => {
            this._timeoutId = 0;
            this.check();
        });
    }

    check() {
        let overlaps = false;
        try {
            overlaps = this._area !== null &&
                [...this._windows].some(window => this._covers(window));
        } catch (error) {
            // Better a dock in the way than one that cannot be reached.
            this._onError?.(error);
        }
        if (overlaps === this.overlaps)
            return;
        this.overlaps = overlaps;
        this._onChanged?.();
    }

    _covers(window) {
        const workspace = global.workspace_manager.get_active_workspace();
        if (window.minimized ||
            window.get_monitor() !== this._monitorIndex ||
            !window.located_on_workspace(workspace))
            return false;

        if (this._mode === 'maximized' && !window.is_maximized())
            return false;
        if (this._mode === 'focused-app') {
            const tracker = Shell.WindowTracker.get_default();
            if (!tracker.focus_app || tracker.get_window_app(window) !== tracker.focus_app)
                return false;
        }

        const rect = window.get_frame_rect();
        const {x1, y1, x2, y2} = this._area;
        return rect.x < x2 && rect.x + rect.width > x1 &&
            rect.y < y2 && rect.y + rect.height > y1;
    }
}
