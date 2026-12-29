// SPDX-License-Identifier: GPL-2.0-or-later
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Dash from 'resource:///org/gnome/shell/ui/dash.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {ControlsState} from 'resource:///org/gnome/shell/ui/overviewControls.js';

const MAX_INDICATORS = 4;
// Same as in the stylesheet.
const INDICATOR_WIDTHS = {dots: 5, dashes: 9, line: 24};
const INDICATOR_SPACING = 3;

/** Something in the dock, with a hover label. */
export const DockItem = GObject.registerClass(
class NeoDockItem extends Dash.DashItemContainer {
});

export const AppsButton = GObject.registerClass(
class NeoDockAppsButton extends Dash.ShowAppsIcon {
    _init(settings) {
        super._init();

        // The overview follows the button of GNOME's own dash, so go through that.
        const original = Main.overview.dash.showAppsButton;
        const sync = () => (this.toggleButton.checked = original.checked);
        let fromDesktop = false;
        original.connectObject('notify::checked', () => {
            // From the desktop, this is set right before the overview starts to appear.
            if (original.checked) {
                fromDesktop = Main.overview._overview.controls._stateAdjustment.value ===
                    ControlsState.HIDDEN;
            }
            sync();
        }, this);
        this.toggleButton.connect('clicked', () => {
            const target = settings.get_string('apps-button-return');
            if (!Main.overview.visible)
                Main.overview.showApps();
            else if (original.checked &&
                (target === 'desktop' || target === 'previous' && fromDesktop))
                Main.overview.hide();
            else
                original.checked = !original.checked;
            sync();
        });
        sync();
    }
});

export const Placeholder = GObject.registerClass(
class NeoDockPlaceholder extends Dash.DashItemContainer {
    _init(size) {
        super._init();
        this.setChild(new St.Bin({
            style_class: 'placeholder',
            width: size,
            height: size,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        }));
    }
});

/** An app in the dock: GNOME's own dash icon plus window counting and click actions. */
export const DockIcon = GObject.registerClass(
class NeoDockIcon extends Dash.DashIcon {
    _init(app, {settings, monitorIndex}) {
        super._init(app);
        this._settings = settings;
        this._monitorIndex = monitorIndex;

        this._indicatorStyle = settings.get_string('indicator');
        this._indicator = new St.BoxLayout({
            style_class: `neo-dock-indicators ${this._indicatorStyle}`,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.END,
        });
        this._iconContainer.add_child(this._indicator);

        app.connectObject('windows-changed', () => this.sync(), this);
        Shell.WindowTracker.get_default().connectObject(
            'notify::focus-app', () => this._syncFocus(), this);
        this.sync();
    }

    // Called by GNOME's AppIcon, including from its constructor.
    _updateRunningStyle() {
        this._dot.hide();
        if (this._indicator)
            this.sync();
    }

    /** Windows this icon stands for, oldest first so cycling has a stable order. */
    getWindows() {
        const workspace = global.workspace_manager.get_active_workspace();
        return this.app.get_windows().filter(window =>
            !window.skip_taskbar &&
            (!this._settings.get_boolean('isolate-workspaces') ||
                window.located_on_workspace(workspace)) &&
            (!this._settings.get_boolean('isolate-monitors') ||
                window.get_monitor() === this._monitorIndex))
            .sort((a, b) => a.get_stable_sequence() - b.get_stable_sequence());
    }

    sync() {
        const windows = this.getWindows();
        let count = Math.min(windows.length, MAX_INDICATORS);
        if (this._indicatorStyle === 'none')
            count = 0;
        else if (this._indicatorStyle === 'line')
            count = Math.min(count, 1);

        while (this._indicator.get_n_children() > count)
            this._indicator.get_last_child().destroy();
        while (this._indicator.get_n_children() < count)
            this._indicator.add_child(new St.Widget({style_class: 'neo-dock-indicator'}));
        this.fitIndicators();

        this._syncFocus();
        this.syncIconGeometry();
    }

    /** Keeps the indicators from being wider than the icon, which would widen the dock. */
    fitIndicators() {
        const marks = this._indicator.get_children();
        const width = INDICATOR_WIDTHS[this._indicatorStyle];
        const available = this.icon.iconSize;
        const gaps = marks.length - 1;
        const fits = marks.length === 0 ||
            marks.length * width + gaps * INDICATOR_SPACING <= available;
        const smaller = fits ? 0 : Math.max(1, Math.floor((available - gaps) / marks.length));
        this._indicator.style = fits ? null : 'spacing: 1px;';
        for (const mark of marks)
            mark.style = fits ? null : `width: ${smaller}px;`;
    }

    _syncFocus() {
        const focused = Shell.WindowTracker.get_default().focus_app === this.app &&
            this.getWindows().some(window => window.has_focus());
        if (focused)
            this.add_style_class_name('neo-dock-focused');
        else
            this.remove_style_class_name('neo-dock-focused');
    }

    /** Makes windows minimise towards this icon. */
    syncIconGeometry() {
        if (!this.mapped || !this.has_allocation())
            return;
        const [x, y] = this.icon.get_transformed_position();
        const [width, height] = this.icon.get_transformed_size();
        if ([x, y, width, height].some(value => !Number.isFinite(value)))
            return;
        const rect = new Mtk.Rectangle({
            x: Math.round(x),
            y: Math.round(y),
            width: Math.round(width),
            height: Math.round(height),
        });
        for (const window of this.getWindows())
            window.set_icon_geometry(rect);
    }

    activate(button) {
        const modifiers = Clutter.get_current_event()?.get_state() ?? 0;
        const wantsNewWindow = button === Clutter.BUTTON_MIDDLE ||
            (modifiers & Clutter.ModifierType.CONTROL_MASK) !== 0;
        // In the overview, a click always means going to the app.
        if (wantsNewWindow || this.app.state !== Shell.AppState.RUNNING ||
            Main.overview.visible) {
            super.activate(button);
            return;
        }

        const windows = this.getWindows();
        if (windows.length === 0) {
            // Running, but only on a workspace or monitor this dock ignores.
            this._openNewWindow(button);
            return;
        }

        const action = modifiers & Clutter.ModifierType.SHIFT_MASK
            ? 'minimize' : this._settings.get_string('click-action');
        const focused = windows.find(window => window.has_focus());

        if (action === 'new-window')
            this._openNewWindow(button);
        else if (!focused && windows.length < this.app.get_n_windows())
            Main.activateWindow(this._mostRecent(windows));
        else if (!focused)
            super.activate(button);
        else if (action === 'minimize')
            focused.minimize();
        else if (action === 'cycle')
            this.cycleWindows(1);
    }

    _openNewWindow(button) {
        if (!this.app.can_open_new_window()) {
            super.activate(button);
            return;
        }
        this.animateLaunch();
        this.app.open_new_window(-1);
        Main.overview.hide();
    }

    _mostRecent(windows) {
        return windows.reduce((a, b) => a.get_user_time() >= b.get_user_time() ? a : b);
    }

    cycleWindows(step) {
        const windows = this.getWindows();
        if (windows.length === 0)
            return;
        const current = windows.findIndex(window => window.has_focus());
        const next = current === -1
            ? this._mostRecent(windows)
            : windows[(current + step + windows.length) % windows.length];
        if (!next.has_focus())
            Main.activateWindow(next);
    }

    /** GNOME's menu code expects the icon to outlive its menu, so close it first. */
    closeMenu() {
        if (this._menu?.isOpen)
            this._menu.close({animate: false});
    }

    getDragActor() {
        return this.app.create_icon_texture(this.icon.iconSize);
    }
});
