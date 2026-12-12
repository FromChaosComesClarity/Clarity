'use strict';
/*
 * MangoHud, the performance overlay: whether a game gets it, and how.
 *
 * One setting, three answers: every game, no game, or the games you ticked on their own
 * page. What "turning it on" means depends on who starts the game, and that is the whole
 * reason this module exists:
 *
 *   GOG, Epic, custom      Clarity's engine spawns the process, so the overlay rides in on
 *                          the environment (see env() below).
 *   gamescope              gamescope is a Vulkan program itself, so the variables would put
 *                          the overlay on gamescope's own output as well as the game's. It
 *                          has a flag for exactly this, --mangoapp, which draws one overlay
 *                          the right way. See wrapSpawn().
 *   shell commands         Same environment. Prefixing the command with `mangohud` breaks
 *                          any command that starts with VAR=value, which is common.
 *   Flatpak                Host libraries do not exist inside the sandbox. It needs the
 *                          Flatpak MangoHud extension, and is told to load it with --env.
 *   Steam                  Steam starts its own games, and the only lever is the game's
 *                          launch options in Steam's config. See steam-launch-options.js.
 *   itch.io                The itch app starts its games. Nothing reaches them.
 *
 * The environment is exactly what /usr/bin/mangohud sets, so a game started by Clarity
 * gets the same overlay it would get from the wrapper: MANGOHUD=1 loads the Vulkan layer,
 * and the shim in LD_PRELOAD covers OpenGL. `$LIB` is left for the dynamic linker, which
 * picks the 32- or 64-bit copy itself.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const MODES = new Set(['none', 'all', 'per_game']);
const SHIM = '/usr/$LIB/mangohud/libMangoHud_shim.so';
const FLATPAK_LAYER = 'org.freedesktop.Platform.VulkanLayer.MangoHud';

function which(bin) {
    for (const dir of String(process.env.PATH || '').split(':')) {
        if (!dir) continue;
        const p = path.join(dir, bin);
        try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
    }
    return null;
}

function installed() { return process.platform === 'linux' && !!which('mangohud'); }

/*
 * 32-bit games load 32-bit libraries, so they need MangoHud's 32-bit build as well, which
 * distributions ship separately (lib32-mangohud on Arch). Without it a 32-bit game under
 * Proton, GOG's DOSBox included, starts normally with no overlay. Measured: the game
 * process carried MANGOHUD=1 and mapped nothing of MangoHud's. The 32-bit Vulkan layer's
 * manifest is the one file every distribution's package installs under the same name.
 */
function has32Bit() {
    return ['/usr/share/vulkan/implicit_layer.d/MangoHud.x86.json',
            '/usr/lib32/mangohud/libMangoHud.so',
            '/usr/lib/i386-linux-gnu/mangohud/libMangoHud.so'].some(p => fs.existsSync(p));
}

function setting(db, key) {
    try { return db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value; } catch { return undefined; }
}

function mode(db) {
    const v = setting(db, 'mangohud_mode');
    return MODES.has(v) ? v : 'none';
}

// `row` is a games.db row (it carries MangoHud), or null for a game we could not place.
function wantedFor(db, row) {
    const m = mode(db);
    if (m === 'all') return true;
    if (m === 'per_game') return !!row && Number(row.MangoHud) === 1;
    return false;
}

/*
 * The games.db row a launch is for. The Manager knows the id; the Couch and CRT faces
 * hand over only the command, so it is found by what it launches: the Installer id for an
 * engine launch, otherwise the command itself, primary or one of several.
 */
