'use strict';
/*
 * Steam games that died because Direct3D could not start, found from the logs they leave.
 *
 * Steam starts its own games, so Clarity never sees their output. What it can see is the log
 * a Unity game writes inside its Proton prefix (Player.log, under AppData/LocalLow/<company>/
 * <game>), and Unity names the failure plainly. On a GPU below Vulkan 1.3 Proton's Direct3D
 * layers cannot start, and every Unity game built for Direct3D 11 or 12 stops at the same line:
 *
 *     d3d11: failed to create factory (80004005).
 *
 * Measured on an Intel HD 4600 with Star Racer (Unity 6). Only Unity is recognised: other
 * engines either log nowhere Clarity can find or say nothing this specific, and a guess here
 * would offer a fix to a game whose problem is something else.
 *
 * Node builtins only.
 */
const fs = require('fs');
const path = require('path');

const SIGNATURE = /d3d11: failed to create factory|d3d12: failed to create (?:device|factory)/i;

// Every compatdata folder, across all Steam libraries. `steamappsDirs` is host.steamLibraryPaths().
function prefixes(steamappsDirs) {
    const out = [];
    const seen = new Set();
    for (const sa of steamappsDirs || []) {
        const cd = path.join(sa, 'compatdata');
        // ~/.steam/steam is usually a link to ~/.local/share/Steam: one library, two names.
        let real = cd;
        try { real = fs.realpathSync(cd); } catch {}
        if (seen.has(real)) continue;
        seen.add(real);
        let ids = [];
        try { ids = fs.readdirSync(cd).filter(d => /^\d+$/.test(d)); } catch {}
        for (const id of ids) out.push({ appid: id, dir: path.join(cd, id, 'pfx'), steamapps: sa });
    }
    return out;
}

function unityLogs(pfx) {
    const base = path.join(pfx, 'drive_c', 'users', 'steamuser', 'AppData', 'LocalLow');
    const logs = [];
    let companies = [];
    try { companies = fs.readdirSync(base); } catch { return logs; }
    for (const c of companies) {
        let games = [];
        try { games = fs.readdirSync(path.join(base, c)); } catch { continue; }
        for (const g of games) {
            const f = path.join(base, c, g, 'Player.log');
            try { const st = fs.statSync(f); if (st.isFile()) logs.push({ file: f, mtime: st.mtimeMs }); } catch {}
        }
    }
    return logs;
}

// Steam's own name for a game, from the manifest beside its prefix.
function manifestName(steamapps, appid) {
    try { return fs.readFileSync(path.join(steamapps, `appmanifest_${appid}.acf`), 'utf8').match(/"name"\s+"([^"]+)"/)?.[1] || ''; }
    catch { return ''; }
}

// The newest Player.log decides: a game that failed once and has run since is not failing.
// Only the first 64 KB is read, because the device is created in the first lines.
function failures(steamappsDirs, { since = 0, appids = null } = {}) {
    const found = [];
    for (const p of prefixes(steamappsDirs)) {
        if (appids && !appids.has(p.appid)) continue;
        const newest = unityLogs(p.dir).sort((a, b) => b.mtime - a.mtime)[0];
        if (!newest || newest.mtime < since) continue;
        let head = '';
        try {
            const fd = fs.openSync(newest.file, 'r');
            const buf = Buffer.alloc(64 * 1024);
            head = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0));
            fs.closeSync(fd);
        } catch { continue; }
        const m = head.match(SIGNATURE);
        if (m) found.push({ appid: p.appid, name: manifestName(p.steamapps, p.appid), log: newest.file, line: m[0], at: newest.mtime });
    }
    return found;
}

// ── Native games whose window could not open ────────────────────────────────
// Steam writes a game's stderr into its own console log, after the lines that name the game:
//
//     [..] Setting breakpad minidump AppID = 668980
//     [..] kexPlatformApp::InitVideo: Failed to create window (Couldn't find matching GLX visual)
//
// "Couldn't find matching GLX visual" is SDL's own message, so any SDL game that hits it says
// the same words. The game is the last one Steam named before the line.
const GLX_SIGNATURE = /Couldn't find matching GLX visual/;

function glxFailures(steamRoots, { since = 0 } = {}) {
    const found = new Map();
    for (const root of steamRoots || []) {
        let text = '';
        try { text = fs.readFileSync(path.join(root, 'logs', 'console-linux.txt'), 'utf8'); } catch { continue; }
        let appid = '';
        for (const line of text.split('\n')) {
            const id = line.match(/(?:AppID = |gameID |appID )(\d+)/)?.[1];
            if (id && id !== '0') appid = id;
            if (!appid || !GLX_SIGNATURE.test(line)) continue;
            const ts = Date.parse((line.match(/^\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\]/) || [])[1] || '');
            if (Number.isFinite(ts) && ts < since) continue;
            found.set(appid, { appid, name: manifestName(path.join(root, 'steamapps'), appid), line: line.trim(), at: ts || 0 });
        }
    }
    return [...found.values()];
}

module.exports = { SIGNATURE, GLX_SIGNATURE, failures, glxFailures };
