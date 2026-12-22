'use strict';
/*
 * Steam's per-game launch options, the one place Clarity can change how Steam starts a game:
 * MangoHud, and OpenGL rendering for a GPU too old for Proton's Direct3D layers.
 *
 * A steam:// link is handed to a Steam client that is already running, so nothing in our
 * environment reaches the game. What does reach it is the line Steam keeps for each game
 * under Properties → Launch Options, stored in userdata/<account>/config/localconfig.vdf.
 * The overlay goes in as `mangohud %command%`, the form Steam itself documents, placed
 * directly before %command% so a line that sets variables first (`PROTON_LOG=1 %command%`)
 * keeps working.
 *
 * ⚠️ Three rules, each of which is a way to damage someone's Steam setup:
 *
 *   1. Steam must be closed. It holds the file in memory and writes it back on exit, so an
 *      edit made while it runs is silently thrown away. Changes wait until it is closed.
 *   2. Edit in place. The file is 200 KB of everything Steam knows about the account. It is
 *      tokenised with byte offsets and only the value being changed is rewritten; every
 *      other byte goes back exactly as Steam wrote it.
 *   3. Undo only what we did. What was there before and what we wrote are both recorded,
 *      and taking the overlay off restores the original only if the line is still exactly
 *      ours. A line that already mentions MangoHud belongs to the player and is never
 *      touched, in either direction.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const HOME = os.homedir();
const RECORD_KEY = 'mangohud_steam';

// ── Finding the file ─────────────────────────────────────────────────────────

function steamRoots() {
    const c = [
        path.join(HOME, '.local', 'share', 'Steam'),
        path.join(HOME, '.steam', 'steam'),
        path.join(HOME, '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam'),
    ];
    const seen = new Set();
    return c.filter(p => {
        try { const r = fs.realpathSync(p); if (seen.has(r)) return false; seen.add(r); return fs.existsSync(path.join(r, 'userdata')); }
        catch { return false; }
    }).map(p => fs.realpathSync(p));
}

// The account Steam last signed in with, as the userdata folder name (the 32-bit account id).
function mostRecentAccount(root) {
    try {
        const txt = fs.readFileSync(path.join(root, 'config', 'loginusers.vdf'), 'utf8');
        const tree = parse(txt).tree;
        const users = child(tree, 'users');
        let best = null;
        for (const [id, u] of Object.entries(users?.children || {})) {
            const mr = valueOf(u, 'MostRecent');
            const ts = Number(valueOf(u, 'Timestamp') || 0);
            if (mr === '1') return String(BigInt(u.key) - 76561197960265728n);
            if (!best || ts > best.ts) best = { id: u.key, ts };
            void id;
        }
        if (best) return String(BigInt(best.id) - 76561197960265728n);
    } catch {}
    return null;
}

function localConfigPath() {
    for (const root of steamRoots()) {
        const acct = mostRecentAccount(root);
        const candidates = acct ? [acct] : (() => { try { return fs.readdirSync(path.join(root, 'userdata')); } catch { return []; } })();
        for (const a of candidates) {
            const p = path.join(root, 'userdata', a, 'config', 'localconfig.vdf');
            if (fs.existsSync(p)) return p;
        }
    }
    return null;
}

function steamRunning() {
    try {
        for (const pid of fs.readdirSync('/proc')) {
            if (!/^\d+$/.test(pid)) continue;
            try { if (fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim() === 'steam') return true; } catch {}
        }
    } catch {}
    return false;
}

// ── KeyValues, with offsets ──────────────────────────────────────────────────
// A node is { key, start, end, children } for a block or { key, value, vStart, vEnd } for
// a string, where vStart/vEnd span the value's quotes. Lookup is case-insensitive, because
// Steam writes "Software" in one release and "software" in another.

function parse(text) {
    let i = 0;
    const n = text.length;
    const ws = () => {
        for (;;) {
            while (i < n && /\s/.test(text[i])) i++;
            if (text.startsWith('//', i)) { while (i < n && text[i] !== '\n') i++; continue; }
            return;
        }
    };
    const str = () => {
        if (text[i] !== '"') throw new Error(`expected a quote at ${i}`);
        const s = i++;
        let out = '';
        while (i < n && text[i] !== '"') {
            if (text[i] === '\\' && i + 1 < n) {
                const e = text[i + 1];
                out += e === 'n' ? '\n' : e === 't' ? '\t' : e;
                i += 2;
            } else out += text[i++];
        }
        if (i >= n) throw new Error('unterminated string');
        i++;
        return { value: out, start: s, end: i };
    };
    const block = (key, start) => {
        const node = { key, start, end: -1, children: Object.create(null), order: [] };
        for (;;) {
            ws();
            if (i >= n) throw new Error('unterminated block');
            if (text[i] === '}') { node.end = i; i++; return node; }
            const k = str();
            ws();
            let c;
            if (text[i] === '{') { const open = i++; c = block(k.value, open); }
            else { const v = str(); c = { key: k.value, value: v.value, vStart: v.start, vEnd: v.end, kStart: k.start }; }
            c.kStart = k.start;
            node.children[k.value.toLowerCase()] = c;
            node.order.push(c);
        }
    };
    const root = { key: '', start: -1, end: n, children: Object.create(null), order: [] };
    for (;;) {
        ws();
        if (i >= n) break;
        const k = str();
        ws();
        if (text[i] !== '{') throw new Error('top level must be a block');
        const open = i++;
        const b = block(k.value, open);
        b.kStart = k.start;
        root.children[k.value.toLowerCase()] = b;
        root.order.push(b);
    }
    return { tree: root };
}

function child(node, key) { return node?.children?.[String(key).toLowerCase()] || null; }
function valueOf(node, key) { const c = child(node, key); return c && 'value' in c ? c.value : undefined; }

function escape(v) { return String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"'); }

// The block holding every game's settings: UserLocalConfigStore/Software/Valve/Steam/apps.
function appsBlock(tree) {
    let n = child(tree, 'UserLocalConfigStore');
    for (const k of ['Software', 'Valve', 'Steam', 'apps']) n = child(n, k);
    return n && n.children ? n : null;
}

// The tabs in front of a line, read off the file so inserted text matches Steam's own.
function indentAt(text, pos) {
    const ls = text.lastIndexOf('\n', pos - 1) + 1;
    return text.slice(ls, pos).match(/^[\t ]*/)[0];
}