function rowFor(db, { gameId = null, installerGameId = null, cmd = '' } = {}) {
    if (!db) return null;
    try {
        if (gameId != null) {
            const r = db.prepare('SELECT * FROM games WHERE id=?').get(gameId);
            if (r) return r;
        }
        if (installerGameId) {
            const r = db.prepare('SELECT * FROM games WHERE InstallerGameId=? ORDER BY id LIMIT 1').get(installerGameId);
            if (r) return r;
        }
        if (cmd) {
            const r = db.prepare('SELECT * FROM games WHERE LaunchCommand=? ORDER BY id LIMIT 1').get(cmd);
            if (r) return r;
            const json = JSON.stringify(String(cmd)).slice(1, -1);   // as it sits inside LaunchCommands
            return db.prepare("SELECT * FROM games WHERE instr(LaunchCommands, ?) > 0 ORDER BY id LIMIT 1").get(`"cmd":"${json}"`) || null;
        }
    } catch {}
    return null;
}

// The variables to add to an environment that already holds `base`.
function env(base = process.env) {
    const pre = String(base?.LD_PRELOAD || '');
    const parts = pre.split(':').filter(Boolean);
    return {
        MANGOHUD: '1',
        LD_PRELOAD: parts.includes(SHIM) ? pre : [...parts, SHIM].join(':'),
    };
}

/*
 * A spawn spec { cmd, args, env } for the overlay. Under gamescope the flag replaces the
 * variables; anywhere else the variables are merged over the spec's own.
 */
function wrapSpawn(spec, base = process.env) {
    if (!spec || !installed()) return spec;
    // gamescope may be the command or sit further in, behind a wrapper such as padrelay.
    // Either way it is the one to ask, or the variables would reach it as well as the game.
    // `at` is where --mangoapp goes: 0 for gamescope as the command, else just after it.
    const args = spec.args || [];
    const isGs = (a) => path.basename(String(a || '')) === 'gamescope';
    const at = isGs(spec.cmd) ? 0 : (args.findIndex(isGs) + 1 || null);
    if (at !== null) {
        if (!which('mangoapp') || args.includes('--mangoapp')) return spec;
        return { ...spec, args: [...args.slice(0, at), '--mangoapp', ...args.slice(at)] };
    }
    return { ...spec, env: { ...(spec.env || {}), ...env({ ...base, ...(spec.env || {}) }) } };
}

let _flatpakLayer = null;   // cached: asking flatpak takes a few hundred ms
function flatpakLayerInstalled() {
    if (_flatpakLayer !== null) return _flatpakLayer;
    try {
        const r = spawnSync('flatpak', ['list', '--runtime', '--columns=application'], { encoding: 'utf8', timeout: 8000 });
        _flatpakLayer = r.status === 0 && r.stdout.split('\n').some(l => l.trim() === FLATPAK_LAYER);
    } catch { _flatpakLayer = false; }
    return _flatpakLayer;
}

/*
 * A shell command and the environment to run it with. `unsupported` says why the overlay
 * could not be added, so the caller can log it rather than pretend.
 */
function shellCommand(cmd) {
    const c = String(cmd || '');
    if (!installed()) return { cmd: c, env: {}, unsupported: 'MangoHud is not installed' };
    // Anywhere in the line, not just at the start: Steam games are stored as
    // `steam steam://rungameid/N -silent`, and handing that our environment starts the Steam
    // client itself with the overlay, on its own windows and every game it then launches.
    if (/itch:\/\//i.test(c)) return { cmd: c, env: {}, unsupported: 'the itch app starts its own games' };
    if (/steam:\/\//i.test(c)) return { cmd: c, env: {}, unsupported: 'Steam starts its own games (see launch options)' };
    const fp = c.match(/^(\s*flatpak\s+run\s+)/);
    if (fp) {
        if (!flatpakLayerInstalled()) return { cmd: c, env: {}, unsupported: `the Flatpak needs ${FLATPAK_LAYER}` };
        if (/--env=MANGOHUD=/.test(c)) return { cmd: c, env: {} };
        return { cmd: fp[1] + '--env=MANGOHUD=1 ' + c.slice(fp[1].length), env: {} };
    }
    return { cmd: c, env: env() };
}

module.exports = {
    MODES, SHIM, FLATPAK_LAYER,
    installed, has32Bit, mode, wantedFor, rowFor, env, wrapSpawn, shellCommand, flatpakLayerInstalled, which,
};
