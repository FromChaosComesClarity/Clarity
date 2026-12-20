// ── KDE Plasma theme bridge ──────────────────────────────────────────────────
// The counterpart of omarchy-theme.js for a Plasma session, with the same interface, so the
// faces neither know nor care which desktop the palette came from. It reads the colours Plasma
// is using and hands them to the same mapping the Omarchy bridge uses.
//
// Plasma's configuration cascades: the distribution's file, then the defaults of the chosen
// global theme, then the user's own. The active colour scheme is normally written out in full
// in the user's file. On a desktop never themed it is only NAMED, in the defaults, and the
// colours have to be read from the scheme's own file.
//
// Node builtins and omarchy-theme.js only.
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { toCafeTheme, luma } = require('./omarchy-theme.js');

const CONFIG_DIR = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
const DATA_DIRS = [
    process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'),
    ...(process.env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':').filter(Boolean),
];
const CASCADE = [
    '/etc/xdg/kdeglobals',
    path.join(CONFIG_DIR, 'kdedefaults', 'kdeglobals'),
    path.join(CONFIG_DIR, 'kdeglobals'),
];

function isKde() {
    return (process.env.XDG_CURRENT_DESKTOP || '').toLowerCase().split(':').includes('kde');
}

// KConfig's ini dialect, as far as colours need it. Nested groups ([Colors:Header][Inactive])
// keep their full name, so they never overwrite the group they belong to.
function parseIni(text) {
    const out = {};
    let group = '';
    for (const raw of String(text).split('\n')) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        if (line.startsWith('[') && line.endsWith(']')) { group = line.slice(1, -1); continue; }
        const eq = line.indexOf('=');
        if (eq < 1) continue;
        (out[group] ||= {})[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }
    return out;
}
function readIni(file) { try { return parseIni(fs.readFileSync(file, 'utf8')); } catch { return {}; } }

function merge(list) {
    const out = {};
    for (const ini of list) for (const [g, kv] of Object.entries(ini)) out[g] = { ...out[g], ...kv };
    return out;
}

// "r,g,b" (optionally with alpha) or "#rrggbb", as #rrggbb.
function hex(v) {
    const s = String(v || '').trim();
    if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
    const n = s.split(',').map(Number);
    if (n.length < 3 || n.slice(0, 3).some(x => !Number.isInteger(x) || x < 0 || x > 255)) return '';
    return '#' + n.slice(0, 3).map(x => x.toString(16).padStart(2, '0')).join('');
}

function schemeFile(id) {
    if (!id || id.includes('/')) return '';
    for (const d of DATA_DIRS) {
        const f = path.join(d, 'color-schemes', id + '.colors');
        if (fs.existsSync(f)) return f;
    }
    return '';
}

function contrast(a, b) {
    const lum = h => {
        const c = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
            .map(x => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
        return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
}

// Plasma uses its accent for fills and outlines; Clarity also writes text in it. An orange that
// is fine as a button is unreadable as words on a light window, so it is moved toward the text
// colour only as far as it takes to be legible. An accent that already is, is left untouched.
function legible(accent, bg, fg, min = 4) {
    const ch = (h, i) => parseInt(h.slice(i, i + 2), 16);
    for (let t = 0; t <= 1; t += 0.05) {
        const c = '#' + [1, 3, 5].map(i => Math.round(ch(accent, i) + (ch(fg, i) - ch(accent, i)) * t).toString(16).padStart(2, '0')).join('');
        if (contrast(c, bg) >= min) return c;
    }
    return fg;
}

function readPalette() {
    const user = merge(CASCADE.map(readIni));
    const id = user.General?.ColorScheme || '';
    const file = schemeFile(id);
    const scheme = file ? readIni(file) : {};
    const ini = merge([scheme, user]);

    const win = ini['Colors:Window'] || {};
    const view = ini['Colors:View'] || {};
    const background = hex(win.BackgroundNormal);
    const foreground = hex(win.ForegroundNormal);
    if (!background || !foreground) return null;
    const accent = hex(user.General?.AccentColor) || hex(view.DecorationFocus)
                || hex(ini['Colors:Selection']?.BackgroundNormal) || foreground;
    return {
        name: scheme.General?.Name || id || 'Plasma',
        colors: {
            background, foreground,
            accent: legible(accent, background, foreground),
            // Plasma's inactive text is set at 11pt; Clarity's dim tier goes smaller, so it needs more.
            dark_foreground: legible(hex(win.ForegroundInactive) || foreground, background, foreground, 4.5),
            mode: luma(background) > 128 ? 'light' : 'dark',
        },
    };
}

function describe() {
    const none = { available: false, name: '', theme: null, mode: '', desktop: 'kde' };
    if (!isKde()) return none;
    const p = readPalette();
    const theme = p && toCafeTheme(p.colors);
    return theme ? { available: true, name: p.name, mode: p.colors.mode, theme, desktop: 'kde' } : none;
}

function isSupported() { return describe().available; }

// ⚠️ Directories are watched, not the files: KConfig writes a new file and renames it over the
// old one, which leaves a watch on the file itself holding the deleted copy. Applying a scheme
// writes several times, hence the debounce and the comparison.
function watch(onChange, { debounceMs = 300 } = {}) {
    if (typeof onChange !== 'function') return () => {};
    let timer = null;
    let last = JSON.stringify(describe());
    const fire = () => {
        timer = null;
        const d = describe();
        const sig = JSON.stringify(d);
        if (sig === last) return;
        last = sig;
        try { onChange(d); } catch {}
    };
    const watchers = [];
    for (const dir of [CONFIG_DIR, path.join(CONFIG_DIR, 'kdedefaults')]) {
        try {
            const w = fs.watch(dir, { persistent: false }, (_e, name) => {
                if (name && name !== 'kdeglobals') return;
                clearTimeout(timer);
                timer = setTimeout(fire, debounceMs);
            });
            w.on('error', () => {});
            watchers.push(w);
        } catch {}
    }
    return () => { clearTimeout(timer); for (const w of watchers) { try { w.close(); } catch {} } };
}

module.exports = { isKde, parseIni, hex, contrast, legible, readPalette, describe, isSupported, watch };