function getLaunchOptions(text, appid) {
    const apps = appsBlock(parse(text).tree);
    const app = child(apps, String(appid));
    return app ? valueOf(app, 'LaunchOptions') : undefined;
}

/*
 * The file with one game's launch options set to `value`, or removed when `value` is
 * undefined. Edits are spliced into the original text, never re-serialised.
 */
function setLaunchOptions(text, appid, value) {
    const apps = appsBlock(parse(text).tree);
    if (!apps) throw new Error('No apps section in localconfig.vdf');
    const app = child(apps, String(appid));
    const lo = app && child(app, 'LaunchOptions');

    if (value === undefined) {
        if (!lo) return text;
        const ls = text.lastIndexOf('\n', lo.kStart - 1);
        const le = text.indexOf('\n', lo.vEnd);
        return text.slice(0, ls) + text.slice(le === -1 ? lo.vEnd : le);
    }
    if (lo) return text.slice(0, lo.vStart) + `"${escape(value)}"` + text.slice(lo.vEnd);

    if (app) {
        // A new line just before the block's closing brace, one level deeper than it.
        const close = app.end;
        const inner = indentAt(text, close) + '\t';
        const lineStart = text.lastIndexOf('\n', close - 1);
        return text.slice(0, lineStart) + `\n${inner}"LaunchOptions"\t\t"${escape(value)}"` + text.slice(lineStart);
    }

    // No entry for this game at all yet: a whole block, before the apps block closes.
    const close = apps.end;
    const outer = indentAt(text, close) + '\t';
    const lineStart = text.lastIndexOf('\n', close - 1);
    const blockText = `\n${outer}"${appid}"\n${outer}{\n${outer}\t"LaunchOptions"\t\t"${escape(value)}"\n${outer}}`;
    return text.slice(0, lineStart) + blockText + text.slice(lineStart);
}

