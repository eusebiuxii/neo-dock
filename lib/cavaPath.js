// SPDX-License-Identifier: GPL-2.0-or-later
import GLib from 'gi://GLib';

/** Also used by the settings window, so it must not import anything from the shell. */
export function findCava() {
    const local = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'cava']);
    return GLib.find_program_in_path('cava') ??
        (GLib.file_test(local, GLib.FileTest.IS_EXECUTABLE) ? local : null);
}
