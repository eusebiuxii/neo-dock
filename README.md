# Neo Dock

A dock for the GNOME desktop. The same dock is there on the desktop and in the
overview, where it takes the place of GNOME's dash.

- Pinned and running apps, drag to pin and reorder, drop on the app grid button to unpin
- Hides when a window covers it, always hides, or always stays
- At the bottom of the screen, on one or all monitors
- Fits every monitor on its own: icons only shrink where the screen is too narrow
- Follows the shell theme, with optional custom opacity and colour
- Squircle or round corners that follow the curve of the icons inside
- Music widget: album cover, visualizer, optional title and buttons, and a
  menu with seeking, the player's own volume, shuffle, repeat and player choice
- Works with Blur My Shell (use its Dash settings)

Requires GNOME 51. The visualizer needs [cava](https://github.com/karlstav/cava),
and `pactl` to listen to a single app. On Fedora: `sudo dnf install cava`.

## Install

    make install

Log out and back in, then:

    make enable
    make prefs

Neo Dock waits while Dash to Dock, Ubuntu Dock or Dash to Panel is on, and
appears as soon as that is turned off.

`make nested` tries it in a window. It installs the extension first, but does
not turn it on in your session.

## Code

| File | What it does |
|---|---|
| `extension.js` | Creates one dock per monitor and reacts to settings |
| `lib/dock.js` | The dock: contents, hiding, dragging, appearance |
| `lib/items.js` | App icons, indicators, click actions |
| `lib/overview.js` | Puts the dock in the overview instead of GNOME's dash |
| `lib/overlap.js` | Detects windows covering the dock |
| `lib/background.js` | Squircle background and corner radii |
| `lib/widgets/` | Dock widgets; list new ones in `index.js` |
| `lib/mpris.js`, `lib/cover.js`, `lib/visualizer.js`, `lib/appAudio.js` | Used by the music widget |
| `lib/webApps.js` | Recognises web apps such as YouTube Music |
| `prefs.js`, `lib/prefs/` | Settings window; list new widgets in `lib/prefs/widgets.js` too |

GNOME loads extensions one by one, those with the most `session-modes` first.
Listing the desktop modes in `metadata.json` makes the dock appear about two
seconds sooner at login when many extensions are installed.

Defaults, including what the reset buttons go back to, are in `schemas/`.

The dock is named `dash` and has a `_background` on purpose: shell themes and
Blur My Shell recognise it that way.

GPL-2.0-or-later. Builds on GNOME Shell's dash.
