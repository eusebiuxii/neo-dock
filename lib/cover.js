// SPDX-License-Identifier: GPL-2.0-or-later
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const MAX_BYTES = 20 * 1024 * 1024;
// Dark covers would otherwise give bars that vanish on a dark dock.
const MIN_BRIGHTNESS = 150;

// Temporary files of Chromium and browsers based on it.
const CHROMIUM_FILE = /\/\.?(?:org|com)\.[\w.-]+\.\w{6}$/;

let nextLoaderId = 0;

function cacheDir() {
    return GLib.build_filenamev([GLib.get_user_cache_dir(), 'neo-dock']);
}

function centerSquare(pixbuf, size) {
    const side = Math.min(pixbuf.width, pixbuf.height);
    return pixbuf.new_subpixbuf(
        Math.floor((pixbuf.width - side) / 2), Math.floor((pixbuf.height - side) / 2), side, side)
        .scale_simple(size, size, GdkPixbuf.InterpType.BILINEAR);
}

// Until the real cover has loaded, Chromium browsers send their own logo. Unlike
// a cover, it has see-through corners.
function isBrowserLogo(url, pixbuf) {
    if (!CHROMIUM_FILE.test(url) || !pixbuf.has_alpha)
        return false;
    const pixels = pixbuf.get_pixels();
    const {width, height, rowstride, n_channels: channels} = pixbuf;
    return [[0, 0], [width - 1, 0], [0, height - 1], [width - 1, height - 1]].every(
        ([x, y]) => pixels[y * rowstride + x * channels + 3] === 0);
}

/** The cover's typical colour, favouring vivid pixels and kept light enough to see. */
function dominantColor(pixbuf) {
    const small = pixbuf.scale_simple(16, 16, GdkPixbuf.InterpType.BILINEAR);
    const pixels = small.get_pixels();
    const {rowstride, n_channels: channels} = small;
    const sum = [0, 0, 0];
    let total = 0;
    for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
            const at = y * rowstride + x * channels;
            const rgb = [pixels[at], pixels[at + 1], pixels[at + 2]];
            const weight = (Math.max(...rgb) - Math.min(...rgb)) ** 2 + 1;
            rgb.forEach((value, i) => (sum[i] += value * weight));
            total += weight;
        }
    }
    const color = sum.map(value => value / total);
    // Blue and purple look much darker than their numbers suggest.
    const brightness = 0.3 * color[0] + 0.59 * color[1] + 0.11 * color[2];
    const lift = Math.max(0, (MIN_BRIGHTNESS - brightness) / (255 - brightness));
    const [red, green, blue] = color.map(
        value => Math.round(value + (255 - value) * lift));
    return {red, green, blue};
}

/**
 * Turns a cover URL into square image files of the sizes needed. Decoding once
 * and scaling down properly looks better than letting the shell do it, and
 * unique file names avoid stale images when a player reuses one path.
 */
export class CoverLoader {
    constructor() {
        this._id = nextLoaderId++;
        this._count = 0;
        this._files = [];
        this._cancellable = null;
    }

    cancel() {
        this._cancellable?.cancel();
    }

    /** Resolves to {files: {size: path}, color}, or null if there is no usable cover. */
    async load(url, sizes) {
        this._cancellable?.cancel();
        const cancellable = this._cancellable = new Gio.Cancellable();
        if (!url)
            return null;

        try {
            const bytes = await this._fetch(url, cancellable);
            const pixbuf = await this._decode(bytes, cancellable);
            if (cancellable.is_cancelled())
                return null;
            if (isBrowserLogo(url, pixbuf))
                throw new Error('it is the logo of the browser');

            GLib.mkdir_with_parents(cacheDir(), 0o700);
            const files = {};
            const count = this._count++;
            for (const size of sizes) {
                files[size] = GLib.build_filenamev(
                    [cacheDir(), `cover-${this._id}-${count}-${size}.png`]);
                centerSquare(pixbuf, size).savev(files[size], 'png', [], []);
            }
            const color = dominantColor(pixbuf);
            this._deleteFiles();
            this._files = Object.values(files);
            return {files, color};
        } catch (error) {
            if (!cancellable.is_cancelled())
                console.debug(`Neo Dock: no cover: ${error.message}`);
            return null;
        }
    }

    _fetch(url, cancellable) {
        const inline = /^data:image\/[\w.+-]+;base64,(.*)$/s.exec(url);
        if (inline)
            return Promise.resolve(new GLib.Bytes(GLib.base64_decode(inline[1])));

        const file = url.startsWith('/') ? Gio.File.new_for_path(url) : Gio.File.new_for_uri(url);
        return new Promise((resolve, reject) => {
            file.load_bytes_async(cancellable, (_file, result) => {
                try {
                    const [bytes] = file.load_bytes_finish(result);
                    if (bytes.get_size() > MAX_BYTES)
                        throw new Error('image is too large');
                    resolve(bytes);
                } catch (error) {
                    reject(error);
                }
            });
        });
    }

    _decode(bytes, cancellable) {
        return new Promise((resolve, reject) => {
            GdkPixbuf.Pixbuf.new_from_stream_async(
                Gio.MemoryInputStream.new_from_bytes(bytes), cancellable, (_source, result) => {
                    try {
                        resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(result));
                    } catch (error) {
                        reject(error);
                    }
                });
        });
    }

    _deleteFiles() {
        this._files.forEach(path => GLib.unlink(path));
        this._files = [];
    }

    destroy() {
        this._cancellable?.cancel();
        this._deleteFiles();
    }
}