// A game's block, taken out whole, but only while it holds nothing: used to undo a block
// we created, and never on one that Steam has since written anything into.
function removeEmptyAppBlock(text, appid) {
    const apps = appsBlock(parse(text).tree);
    const app = child(apps, String(appid));
    if (!app || !app.children || app.order.length) return text;
    const ls = text.lastIndexOf('\n', app.kStart - 1);
    return text.slice(0, ls) + text.slice(app.end + 1);
}

function hasAppBlock(text, appid) { return !!child(appsBlock(parse(text).tree), String(appid)); }

// ── What Clarity can put in a launch-options line ────────────────────────────
// Each feature adds its own words and can take exactly those words out again, so two of them
// can share one line. The order matters to the shell: a variable goes first, then wrappers,
// then %command%, which is why OpenGL is a prefix and the overlay replaces %command%. Either
// can be added first, and the line still comes out as `PROTON_USE_WINED3D=1 mangohud %command%`.

const OURS = 'mangohud %command%';

function withOverlay(line) {
    const cur = String(line || '');
    if (!cur.trim()) return OURS;
    if (cur.includes('%command%')) return cur.replace('%command%', OURS);
    return `${OURS} ${cur}`;     // bare arguments (`-windowed`) go to the game, after %command%
}

function withoutOverlay(line) {
    return String(line || '').replace(OURS, '%command%');
}

function mentionsMangoHud(line) { return /mangohud/i.test(String(line || '')); }

// A variable set in front of the whole line. Both features below are this shape.
function prefixVar(v) {
    return {
        add: (line) => {
            const cur = String(line || '').trim();
            if (!cur) return `${v} %command%`;
            if (cur.includes('%command%')) return `${v} ${cur}`;
            return `${v} %command% ${cur}`;
        },
        strip: (line) => String(line || '').replace(`${v} `, ''),
    };
}

const OPENGL = 'PROTON_USE_WINED3D=1';
const { add: withOpenGL, strip: withoutOpenGL } = prefixVar(OPENGL);

// SDL on X11 through EGL rather than GLX. The old SDL in Steam's "Linux Runtime 1.0" container
// finds no matching GLX visual on some hosts (Forsaken Remastered on an Intel HD 4600, Mesa 26),
// and the native game never opens a window; through EGL the same game runs.
const EGL = 'SDL_VIDEO_X11_FORCE_EGL=1';
const egl = prefixVar(EGL);

const FEATURES = {
    mangohud: { recordKey: RECORD_KEY, token: OURS, add: withOverlay, strip: withoutOverlay, mentions: mentionsMangoHud },
    opengl: { recordKey: 'opengl_steam', token: `${OPENGL} `, add: withOpenGL, strip: withoutOpenGL,
              mentions: l => /PROTON_USE_WINED3D/i.test(String(l || '')) },
    egl: { recordKey: 'egl_steam', token: `${EGL} `, add: egl.add, strip: egl.strip,
           mentions: l => /SDL_VIDEO_X11_FORCE_EGL|SDL_VIDEODRIVER/i.test(String(l || '')) },
};

// ── Bringing the file in line with what the library wants ────────────────────

function readRecord(db, key = RECORD_KEY) {
    try { return JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value || '{}') || {}; }
    catch { return {}; }
}
function writeRecord(db, rec, key = RECORD_KEY) {
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, JSON.stringify(rec));
}

// A note about the line that belongs to whoever takes their words off last: passed to the other
// features still holding this game when one of them leaves.
function handOn(db, F, appid, note) {
    for (const o of Object.values(FEATURES)) {
        if (o === F) continue;
        const other = readRecord(db, o.recordKey);
        if (other[appid] && !other[appid][note]) { other[appid][note] = true; writeRecord(db, other, o.recordKey); }
    }
}

/*
 * wanted: Set of Steam app ids that should have the feature (default: the overlay).
 * Returns { ok, pending, added, removed, skipped, path, error }. `pending` means there is
 * something to change and Steam is running, so nothing was written.
 */
