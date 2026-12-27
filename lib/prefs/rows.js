// SPDX-License-Identifier: GPL-2.0-or-later
import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';

import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const MAX_VALUE_CHARS = 24;

/**
 * Adds a button that is only there while the setting differs from its default.
 * Defaults live in the schema. Resetting clears the saved value, so the setting
 * also follows if a later version changes the default.
 */
function addResetButton(row, settings, key) {
    const button = new Gtk.Button({
        icon_name: 'edit-undo-symbolic',
        tooltip_text: _('Reset to default'),
        valign: Gtk.Align.CENTER,
        css_classes: ['flat', 'circular'],
    });
    button.connect('clicked', () => settings.reset(key));
    row.add_suffix(button);
    // In front of the row's own control, which then stays in line with the others.
    const suffixes = button.get_parent();
    suffixes.reorder_child_after(button, null);
    // Spin rows stretch their number, which would push the button towards the title.
    suffixes.hexpand = true;
    suffixes.halign = Gtk.Align.END;

    const sync = () => (button.visible =
        !settings.get_value(key).equal(settings.get_default_value(key)));
    settings.connect(`changed::${key}`, sync);
    sync();
    return row;
}

export function addGroup(page, title, description = null) {
    const group = newGroup(title, description);
    page.add(group);
    return group;
}

export function newGroup(title, description = null) {
    return new Adw.PreferencesGroup({title: title ?? '', description});
}

export function switchRow(settings, key, title, subtitle = '') {
    const row = new Adw.SwitchRow({title, subtitle});
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return addResetButton(row, settings, key);
}

/** A switch that unfolds further rows while it is on. */
export function expanderRow(settings, key, title) {
    const row = new Adw.ExpanderRow({title, show_enable_switch: true});
    settings.bind(key, row, 'enable-expansion', Gio.SettingsBindFlags.DEFAULT);
    return addResetButton(row, settings, key);
}

export function spinRow(settings, key, title, lower, upper, step, subtitle = '') {
    const row = new Adw.SpinRow({
        title,
        subtitle,
        adjustment: new Gtk.Adjustment({lower, upper, step_increment: step}),
    });
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return addResetButton(row, settings, key);
}

/** For a setting stored as 0-1 but shown as a percentage. */
export function percentRow(settings, key, title, lower) {
    const row = new Adw.SpinRow({
        title: `${title} (%)`,
        adjustment: new Gtk.Adjustment({lower, upper: 100, step_increment: 5}),
    });
    const stored = () => Math.round(settings.get_double(key) * 100);
    const sync = () => (row.value = stored());
    sync();
    settings.connect(`changed::${key}`, sync);
    // Writing back a value that was just read would undo a reset.
    row.connect('notify::value', () => {
        if (row.value !== stored())
            settings.set_double(key, row.value / 100);
    });
    return addResetButton(row, settings, key);
}

// The built-in label for the chosen option gives up its space first and ends up
// as "…". This one keeps enough of it, so that the row's description wraps instead.
function selectedLabelFactory() {
    const factory = new Gtk.SignalListItemFactory();
    factory.connect('setup', (_factory, item) => {
        item.child = new Gtk.Label({xalign: 1, ellipsize: Pango.EllipsizeMode.END});
    });
    factory.connect('bind', (_factory, item) => {
        item.child.label = item.item.string;
        item.child.width_chars = Math.min(item.item.string.length, MAX_VALUE_CHARS);
    });
    return factory;
}

/** Options are [value, label] pairs. */
export function comboRow(settings, key, title, options, subtitle = '') {
    const row = new Adw.ComboRow({
        title,
        subtitle,
        model: Gtk.StringList.new(options.map(([, label]) => label)),
    });
    row.list_factory = row.factory;
    row.factory = selectedLabelFactory();
    const sync = () => {
        const index = options.findIndex(([value]) => value === settings.get_string(key));
        if (index !== -1)
            row.selected = index;
    };
    sync();
    settings.connect(`changed::${key}`, sync);
    row.connect('notify::selected', () => {
        const [value] = options[row.selected];
        if (value !== settings.get_string(key))
            settings.set_string(key, value);
    });
    return addResetButton(row, settings, key);
}

export function colorPickerRow(settings, key, title) {
    const button = new Gtk.ColorDialogButton({
        dialog: new Gtk.ColorDialog({with_alpha: false}),
        valign: Gtk.Align.CENTER,
    });
    const stored = () => {
        const color = new Gdk.RGBA();
        color.parse(settings.get_string(key));
        return color;
    };
    const sync = () => (button.rgba = stored());
    sync();
    settings.connect(`changed::${key}`, sync);
    button.connect('notify::rgba', () => {
        if (!button.rgba.equal(stored()))
            settings.set_string(key, button.rgba.to_string());
    });
    const row = new Adw.ActionRow({title, activatable_widget: button});
    row.add_suffix(button);
    return addResetButton(row, settings, key);
}
