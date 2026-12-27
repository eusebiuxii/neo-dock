// SPDX-License-Identifier: GPL-2.0-or-later
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

const SQUIRCLE_EXPONENT = 3;
const CORNER_STEPS = 24;

// Gap between the dock's edge and the tile behind an icon.
export const TILE_INSET = 6;
// Space between that tile and the icon itself.
export const ICON_INSET = 6;
const TILE_ROUNDNESS = 0.27;

/** Corner radii that share one centre: outer radius = inner radius + padding. */
export function concentricRadii(iconSize, customRadius = null) {
    const tile = customRadius === null
        ? Math.round((iconSize + 2 * ICON_INSET) * TILE_ROUNDNESS)
        : Math.max(0, customRadius - TILE_INSET);
    return {
        dock: customRadius ?? tile + TILE_INSET,
        tile,
        icon: Math.max(0, tile - ICON_INSET),
    };
}

/**
 * Traces a rounded rectangle whose corners are superellipses. They touch the
 * circular corner of the same radius on the diagonal, but ease into the edges
 * instead of starting abruptly, and never reach outside of that circle.
 */
function squirclePath(cr, width, height, radius) {
    const limit = Math.min(width, height) / 2;
    const r = Math.min(radius, limit);
    const inset = r * (1 - Math.SQRT1_2);
    let exponent = SQUIRCLE_EXPONENT;
    let size = inset / (1 - 2 ** (-1 / exponent));
    if (size > limit) {
        // Not enough room to ease in fully, so move towards a circle.
        size = limit;
        exponent = inset > 0 ? -1 / Math.log2(1 - inset / size) : SQUIRCLE_EXPONENT;
    }

    const corners = [
        [width - size, size, 1, -1, false],
        [width - size, height - size, 1, 1, true],
        [size, height - size, -1, 1, false],
        [size, size, -1, -1, true],
    ];
    cr.newPath();
    for (const [cx, cy, sx, sy, startsAtSide] of corners) {
        for (let i = 0; i <= CORNER_STEPS; i++) {
            const step = startsAtSide ? i : CORNER_STEPS - i;
            const angle = step / CORNER_STEPS * Math.PI / 2;
            const x = Math.max(0, Math.cos(angle)) ** (2 / exponent);
            const y = Math.max(0, Math.sin(angle)) ** (2 / exponent);
            cr.lineTo(cx + sx * size * x, cy + sy * size * y);
        }
    }
    cr.closePath();
}

/**
 * The dock's background. CSS cannot draw squircles, so this widget keeps the
 * theme's style classes and corner radius (which Blur My Shell reads) but stays
 * see-through, and paints the themed colour itself. A hidden twin with the same
 * classes tells us what that colour is.
 */
export const DockBackground = GObject.registerClass(
class NeoDockBackground extends St.Widget {
    _init() {
        super._init({
            style_class: 'dash-background',
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
        });
        this._radius = 0;
        this._squircle = false;

        this.colorSource = new St.Widget({
            style_class: this.style_class,
            opacity: 0,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.START,
        });
        this._shape = new St.DrawingArea({x_expand: true, y_expand: true});
        this._shape.connect('repaint', () => this._paint());
        this.add_child(this._shape);

        this.connect('notify::style-class',
            () => (this.colorSource.style_class = this.style_class));
        this.colorSource.connect('style-changed', () => this._shape.queue_repaint());
    }

    setCorners(radius, squircle) {
        this._radius = radius;
        this._squircle = squircle;
        const style = 'background-color: transparent !important; ' +
            'background-image: none; box-shadow: none; border: none; ' +
            `border-radius: ${radius}px;`;
        if (this.style !== style)
            this.style = style;
        this._shape.queue_repaint();
    }

    _paint() {
        const cr = this._shape.get_context();
        const [width, height] = this._shape.get_surface_size();
        const color = this.colorSource.get_theme_node().get_background_color();
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const radius = Math.min(this._radius * scale, width / 2, height / 2);

        if (radius <= 0) {
            cr.rectangle(0, 0, width, height);
        } else if (this._squircle) {
            squirclePath(cr, width, height, radius);
        } else {
            cr.newPath();
            cr.arc(width - radius, radius, radius, -Math.PI / 2, 0);
            cr.arc(width - radius, height - radius, radius, 0, Math.PI / 2);
            cr.arc(radius, height - radius, radius, Math.PI / 2, Math.PI);
            cr.arc(radius, radius, radius, Math.PI, Math.PI * 1.5);
            cr.closePath();
        }
        cr.setSourceRGBA(color.red / 255, color.green / 255, color.blue / 255, color.alpha / 255);
        cr.fillPreserve();

        const node = this.colorSource.get_theme_node();
        const border = node.get_border_width(St.Side.TOP);
        if (border > 0) {
            const line = node.get_border_color(St.Side.TOP);
            cr.setSourceRGBA(line.red / 255, line.green / 255, line.blue / 255, line.alpha / 255);
            cr.clipPreserve();
            cr.setLineWidth(border * 2);
            cr.stroke();
        }
        cr.$dispose();
    }
});
