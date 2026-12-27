// SPDX-License-Identifier: GPL-2.0-or-later

// Web apps installed from a Chromium browser are started by that browser.
const APP_ID = /--app-id=(\w+)/;

/** The browser's own id for a web app, or null if the command starts something else. */
export function webAppId(command) {
    return APP_ID.exec(command ?? '')?.[1] ?? null;
}

/** Whether the command starts a browser that goes by one of these names. */
export function startsBrowser(command, names) {
    const text = command.toLowerCase();
    return names.some(name => name && text.includes(name.toLowerCase()));
}
