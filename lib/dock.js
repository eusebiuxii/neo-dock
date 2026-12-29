// SPDX-License-Identifier: GPL-2.0-or-later
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {Dash} from 'resource:///org/gnome/shell/ui/dash.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Layout from 'resource:///org/gnome/shell/ui/layout.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {DockBackground, concentricRadii} from './background.js';
import {AppsButton, DockIcon, DockItem, Placeholder} from './items.js';
import {OverlapWatcher} from './overlap.js';
import {WIDGETS, loadWidgets} from './widgets/index.js';

const MIN_ICON_SIZE = 16;
const MIN_COMPACT_ICON_SIZE = 8;
// How much of a crowded dock each widget may take.
const MAX_WIDGET_SHARE = 1 / 3;
const ICON_SIZE_STEP = 4;
const LABEL_DELAY_MS = 300;
const WIDGET_FADE_MS = 200;
const PRESSURE_TIMEOUT_MS = 1000;
const SLIDE_IN_MS = 250;
const WIDGET_LOAD_DELAY_MS = 300;

/** Keeps the dock centred at the bottom of its monitor, and never lets it leave the sides. */
const EdgeConstraint = GObject.registerClass(
class NeoDockEdgeConstraint extends Clutter.Constraint {
    _init(dock) {
        super._init();
        this._dock = dock;
    }

    vfunc_update_allocation(_actor, box) {
        const {monitor, extend} = this._dock;
        const area = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
        const [natural, height] = box.get_size();
        const width = extend ? area.width : Math.min(natural, area.width);
        box.set_origin(Math.round(area.x + (area.width - width) / 2),
            Math.round(monitor.y + monitor.height - height));
        box.set_size(Math.round(width), Math.round(height));
    }
});

/**
 * One dock on one monitor.
 *
 * The actor is a direct child of uiGroup, is named "dash" and exposes its
 * background as `_background`, just like GNOME's own dash. That makes shell
 * themes apply to it, and lets Blur My Shell recognise it.
 */