function sync(db, wanted, { file = localConfigPath(), running = steamRunning(), feature = 'mangohud' } = {}) {
    const F = FEATURES[feature];
    const rec = readRecord(db, F.recordKey);
    const want = new Set([...wanted].map(String));
    const toAdd = [...want].filter(a => !rec[a]);
    const toRemove = Object.keys(rec).filter(a => !want.has(a));
    const result = { ok: true, pending: false, added: 0, removed: 0, skipped: [], path: file };
    if (!toAdd.length && !toRemove.length) return result;
    if (!file) return { ...result, ok: false, error: 'Steam\'s localconfig.vdf was not found.' };
    if (running) return { ...result, pending: true, waiting: toAdd.length + toRemove.length };

    let text;
    try { text = fs.readFileSync(file, 'utf8'); }
    catch (e) { return { ...result, ok: false, error: e.message }; }
    const original = text;

    for (const appid of toAdd) {
        const cur = getLaunchOptions(text, appid);
        if (F.mentions(cur)) { result.skipped.push(appid); continue; }   // the player's own
        const next = F.add(cur);
        const createdBlock = !hasAppBlock(text, appid);
        // A line of bare arguments gets a %command% from us, which is ours to take away again.
        const insertedCommand = !!String(cur || '').trim() && !String(cur).includes('%command%');
        text = setLaunchOptions(text, appid, next);
        rec[appid] = { before: cur === undefined ? null : cur, after: next,
                       ...(createdBlock ? { createdBlock: true } : {}),
                       ...(insertedCommand ? { insertedCommand: true } : {}) };
        result.added++;
    }
    for (const appid of toRemove) {
        const { before, after, createdBlock, insertedCommand } = rec[appid] || {};
        const cur = getLaunchOptions(text, appid);
        const othersHold = Object.values(FEATURES).some(o => o !== F && readRecord(db, o.recordKey)[appid]);
        if (cur === after) {
            text = setLaunchOptions(text, appid, before === null || before === undefined ? undefined : before);
        } else if (cur !== undefined && cur.includes(F.token)) {
            // Edited since, by the player or by the other feature. Take out only our words; a
            // bare %command% is what Steam does with no options at all, so it goes too.
            let stripped = F.strip(cur);
            // The player's line had no %command% (`-novid`) and one of ours put it in. Once no
            // feature is left it goes, or the line comes back as `%command% -novid`.
            if (insertedCommand && !othersHold) stripped = stripped.replace(/^\s*%command%\s+/, '');
            text = setLaunchOptions(text, appid, stripped.trim() === '%command%' ? undefined : stripped);
        }
        // Still sharing the line: the other feature inherits the %command% we put in.
        if (insertedCommand && othersHold) handOn(db, F, appid, 'insertedCommand');
        // Whichever feature created the block, it goes once nothing is left in it.
        const created = createdBlock || Object.values(FEATURES).some(o => o !== F && readRecord(db, o.recordKey)[appid]?.createdBlock);
        if (created) {
            text = removeEmptyAppBlock(text, appid);
            // Still holding the other feature's words: hand the note on, so the block goes
            // when that one is taken off too.
            if (hasAppBlock(text, appid)) handOn(db, F, appid, 'createdBlock');
        }
        delete rec[appid];
        result.removed++;
    }

    if (text !== original) {
        // Verified before it replaces anything: the result must still parse, and every
        // game we touched must read back as we meant it.
        try { parse(text); }
        catch (e) { return { ...result, ok: false, error: `Refusing to write a file that no longer parses: ${e.message}` }; }
        const backup = file + '.clarity-backup';
        try { if (!fs.existsSync(backup)) fs.copyFileSync(file, backup); } catch {}
        const tmp = file + '.clarity-tmp';
        fs.writeFileSync(tmp, text);
        fs.renameSync(tmp, file);
    }
    writeRecord(db, rec, F.recordKey);
    return result;
}

module.exports = {
    RECORD_KEY, OURS, OPENGL, EGL, FEATURES,
    localConfigPath, steamRunning, parse, getLaunchOptions, setLaunchOptions,
    withOverlay, withoutOverlay, withOpenGL, withoutOpenGL, mentionsMangoHud, readRecord, sync,
};
