// SPDX-License-Identifier: GPL-2.0-or-later
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// Shorter names are too likely to match by accident.
const MIN_PREFIX = 4;

function readFile(path) {
    try {
        return new TextDecoder().decode(GLib.file_get_contents(path)[1]);
    } catch {
        return '';
    }
}

function parentOf(pid) {
    // The process name in brackets may contain anything, so skip past it.
    const stat = readFile(`/proc/${pid}/stat`);
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]) || 0;
}

function isSameOrChild(pid, ancestor) {
    for (let current = Number(pid); current > 1; current = parentOf(current)) {
        if (current === ancestor)
            return true;
    }
    return false;
}

const normalize = name => (name ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

function namesMatch(a, b) {
    const [short, long] = a.length < b.length ? [a, b] : [b, a];
    return short !== '' && (short === long || short.length >= MIN_PREFIX && long.startsWith(short));
}

/**
 * Finds the sound a media player is making. Browsers play it from a child
 * process, and sandboxed apps hide their process, so names are compared too.
 * Resolves to the stream's PipeWire serial, or null.
 */
export async function findAudioStream(player, cancellable) {
    let streams;
    try {
        const process = Gio.Subprocess.new(['pactl', '-f', 'json', 'list', 'sink-inputs'],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        const output = await new Promise((resolve, reject) => {
            process.communicate_utf8_async(null, cancellable, (_process, result) => {
                try {
                    resolve(process.communicate_utf8_finish(result)[1]);
                } catch (error) {
                    reject(error);
                }
            });
        });
        streams = JSON.parse(output);
    } catch (error) {
        if (!cancellable.is_cancelled())
            console.warn(`Neo Dock: cannot list audio streams: ${error.message}`);
        return null;
    }

    const playerNames = player.audioNames.map(normalize);
    const rank = ({corked, properties}) => {
        const names = ['application.name', 'application.id', 'application.process.binary',
            'node.name', 'pipewire.access.portal.app_id'].map(key => normalize(properties[key]));
        const matches = player.pid &&
                isSameOrChild(properties['application.process.id'], player.pid) ||
            names.some(name => playerNames.some(other => namesMatch(name, other)));
        return matches ? 1 + Number(!corked) : 0;
    };
    // Of several, prefer one that is playing, then the newest.
    const [best] = streams
        .map(stream => ({
            rank: rank(stream), serial: Number(stream.properties['object.serial'] ?? stream.index),
        }))
        .filter(stream => stream.rank > 0)
        .sort((a, b) => b.rank - a.rank || b.serial - a.serial);
    return best ? String(best.serial) : null;
}
