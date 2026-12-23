'use strict';
/*
 * OpenBOR games, played natively from their .pak.
 *
 * Every OpenBOR game is made for one build of the engine and used to need that exact one, which
 * is why each download carries its own .exe. AnyBOR (retrodiv/AnyBOR-libretro) holds hundreds of
 * builds and picks the right one from the game; borplayer (native/openbor/) is the small window
 * it runs in. So a game is just its .pak: a row whose executable ends in .pak is played this way,
 * and one whose executable is still the download's own .exe goes on running under Proton.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const isPak = (exe) => /\.pak$/i.test(String(exe || ''));

function files(binDir) {
    const dir = path.join(binDir, 'openbor');
    return { player: path.join(dir, 'borplayer'), core: path.join(dir, 'anybor_libretro.so') };
}

// The settings, saves and the note of which engine worked go in the game's own folder, where the
// original engine keeps its Saves/ too.
function command({ binDir, exe, installPath, title, engine, fullscreen = true }) {
    const { player, core } = files(binDir);
    return {
        cmd: player,
        args: ['--core', core, '--save-dir', installPath || path.dirname(exe), '--title', title || 'OpenBOR',
               ...(fullscreen ? ['--fullscreen'] : []), ...(engine ? ['--engine', engine] : []), exe],
        env: {}, method: 'openbor',
    };
}

let _engines = null;
function listEngines(binDir) {
    if (_engines) return _engines;
    const { player, core } = files(binDir);
    const r = spawnSync(player, ['--core', core, '--list-engines'], { encoding: 'utf8', timeout: 10000 });
    const out = r.status === 0 ? r.stdout.split('\n').filter(Boolean) : [];
    if (out.length) _engines = out;
    return out;
}

// The game inside an unpacked download: the biggest .pak, since some carry small extras.
function findPak(root, maxDepth = 4) {
    let best = null;
    const walk = (dir, depth) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) { if (depth < maxDepth) walk(p, depth + 1); }
            else if (e.isFile() && isPak(e.name)) {
                const size = fs.statSync(p).size;
                if (!best || size > best.size) best = { path: p, size };
            }
        }
    };
    walk(root, 0);
    return best ? best.path : '';
}

module.exports = { isPak, files, command, listEngines, findPak };