export const Dock = GObject.registerClass(
class NeoDock extends St.Widget {
    _init(settings, monitor, {isMain, openPreferences, onError, onNotice, slideIn}) {
        super._init({
            name: 'dash',
            style_class: 'neo-dock',
            layout_manager: new Clutter.BinLayout(),
            reactive: true,
            track_hover: true,
            opacity: 0,
        });

        this._settings = settings;
        this._isMain = isMain;
        this._openPreferences = openPreferences;
        this._onError = onError;
        this._onNotice = onNotice;
        this._slideIn = slideIn;
        this.monitor = monitor;
        this.extend = settings.get_boolean('extend');
        this._visibility = settings.get_string('visibility');
        this._iconSize = settings.get_int('icon-size');

        this._shown = false;
        this._placed = false;
        this._revealed = false;
        this._dragging = false;
        this._openMenus = 0;
        this._inOverview = Main.overview.visibleTarget;
        // While logging in, wait below the edge until there is a desktop to see.
        this._startingUp = Boolean(Main.layoutManager._startingUp) && !this._inOverview;
        this._laterId = 0;
        this._timeouts = new Map();
        this._labelsActive = false;
        this._dropIndex = -1;

        if (this.extend)
            this.add_style_class_name('neo-dock-extended');

        this.connect('destroy', () => this._onDestroy());
        try {
            this._build();
        } catch (error) {
            // Nobody else has a reference yet that could clean up the half-built dock.
            this.destroy();
            throw error;
        }
    }

    _build() {
        const {monitor, _settings: settings} = this;
        this._syncRadii();
        this._buildContent();
        this.add_constraint(new EdgeConstraint(this));
        Main.layoutManager.addChrome(this);

        // Struts come from a separate actor that never slides, so that hiding
        // the dock for a fullscreen window does not resize any others.
        this._anchor = new Clutter.Actor({reactive: false});
        // Drag and drop picks even non-reactive actors, so keep this one out of it.
        Shell.util_set_hidden_from_pick(this._anchor, true);
        Main.layoutManager.addChrome(this._anchor, {
            affectsStruts: this.reservesSpace,
        });

        if (this._visibility === 'smart') {
            this._overlap = new OverlapWatcher(monitor.index,
                settings.get_string('overlap'),
                this._guard(() => this._syncVisibility()), this._onError);
        }

        this._connectSignals();
        // Reachable with Ctrl+Alt+Tab like GNOME's dash. The proxy limits this to the overview.
        Main.ctrlAltTabManager.addGroup(this, _('Dash'), 'shell-focus-dash-symbolic', {
            proxy: Main.overview._overview.controls,
        });
        this._redisplay(false);
        this.syncAppearance();
    }

    /** Wraps a callback so that errors are reported instead of stopping the dock. */
    _guard(callback) {
        return (...args) => {
            try {
                return callback(...args);
            } catch (error) {
                this._onError(error);
                // Also means "go on" to events, and "do not repeat" to timeouts.
                return false;
            }
        };
    }

    _buildContent() {
        this._background = new DockBackground();
        this._content = new St.BoxLayout({
            style_class: 'neo-dock-content',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._apps = new St.BoxLayout({style_class: 'neo-dock-apps'});
        this._apps._delegate = this;
        this._content.add_child(this._apps);
        this.add_child(this._background.colorSource);
        this.add_child(this._background);
        this.add_child(this._content);

        if (this._settings.get_boolean('show-apps-button')) {
            this._appsButton = new AppsButton(this._settings);
            this._appsButton.icon.setIconSize(this._iconSize);
            this._appsButton.show(false);
            this._hookUpLabel(this._appsButton);
            this._content.insert_child_at_index(this._appsButton,
                this._settings.get_boolean('apps-button-first') ? 0 : 1);
        }

        this._widgetSeparator = new St.Widget({
            style_class: 'dash-separator',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._widgetBox = new St.BoxLayout({style_class: 'neo-dock-widgets'});
        this._content.add_child(this._widgetSeparator);
        this._content.add_child(this._widgetBox);
        this._buildWidgets();
    }

    /* Widgets */

    _buildWidgets() {
        this._widgetItems = [];
        if (!this._isMain && this._settings.get_boolean('widgets-main-only'))
            return;
        for (const {name, enabledKey, Widget} of WIDGETS) {
            if (!Widget || !this._settings.get_boolean(enabledKey))
                continue;
            const item = new DockItem();
            item.widgetName = name;
            item.visible = false;
            this._widgetBox.add_child(item);
            this._widgetItems.push(item);
            this._tryWidget(item, () => this._buildWidget(item, Widget));
        }
    }

    _buildWidget(item, Widget) {
        const onMenuToggled = this._trackMenu(() => item);
        item.connect('destroy', () => onMenuToggled(false));
        const widget = new Widget({
            settings: this._settings,
            iconSize: this._iconSize,
            tileRadius: this._radii.tile,
            openPreferences: this._openPreferences,
            onMenuToggled,
            onError: error => this._dropWidget(item, error),
            onNotice: this._onNotice,
        });
        item.setChild(widget);
        this._hookUpLabel(item);
        widget.connect('notify::label', () => item.setLabelText(widget.label));
        widget.connect('notify::active',
            () => this._tryWidget(item, () => this._syncWidget(item)));
        widget.setDockShown(this._shown);
    }

    // All dealings with a widget go through here, so that one that fails
    // disappears, and never takes the dock with it.
    _tryWidget(item, callback) {
        try {
            callback();
        } catch (error) {
            this._dropWidget(item, error);
        }
    }

    _dropWidget(item, error) {
        if (this._destroyed || !this._widgetItems.includes(item))
            return;
        this._widgetItems = this._widgetItems.filter(other => other !== item);
        item.visible = false;
        this._syncWidgetSeparator();
        this._onError(error, item.widgetName);
        // The widget may be in the middle of something, so let it finish first.
        this._setTimeout(`drop-${item.widgetName}`, 0, () => {
            item.destroy();
            this._queueRedisplay();
        });
    }

    _tellWidgets() {
        for (const item of this._widgetItems)
            this._tryWidget(item, () => item.child.setDockShown(this._shown));
    }

    // The first time, widgets follow once the dock itself is there.
    _loadWidgetsLater() {
        if (this._placed && !this._startingUp && WIDGETS.some(
            ({Widget, enabledKey}) => !Widget && this._settings.get_boolean(enabledKey)))
            this._setTimeout('widgets', WIDGET_LOAD_DELAY_MS, () => this.loadWidgets());
    }

    /** Loads what is missing, then builds all widgets anew. */
    async loadWidgets() {
        await loadWidgets(this._settings, this._onError);
        if (!this._destroyed)
            this._guard(() => this._rebuildWidgets())();
    }

    _rebuildWidgets() {
        this._widgetItems.forEach(item => item.destroy());
        this._widgetSeparator.hide();
        this._buildWidgets();
        this._queueRedisplay();
    }

    _syncWidget(item) {
        if (!this._widgetItems.includes(item))
            return;
        const {active} = item.child;
        if (active) {
            item.visible = true;
            item.show(this._shown);
        } else {
            this._hideLabel(item);
            item.ease({
                scale_x: 0,
                scale_y: 0,
                opacity: 0,
                duration: this._shown ? WIDGET_FADE_MS : 0,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => (item.visible = false),
            });
        }
        this._syncWidgetSeparator();
        this._queueRedisplay();
    }

    _syncWidgetSeparator() {
        this._widgetSeparator.visible = this._settings.get_boolean('show-separators') &&
            this._widgetItems.some(({child}) => child?.active);
    }

    // Keeps the dock in place while a menu is open, and makes sure that
    // destroying the menu's owner never leaves it stuck.
    _trackMenu(getItem) {
        let menuOpen = false;
        return open => {
            if (open === menuOpen)
                return;
            menuOpen = open;
            if (this._destroyed)
                return;
            this._openMenus += open ? 1 : -1;
            if (open)
                this._hideLabel(getItem());
            else
                this.sync_hover();
            this._onHoverChanged();
        };
    }

    _connectSignals() {
        const redisplay = () => this._queueRedisplay();
        const connect = (object, ...args) => object.connectObject(
            ...args.map(arg => typeof arg === 'function' ? this._guard(arg) : arg), this);

        connect(Shell.AppSystem.get_default(),
            'installed-changed', redisplay,
            'app-state-changed', redisplay);
        connect(AppFavorites.getAppFavorites(), 'changed', redisplay);
        connect(global.workspace_manager, 'active-workspace-changed', () => {
            if (this._settings.get_boolean('isolate-workspaces'))
                redisplay();
        });
        connect(global.display,
            'window-entered-monitor', () => {
                if (this._settings.get_boolean('isolate-monitors'))
                    redisplay();
            },
            'in-fullscreen-changed', () => {
                this._syncVisibility();
                this._syncEdgeTrigger();
            },
            'workareas-changed', () => {
                this.queue_relayout();
                redisplay();
            });
        connect(St.ThemeContext.get_for_stage(global.stage), 'changed', () => {
            this.syncAppearance();
            redisplay();
        });

        if (this._startingUp) {
            const start = () => {
                Main.layoutManager.disconnectObject(this);
                this._startingUp = false;
                this._syncVisibility(SLIDE_IN_MS);
                this._syncEdgeTrigger();
                this._loadWidgetsLater();
            };
            // The first one may have passed already.
            connect(Main.layoutManager, 'startup-prepared', start, 'startup-complete', start);
        }
        connect(Main.overview,
            'showing', () => this._setInOverview(true),
            'hiding', () => this._setInOverview(false),
            'hidden', () => this._setInOverview(false),
            'item-drag-begin', () => this._onDragBegin(),
            'item-drag-end', () => this._onDragEnd(),
            'item-drag-cancelled', () => this._onDragEnd());

        this.connect('notify::hover', this._guard(() => this._onHoverChanged()));
        this.connect('notify::allocation', () => this._queueLater());
        this.connect('notify::translation-y', () => this._syncClip());
        this.connect('scroll-event', this._guard((_actor, event) => this._onScroll(event)));
    }

    get reservesSpace() {
        return this._visibility === 'always';
    }

    _setInOverview(inOverview) {
        if (inOverview === this._inOverview)
            return;
        this._inOverview = inOverview;
        this._revealed = this.hover;
        this._syncVisibility();
        this._syncEdgeTrigger();
        if (!inOverview)
            this._scheduleHide(this._settings.get_int('hide-delay'));
    }

    _onDestroy() {
        // Menus close while the dock's children are destroyed, after this point.
        this._destroyed = true;
        for (const id of this._timeouts.values())
            GLib.source_remove(id);
        this._timeouts.clear();
        if (this._laterId)
            global.compositor.get_laters().remove(this._laterId);
        this._laterId = 0;
        this._onDragEnd();
        this._removeEdgeTrigger();
        this._overlap?.destroy();
        this._overlap = null;
        this._anchor?.destroy();
        this._anchor = null;
        if (this._apps)
            this._items.forEach(item => item.child.closeMenu());
    }

    _setTimeout(name, delay, callback) {
        this._clearTimeout(name);
        this._timeouts.set(name, GLib.timeout_add_once(GLib.PRIORITY_DEFAULT, delay, () => {
            this._timeouts.delete(name);
            this._guard(callback)();
        }));
    }

    _clearTimeout(name) {
        const id = this._timeouts.get(name);
        if (id)
            GLib.source_remove(id);
        this._timeouts.delete(name);
    }

    /* Apps */

    _queueRedisplay() {
        this._needsRedisplay = true;
        this._queueLater();
    }

    // Reacts to several changes at once, and outside of the allocation cycle.
    _queueLater() {
        if (this._laterId || this._destroyed)
            return;
        this._laterId = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._laterId = 0;
            // The dock stays invisible until it is placed, so go on if this fails.
            if (this._needsRedisplay)
                this._guard(() => this._redisplay(true))();
            this._guard(() => this._syncGeometry())();
            return GLib.SOURCE_REMOVE;
        });
    }

    get _items() {
        return this._apps.get_children().filter(
            item => item instanceof DockItem && !item.animatingOut);
    }

    _wantedApps() {
        const favorites = AppFavorites.getAppFavorites().getFavorites();
        const pinned = this._settings.get_boolean('show-pinned') ? favorites : [];
        if (!this._settings.get_boolean('show-running'))
            return {pinned, running: []};

        const isolated = this._settings.get_boolean('isolate-workspaces') ||
            this._settings.get_boolean('isolate-monitors');
        const workspace = global.workspace_manager.get_active_workspace();
        const isRelevant = app => !isolated || app.get_windows().some(window =>
            (!this._settings.get_boolean('isolate-workspaces') ||
                window.located_on_workspace(workspace)) &&
            (!this._settings.get_boolean('isolate-monitors') ||
                window.get_monitor() === this.monitor.index));

        // Keep the apps already in the dock in place, and append new ones.
        const order = this._items.map(item => item.child.app);
        const rank = app => {
            const index = order.indexOf(app);
            return index === -1 ? order.length : index;
        };
        const running = Shell.AppSystem.get_default().get_running()
            .filter(app => !pinned.includes(app) && isRelevant(app))
            .sort((a, b) => rank(a) - rank(b));
        return {pinned, running};
    }

    _redisplay(animate) {
        this._needsRedisplay = false;
        const canAnimate = animate && this._shown;
        const {pinned, running} = this._wantedApps();
        const wanted = [...pinned, ...running];
        const existing = new Map(this._items.map(item => [item.child.app, item]));

        for (const [app, item] of existing) {
            if (wanted.includes(app))
                continue;
            existing.delete(app);
            item.child.closeMenu();
            if (canAnimate)
                item.animateOutAndDestroy();
            else
                item.destroy();
        }

        let index = 0;
        let nPinned = 0;
        for (const app of wanted) {
            let item = existing.get(app);
            try {
                if (item) {
                    item.child.sync();
                } else {
                    item = this._createItem(app);
                    this._apps.add_child(item);
                    item.show(canAnimate);
                }
            } catch (error) {
                // Go on with the other apps.
                this._onError(error);
            }
            if (!item)
                continue;
            if (this._apps.get_child_at_index(index) !== item)
                this._apps.set_child_at_index(item, index);
            index++;
            if (pinned.includes(app))
                nPinned++;
        }

        this._syncSeparator(nPinned, index - nPinned);
        this._syncIconSize();
    }

    _syncSeparator(nPinned, nRunning) {
        if (nPinned === 0 || nRunning === 0 || !this._settings.get_boolean('show-separators')) {
            this._separator?.destroy();
            this._separator = null;
            return;
        }
        if (!this._separator) {
            this._separator = new St.Widget({
                style_class: 'dash-separator',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._apps.add_child(this._separator);
        }
        this._apps.set_child_at_index(this._separator, nPinned);
    }

    _createItem(app) {
        const item = new DockItem();
        const icon = new DockIcon(app, {
            settings: this._settings,
            monitorIndex: this.monitor.index,
        });
        item.setChild(icon);
        icon.label_actor = null;
        item.setLabelText(app.get_name());
        icon.icon.setIconSize(this._iconSize);
        this._hookUpLabel(item, icon);

        icon.icon.style = this._tileStyle;
        const onMenuToggled = this._trackMenu(() => item);
        icon.connect('menu-state-changed', (_icon, open) => onMenuToggled(open));
        icon.connect('destroy', () => onMenuToggled(false));
        return item;
    }

    // Makes everything fit on this dock's own monitor, giving up as little as possible:
    // first long widgets, then the size of the icons, then the space between them.
    _syncIconSize() {
        const items = this._items;
        if (this._appsButton)
            items.push(this._appsButton);
        if (!this.get_stage() ||
            items.length === 0 && !this._widgetItems.some(({child}) => child.active))
            return;

        const area = Main.layoutManager.getWorkAreaForMonitor(this.monitor.index);
        const limit = this.extend ? 1 : this._settings.get_double('length-limit');
        const available = area.width * limit;
        const largest = this._settings.get_int('icon-size');

        this.remove_style_class_name('neo-dock-compact');
        this._limitWidgets(Infinity);
        let size = this._findIconSize(items, available, largest, largest);
        if (size === null) {
            this._limitWidgets(available * MAX_WIDGET_SHARE);
            size = this._findIconSize(items, available, largest, MIN_ICON_SIZE);
        }
        if (size === null) {
            this._limitWidgets(0);
            size = this._findIconSize(items, available, largest, MIN_ICON_SIZE);
        }
        if (size === null) {
            this.add_style_class_name('neo-dock-compact');
            size = this._findIconSize(items, available, largest, MIN_COMPACT_ICON_SIZE);
        }
        // With more than that, the rest is cut off instead of ending up on the next monitor.
        this._content.clip_to_allocation = size === null;
        this._iconSize = size ?? MIN_COMPACT_ICON_SIZE;

        for (const item of items) {
            const {icon} = item.child._delegate;
            if (icon.iconSize !== this._iconSize)
                icon.setIconSize(this._iconSize);
            if (item.child instanceof DockIcon)
                item.child.fitIndicators();
        }
        for (const item of this._widgetItems)
            this._tryWidget(item, () => item.child.setIconSize(this._iconSize));
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        for (const separator of [this._separator, this._widgetSeparator])
            separator?.set_height(this._iconSize * scale);
        this._syncCorners();
    }

    _limitWidgets(maxLength) {
        for (const item of this._widgetItems)
            this._tryWidget(item, () => item.child.setMaxLength(maxLength));
    }

    // The largest icon size with which everything fits, or null if there is none.
    _findIconSize(items, available, largest, smallest) {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const lengthOf = actor => actor.get_preferred_width(-1)[1];

        let fixed = this._content.get_theme_node().get_horizontal_padding();
        let units = items.length;
        for (const item of items)
            fixed += lengthOf(item.child) - item.child._delegate.icon.iconSize * scale;
        for (const separator of [this._separator, this._widgetSeparator]) {
            if (separator?.visible)
                fixed += lengthOf(separator);
        }
        for (const item of this._widgetItems) {
            this._tryWidget(item, () => {
                const {active, iconUnits} = item.child;
                if (!active)
                    return;
                fixed += lengthOf(item.child) - iconUnits * this._iconSize * scale;
                units += iconUnits;
            });
        }

        const fits = size => fixed + size * scale * units <= available;
        for (let size = largest; size > smallest; size -= ICON_SIZE_STEP) {
            if (fits(size))
                return size;
        }
        return fits(smallest) ? smallest : null;
    }

    /* Labels */

    _hookUpLabel(item, appIcon = null) {
        if (!this._settings.get_boolean('show-labels'))
            return;
        const sync = () => {
            const show = appIcon ? appIcon.shouldShowTooltip() : item.child.hover;
            if (show && this._shown)
                this._showLabel(item);
            else
                this._hideLabel(item);
        };
        item.child.connect('notify::hover', sync);
        if (item.child instanceof St.Button)
            item.child.connect('clicked', () => this._hideLabel(item));
        appIcon?.connect('sync-tooltip', sync);
        item.connect('destroy', () => {
            if (this._labelItem === item) {
                this._clearTimeout('label');
                this._labelItem = null;
            }
        });
    }

    _showLabel(item) {
        if (this._labelItem && this._labelItem !== item)
            this._labelItem.hideLabel();
        this._labelItem = item;
        this._clearTimeout('label-reset');
        this._setTimeout('label', this._labelsActive ? 0 : LABEL_DELAY_MS, () => {
            this._labelsActive = true;
            item.showLabel();
        });
    }

    _hideLabel(item) {
        if (this._labelItem !== item)
            return;
        this._labelItem = null;
        this._clearTimeout('label');
        item.hideLabel();
        this._setTimeout('label-reset', LABEL_DELAY_MS, () => (this._labelsActive = false));
    }

    /* Dragging apps to pin and reorder them */

    _onDragBegin() {
        if (this._dragging)
            return;
        this._dragging = true;
        this._dragMonitor = {
            dragMotion: event => {
                const overApps = this._apps.contains(event.targetActor);
                if (!overApps)
                    this._clearPlaceholder();
                const overButton = this._appsButton?.contains(event.targetActor);
                this._appsButton?.setDragApp(
                    overButton ? Dash.getAppFromSource(event.source) : null);
                return DND.DragMotionResult.CONTINUE;
            },
        };
        DND.addDragMonitor(this._dragMonitor);
        this._syncVisibility();
    }

    _onDragEnd() {
        if (!this._dragging)
            return;
        this._dragging = false;
        DND.removeDragMonitor(this._dragMonitor);
        this._dragMonitor = null;
        if (this._destroyed)
            return;
        this._clearPlaceholder();
        this._appsButton?.setDragApp(null);
        this.sync_hover();
        this._onHoverChanged();
    }

    _clearPlaceholder() {
        this._placeholder?.destroy();
        this._placeholder = null;
        this._dropIndex = -1;
    }

    _canPin(app) {
        return app && !app.is_window_backed() &&
            this._settings.get_boolean('show-pinned') &&
            global.settings.is_writable('favorite-apps');
    }

    handleDragOver(source, _actor, x, _y, _time) {
        const app = Dash.getAppFromSource(source);
        if (!this._canPin(app))
            return DND.DragMotionResult.NO_DROP;

        const favorites = AppFavorites.getAppFavorites().getFavorites();
        const pinned = this._items.filter(item => favorites.includes(item.child.app));
        const rtl = this.text_direction === Clutter.TextDirection.RTL;
        const index = pinned.filter(item => {
            const box = item.get_allocation_box();
            const center = (box.x1 + box.x2) / 2;
            return rtl ? center > x : center < x;
        }).length;

        // Dropping right next to where the app already is changes nothing.
        const current = favorites.indexOf(app);
        if (current !== -1 && (index === current || index === current + 1)) {
            this._clearPlaceholder();
            return DND.DragMotionResult.CONTINUE;
        }

        if (index !== this._dropIndex || !this._placeholder) {
            const animate = !this._placeholder;
            this._clearPlaceholder();
            const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
            this._placeholder = new Placeholder(this._iconSize * scale);
            this._apps.insert_child_at_index(this._placeholder, index);
            this._placeholder.show(animate);
            this._dropIndex = index;
        }
        return DND.DragMotionResult.MOVE_DROP;
    }

    acceptDrop(source, _actor, _x, _y, _time) {
        const app = Dash.getAppFromSource(source);
        if (!this._canPin(app))
            return false;
        if (!this._placeholder)
            return true;

        const favorites = AppFavorites.getAppFavorites();
        const id = app.get_id();
        const current = favorites.getFavorites().indexOf(app);
        const index = this._dropIndex;
        this._clearPlaceholder();

        global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            if (current === -1)
                favorites.addFavoriteAtPos(id, index);
            else
                favorites.moveFavoriteToPos(id, index > current ? index - 1 : index);
            return GLib.SOURCE_REMOVE;
        });
        return true;
    }

    /* Scrolling */

    _onScroll(event) {
        const action = this._settings.get_string('scroll-action');
        if (action === 'workspace')
            return Main.wm.handleWorkspaceScroll(event);
        if (action !== 'cycle')
            return Clutter.EVENT_PROPAGATE;

        const direction = event.get_scroll_direction();
        const step = {
            [Clutter.ScrollDirection.UP]: -1,
            [Clutter.ScrollDirection.DOWN]: 1,
        }[direction];
        const icon = this._items.map(item => item.child).find(child => child.hover);
        if (!step || !icon)
            return Clutter.EVENT_PROPAGATE;
        icon.cycleWindows(step);
        return Clutter.EVENT_STOP;
    }

    /* Appearance */

    _syncRadii() {
        this._radii = concentricRadii(this._iconSize, this._settings.get_boolean('custom-radius')
            ? this._settings.get_int('radius') : null);
        this._tileStyle = `border-radius: ${this._radii.tile}px;`;
    }

    _syncCorners() {
        this._syncRadii();
        this._background.setCorners(this.extend ? 0 : this._radii.dock,
            this._settings.get_string('corner-shape') === 'squircle');
        for (const item of [...this._items, ...this._appsButton ? [this._appsButton] : []])
            item.child._delegate.icon.style = this._tileStyle;
    }

    syncAppearance() {
        this._syncCorners();
        const {colorSource} = this._background;
        const customOpacity = this._settings.get_boolean('custom-opacity');
        const customColor = this._settings.get_boolean('custom-color');
        colorSource.set_style(null);
        if (!customOpacity && !customColor)
            return;

        let color = colorSource.get_theme_node().get_background_color();
        let alpha = color.alpha / 255;
        if (customColor) {
            const [valid, parsed] = this._parseColor(this._settings.get_string('color'));
            if (valid) {
                color = parsed;
                alpha = 1;
            }
        }
        if (customOpacity)
            alpha = this._settings.get_double('opacity');
        colorSource.set_style('background-color: ' +
            `rgba(${color.red}, ${color.green}, ${color.blue}, ${alpha.toFixed(3)});`);
    }

    _parseColor(text) {
        const match = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(text);
        if (!match)
            return [false, null];
        const [red, green, blue] = match.slice(1).map(value => Math.min(255, Number(value)));
        return [true, {red, green, blue}];
    }

    /* Showing and hiding */

    _onHoverChanged() {
        if (this.hover && this._shown) {
            this._clearTimeout('hide');
            this._revealed = true;
            this._syncVisibility();
        } else {
            this._scheduleHide(this._settings.get_int('hide-delay'));
        }
    }

    _scheduleHide(delay) {
        this._setTimeout('hide', delay, () => {
            if (this.hover)
                return;
            this._revealed = false;
            this._syncVisibility();
        });
    }

    _reveal() {
        if (this._shown || this._inOverview)
            return;
        this._revealed = true;
        this._syncVisibility();
        // The pointer may already have left, in which case no hover change follows.
        this._scheduleHide(this._settings.get_int('animation-time') +
            this._settings.get_int('hide-delay') + 200);
    }

    get _blockedByFullscreen() {
        return Main.layoutManager.monitors[this.monitor.index]?.inFullscreen ?? false;
    }

    _shouldShow() {
        if (this._startingUp)
            return false;
        // Takes the place of GNOME's dash there.
        if (this._inOverview)
            return true;
        const held = this._revealed || this._dragging || this._openMenus > 0;
        if (this._blockedByFullscreen)
            return held && this._settings.get_boolean('reveal-in-fullscreen');
        if (this._visibility === 'always' || held)
            return true;
        return this._visibility === 'smart' && !this._overlap.overlaps;
    }

    _syncVisibility(duration = this._settings.get_int('animation-time')) {
        if (!this._placed)
            return;
        const show = this._shouldShow();
        if (show === this._shown) {
            // An animation that was cut short would leave the dock stuck halfway.
            if (!this.get_transition('translation-y'))
                this._slide(0);
            return;
        }
        this._shown = show;
        this._slide(duration);
        this._syncEdgeTrigger();
        if (!show && this._labelItem)
            this._hideLabel(this._labelItem);
        this._tellWidgets();
    }

    /** Brings everything in line with the current state, without relying on past signals. */
    refresh() {
        this._geometryKey = null;
        this._overlap?.check();
        this._syncVisibility();
        this._syncEdgeTrigger();
        this.queue_relayout();
        this._queueRedisplay();
    }

    _slide(duration) {
        const target = this._shown ? 0 : this.height;
        this.remove_transition('translation-y');
        if (duration === 0) {
            this.translation_y = target;
            return;
        }
        this.ease({
            translation_y: target,
            duration,
            mode: this._shown
                ? Clutter.AnimationMode.EASE_OUT_QUAD : Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (this._shown)
                    this.sync_hover();
                this._items.forEach(item => item.child.syncIconGeometry());
            },
        });
    }

    // Cuts off the part that slid past the edge, so it never shows up on a
    // monitor below this one.
    _syncClip() {
        if (this.translation_y === 0)
            this.remove_clip();
        else
            this.set_clip(0, 0, this.width, Math.max(0, this.height - this.translation_y));
    }

    _syncGeometry() {
        if (!this.has_allocation() || this.width === 0 || this.height === 0)
            return;

        const {x1, y1, x2, y2} = this.get_allocation_box();
        const key = [x1, y1, x2, y2].join();
        if (key === this._geometryKey)
            return;
        this._geometryKey = key;
        this._overlap?.setArea({x1, y1, x2, y2});
        this._anchor.set_position(x1, y1);
        this._anchor.set_size(x2 - x1, y2 - y1);

        if (!this._placed) {
            this._placed = true;
            this._overlap?.check();
            this._shown = !this._slideIn && this._shouldShow();
            this._slide(0);
            this.opacity = 255;
            this._tellWidgets();
            this._syncVisibility(SLIDE_IN_MS);
            this._loadWidgetsLater();
        } else if (!this._shown) {
            this._slide(0);
        }
        this._syncEdgeTrigger();
        this._items.forEach(item => item.child.syncIconGeometry());
    }

    /* Revealing from the screen edge */

    _syncEdgeTrigger() {
        this._removeEdgeTrigger();
        if (!this._placed || this._shown || this._inOverview ||
            this._startingUp || this._visibility === 'always')
            return;
        if (this._blockedByFullscreen && !this._settings.get_boolean('reveal-in-fullscreen'))
            return;

        const {x1, x2, y2} = this.get_allocation_box();
        if (this._settings.get_boolean('require-pressure'))
            this._addBarrier(x1, x2, y2);
        else
            this._addEdgeStrip(x1, x2, y2);
    }

    _addBarrier(x1, x2, y) {
        this._barrier = new Meta.Barrier({
            backend: global.backend,
            x1, x2, y1: y, y2: y,
            directions: Meta.BarrierDirection.NEGATIVE_Y,
        });
        this._pressure = new Layout.PressureBarrier(
            this._settings.get_int('pressure-threshold'),
            PRESSURE_TIMEOUT_MS,
            Shell.ActionMode.NORMAL);
        this._pressure.addBarrier(this._barrier);
        this._pressure.connect('trigger', () => {
            // The barrier is removed on reveal, so wait until its event is handled.
            this._setTimeout('show', 0, () => this._reveal());
        });
    }

    _addEdgeStrip(x1, x2, y) {
        this._strip = new Clutter.Actor({
            reactive: true, x: x1, y: y - 1, width: x2 - x1, height: 1,
        });
        this._strip.connect('enter-event', () => {
            this._setTimeout('show', this._settings.get_int('show-delay'), () => this._reveal());
            return Clutter.EVENT_PROPAGATE;
        });
        this._strip.connect('leave-event', () => {
            this._clearTimeout('show');
            return Clutter.EVENT_PROPAGATE;
        });
        Main.layoutManager.addChrome(this._strip);
    }

    _removeEdgeTrigger() {
        this._clearTimeout('show');
        if (this._pressure) {
            this._pressure.destroy();
            this._pressure = null;
        }
        this._barrier?.destroy();
        this._barrier = null;
        this._strip?.destroy();
        this._strip = null;
    }
});
