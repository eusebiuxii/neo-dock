// SPDX-License-Identifier: GPL-2.0-or-later
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

/**
 * Lets the docks take the place of GNOME's dash in the overview. The original
 * dash stays where it is, only hidden, because the overview relies on it. It
 * reports the size of our dock, so that everything else moves out of the way.
 */
export class OverviewIntegration {
    constructor(docks) {
        this._docks = docks.filter(
            dock => dock.monitor.index === Main.layoutManager.primaryIndex);
        this._active = true;
        this._overrides = [];
        this._dash = Main.overview.dash;
        this._controls = Main.overview._overview.controls;
        this._height = this._docks[0]?.height ?? 0;
        try {
            this._takeOver();
        } catch (error) {
            this.destroy();
            throw error;
        }
    }

    _takeOver() {
        this._dash.connectObject('notify::visible', () => this._dash.hide(), this);
        this._dash.hide();

        this._override('get_preferred_height', () => [this._height, this._height]);
        this._override('allocate', () => {});
        for (const dock of this._docks)
            dock.connectObject('notify::allocation', () => this._queueSync(), this);
        this._controls.queue_relayout();
    }

    destroy() {
        this._active = false;
        this._docks.forEach(dock => dock.disconnectObject(this));
        this._docks = [];
        for (const {name, replacement} of this._overrides) {
            // Another extension may have put its own on top, which has to stay.
            if (this._dash[name] === replacement)
                delete this._dash[name];
        }
        this._dash.disconnectObject(this);
        this._dash.show();
        this._controls.queue_relayout();
    }

    _override(name, callback) {
        const original = this._dash[name].bind(this._dash);
        const replacement = (...args) => this._active ? callback() : original(...args);
        this._dash[name] = replacement;
        this._overrides.push({name, replacement});
    }

    _queueSync() {
        const height = this._docks[0].height;
        if (height === this._height)
            return;
        this._height = height;
        // Not allowed to change the layout from within an allocation.
        Promise.resolve().then(() => {
            if (this._active)
                this._controls.queue_relayout();
        });
    }
}
