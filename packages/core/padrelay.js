'use strict';
/*
 * Running a game behind padrelay.py: every gamepad presented to it as the same Xbox-layout
 * pad, built from each control's physical position, and visible to that game only.
 *
 * For games that read controllers straight from the kernel and number them in the kernel's
 * order, which changes from pad to pad. See padrelay.py for how, and why the game sees the
 * virtual pad and nothing else does.
 *
 * Needs python3, write access to /dev/uinput and unprivileged user namespaces. Any one
 * missing and check() says which, and the caller launches the game as it always has.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const SOURCE = path.join(__dirname, 'padrelay.py');

function which(bin) {
    for (const dir of String(process.env.PATH || '').split(':')) {
        if (!dir) continue;
        const p = path.join(dir, bin);
        try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
    }
    return null;
}

/*
 * The helper as a real file. Inside the AppImage this module lives in an asar archive, which
 * Electron's fs can read and Python cannot, so the script is copied out to the config folder
 * and refreshed whenever the copy differs from the one shipped.
 */
function helperPath(configDir) {
    const dst = path.join(configDir, 'helpers', 'padrelay.py');
    try {
        const want = fs.readFileSync(SOURCE);
        let have = null;
        try { have = fs.readFileSync(dst); } catch {}
        if (!have || !have.equals(want)) {
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            fs.writeFileSync(dst, want, { mode: 0o644 });
        }
        return dst;
    } catch { return null; }
}

function runHelper(helper, args, timeout = 10000) {
    const py = which('python3');
    if (!py || !helper) return null;
    const r = spawnSync(py, ['-I', helper, ...args], { encoding: 'utf8', timeout });
    try { return JSON.parse((r.stdout || '').trim()); } catch { return null; }
}

// { ok, reasons, pads } — whether a relayed launch can work on this machine right now.
function check(configDir) {
    if (process.platform !== 'linux') return { ok: false, reasons: ['not Linux'], pads: [] };
    if (!which('python3')) return { ok: false, reasons: ['python3 is not installed'], pads: [] };
    if (!which('unshare')) return { ok: false, reasons: ['unshare is not installed'], pads: [] };
    const helper = helperPath(configDir);
    const r = runHelper(helper, ['check']);
    return r ? { ...r, helper } : { ok: false, reasons: ['the relay helper did not answer'], pads: [] };
}

// The physical pads, each with its buttons and axes in the order a game numbers them.
function describe(configDir) {
    return runHelper(helperPath(configDir), ['describe']) || { pads: [], others: [] };
}

// A spawn spec run behind the relay. The relay exits with the game's status.
function wrap(spec, helper) {
    const py = which('python3');
    if (!spec || !py || !helper) return spec;
    return {
        ...spec,
        cmd: py,
        args: ['-I', helper, 'run', '--', spec.cmd, ...(spec.args || [])],
        method: `${spec.method || 'native'}+padrelay`,
    };
}

module.exports = { check, describe, wrap, helperPath };
