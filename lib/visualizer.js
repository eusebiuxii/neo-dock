// SPDX-License-Identifier: GPL-2.0-or-later
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {findCava} from './cavaPath.js';

const FADE_PER_SECOND = 0.8 ** 60;
const BAR_WIDTH = 3;
const BAR_GAP = 3;
// How much cava smooths, from 0 to 100. Nothing is smoothed again after that.
const NOISE_REDUCTION = {snappy: 10, balanced: 40, smooth: 77};
// PipeWire has the least delay. Pulse is there for cava builds without it.
const INPUT_METHODS = ['pipewire', 'pulse'];

/** Runs cava, which listens to the sound output, and hands over its newest frame. */
class Spectrum {
    constructor(bars, response, frameRate, onFrame) {
        this._bars = bars;
        this._response = response;
        this._frameRate = frameRate;
        this._onFrame = onFrame;
        this._start(0);
    }

    _start(methodIndex) {
        const cava = findCava();
        const method = INPUT_METHODS[methodIndex];
        if (!cava || !method)
            return;

        const config = `[general]
framerate = ${this._frameRate}
bars = ${this._bars}
autosens = 1
lower_cutoff_freq = 50
higher_cutoff_freq = 10000
[input]
method = ${method}
source = auto
[output]
method = raw
raw_target = /dev/stdout
data_format = binary
bit_format = 8bit
channels = mono
mono_option = average
[smoothing]
monstercat = 0
noise_reduction = ${NOISE_REDUCTION[this._response]}
`;
        try {
            const [file, stream] = Gio.File.new_tmp('neo-dock-XXXXXX.conf');
            stream.close(null);
            file.replace_contents(new TextEncoder().encode(config), null, false,
                Gio.FileCreateFlags.NONE, null);
            this._config = file;
            this._process = Gio.Subprocess.new([cava, '-p', file.get_path()],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (error) {
            console.warn(`Neo Dock: cannot start cava: ${error.message}`);
            this.stop();
            return;
        }

        this._cancellable = new Gio.Cancellable();
        this._read(this._process.get_stdout_pipe(), this._cancellable, methodIndex)
            .catch(error => console.warn(`Neo Dock: cava: ${error.message}`));
    }

    async _read(stream, cancellable, methodIndex) {
        let rest = new Uint8Array(0);
        let gotFrames = false;
        while (true) {
            // eslint-disable-next-line no-await-in-loop
            const chunk = await this._readChunk(stream, cancellable);
            if (cancellable.is_cancelled())
                return;
            if (!chunk || chunk.length === 0)
                break;

            const data = new Uint8Array(rest.length + chunk.length);
            data.set(rest);
            data.set(chunk, rest.length);
            const frames = Math.floor(data.length / this._bars);
            // If several frames piled up, only the last one is still current.
            if (frames > 0) {
                gotFrames = true;
                this._onFrame?.(data.subarray((frames - 1) * this._bars, frames * this._bars));
            }
            rest = data.slice(frames * this._bars);
        }

        // cava quit by itself, most likely because it lacks this input method.
        this._cleanUp();
        if (!gotFrames)
            this._start(methodIndex + 1);
    }

    _readChunk(stream, cancellable) {
        return new Promise(resolve => {
            stream.read_bytes_async(this._bars * 8, GLib.PRIORITY_DEFAULT, cancellable,
                (_stream, result) => {
                    try {
                        resolve(stream.read_bytes_finish(result).toArray());
                    } catch {
                        resolve(null);
                    }
                });
        });
    }

    _cleanUp() {
        this._cancellable?.cancel();
        this._cancellable = null;
        this._process?.force_exit();
        this._process = null;
        this._config?.delete_async(GLib.PRIORITY_DEFAULT, null, null);
        this._config = null;
    }

    stop() {
        this._onFrame = null;
        this._cleanUp();
    }
}

export const Visualizer = GObject.registerClass(
class NeoDockVisualizer extends St.DrawingArea {
    _init({bars, style, response, color, frameRate}) {
        super._init({style_class: `neo-dock-visualizer ${color}`});
        this._bars = bars;
        this._style = style;
        this._response = response;
        this._frameRate = frameRate;
        this._levels = new Array(bars).fill(0);
        this._color = null;
        this._running = false;
        this._fadeId = 0;

        this.connect('repaint', () => this._paint());
        this.connect('destroy', () => this._stop());
    }

    /** Only listens while it is wanted, so a hidden or paused widget costs nothing. */
    setRunning(running) {
        if (running === this._running)
            return;
        this._running = running;
        if (running) {
            this._stopFade();
            this._spectrum = new Spectrum(
                this._bars, this._response, this._frameRate, frame => this._onFrame(frame));
        } else {
            this._stop();
            this._fadeOut();
        }
    }

    _onFrame(frame) {
        let changed = false;
        for (let i = 0; i < this._bars; i++) {
            const level = frame[i] / 255;
            changed ||= level !== this._levels[i];
            this._levels[i] = level;
        }
        // Silence is the same frame over and over.
        if (changed)
            this.queue_repaint();
    }

    /** Overrides the colour from the stylesheet, or goes back to it with null. */
    setColor(color) {
        this._color = color;
        this.queue_repaint();
    }

    setHeight(height) {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        this.set_size((this._bars * (BAR_WIDTH + BAR_GAP) - BAR_GAP) * scale, height * scale);
    }

    _stop() {
        this._spectrum?.stop();
        this._spectrum = null;
        this._stopFade();
    }

    _stopFade() {
        if (this._fadeId)
            GLib.source_remove(this._fadeId);
        this._fadeId = 0;
    }

    _fadeOut() {
        const fade = FADE_PER_SECOND ** (1 / this._frameRate);
        this._fadeId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000 / this._frameRate, () => {
            this._levels = this._levels.map(level => level < 0.02 ? 0 : level * fade);
            this.queue_repaint();
            if (this._levels.some(level => level > 0))
                return GLib.SOURCE_CONTINUE;
            this._fadeId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    _paint() {
        const cr = this.get_context();
        const [width, height] = this.get_surface_size();
        const color = this._color ?? this.get_theme_node().get_foreground_color();
        cr.setSourceRGBA(color.red / 255, color.green / 255, color.blue / 255, 1);
        if (this._style === 'wave')
            this._paintWave(cr, width, height);
        else
            this._paintBars(cr, width, height);
        cr.$dispose();
    }

    _paintBars(cr, width, height) {
        const pitch = (width + BAR_GAP * width / (this._bars * (BAR_WIDTH + BAR_GAP) - BAR_GAP)) /
            this._bars;
        const barWidth = Math.max(1, pitch * BAR_WIDTH / (BAR_WIDTH + BAR_GAP));
        const radius = barWidth / 2;
        this._levels.forEach((level, i) => {
            const length = Math.max(barWidth, level * height);
            const x = i * pitch;
            const y = this._style === 'mirrored' ? (height - length) / 2 : height - length;
            cr.newSubPath();
            cr.arc(x + radius, y + radius, radius, Math.PI, 0);
            cr.arc(x + radius, y + length - radius, radius, 0, Math.PI);
            cr.closePath();
        });
        cr.fill();
    }

    _paintWave(cr, width, height) {
        const step = width / (this._bars - 1);
        const yOf = level => height - Math.max(2, level * height);
        cr.moveTo(0, height);
        cr.lineTo(0, yOf(this._levels[0]));
        for (let i = 1; i < this._bars; i++) {
            const middle = (i - 0.5) * step;
            const [from, to] = [yOf(this._levels[i - 1]), yOf(this._levels[i])];
            cr.curveTo(middle, from, middle, to, i * step, to);
        }
        cr.lineTo(width, height);
        cr.closePath();
        cr.fill();
    }
});
