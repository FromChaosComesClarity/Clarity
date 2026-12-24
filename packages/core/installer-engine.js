'use strict';
/*
 * @clarity/core, Installer engine (window-free).
 *
 * The GOG/Epic install/uninstall/launch machinery, lifted out of Installer's
 * window-bound main.js so it can run in-process from any face of the suite
 * (the installer GUI, and, Phase 2b, the Manager's in-process installer).
 *
 * All interactive UI (OAuth login windows, file/dir pickers) stays in
 * installer/main.js IPC handlers; nothing here imports electron. Progress is
 * reported through an injected `onProgress(data)` callback instead of writing
 * a file directly, so the caller decides where it goes (installer → progress
 * file; Manager → IPC event).
 *
 * Usage:
 *   const engine = require('../../packages/core/installer-engine.js');
 *   engine.init({ configDir, prefixesDir, logDir, binDir, appImageDir,
 *                 homeDir, db, onProgress });
 *   // then call engine.findGogdl(), engine.launchGame(id), etc.
 *
 * This is built up in slices; slice 1 is the pure path/binary helper layer.
 */

const path = require('path');
const fs   = require('fs');
const crypto = require('crypto');
const os   = require('os');
const { spawn } = require('child_process');
const Database = require('better-sqlite3');
const host = require('./platform/index.js');
// The per-game fix catalogue ("recipes"). Used at launch, below.
const gameFixes = require('./game-fixes.js');
// Which of the children spawned below are allowed to outlive the app, and which are not.
const shutdown = require('./shutdown.js');
const mangohud = require('./mangohud.js');
const padrelay = require('./padrelay.js');
const openbor = require('./openbor.js');

// ── Injected context (set by init) ────────────────────────────────────────────
let configDir, prefixesDir, logDir, binDir, appImageDir, HOME, db, _onProgress, _onLaunchIssue, _onLaunchProgress, _onGameSession;
let BUNDLED_LEGENDARY, BUNDLED_GOGDL, BUNDLED_COMET;

function init(ctx = {}) {
    configDir    = ctx.configDir;
    prefixesDir  = ctx.prefixesDir;
    logDir       = ctx.logDir;
    binDir       = ctx.binDir;
    appImageDir  = ctx.appImageDir;
    HOME         = ctx.homeDir || os.homedir();
    db           = ctx.db || db;
    _onProgress  = ctx.onProgress || _onProgress || (() => {});
    // Called when a launched game dies on the spot (see spawnGame's watchdog), so the face
    // can tell the user instead of leaving them staring at a library that did nothing.
    _onLaunchIssue = ctx.onLaunchIssue || _onLaunchIssue || (() => {});
    // Called with true when a game process starts and false when it exits. The engine has no
    // business knowing what a face does with that, holding off the screen lock, switching a
    // power profile, so it just reports the fact.
    _onGameSession = ctx.onGameSession || _onGameSession || (() => {});
    // Called while a game is still setting itself up, the compatibility runtime's one-time
    // download and the per-game prefix build both take minutes with nothing on screen otherwise.
    _onLaunchProgress = ctx.onLaunchProgress || _onLaunchProgress || (() => {});

    BUNDLED_LEGENDARY = path.join(binDir, 'legendary');
    BUNDLED_GOGDL     = path.join(binDir, 'gogdl');
    BUNDLED_COMET     = path.join(binDir, 'comet');

    // The backend shares this context rather than re-deriving it, so a face that re-inits
    // (or re-attaches its database through setDb) moves both in step.
    host.init({ homeDir: HOME, configDir, getDb: () => db, expandTilde });
}

// Allow the DB handle to be (re)attached after init (installer opens it in initDb).
function setDb(handle) { db = handle; }

// Create the library.db schema if it isn't there yet, so any face can bootstrap a
// fresh database (e.g. headless GOG/Epic sign-in on a clean install) without ever
// opening the Installer GUI. Mirrors Installer's own initDb schema + column migrations;
// every statement is IF-NOT-EXISTS / guarded, so it's safe to run on an existing db.
function ensureSchema(handle = db) {
    if (!handle) return;
    handle.exec(`
        CREATE TABLE IF NOT EXISTS games (
            id           TEXT PRIMARY KEY,
            title        TEXT NOT NULL,
            store        TEXT NOT NULL DEFAULT 'custom',
            app_id       TEXT,
            install_path TEXT,
            executable   TEXT,
            prefix_path  TEXT,
            proton_path  TEXT,
            installed    INTEGER DEFAULT 0,
            version      TEXT,
            notes        TEXT,
            added_at     INTEGER DEFAULT (strftime('%s','now'))
        );
        CREATE TABLE IF NOT EXISTS settings (
            key   TEXT PRIMARY KEY,
            value TEXT
        );
    `);
    for (const sql of [
        "ALTER TABLE games ADD COLUMN platform TEXT",
        "ALTER TABLE games ADD COLUMN platforms TEXT",
        "ALTER TABLE games ADD COLUMN custom_env TEXT",
        "ALTER TABLE games ADD COLUMN winetricks TEXT",
        "ALTER TABLE games ADD COLUMN use_esync INTEGER DEFAULT 1",
        "ALTER TABLE games ADD COLUMN use_fsync INTEGER DEFAULT 1",
        "ALTER TABLE games ADD COLUMN use_dxvk_nvapi INTEGER DEFAULT 0",
        "ALTER TABLE games ADD COLUMN use_battleye INTEGER DEFAULT 0",
        "ALTER TABLE games ADD COLUMN use_eac INTEGER DEFAULT 0",
        "ALTER TABLE games ADD COLUMN launch_target TEXT",
        // Which entry of goggame-<appId>.info playTasks launch_target came from. Needed
        // because a path does not identify a task: Quake's two mission packs are both
        // glquake.exe and differ only in their arguments (-game hipnotic / -game rogue).
        "ALTER TABLE games ADD COLUMN launch_task_index INTEGER",
        "ALTER TABLE games ADD COLUMN launch_args TEXT",
        "ALTER TABLE games ADD COLUMN is_dlc INTEGER DEFAULT 0",
        "ALTER TABLE games ADD COLUMN custom_exe TEXT",
        // The OpenBOR engine the player fixed for a game, or empty to let AnyBOR choose.
        "ALTER TABLE games ADD COLUMN openbor_engine TEXT",
    ]) { try { handle.prepare(sql).run(); } catch {} }
    try { handle.exec(`CREATE TABLE IF NOT EXISTS achievements (
        app_id         TEXT NOT NULL,
        key            TEXT NOT NULL,
        name           TEXT,
        description    TEXT,
        image_locked   TEXT,
        image_unlocked TEXT,
        date_unlocked  TEXT,
        visible        INTEGER DEFAULT 1,
        PRIMARY KEY (app_id, key)
    )`); } catch {}
}

// Progress sink, callers inject the real destination via init({ onProgress }).
function writeProgress(data) { _onProgress(data); }

// ── Pure helpers ───────────────────────────────────────────────────────────────
function sanitizeLogName(title) {
    return (title || 'unknown').replace(/[^a-zA-Z0-9_\-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 80) || 'unknown';
}

// The `$ ...` line at the top of a launch log is read by a person working out why a game did
// not start, and it is the first thing they trust. Joining argv with spaces makes one argument
// that holds a space look like two, so `-file "mods/Brutal Doom/x.pk3"` prints as `-file
// mods/Brutal Doom/x.pk3` and reads as a quoting bug in the launcher. The spawn is an argv
// array and was always correct; this is about the line saying so, and staying pasteable into a
// shell when someone wants to run it by hand.
function quoteArg(value) {
    const s = String(value);
    return s !== '' && !/[\s"'\\$`!*?~<>|&;()#]/.test(s) ? s : `"${s.replace(/(["\\$`])/g, '\\$1')}"`;
}

const commandLine = (cmd, args) => [cmd, ...(args || [])].map(quoteArg).join(' ');

function expandTilde(p) {
    if (!p) return p;
    if (p === '~') return HOME;
    if (p.startsWith('~/')) return path.join(HOME, p.slice(2));
    return p;
}

// Resolves a file path case-insensitively, segment by segment.
// Needed because GOG manifests declare Windows-style casing (e.g. DOOM3.exe)
// while the installer writes different casing on disk (e.g. Doom3.exe).
function resolvePathCaseInsensitive(filePath) {
    if (!filePath) return filePath;
    if (fs.existsSync(filePath)) return filePath;
    // Split and filter empty strings, leading '/' on absolute paths produces an
    // empty first element that would cause path.join to build a relative path.
    const isAbs = path.isAbsolute(filePath);
    const parts  = filePath.split(path.sep).filter(p => p !== '');
    let resolved = isAbs ? path.sep : parts[0];
    const start  = isAbs ? 0 : 1;
    for (let i = start; i < parts.length; i++) {
        const segment = parts[i];
        const exact   = path.join(resolved, segment);
        if (fs.existsSync(exact)) { resolved = exact; continue; }
        try {
            const match = fs.readdirSync(resolved).find(e => e.toLowerCase() === segment.toLowerCase());
            if (match) { resolved = path.join(resolved, match); }
            else       { resolved = path.join(resolved, ...parts.slice(i)); break; }
        } catch     { resolved = path.join(resolved, ...parts.slice(i)); break; }
    }
    return resolved;
}

// ── External tool helpers ─────────────────────────────────────────────────────
const which = (bin) => host.which(bin);

// Tool paths resolved once, avoids re-running a PATH lookup on every launch/IPC call
let _legendary = null, _gogdl = null, _comet = null;
let _activeInstallProc = null;   // the gogdl/legendary child currently downloading (for cancel)
let _activeKillTimer   = null;
let _installCancelled  = false;  // set by cancel → makes the failure message read "cancelled"
// Kill the in-flight headless download, if any. gogdl/legendary spawn parallel download workers, so a
// SIGTERM to just the main process often leaves it waiting on them (and the download running) → the
// close handler never fires and the UI hangs on "Cancelling…". We kill the whole PROCESS GROUP (the
// children are spawned detached = group leaders) and hard-kill with SIGKILL if it doesn't exit quickly.
// The spawn's close handler then resolves failure, headlessInstall emits an error event, and the
// caller's _installerBusy clears + the queue advances.
function cancelActiveInstall() {
    const proc = _activeInstallProc;
    if (!proc || !proc.pid) return false;
    _installCancelled = true;
    _stopDownloadGroup(proc, ['SIGTERM', 3000, 'SIGKILL']);
    return true;
}

/*
 * Stop a download's whole process group, escalating through `steps`: a signal, a wait, the next
 * signal, and so on.
 *
 * ⚠️ The timers are its own, and each later signal only goes out if something in the group is
 * still alive. They used to live in _activeKillTimer, which the download's close handler clears
 * the moment the MAIN process exits; any worker still running was then never killed, and kept
 * downloading with nothing watching it. gogdl runs twenty of them. Measured on a download that
 * had been going for ten minutes: neither SIGINT nor SIGTERM stopped its group within four
 * seconds each, and only SIGKILL did, so the last step is not a formality.
 */
let _stoppingGroup = 0;          // pgid of a download being stopped, until it is entirely gone
const _groupAlive = (pg) => { try { process.kill(-pg, 0); return true; } catch { return false; } };
function _stopDownloadGroup(proc, steps) {
    const pg = proc.pid;
    _stoppingGroup = pg;
    const send = (sig) => { try { process.kill(-pg, sig); } catch { try { proc.kill(sig); } catch {} } };
    if (_activeKillTimer) { clearTimeout(_activeKillTimer); _activeKillTimer = null; }
    const run = (i) => {
        if (i >= steps.length) return;
        if (i > 0 && !_groupAlive(pg)) return;            // already gone, nothing more to send
        send(steps[i]);
        if (i + 1 < steps.length) setTimeout(() => run(i + 2), steps[i + 1]);
    };
    run(0);
}

/*
 * Before a download starts, the previous one has to be entirely gone. Pause marks the job paused
 * when gogdl's main process exits, and its workers can take several seconds longer; pressing
 * Resume in that window would otherwise put two copies of gogdl to work on one game folder.
 * The escalation above ends in SIGKILL eleven seconds after a pause, so this waits at most a
 * little longer than that and never kills anything itself.
 */
async function _waitForStoppedDownload(onWait) {
    const pg = _stoppingGroup;
    if (!pg || !_groupAlive(pg)) { _stoppingGroup = 0; return; }
    if (onWait) onWait();
    const until = Date.now() + 20000;
    while (_groupAlive(pg) && Date.now() < until) await new Promise(r => setTimeout(r, 250));
    _stoppingGroup = 0;
}

/*
 * ── Pausing a download ────────────────────────────────────────────────────────
 *
 * A pause is a stop that keeps everything, and resuming is the same install run again. That
 * is not a shortcut: both download tools resume on their own. gogdl records every finished file
 * with its checksum in .gogdl-resume inside the game folder, legendary keeps a resume file of
 * its own, and each skips what it already has. Verified against a real interrupted download,
 * Mad Max cancelled at 13%: all 67 files gogdl had marked finished matched their recorded
 * checksums, and the one file still being written was absent from the list, so it is fetched
 * again rather than trusted half-written.
 *
 * ⚠️ Not a SIGSTOP freeze. A frozen process loses its connections to the CDN within minutes,
 * trips the stall watchdog, and holds the install lock for as long as it is frozen. A stop
 * survives a reboot, and it is the shape the tools are built to recover from.
 *
 * SIGINT first, the signal Ctrl+C sends, because both tools catch it as KeyboardInterrupt and
 * have a clean shutdown for it. It is not always quick: a gogdl that had been downloading for
 * ten minutes ignored SIGINT and SIGTERM for four seconds each. So SIGTERM and then SIGKILL
 * follow, and a pause cannot hang. The hard end is as safe as the gentle one, which has been
 * checked twice: Mad Max cancelled (SIGTERM, SIGKILL) left 67 finished files, all matching
 * their checksums, and the same game stopped by SIGKILL after ten minutes left 75, all matching.
 */
let _installPaused = false;      // set by pause → the run reports 'paused', not an error
function pauseActiveInstall() {
    const proc = _activeInstallProc;
    if (!proc || !proc.pid) return false;
    _installPaused = true;
    _stopDownloadGroup(proc, ['SIGINT', 6000, 'SIGTERM', 5000, 'SIGKILL']);
    return true;
}
function findLegendary() {
    if (_legendary !== null) return _legendary;
    _legendary = fs.existsSync(BUNDLED_LEGENDARY) ? BUNDLED_LEGENDARY : (which('legendary') || '');
    return _legendary || null;
}
function findGogdl() {
    if (_gogdl !== null) return _gogdl;
    _gogdl = fs.existsSync(BUNDLED_GOGDL) ? BUNDLED_GOGDL : (which('gogdl') || '');
    return _gogdl || null;
}
function findComet() {
    if (_comet !== null) return _comet;
    _comet = fs.existsSync(BUNDLED_COMET) ? BUNDLED_COMET : (which('comet') || '');
    return _comet || null;
}
// Still exported: the Installer face destructures both. The caching moved to the backend.
const findUmu        = () => host.runtime.findUmu();
const findWineCached = () => host.runtime.findWine();

// ── Compatibility runtime ────────────────────────────────────────────────────
// Discovering the runtime, choosing one for a given game, and reading a failure out of a
// dead game's log are all host business, on Linux that is Proton driven by umu-run, and
// packages/core/platform/linux.js records why we always hand umu an explicit PROTONPATH.
// These wrappers stay because the Installer face and the Manager both destructure them.
const scanProtonVersions    = () => host.runtime.scan();
const resolveProton         = (game) => host.runtime.resolve(game);
const isProtonDir           = (dir) => host.runtime.isRuntimeDir(dir);
const diagnoseLaunchFailure = (log, runtimePath) => host.runtime.diagnose(log, runtimePath);

// ── First-launch progress ────────────────────────────────────────────────────
// The first Windows game on a machine doesn't start for minutes while the compatibility
// runtime downloads itself and the game's prefix is built. None of that reaches the UI on
// its own, so the app looks hung. We already send the launch output to a log file (see
// spawnGame), tailing that file is a safe way to follow along, with no pipe that could
// EPIPE a detached game later.
//
// What the phases ARE is the host's business (they match one particular runtime's output);
// the tailing below is not.

// Follow a launching game's log until it is actually running (or gives up). Emits only while
// setup is genuinely happening; a game whose runtime and prefix already exist blows past every
// step in well under a second and the faces never show anything.
function watchStartup({ proc, gameId, title, logPath }) {
    if (!logPath) return;
    const MAX_MS = 15 * 60000;          // generous: a slow link downloading the runtime
    const started = Date.now();
    let offset = 0, percent = 0, phase = '', finished = false, bytesAtPhase = 0;
    const steps = host.runtime.startupSteps();

    const emit = (extra = {}) => _onLaunchProgress({ gameId, title, phase, percent, ...extra });

    const finish = (why) => {
        if (finished) return;
        finished = true;
        clearInterval(timer);
        _onLaunchProgress({ gameId, title, phase: why, percent: 100, message: '', done: true });
    };

    const tick = () => {
        if (finished) return;
        if (Date.now() - started > MAX_MS) { finish('timeout'); return; }
        let chunk = '';
        try {
            const fd = fs.openSync(logPath, 'r');
            const size = fs.fstatSync(fd).size;
            if (size > offset) {
                const buf = Buffer.alloc(size - offset);
                fs.readSync(fd, buf, 0, buf.length, offset);
                offset = size;
                chunk = buf.toString('utf8');
            }
            fs.closeSync(fd);
        } catch { return; }

        for (const line of chunk.split('\n')) {
            if (!line.trim()) continue;
            const step = steps.find(s => s.re.test(line));
            if (!step || step.percent < percent) continue;   // never walk backwards
            percent = step.percent; phase = step.phase; bytesAtPhase = 0;
            if (phase === 'running') { finish('running'); return; }
            emit({ message: step.message });
        }

        // Keep the big download visibly alive between log lines (the runtime prints none while fetching).
        if (phase === host.runtime.setupPhase) {
            const bytes = host.runtime.setupBytes();
            if (bytes > bytesAtPhase) {
                bytesAtPhase = bytes;
                emit({ message: `Downloading the compatibility runtime, ${(bytes / 1e6).toFixed(0)} MB so far. One-time setup.` });
            }
        }
    };

    const timer = setInterval(tick, 500);
    if (timer.unref) timer.unref();
    proc.once('exit', () => setTimeout(() => finish('exited'), 600));   // let the last lines land
}

// Locate the BattlEye / EasyAntiCheat runtime a game asks for.
const findRuntime = (name) => host.runtime.findAntiCheatRuntime(name);

// ── Moved from installer/main.js (slice 2): GOG creds + install/launch/auth engine ──
const GOG_CLIENT_ID     = '46899977096215655';

const GOG_CLIENT_SECRET = '9d85c43b1482497dbbce61f6e4aa173a433796eeae2ca8c5f6129f2dc4de46d9';

const GOG_REDIRECT_URI  = 'https://embed.gog.com/on_login_success?origin=client';

// Which store an appId belongs to, for building a InstallerGameId. The row in library.db is
// authoritative; 'gog' is the fallback because every numeric GOG id reaches here that way.
function storeOfAppId(appId) {
    try { return db?.prepare("SELECT store FROM games WHERE app_id=?").get(appId)?.store || 'gog'; }
    catch { return 'gog'; }
}

function syncSharedDb(appId, installed) {
    const sharedDbPath = path.join(appImageDir, 'GameManagerConfig', 'games.db');
    if (!fs.existsSync(sharedDbPath)) return;
    try {
        const sdb = new Database(sharedDbPath);
        // ⚠️ games.db keys Installer games by InstallerGameId ('gog_<appId>'), and has no app_id
        // column at all. Asking for one threw on the first statement, so the whole function
        // failed inside its own try/catch and the LaunchCommand fallback below was never
        // reachable, the shared library's Installed flag was simply never written here.
        const byGid = sdb.prepare("UPDATE games SET Installed=? WHERE InstallerGameId=?")
                         .run(installed ? 1 : 0, `${storeOfAppId(appId)}_${appId}`);
        if (byGid.changes === 0) {
            sdb.prepare("UPDATE games SET Installed=? WHERE LaunchCommand LIKE ?").run(installed ? 1 : 0, `%${appId}%`);
        }
        sdb.close();
    } catch {}
}

// The library.db row for a game, creating it if the owned-library sync has not. Mirrors the
// columns and id convention syncOwnedLibrary uses ('<store>_<appId>'), so a row made here is
// indistinguishable from a synced one and a later sync's INSERT OR IGNORE leaves it alone.
function ensureGameRow(store, appId, title, platform) {
    if (!db) return null;
    const sel = () => db.prepare("SELECT * FROM games WHERE app_id=? AND store=?").get(appId, store);
    let game = sel();
    if (game) return game;
    try {
        const plat = platform || 'windows';
        db.prepare("INSERT OR IGNORE INTO games (id, title, store, app_id, platform, platforms, installed) VALUES (?, ?, ?, ?, ?, ?, 0)")
          .run(`${store}_${appId}`, title || appId, store, String(appId), plat, plat);
    } catch {}
    return sel();
}

/*
 * ── What a stopped download actually kept ─────────────────────────────────────
 *
 * ⚠️ Both tools resume a FILE at a time, not a byte at a time. Whatever was finished is kept;
 * whatever was still arriving starts again from nothing. Measured on both: Mad Max dropped a
 * half-written 640 MB archive, and Cassette Beasts, which is three files with nearly all of it
 * in one 1 GB .pck, kept 32 MB of the 310 MB it had when paused, the .pck going back to zero.
 * So the progress bar at the moment of a pause overstates what survives it, and the honest
 * number is read from the tool's own resume file afterwards.
 */
const _sizeOf = (folder, rels) => rels.reduce((n, r) => { try { return n + fs.statSync(path.join(folder, r)).size; } catch { return n; } }, 0);

// The newest modification time anywhere in a folder, bounded so a huge tree cannot stall a pause.
function _newestMtime(folder, budget = 20000) {
    let newest = 0, seen = 0;
    const walk = (d) => {
        let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of ents) {
            if (++seen > budget) return;
            const f = path.join(d, e.name);
            try { newest = Math.max(newest, fs.statSync(f).mtimeMs); } catch {}
            if (e.isDirectory()) walk(f);
        }
    };
    walk(folder);
    return newest;
}

// gogdl: the folder is the one holding an unfinished download (.gogdl-resume) that was written
// to last, since one download runs at a time. Kept = the files its resume file lists as done.
function _gogKeptBytes(dir) {
    let cands = [];
    try {
        cands = fs.readdirSync(dir, { withFileTypes: true })
            .filter(e => e.isDirectory()).map(e => path.join(dir, e.name))
            .filter(f => fs.existsSync(path.join(f, '.gogdl-resume')));
    } catch {}
    if (!cands.length) return 0;
    const folder = cands.length === 1 ? cands[0]
        : cands.map(f => [f, _newestMtime(f)]).sort((a, b) => b[1] - a[1])[0][0];
    let rels = [];
    try {
        rels = fs.readFileSync(path.join(folder, '.gogdl-resume'), 'utf8').split('\n')
            .map(l => l.split('::')[1]).filter(Boolean).map(r => r.trim().replace(/\\/g, '/'));
    } catch {}
    return _sizeOf(folder, rels);
}

// legendary: <config>/tmp/<app>.resume lists `hash:path` for every finished file, and those
// paths name the folder they are in.
function _epicResumeFiles(appId) {
    try {
        const rf = path.join(host.legendaryConfigDir(), 'tmp', `${appId}.resume`);
        return fs.readFileSync(rf, 'utf8').split('\n').map(l => l.slice(l.indexOf(':') + 1).trim()).filter(Boolean);
    } catch { return []; }
}
function _epicKeptBytes(appId, dir) {
    const rels = _epicResumeFiles(appId);
    if (!rels.length) return 0;
    let folder = null;
    try {
        const cands = fs.readdirSync(dir, { withFileTypes: true })
            .filter(e => e.isDirectory()).map(e => path.join(dir, e.name))
            .filter(f => fs.existsSync(path.join(f, rels[0])));
        folder = cands.length <= 1 ? cands[0] : cands.map(f => [f, _newestMtime(f)]).sort((a, b) => b[1] - a[1])[0][0];
    } catch {}
    return folder ? _sizeOf(folder, rels) : 0;
}

const _gb = b => (b / 1024 ** 3).toFixed(1) + ' GB';

// What a download that stopped early reports. A pause is not a failure and must not be shown or
// recorded as one: the files are kept on purpose so the same install can carry on from them.
// `kept` is { bytes, total } when they could be measured.
function _stoppedEarly(base, lastLines, kept) {
    if (_installPaused) {
        const known = kept && kept.total > 0;
        return { ...base, step: 'paused', done: true,
                 percent: known ? Math.min(100, (kept.bytes / kept.total) * 100) : undefined,
                 keptBytes: known ? kept.bytes : undefined, totalBytes: known ? kept.total : undefined,
                 message: known ? `Paused. ${_gb(kept.bytes)} of ${_gb(kept.total)} kept.` : 'Paused. Everything finished so far is kept.' };
    }
    return { ...base, step: 'error', done: true,
             message: _installCancelled ? 'Installation cancelled.' : ((lastLines || []).slice(-2).join(' | ') || 'Download failed.') };
}

async function headlessInstall(store, appId, platform, installDir, opts = {}) {
    // The shared library knows the name even when library.db has never been synced, and it is
    // what every progress message shows, without this the user watched "1207666353" download.
    const sharedTitle = () => {
        try {
            const sp = path.join(appImageDir, 'GameManagerConfig', 'games.db');
            if (!fs.existsSync(sp)) return null;
            const sdb = new Database(sp, { readonly: true });
            const row = sdb.prepare("SELECT Game FROM games WHERE InstallerGameId=?").get(`${store}_${appId}`);
            sdb.close();
            return row?.Game || null;
        } catch { return null; }
    };
    const title = (() => { try { return db?.prepare("SELECT title FROM games WHERE app_id=? AND store=?").get(appId, store)?.title; } catch { return null; } })()
        || sharedTitle() || appId;
    const base = { title, store, appId, done: false };
    // Never two downloads at once on one folder, see _waitForStoppedDownload.
    await _waitForStoppedDownload(() =>
        writeProgress({ ...base, step: 'downloading', percent: 0, message: 'Waiting for the previous download to finish stopping…' }));
    _installCancelled = false;   // fresh run, cleared so a prior cancel doesn't mislabel this one
    _installPaused    = false;   // and the same for a prior pause
    // DLC directives (opts): withDlcs/dlcIds = add DLCs; skipDlcs = base only ("Reset DLCs").
    // `dlcOp` = any DLC-scoped operation.
    //
    // SAFETY (learned the hard way, this caused base-game deletion):
    //  • NEVER pass --dlc-only: it makes gogdl's target set ONLY the DLC files, so reconciliation
    //    DELETES every other tracked file, wiping the base game.
    //  • NEVER pass --dlcs <ids> to filter: that also narrows the target and deletes tracked files
    //    outside the list. Empirically, `--with-dlcs` (all owned, no filter) reconciles with
    //    Deleted: 0, it only ADDS missing DLC files and never removes the base. So every DLC-add
    //    installs the game's *complete* owned DLC set. Per-DLC selection is not safely possible.
    //  • --skip-dlcs keeps the base in the target (safe) and strips DLC files (the intended reset).
    const dlcOp = !!(opts.withDlcs || opts.dlcIds?.length || opts.skipDlcs);
    const dlcArgs = [];
    if (opts.skipDlcs)                          dlcArgs.push('--skip-dlcs');
    else if (opts.withDlcs || opts.dlcIds?.length) dlcArgs.push('--with-dlcs');

    if (store === 'gog') {
        const gogdl = findGogdl();
        if (!gogdl) { writeProgress({ ...base, step: 'error', message: 'gogdl not found.', done: true }); return; }
        // DLC changes / reinstalls target the base game's existing parent folder.
        let dir;
        if (dlcOp) {
            const cur = db?.prepare("SELECT install_path FROM games WHERE app_id=? AND store='gog'").get(appId)?.install_path;
            dir = cur ? path.dirname(expandTilde(cur)) : (expandTilde(installDir) || path.join(HOME, 'Games', 'Clarity'));
        } else {
            dir = expandTilde(installDir) || path.join(HOME, 'Games', 'Clarity');
        }
        try { fs.mkdirSync(dir, { recursive: true }); } catch {}
        try { fs.chmodSync(gogdl, '755'); } catch {}
        const manifestPath = path.join(configDir, 'gogdl', 'manifests', appId);
        // Keep the manifest for DLC operations (gogdl reconciles against the existing install); wipe it only for a fresh base install.
        if (!dlcOp) { try { fs.rmSync(manifestPath, { force: true }); } catch {} }

        // Refresh GOG token before writing auth config, avoids stale-token failures in headless mode
        writeProgress({ ...base, step: 'auth', percent: 0, message: 'Refreshing authentication...' });
        await getGogToken().catch(() => {});

        /*
         * The whole install's size, so progress can be shown against the whole game.
         *
         * ⚠️ gogdl's percentage is of what THIS run has left to do, not of the game. Resuming Mad
         * Max at 11% it reported `Progress: 0.59% (170.00/29005.76 MiB)`, 29,005 MiB being what
         * was left of a 31.8 GB install, and the bar sat near zero as though everything had been
         * thrown away. Knowing the total turns the two numbers it does print into the real one.
         *
         * Before writeGogAuthConfig, deliberately: gogInstallInfo writes and then deletes that
         * same file, and doing it after would pull the credentials out from under the download.
         * DLC jobs are left alone, their size is not the base game's.
         */
        let totalDiskBytes = 0;
        if (!dlcOp) {
            try { totalDiskBytes = (await gogInstallInfo(appId, platform || 'windows'))?.disk_size || 0; } catch {}
        }
        const authPath = writeGogAuthConfig();

        // ── Stall watchdog ───────────────────────────────────────────────────
        // A download can keep its process alive, its sockets open and its transfer rate up
        // while making no actual progress, a corrupt chunk on one of GOG's CDNs did exactly
        // that, and the only symptom was a percentage that never changed. Nothing in the app
        // noticed for over an hour; the user did.
        //
        // So watch the number itself. If the reported percentage has not moved in
        // STALL_WARN_MS, say so plainly and keep saying it, rather than presenting a frozen
        // figure as though it were fine. This is deliberately a reporter, not a healer: it
        // cannot know whether a stall is fatal, and killing someone's 9 GB download on a
        // guess would be worse than telling them the truth and letting them decide.
        const STALL_WARN_MS = 4 * 60 * 1000;
        const STALL_TICK_MS = 30 * 1000;

        const runGogdlDownload = async (plat) => {
            let lastLines = [];
            let lastPercent = -1;
            let lastMovedAt = Date.now();
            let stallTimer = null;
            const noteProgress = pct => {
                if (pct !== lastPercent) { lastPercent = pct; lastMovedAt = Date.now(); }
            };
            const ok = await new Promise(resolve => {
                const proc = spawn(gogdl, [
                    '--auth-config-path', authPath, 'download', appId,
                    '--platform', plat, '--path', dir, '--lang', GOG_INSTALL_LANG,
                    ...dlcArgs,
                ], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GOGDL_CONFIG_PATH: configDir }, detached: true });
                _activeInstallProc = proc;
                // Detached, so quitting Clarity used to leave it downloading with no UI left
                // to show progress or report the result. Ctrl+Q now offers to stop it; GOG
                // resumes, so the offer costs a chunk rather than the download.
                shutdown.track(proc, { kind: 'download', label: title });
                let buf = '';
                const onData = d => {
                    buf += String(d);
                    const lines = buf.split('\n'); buf = lines.pop();
                    for (const line of lines) {
                        const trimmed = line.trim();
                        if (trimmed) { lastLines.push(trimmed); if (lastLines.length > 5) lastLines.shift(); }
                        // gogdl says so when it picks up an interrupted download, and then goes quiet
                        // while it checks what is already there, half a minute on Mad Max.
                        if (/Attempting to continue the download/i.test(line)) {
                            writeProgress({ ...base, step: 'downloading', percent: lastPercent >= 0 ? lastPercent : 0,
                                            message: `[${plat}] Carrying on from where it stopped, checking what is already here…` });
                            continue;
                        }
                        const pct = line.match(/(\d+(?:\.\d+)?)\s*%/)?.[1];
                        const sz  = line.match(/([\d.]+\s*(?:GiB|MiB|GB|MB))\s*\/\s*([\d.]+\s*(?:GiB|MiB|GB|MB))/i);
                        if (pct || sz) {
                            let pctNum = pct ? parseFloat(pct) : 0;
                            let msg = sz ? `${sz[1]} / ${sz[2]}` : `${pct || 0}%`;
                            // `(done/left MiB)`: what this run has written, out of what it had left.
                            // Whatever the whole install needs beyond `left` was already on disk.
                            const of = line.match(/\(([\d.]+)\s*\/\s*([\d.]+)\s*MiB\)/);
                            if (of && totalDiskBytes) {
                                const MiB = 1024 * 1024;
                                const doneNow = parseFloat(of[1]) * MiB, left = parseFloat(of[2]) * MiB;
                                // A total that does not fit means the two are not measuring the same
                                // thing (a Linux installer is sized packed); keep gogdl's own figure then.
                                if (left > 0 && left <= totalDiskBytes * 1.02) {
                                    const have = Math.max(0, totalDiskBytes - left) + doneNow;
                                    pctNum = Math.min(100, (have / totalDiskBytes) * 100);
                                    const gb = b => (b / 1024 ** 3).toFixed(1) + ' GB';
                                    msg = `${gb(have)} of ${gb(totalDiskBytes)}`;
                                }
                            }
                            noteProgress(pctNum);
                            writeProgress({ ...base, step: 'downloading', percent: pctNum, message: `[${plat}] ${msg}` });
                        }
                    }
                };
                proc.stdout.on('data', onData); proc.stderr.on('data', onData);

                // Re-sent on every tick while the stall lasts, so the message survives the
                // next ordinary progress line and the UI keeps showing it.
                stallTimer = setInterval(() => {
                    const stalledFor = Date.now() - lastMovedAt;
                    if (stalledFor < STALL_WARN_MS) return;
                    const mins = Math.floor(stalledFor / 60000);
                    writeProgress({
                        ...base, step: 'downloading', percent: lastPercent >= 0 ? lastPercent : 0,
                        stalled: true, stalledMinutes: mins,
                        message: `[${plat}] Stuck at ${lastPercent >= 0 ? lastPercent.toFixed(2) : '0'}% for ${mins} min, GOG may be serving a bad file. Cancelling and starting again usually clears it.`,
                    });
                }, STALL_TICK_MS);

                const done = ok => { if (stallTimer) { clearInterval(stallTimer); stallTimer = null; } if (_activeInstallProc === proc) _activeInstallProc = null; if (_activeKillTimer) { clearTimeout(_activeKillTimer); _activeKillTimer = null; } resolve(ok); };
                proc.on('close', code => done(code === 0));
                proc.on('error', () => done(false));
            });
            return { ok, lastLines };
        };

        // Snapshot subdirectories before gogdl runs (same guard as gogdl-install IPC).
        //
        // ⚠️ A folder holding an unfinished download is not "already there": it is the folder this
        // run is about to finish, after a pause or a cancel. Counting it as pre-existing would have
        // the fallback in findNativeInstallResult reject the very install it just completed.
        // gogdl leaves .gogdl-resume in a game folder until the download is done.
        let preExistingDirsH;
        try {
            preExistingDirsH = new Set(
                fs.readdirSync(dir, { withFileTypes: true })
                  .filter(e => e.isDirectory())
                  .filter(e => !fs.existsSync(path.join(dir, e.name, '.gogdl-resume')))
                  .map(e => e.name)
            );
        } catch { preExistingDirsH = new Set(); }

        const activePlat = platform || 'windows';
        writeProgress({ ...base, step: 'downloading', percent: 0, message: `Starting download (${activePlat})...` });
        const { ok: dlOk, lastLines } = await runGogdlDownload(activePlat);

        releaseGogAuthConfig(authPath);
        // ⚠️ A run we stopped is never a finished one, whatever its exit code says. legendary exits
        // 0 on Ctrl+C, so a paused Epic download used to be reported as installed.
        if (!dlOk || _installPaused || _installCancelled) {
            const kept = _installPaused ? { bytes: _gogKeptBytes(dir), total: totalDiskBytes } : null;
            writeProgress(_stoppedEarly(base, lastLines, kept));
            return;
        }

        // DLC operations reconcile the already-installed base folder (no NEW game dir is created, and the
        // base's install state / executable are unchanged) → skip new-install detection and finish.
        if (dlcOp) { writeProgress({ ...base, step: 'done', percent: 100, message: 'DLC changes complete!', done: true }); return; }

        const gameInfo = findGogInstallResult(dir, appId, preExistingDirsH);
        if (!gameInfo) { writeProgress({ ...base, step: 'error', message: 'Install verification failed.', done: true }); return; }
        writeProgress({ ...base, step: 'installing', percent: 100, message: 'Updating library...' });

        try {
            // ⚠️ Rows in library.db are created by the owned-library sync, NOT by installing.
            // On a machine where that sync has never run, a rebuilt library.db beside a
            // restored library, which is exactly what a host migration leaves behind, there
            // was nothing to update. This was `if (game)` with no else: the files downloaded,
            // the bookkeeping and the redistributables were skipped, "Installation complete!"
            // was still reported, and the game then refused to start with
            // 'Game "gog_<id>" not found in Installer database.'
            //
            // An install already knows everything the row needs, so it creates one rather than
            // depending on a sync having happened first.
            const game = ensureGameRow('gog', appId, title, activePlat);
            if (game) {
                db.prepare("UPDATE games SET installed=1, install_path=?, executable=? WHERE id=?").run(gameInfo.install_path, gameInfo.executable, game.id);
                writeProgress({ ...base, step: 'redist', percent: 0, message: 'Checking compatibility files...' });
                const prefixPath = prefixPathForGame(game);
                const protonPath = game.proton_path || db.prepare("SELECT value FROM settings WHERE key='default_proton_path'").get()?.value;
                const fakeSender = { send: (_ch, data) => { const line = typeof data === 'object' ? (data.line || '') : String(data); if (line.trim()) writeProgress({ ...base, step: 'redist', percent: 0, message: line.trim().slice(0, 120) }); } };
                await runRedist(fakeSender, 'x', appId, platform || 'windows', prefixPath, protonPath);
            }
        } catch {}
        syncSharedDb(appId, true);
        writeProgress({ ...base, step: 'done', percent: 100, message: 'Installation complete!', done: true });

    } else if (store === 'epic') {
        const leg = findLegendary();
        if (!leg) { writeProgress({ ...base, step: 'error', message: 'legendary not found.', done: true }); return; }
        const dir = expandTilde(installDir) || path.join(HOME, 'Games', 'Clarity');
        try { fs.mkdirSync(dir, { recursive: true }); } catch {}
        writeProgress({ ...base, step: 'downloading', percent: 0, message: 'Starting download...' });
        // The whole game's size, and how much of it an earlier, stopped run already finished.
        // legendary's percentage is of what THIS run has left, same as gogdl's: resuming
        // Cassette Beasts it counted up from 0 again. These two put it back against the game.
        let totalDiskBytes = 0;
        try { totalDiskBytes = (await epicInstallInfo(appId))?.disk_size || 0; } catch {}
        const keptAtStart = _epicKeptBytes(appId, dir);
        await new Promise(res => { const p = spawn(leg, ['uninstall', appId, '-y'], { stdio: 'ignore' }); p.on('close', res); p.on('error', res); });

        const dlOk = await new Promise(resolve => {
            const proc = spawn(leg, ['install', appId, '--base-path', dir, '-y'], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
            _activeInstallProc = proc;
            shutdown.track(proc, { kind: 'download', label: title });
            let buf = '';
            const onData = d => {
                buf += String(d);
                const lines = buf.split('\n'); buf = lines.pop();
                for (const line of lines) {
                    if (/previously interrupted download/i.test(line)) {
                        writeProgress({ ...base, step: 'downloading', percent: totalDiskBytes ? (keptAtStart / totalDiskBytes) * 100 : 0,
                                        message: 'Carrying on from where it stopped…' });
                        continue;
                    }
                    // Only legendary's own progress line is mapped; it prints other percentages too
                    // (verification, compression savings) and those are left exactly as before.
                    const prog = line.match(/Progress:\s*([\d.]+)\s*%/i);
                    if (prog && totalDiskBytes > keptAtStart) {
                        const have = keptAtStart + (totalDiskBytes - keptAtStart) * (parseFloat(prog[1]) / 100);
                        writeProgress({ ...base, step: 'downloading', percent: Math.min(100, (have / totalDiskBytes) * 100),
                                        message: `${_gb(have)} of ${_gb(totalDiskBytes)}` });
                        continue;
                    }
                    const pct = line.match(/(\d+(?:\.\d+)?)\s*%/)?.[1];
                    const sz  = line.match(/([\d.]+\s*(?:GiB|MiB|GB|MB))\s*\/\s*([\d.]+\s*(?:GiB|MiB|GB|MB))/i);
                    if (pct || sz) writeProgress({ ...base, step: 'downloading', percent: pct ? parseFloat(pct) : 0, message: sz ? `${sz[1]} / ${sz[2]}` : `${pct || 0}%` });
                }
            };
            proc.stdout.on('data', onData); proc.stderr.on('data', onData);
            const done = ok => { if (_activeInstallProc === proc) _activeInstallProc = null; if (_activeKillTimer) { clearTimeout(_activeKillTimer); _activeKillTimer = null; } resolve(ok); };
            proc.on('close', code => done(code === 0));
            proc.on('error', () => done(false));
        });
        // legendary exits 0 on Ctrl+C: measured, a paused download came back as a success and was
        // recorded as installed. Our own flags decide whether this run was stopped.
        if (!dlOk || _installPaused || _installCancelled) {
            const kept = _installPaused ? { bytes: _epicKeptBytes(appId, dir), total: totalDiskBytes } : null;
            writeProgress(_stoppedEarly(base, null, kept));
            return;
        }
        writeProgress({ ...base, step: 'installing', percent: 100, message: 'Finalizing...' });
        try {
            // Same as the GOG branch above: create the row if the library sync never has.
            const game = ensureGameRow('epic', appId, title, null);
            if (game) { const info = await getGameInstallInfo(appId); if (info) db.prepare("UPDATE games SET installed=1, install_path=?, executable=? WHERE id=?").run(info.install_path, info.executable, game.id); }
        } catch {}
        syncSharedDb(appId, true);
        writeProgress({ ...base, step: 'done', percent: 100, message: 'Installation complete!', done: true });
    }
}

async function headlessUninstall(store, appId) {
    const game = (() => { try { return db?.prepare("SELECT * FROM games WHERE app_id=? AND store=?").get(appId, store); } catch { return null; } })();
    const title = game?.title || appId;
    const base = { title, store, appId, done: false };
    writeProgress({ ...base, step: 'uninstalling', percent: 0, message: 'Removing game files...' });
    if (!game) { writeProgress({ ...base, step: 'error', message: 'Game not found.', done: true }); return; }

    const installPath = expandTilde(game.install_path || '');
    // Safe bases: the configured install folder AND the built-in default. Both, because the
    // folder is user-changeable, a game installed under the old base must still be removable
    // after the setting is pointed somewhere else.
    const bases = [
        db?.prepare("SELECT value FROM settings WHERE key='default_install_dir'").get()?.value,
        path.join(HOME, 'Games', 'Clarity'),
    ].filter(Boolean).map(expandTilde);
    if (installPath && fs.existsSync(installPath)) {
        const safe = installPath !== HOME && installPath !== '/' &&
                     bases.some(b => installPath !== b && installPath.startsWith(b + path.sep));
        if (safe) { try { fs.rmSync(installPath, { recursive: true, force: true }); } catch {} }
    }
    writeProgress({ ...base, step: 'uninstalling', percent: 50, message: 'Removing Wine prefix...' });
    const prefixPath = prefixPathForGame(game);
    if (fs.existsSync(prefixPath)) { try { fs.rmSync(prefixPath, { recursive: true, force: true }); } catch {} }

    if (store === 'epic') {
        const leg = findLegendary();
        if (leg) {
            writeProgress({ ...base, step: 'uninstalling', percent: 75, message: 'Removing Epic record...' });
            await new Promise(res => { const p = spawn(leg, ['uninstall', appId, '-y'], { stdio: 'ignore' }); p.on('close', res); p.on('error', res); });
        }
    }
    try { db?.prepare("UPDATE games SET installed=0, install_path=NULL, executable=NULL, version=NULL WHERE id=?").run(game.id); } catch {}
    syncSharedDb(appId, false);
    writeProgress({ ...base, step: 'done', percent: 100, message: 'Game uninstalled.', done: true });
}

// Single source of truth for a game's Wine prefix path (used by launch, install
// redist, uninstall, the Installer GUI, and the Manager's save-game resolver).
// An explicit prefix_path wins; else a legacy dir named by the installer row id if
// one exists; else a sanitized dir under prefixesDir. The fallback base is app_id
// (what install-time creation uses when a title is missing), so lookup matches
// creation. Pass { requireExplicitExists: true } to make a set-but-missing
// prefix_path fall through instead of being returned (GUI "where is it?" semantics).
function prefixPathForGame(game, opts = {}) {
    const explicit = expandTilde(game.prefix_path);
    if (explicit && (!opts.requireExplicitExists || fs.existsSync(explicit))) return explicit;
    const id = String(game.id || '');
    const legacy = id && path.join(prefixesDir, id);
    if (legacy && fs.existsSync(legacy)) return legacy;
    const base = String(game.title || game.app_id || id);
    const safeName = base.replace(/[/\\:*?"<>|]/g, '').trim().slice(0, 64) || String(game.app_id || id);
    return path.join(prefixesDir, safeName);
}

// The wrapper DLLs a game ships beside its executable. On Windows the application
// directory is searched first, so these are what the game would load; Wine reverses that
// for DLLs it implements itself, and the bundled one never runs.
//
// Two proven cases, both of which looked like the game simply not starting:
//   • GOG's Quake ships 3dfx's "Voodoo Quake Driver" as opengl32.dll. Against Wine's
//     builtin, GLQuake dies on a stack overflow before a window appears.
//   • Resident Evil 2's Classic REbirth patch is a ddraw.dll. Shadowed by Wine's builtin
//     it never loads, so the game runs untranslated and stops at a Japanese dialog,
//     confirmed by WINEDEBUG=+loaddll reporting "builtin" for a file that is right there.
//
// Deliberately a short list of *wrappers*. d3d9, dxgi and d3d11 are excluded on purpose:
// a game shipping one of those is usually shipping something DXVK does better.
//
// dinput8 earns its place for a third reason: it is what almost every modern ASI loader
// installs itself as, so a game folder containing one is nearly always a game someone has
// patched. OutRun2006Tweaks is the case in hand, and its own documentation tells Linux
// players to set exactly this override by hand, which is a thing a library ought to do
// for them.
/*
 * ⚠️ d3d8 earns its place here for a reason worth keeping. GOG ships old titles with its own
 * "dxcfg" wrapper set, which is ddraw.dll, d3d8.dll and dinput8.dll sharing one dxcfg.ini:
 * the DirectDraw half creates a desktop-sized window (display=desktop) and the Direct3D half
 * renders into it and scales (scaling=fit). With d3d8 missing from this list the game was
 * handed two thirds of that set, which is worse than being handed none of it. RC Cars drew a
 * 640x480 image, unscaled, in the top-left corner of a 3440x1440 window, the rest black,
 * because ddraw had sized the window and Wine's builtin d3d8 knew nothing about the scaling
 * it was supposed to do. Measured on this machine, same prefix, same Proton: with d3d8
 * shadowed, a small picture in the corner; with the shipped one loaded, full screen and
 * correctly pillarboxed.
 */
const SHIPPED_WRAPPERS = ['opengl32.dll', 'ddraw.dll', 'd3d8.dll', 'dsound.dll', 'dinput.dll', 'dinput8.dll'];

function findShippedWrappers(resolvedExe, installPath) {
    const dirs = [resolvedExe && path.dirname(resolvedExe), installPath].filter(Boolean);
    const found = [];
    for (const dir of [...new Set(dirs)]) {
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const e of entries) {
            if (!e.isFile()) continue;
            const name = e.name.toLowerCase();
            if (SHIPPED_WRAPPERS.includes(name) && !found.includes(name)) found.push(name);
        }
        if (found.length) break;   // the executable's own directory wins
    }
    return found;
}

// ── GOG play tasks ───────────────────────────────────────────────────────────
// A GOG release often ships more than one way to start. Quake: The Offering has three,
// GLQuake (the primary, and the one with no music, being redbook-CD-only), WinQuake, and
// the DOS build that actually plays the soundtrack. Which one you get is not a detail the
// store makes visible, and picking the wrong default is not something we can fix for the
// user; we can only let them choose.
//
// goggame-<appId>.info lists them; games.launch_target names the chosen one and is what
// launchGame resolves the executable, the arguments and the working directory from.
//
// A path alone does not identify a task, which is why launch_task_index exists. Quake ships
// seven, and three of them are the same executable: the primary Glquake.exe, plus both
// mission packs as glquake.exe with -game hipnotic and -game rogue. Keyed on the path, the
// two packs are indistinguishable and the first one listed wins, so choosing Dissolution
// of Eternity would quietly start Scourge of Armagon.
//
// The index is a disambiguator, never the source of truth: a game update can reorder
// playTasks, so it is only honoured when the entry it points at still has the stored path.
function gogPlayTaskList(game) {
    if (!game || game.store !== 'gog' || !game.install_path || !game.app_id) return [];
    const installPath = expandTilde(game.install_path);
    const infoFile = resolvePathCaseInsensitive(path.join(installPath, `goggame-${game.app_id}.info`));
    let info;
    try { info = JSON.parse(fs.readFileSync(infoFile, 'utf8')); } catch { return []; }

    return (info.playTasks || [])
        .map((t, index) => ({ t, index }))
        // GOG lists manuals and readmes as play tasks too (category "document"). They are not a
        // way to start the game, and launched they go to Wine; the manual viewer has them.
        .filter(({ t }) => t.type === 'FileTask' && t.path && t.category !== 'document'
                           && !/\.(pdf|txt|html?|rtf|docx?)$/i.test(t.path))
        .map(({ t, index }) => ({
            index,
            // GOG leaves the primary task unnamed. It is "the game". The title beats
            // repeating the filename, which the picker already shows underneath.
            name: t.name || (t.isPrimary ? (game.title || t.path) : t.path.replace(/\\/g, '/')),
            path: t.path.replace(/\\/g, '/'),
            arguments: t.arguments || '',
            workingDir: (t.workingDir || '').replace(/\\/g, '/'),
            isPrimary: !!t.isPrimary,
        }));
}

// The task launchGame will actually run, by one rule both it and the pickers follow.
function activeGogPlayTask(game, tasks) {
    if (!tasks.length) return null;
    const rel = String(game.launch_target || game.executable || '').replace(/\\/g, '/');
    if (!rel) return tasks.find(t => t.isPrimary) || null;
    const byIndex = tasks.find(t => t.index === game.launch_task_index && t.path === rel);
    return byIndex || tasks.find(t => t.path === rel) || null;
}

function gogPlayTasks(gameId) {
    const game = db.prepare('SELECT * FROM games WHERE id = ?').get(gameId);
    const tasks = gogPlayTaskList(game);
    const active = activeGogPlayTask(game, tasks);
    return tasks.map(t => ({ ...t, isActive: active ? t.index === active.index : false }));
}

// Empty path clears the override and hands the choice back to GOG's primary task, so a
// game left on the default follows it if a later update moves what the default is.
function setGogLaunchTarget(gameId, relPath, taskIndex) {
    const target = String(relPath || '').replace(/\\/g, '/').trim() || null;
    const index = (target && Number.isInteger(taskIndex)) ? taskIndex : null;
    db.prepare('UPDATE games SET launch_target = ?, launch_task_index = ? WHERE id = ?')
      .run(target, index, gameId);
    return { ok: true, launchTarget: target, launchTaskIndex: index };
}

// The engines an OpenBOR game can be fixed to; empty for any other game.
const openborEngines = (game) => openbor.isPak(game?.executable) ? openbor.listEngines(binDir) : [];

async function launchGame(gameId, opts = {}) {
    // opts.onOutput(line) → "Play with Log": pipe the game's stdout/stderr live (for troubleshooting
    // problematic titles) instead of the normal detached/ignored spawn.
    const onOutput = typeof opts.onOutput === 'function' ? opts.onOutput : null;
    const game = db.prepare('SELECT * FROM games WHERE id = ?').get(gameId);
    if (!game)           throw new Error(`Game "${gameId}" not found in Installer database.`);
    if (!game.installed) throw new Error(`"${game.title}" is not marked as installed.`);

    // Parse per-game custom environment variables (KEY=VALUE, one per line)
    const customEnv = {};
    for (const line of (game.custom_env || '').split('\n')) {
        const eq = line.indexOf('=');
        if (eq > 0) customEnv[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }

    const prefix = prefixPathForGame(game);
    const proton = resolveProton(game);

    fs.mkdirSync(prefix, { recursive: true });

    const installPath = expandTilde(game.install_path || '');
    // launch_target overrides the stored executable (e.g. alternate exe from playTasks)
    // resolvePathCaseInsensitive handles GOG manifests declaring wrong casing (e.g. DOOM3.exe → Doom3.exe)
    const resolvedExe = resolvePathCaseInsensitive((() => {
        if (game.custom_exe) return expandTilde(game.custom_exe);
        if (!installPath) return '';
        // opts.executable is a one-off override chosen at the moment of pressing Play,
        // which engine to run a game on, when its folder holds more than one.
        const rel = opts.executable || game.launch_target || game.executable;
        return rel ? path.join(installPath, ...rel.replace(/\\/g, '/').split('/')) : '';
    })());

    // The active playTask from goggame-*.info (GOG only), it carries both the launch
    // arguments and the working directory the game expects to be started from. Resolved
    // through the same helper the pickers use, so what the gamepage says will start is
    // exactly what starts, mission packs included.
    const gogTask = activeGogPlayTask(game, gogPlayTaskList(game));

    // Put back the config files GOG's installer would have copied out of gog-support/.
    // Early, because everything below, the arguments, the working directory, the DOSBox
    // decision, assumes those files are where the game expects them.
    if (game.store === 'gog' && installPath && game.app_id) {
        try { applyGogSupportFiles(installPath, game.app_id); }
        catch (e) { console.error('[launch] gog-support restore failed:', e.message); }
        try { applyGogScriptIni(installPath, game.app_id); }
        catch (e) { console.error('[launch] GOG config values not written:', e.message); }
    }

    // GOG's workingDir is not decoration: DOS games are started from their DOSBOX folder and
    // their config mounts the drive with `mount C ".."`, which only points at the game when
    // the process really is one level down. Launching from the install root instead mounted
    // the *parent* of the game folder as C:, so DOSBox came up, found no game and quit,
    // indistinguishable from a crash.
    const launchCwd = (() => {
        const rel = (gogTask?.workingDir || '').replace(/\\/g, '/').trim();
        if (!rel || !installPath) return installPath || undefined;
        const dir = resolvePathCaseInsensitive(path.join(installPath, ...rel.split('/')));
        return fs.existsSync(dir) ? dir : installPath;
    })();

    // GOG stores launch arguments in playTasks, without them mods/configs don't load.
    const gogTaskArgs = (() => {
        try {
            const task = gogTask;
            if (!task?.arguments) return [];
            // Simple shell-split that respects quoted tokens
            const args = []; let cur = ''; let inQ = false; let q = '';
            for (const ch of task.arguments.trim()) {
                if (inQ) { if (ch === q) inQ = false; else cur += ch; }
                else if (ch === '"' || ch === "'") { inQ = true; q = ch; }
                else if (ch === ' ' || ch === '\t') { if (cur) { args.push(cur); cur = ''; } }
                else cur += ch;
            }
            if (cur) args.push(cur);
            return args;
        } catch { return []; }
    })();

    // User-defined additional arguments, appended after auto-detected playTask args.
    // opts.launchArgs overrides the stored line for this launch only, which is how a
    // choice made at the moment of pressing Play (which Doom to run a mod on) reaches the
    // command line without being written back to the database.
    const argSource = opts.launchArgs !== undefined ? opts.launchArgs : game.launch_args;
    const userArgs = (() => {
        if (!argSource?.trim()) return [];
        const args = []; let cur = ''; let inQ = false; let q = '';
        for (const ch of argSource.trim()) {
            if (inQ) { if (ch === q) inQ = false; else cur += ch; }
            else if (ch === '"' || ch === "'") { inQ = true; q = ch; }
            else if (ch === ' ' || ch === '\t') { if (cur) { args.push(cur); cur = ''; } }
            else cur += ch;
        }
        if (cur) args.push(cur);
        return args;
    })();
    let allArgs = [...gogTaskArgs, ...userArgs];
    // Windows builds of ScummVM open a status console by default, and under Wine that is a
    // second window that can sit on top of the game and hide it: Sanitarium ran unseen behind
    // one. First, because ScummVM's options come before the game's name. Someone who wants the
    // console says so with --console in the game's own launch arguments.
    if (/^scummvm\.exe$/i.test(path.basename(resolvedExe)) && !allArgs.some(x => /^--(no-)?console$/.test(x))) {
        allArgs = ['--no-console', ...allArgs];
    }

    // Whether a translation layer is involved at all decides both the compat environment
    // and, below, whether a game's own shipped wrapper DLLs would be shadowed by the
    // runtime's builtins.
    const usingProton = host.runtime.inUse(proton);
    const compatEnv   = host.runtime.compatEnv(game, proton);

    // A game that ships its own opengl32.dll beside the executable gets that file on Windows,
    // where the application directory is searched first. Wine reverses this for DLLs it
    // implements itself, so the bundled one is shadowed by a modern OpenGL, and the games
    // that bundle one are 3dfx MiniGL wrappers from the nineties that cannot survive talking
    // to a modern driver. GOG's Quake ships 3dfx's "Voodoo Quake Driver" as opengl32.dll and
    // nGlide as glide2x/glide3x; GLQuake against Wine's builtin dies on a stack overflow
    // before a window ever appears, which reads to the player as "the game closed
    // immediately". Restoring Windows' own resolution order is the whole fix, and it hands
    // the game the driver stack GOG shipped it with (MiniGL → nGlide → D3D → DXVK).
    // A named game may declare that one of its shipped wrappers must stay shadowed. Only
    // Arcanum does so far: GOG bundles DDrawCompat, which hooks DirectDraw's internals and
    // cannot survive them under Wine, so handing the game its own copy kills it before a
    // window appears. See packages/core/game-fixes.js.
    let excepted = new Set();
    try { excepted = gameFixes.wrapperExceptions(resolvedExe, installPath); }
    catch (e) { console.log(`[launch] wrapper exceptions skipped: ${e.message}`); }

    const wrappers = (usingProton ? findShippedWrappers(resolvedExe, installPath) : [])
        .filter(w => {
            if (!excepted.has(String(w).toLowerCase())) return true;
            console.log(`[launch] leaving the ${w} shipped with this game shadowed, it does not survive the runtime`);
            return false;
        });
    if (wrappers.length) {
        // Entries are separated by ';', ',' separates load orders for one DLL, so a
        // comma-joined list silently sets only the first and mangles the rest.
        const already = (customEnv.WINEDLLOVERRIDES || '');
        const add = wrappers
            .map(w => w.replace(/\.dll$/, ''))
            .filter(n => !new RegExp(`\\b${n}\\b`, 'i').test(already))
            // "n,b", native first, builtin as fallback, not bare "n". These DLLs are
            // wrappers: Classic REbirth's ddraw forwards the calls it does not implement on
            // to the real one, and with only "native" allowed there is nothing to forward
            // to, so the game called through a null pointer and crashed at address zero.
            // Verified: bare n crashes in ~5s, n,b runs.
            .map(n => `${n}=n,b`);
        if (add.length) {
            const existing = already.trim().replace(/;$/, '');
            compatEnv.WINEDLLOVERRIDES = existing ? `${existing};${add.join(';')}` : add.join(';');
            console.log(`[launch] using the ${add.map(a => a.split('=')[0]).join(', ')} shipped with this game rather than Wine's`);
        }
    }

    // Fixes for one named game rather than a class of them. Settings are written once and
    // then respected; the environment is applied every launch. Both are no-ops for a game
    // with no entry, which is nearly all of them. See packages/core/game-fixes.js.
    try {
        const named = gameFixes.fixFor(resolvedExe);
        if (named) {
            const { applied } = gameFixes.applySettings(resolvedExe, installPath);
            for (const line of applied) console.log(`[launch] ${named.title}: set ${line}`);
            // Never over the user's own custom_env, someone who set a variable by hand
            // has already overruled us on purpose.
            for (const [k, v] of Object.entries(named.env || {})) {
                if (k === 'WINEDLLOVERRIDES') {
                    const have = `${customEnv.WINEDLLOVERRIDES || ''};${compatEnv.WINEDLLOVERRIDES || ''}`;
                    const missing = v.split(';').filter(e => !new RegExp(`\\b${e.split('=')[0]}\\b`, 'i').test(have));
                    if (missing.length) {
                        const base = (compatEnv.WINEDLLOVERRIDES || '').trim().replace(/;$/, '');
                        compatEnv.WINEDLLOVERRIDES = base ? `${base};${missing.join(';')}` : missing.join(';');
                    }
                } else if (!(k in customEnv)) {
                    compatEnv[k] = v;
                }
            }
        }
    } catch (e) { console.log(`[launch] per-game fix skipped: ${e.message}`); }

    // Base env: system → custom user vars → compat flags → Installer's required vars (highest
    // priority). Every spawn below builds its environment from this.
    const baseEnv = (extra = {}) => ({ ...process.env, ...customEnv, ...compatEnv, ...extra });

    // Launch Comet sidecar for GOG games (enables achievement unlocking via Galaxy SDK proxy)
    let cometProc = null;
    if (game.store === 'gog') {
        const cometBin = findComet();
        if (cometBin) {
            const userId = db.prepare("SELECT value FROM settings WHERE key='gog_user_id'").get()?.value;
            if (userId) {
                try { fs.chmodSync(cometBin, '755'); } catch {}
                const authPath = writeGogAuthConfig();
                const cometArgs = ['--from-heroic', '--credentials-path', authPath, '--user-id', userId];
                // Include per-game Galaxy client_id if available in goggame-*.info
                if (installPath && game.app_id) {
                    try {
                        const infoPath = path.join(installPath, `goggame-${game.app_id}.info`);
                        if (fs.existsSync(infoPath)) {
                            const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
                            if (info.clientId) cometArgs.push('--game-id', info.clientId);
                        }
                    } catch {}
                }
                /*
                 * Tracked as a helper, which is what finally makes this safe. The kill
                 * below is wired to the game's exit, and that handler lives in this
                 * process: quit Clarity while a GOG game is up and comet was orphaned
                 * for good, still proxying the Galaxy SDK to nothing.
                 */
                try { cometProc = shutdown.track(spawn(cometBin, cometArgs, { stdio: 'ignore' }),
                                                 { kind: 'helper', label: 'comet' }); } catch {}
            }
        }
    }

    // Verbose mode: pipe the child's output to onOutput line by line. The child still gets
    // `detached: true` + unref() exactly like a normal launch, so the game keeps running (and
    // survives quitting Clarity) whether or not anyone is watching the log, piping only
    // changes where its output goes, never its lifetime.
    const streamOutput = (proc, header) => {
        onOutput(header);
        let tail = '';   // carry the partial last line across chunk boundaries
        const feed = d => {
            const parts = (tail + d).split(/\r?\n/);
            tail = parts.pop() ?? '';
            for (const l of parts) if (l) onOutput(l);
        };
        proc.stdout?.on('data', feed); proc.stderr?.on('data', feed);
        proc.on('close', c => { if (tail) onOutput(tail); onOutput(`\n[process exited, code ${c}]`); });
        proc.on('error', e => onOutput(`[spawn error] ${e.message}`));
    };

    // A normal launch is detached with its output thrown away, so a game that dies on the spot
    // (bad Proton, missing prefix, broken exe) used to be completely silent, the library just
    // sat there. Send output to a per-game file instead of /dev/null: a real fd, not a pipe, so
    // nothing can fill a buffer and the game is never hit with EPIPE once the app exits. If it
    // then exits non-zero within a few seconds we read the tail back and tell the user.
    const EARLY_EXIT_MS = 15000;
    const launchLogPath = (() => {
        try {
            const dir = path.join(configDir, 'launch_logs');
            fs.mkdirSync(dir, { recursive: true });
            return path.join(dir, sanitizeLogName(game.title || String(gameId)) + '.log');
        } catch { return ''; }
    })();

    // Anything this launch had to do without. Written at the top of the launch log, and the
    // tool is handed back to the caller so the face can offer to install it.
    const launchNotes = [];
    const noteMissing = (tool) => {
        if (!tool) return;
        const line = `${tool} is not installed, and this game's recipe needs it. Starting without it: the picture may be small, windowed or black.`;
        launchNotes.push(line);
        console.log(`[launch] ${line}`);
    };

    const spawnGame = (cmd, args, o) => {
        // The performance overlay, when the caller asked for it (opts.mangohud). Applied here
        // because every branch below ends in this one spawn: Proton, gamescope, a native
        // build and a native DOSBox alike. See packages/core/mangohud.js.
        if (opts.mangohud) {
            const w = mangohud.wrapSpawn({ cmd, args, env: o.env }, o.env || process.env);
            if (w.cmd !== cmd || w.args !== args || w.env !== o.env) {
                ({ cmd, args } = w);
                o = { ...o, env: w.env };
                console.log(`[launch] MangoHud on${w.args[0] === '--mangoapp' ? ' (gamescope --mangoapp)' : ''}`);
            } else {
                console.log('[launch] MangoHud requested but not installed');
            }
        }
        let logFd = null;
        if (!onOutput && launchLogPath) {
            try {
                logFd = fs.openSync(launchLogPath, 'w');
                fs.writeSync(logFd, launchNotes.map(n => `[clarity] ${n}\n`).join('') + `$ ${commandLine(cmd, args)}\n\n`);
            } catch { logFd = null; }
        }
        const spawnOpts = onOutput
            ? { ...o, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }
            : (logFd !== null ? { ...o, stdio: ['ignore', logFd, logFd] } : o);
        const proc = spawn(cmd, args, spawnOpts);
        if (logFd !== null) { try { fs.closeSync(logFd); } catch {} }   // the child holds its own copy

        /*
         * Registered so Ctrl+Q can offer to close it, never so that quitting closes it
         * on its own: the detach above is deliberate and stays that way. Tracking is
         * also what makes the offer honest, because it signals the process group and so
         * takes down the whole umu → pressure-vessel → Proton → wine tree rather than
         * just the wrapper.
         */
        shutdown.track(proc, { kind: 'game', label: game.title || '' });

        // ⚠️ Every launch funnels through here, which is why the session signal lives here and
        // not at the call sites. There are several of those and they drift. Both edges are
        // reported, and 'exit' fires for a crash as well as a clean quit, so nothing the face
        // holds on the strength of it can be left held forever.
        try { _onGameSession(true, { gameId, title: game.title || '' }); } catch {}
        proc.once('exit', () => { try { _onGameSession(false, { gameId, title: game.title || '' }); } catch {} });
        proc.once('error', () => { try { _onGameSession(false, { gameId, title: game.title || '' }); } catch {} });
        if (onOutput) streamOutput(proc, `$ ${commandLine(cmd, args)}\n`);
        if (cometProc) proc.once('exit', () => { try { cometProc.kill('SIGTERM'); } catch {} });

        if (!onOutput) {
            watchStartup({ proc, gameId, title: game.title || '', logPath: launchLogPath });
            const startedAt = Date.now();
            proc.once('exit', (code) => {
                if (code === 0 || code === null) return;                    // clean exit, or signalled
                if (Date.now() - startedAt > EARLY_EXIT_MS) return;         // played then quit, not our business
                let log = '';
                try { log = fs.readFileSync(launchLogPath, 'utf8').slice(-4000); } catch {}
                _onLaunchIssue({
                    gameId, title: game.title || '', code,
                    reason: diagnoseLaunchFailure(log, proton),
                    log, logPath: launchLogPath, protonPath: proton,
                });
            });
            proc.once('error', (e) => _onLaunchIssue({
                gameId, title: game.title || '', code: -1,
                reason: { code: 'SPAWN_FAILED', message: `Could not start ${path.basename(cmd)}: ${e.message}` },
                log: '', logPath: launchLogPath, protonPath: proton,
            }));
        }
        proc.unref();
        if (cometProc) cometProc.unref();
        return proc;
    };

    if (!resolvedExe || !fs.existsSync(resolvedExe)) {
        if (game.store === 'epic') {
            const legendary = findLegendary();
            if (legendary) {
                // legendary starts the game itself, and hands it our environment on the way.
                const legEnv = opts.mangohud && mangohud.installed()
                    ? { ...process.env, ...mangohud.env() } : process.env;
                if (onOutput) {
                    const p = spawn(legendary, ['launch', game.app_id], { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: legEnv });
                    streamOutput(p, `$ ${legendary} launch ${game.app_id}\n`);
                    p.unref();
                } else {
                    spawn(legendary, ['launch', game.app_id], { detached: true, stdio: 'ignore', env: legEnv }).unref();
                }
                return { ok: true, method: 'legendary' };
            }
            throw new Error('Cannot launch: exe not found, no compatibility runtime available, and legendary not found.');
        }
        throw new Error(`Executable not found: ${resolvedExe || '(not set)'}`);
    }

    // .bat files must be launched via Wine's Z: drive Windows path, Proton/wine
    // can't run .bat from a raw Linux path. Z: maps to the filesystem root.
    const isBat = resolvedExe.toLowerCase().endsWith('.bat');
    const launchExe = isBat ? host.runtime.toWindowsPath(resolvedExe) : resolvedExe;

    // A DOS game can skip Proton entirely when a native DOSBox is installed: it reads the
    // very same GOG config, so the game's own tweaks are kept and only the emulator changes.
    // Checked before the Proton gate, a DOS game handled natively must not be refused for
    // want of a Proton it is never going to use.
    //   dosbox_mode: 'auto' (default, native when present) · 'native' · 'bundled'
    const dosboxMode = String(engineSetting('dosbox_mode', 'auto') || 'auto').toLowerCase();

    // Give the game its CD back before either DOSBox route is chosen: the extra -conf goes
    // ahead of GOG's own so the disc is mounted by the time GOG's autoexec starts the game,
    // and prepending it to allArgs covers the native spawn and the bundled-under-Proton
    // fallthrough alike. A no-op for every game that has no CD image, or whose config
    // already mounts one.
    const isDosGame = isGogDosGame(game, resolvedExe);
    if (isDosGame) {
        const cdArgs = gogCdAudioConfArgs(installPath, launchCwd, allArgs);
        if (cdArgs.length) allArgs = [...cdArgs, ...allArgs];
    }

    if (dosboxMode !== 'bundled' && isDosGame) {
        const nativeDosbox = findNativeDosbox();
        if (nativeDosbox) {
            spawnGame(nativeDosbox.cmd, [...nativeDosbox.args, ...nativeDosboxArgs(allArgs)], {
                cwd: launchCwd, env: baseEnv(), detached: true, stdio: 'ignore',
            });
            return { ok: true, method: `dosbox-native (${nativeDosbox.label})` };
        }
        if (dosboxMode === 'native') {
            const hint = dosboxInstallHint();
            throw new Error(
                'No native DOSBox found. Install one' + (hint.native ? ` (\`${hint.native}\`)` : '') + ', ' +
                'or set DOSBox mode back to Automatic to use the copy GOG ships.'
            );
        }
        // 'auto' with nothing installed → fall through to GOG's bundled DOSBox via Proton.
    }

    // A build native to THIS host needs no compatibility layer at all, checked BEFORE the
    // runtime gate, or a native title would be blocked on a Proton it never uses.
    if (game.platform === host.nativeOsKey) {
        let native = openbor.isPak(resolvedExe)
            ? openbor.command({ binDir, exe: resolvedExe, installPath, title: game.title, engine: game.openbor_engine })
            : { ...host.launchNative({ exe: resolvedExe, args: userArgs }), method: 'native' };
        if (isTheWay(game)) {
            // Controllers it numbers the Windows way, and fullscreen it asks for and never gets.
            // The relay goes inside gamescope, not around it: the relay starts the game in a
            // private namespace, where gamescope could not create its own X server (the socket
            // directory belongs to nobody in there). Connecting to one from inside works.
            const relay = padrelay.check(configDir);
            try { syncTheWayBinds(relay, configDir); }
            catch (e) { console.error('[launch] The Way: bindings left as they were:', e.message); }
            if (relay.ok) native = padrelay.wrap(native, relay.helper);
            else console.log(`[launch] The Way: controllers not relayed (${(relay.reasons || []).join(', ')})`);
            if (host.runtime.wrapScaled) native = host.runtime.wrapScaled(native, theWayScale());
            noteMissing(native.missingTool);
        }
        spawnGame(native.cmd, native.args, { cwd: launchCwd, env: baseEnv(native.env), detached: true, stdio: 'ignore' });
        return { ok: true, method: native.method, missingTool: native.missingTool };
    }

    // Everything below runs a Windows build. A runtime that would fail invisibly is refused
    // here rather than spawned, so the face can offer to install one instead.
    host.runtime.assertAvailable(proton);

    // The registry values GOG's installer would have written (see applyGogScriptRegistry).
    if (installPath && fs.existsSync(path.join(prefix, 'pfx'))) {
        try { await applyGogScriptRegistry(game, installPath, prefix, proton); }
        catch (e) { console.error('[launch] GOG registry values not written:', e.message); }
    }

    if (isFallout3(game) && fs.existsSync(path.join(prefix, 'pfx'))) {
        try { await applyFallout3Fix(prefix, proton); }
        catch (e) { console.error('[launch] Fallout 3 fix failed:', e.message); }
    }

    // Per-game fix (see applyFalloutNewCaliforniaFix). Runs before the spawn so the game
    // finds its config and registry on this launch rather than the next one, and is
    // self-healing: a prefix that gets rebuilt is re-seeded automatically. It must never
    // be the reason a launch fails, hence the catch.
    if (isFalloutNewCalifornia(game) && installPath) {
        try { await applyFalloutNewCaliforniaFix(installPath, prefix, proton); }
        catch (e) { console.error('[launch] New California fix failed:', e.message); }
    }

    // Per-game fix (see applyOmikronFix).
    if (isOmikron(game) && installPath) {
        try { applyOmikronFix(installPath, prefix); }
        catch (e) { console.error('[launch] Omikron fix failed:', e.message); }
    }

    // Per-game fix (see applyFalloutLondonFix). Same reason and the same place as above.
    if (isFalloutLondon(game) && installPath) {
        try { applyFalloutLondonFix(installPath, prefix); }
        catch (e) { console.error('[launch] Fallout: London fix failed:', e.message); }
    }

    // Per-game fix (see applyWitcher1EnhancedEditionFix). Same reason and the same place as
    // above; awaited, because the value has to be in the registry before the game reads it.
    if (isWitcher1EnhancedEdition(game) && installPath) {
        try { await applyWitcher1EnhancedEditionFix(installPath, prefix, proton); }
        catch (e) { console.error('[launch] The Witcher EE fix failed:', e.message); }
    }

    // OpenMW reads its content list from the prefix's My Games folder before anything else.
    if (isGogOpenMW(game) && installPath) {
        try { applyOpenMWFix(installPath, prefix); }
        catch (e) { console.error('[launch] OpenMW fix failed:', e.message); }
    }

    // Same place, same reason: both faults have to be settled before the game looks.
    if (isRoadRash(game) && installPath) {
        try { await applyRoadRashFix(installPath, prefix, proton); }
        catch (e) { console.error('[launch] Road Rash fix failed:', e.message); }
    }

    const spec = host.runtime.buildLaunch({
        game, gameId, launchExe, isBat, userArgs, allArgs, runtimePath: proton, prefix,
    });
    // A game pinned to one small resolution is handed to gamescope, which gives it that
    // display and scales the picture up to fill the screen. A no-op for everything else.
    const scaled = host.runtime.wrapScaled
        ? host.runtime.wrapScaled(spec, gameFixes.scaleFor(launchExe))
        : spec;
    noteMissing(scaled.missingTool);

    spawnGame(scaled.cmd, scaled.args, { cwd: launchCwd, env: baseEnv(scaled.env), detached: true, stdio: 'ignore' });
    return { ok: true, method: scaled.method, missingTool: scaled.missingTool };
}

function runLegendary(args) {
    const leg = findLegendary();
    if (!leg) return Promise.resolve({ ok: false, error: 'legendary not found' });
    return new Promise(resolve => {
        let out = '', err = '';
        const proc = spawn(leg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        proc.stdout.on('data', d => out += d);
        proc.stderr.on('data', d => err += d);
        proc.on('close', code => resolve({ ok: code === 0, stdout: out, stderr: err, code }));
        proc.on('error', e => resolve({ ok: false, error: e.message }));
    });
}

async function getGameInstallInfo(appName) {
    const r = await runLegendary(['list-installed', '--json']);
    if (!r.ok) return null;
    try {
        const all = JSON.parse(r.stdout);
        return all.find(g => g.app_name === appName) || null;
    } catch { return null; }
}

async function runRedist(sender, channel, appId, platform, prefixPath, protonPath) {
    const gogdl = findGogdl();
    if (!gogdl) return { ok: false, error: 'gogdl not found.' };
    try { fs.chmodSync(gogdl, '755'); } catch {}
    const sendLine = d => { try { sender.send(channel, { line: String(d) }); } catch {} };
    const sendDone = (ok, msg) => { try { sender.send(channel, { done: true, ok, msg }); } catch {} };
    const send = sendLine;
    const authPath = writeGogAuthConfig();

    send('Checking game dependencies...\n');
    let depIds = '';
    try {
        const infoOut = await new Promise((res, rej) => {
            let out = '';
            const p = spawn(gogdl, ['--auth-config-path', authPath, 'info', appId, '--platform', platform],
                { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GOGDL_CONFIG_PATH: configDir } });
            p.stdout.on('data', d => out += d);
            p.stderr.on('data', d => out += d);
            p.on('close', () => res(out));
            p.on('error', rej);
        });
        const jsonLine = infoOut.split('\n').find(l => l.trim().startsWith('{'));
        const info = JSON.parse(jsonLine);
        const deps = (info.dependencies || []).filter(Boolean);
        depIds = deps.join(',');
    } catch {}

    if (!depIds) {
        releaseGogAuthConfig(authPath);
        sendDone(true, 'No compatibility files required for this game.');
        return { ok: true, installed: 0 };
    }

    send(`Dependencies: ${depIds}\nDownloading compatibility files...\n`);

    const redistDir = path.join(configDir, 'redist');
    try { fs.mkdirSync(redistDir, { recursive: true }); } catch {}

    const dlCode = await new Promise(resolve => {
        const p = spawn(gogdl, ['--auth-config-path', authPath, 'redist', '--ids', depIds, '--path', redistDir],
            { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GOGDL_CONFIG_PATH: configDir } });
        p.stdout.on('data', send);
        p.stderr.on('data', send);
        p.on('close', resolve);
        p.on('error', () => resolve(1));
    });
    releaseGogAuthConfig(authPath);
    if (dlCode !== 0) { sendDone(false, `Download failed (exit ${dlCode})`); return { ok: false }; }

    const manifestPath = path.join(redistDir, '.gogdl-redist-manifest');
    let depots = [];
    try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        const idSet = new Set(depIds.split(',').map(s => s.trim()));
        depots = (manifest.depots || []).filter(d => idSet.has(d.dependencyId) && d.executable?.path);
    } catch (e) {
        sendDone(false, 'Could not read redist manifest: ' + e.message);
        return { ok: false };
    }

    if (!depots.length) {
        sendDone(true, 'No installers found in manifest.');
        return { ok: true, installed: 0 };
    }

    // Same resolution as launching, so redists install on a machine where Proton was never
    // configured by hand but a build is present on disk.
    const resolvedProton = resolveProton({ proton_path: protonPath });
    const prefix = expandTilde(prefixPath);

    if (!host.runtime.canRun(resolvedProton)) {
        sendDone(false, host.runtime.redistUnavailableMessage);
        return { ok: false };
    }

    let installed = 0;
    for (const depot of depots) {
        const exeRel = depot.executable.path.split('/').join(path.sep);
        const exePath = path.join(redistDir, exeRel);
        const exeArgs = (depot.executable.arguments || '').trim().split(/\s+/).filter(Boolean);
        if (!fs.existsSync(exePath)) { send(`⚠ Missing installer: ${exeRel}\n`); continue; }
        send(`Installing ${path.basename(exePath)} (${depot.dependencyId})...\n`);
        const { cmd, args, env: runEnv } = await host.runtime.buildRedistLaunch({
            exePath, exeArgs, prefix, runtimePath: resolvedProton,
        });
        await new Promise(res => {
            const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: runEnv, cwd: redistDir });
            p.stdout.on('data', send);
            p.stderr.on('data', send);
            p.on('close', () => res());
            p.on('error', e => { send(`Error: ${e.message}\n`); res(); });
        });
        installed++;
    }
    sendDone(true, `Installed ${installed} compatibility package(s).`);
    return { ok: true, installed };
}

/*
 * Build a game's prefix ahead of its first launch and install the runtimes its folder
 * carries, the step a store install has and a game added from a folder never had.
 *
 * Runs through buildRedistLaunch, so the prefix is made by the same umu-run and Proton
 * the game will launch with, not by a bare wineboot that Proton would then have to
 * upgrade. With nothing to install, `wineboot -u` stands in, so the prefix still exists
 * when this returns. Both measured with GE-Proton 11-5: a 256MB prefix in eight seconds,
 * and vc_redist.x64.exe /install /quiet into a fresh one in the same eight, with the
 * VC++ 2022 runtime registered afterwards.
 *
 * `installers` is [{ path, args, label }]. One that fails or hangs is reported and
 * skipped: Proton's own runtime DLLs still cover most games, so a failed redistributable
 * is a warning, not a reason to refuse the game.
 */
async function setUpPrefix(gameId, { installers = [], onStep = () => {} } = {}) {
    const game = db.prepare('SELECT * FROM games WHERE id = ?').get(gameId);
    if (!game) throw new Error(`Game "${gameId}" not found in Installer database.`);
    const prefix = prefixPathForGame(game);
    const proton = resolveProton(game);
    host.runtime.assertAvailable(proton);

    const run = async (exePath, exeArgs, cwd) => {
        const { cmd, args, env } = await host.runtime.buildRedistLaunch({ exePath, exeArgs, prefix, runtimePath: proton });
        return new Promise(resolve => {
            const p = spawn(cmd, args, { stdio: 'ignore', env, cwd });
            // Generous: the first run on a machine may download the runtime umu wraps.
            const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} resolve(-1); }, 10 * 60000);
            p.on('close', code => { clearTimeout(timer); resolve(code); });
            p.on('error', () => { clearTimeout(timer); resolve(-1); });
        });
    };

    fs.mkdirSync(prefixesDir, { recursive: true });
    const failed = [];
    if (!installers.length) {
        onStep({ percent: 0, message: 'Building the Proton prefix...' });
        const code = await run('wineboot', ['-u'], prefixesDir);
        if (code !== 0) throw new Error(`The Proton prefix could not be built (exit ${code}).`);
    }
    for (const [i, inst] of installers.entries()) {
        onStep({ percent: Math.round(i / installers.length * 100),
                 message: i === 0 ? `Building the Proton prefix and installing ${inst.label}...` : `Installing ${inst.label}...` });
        const code = await run(inst.path, inst.args, path.dirname(inst.path));
        // 3010 is Microsoft's "installed, restart required", a success under Wine, and 1638
        // is "a newer version is already installed", which a folder with an older runtime
        // gets once something else has put a newer one in. The same version again returns 0
        // (measured: vc_redist.x64.exe run twice into one prefix).
        if (![0, 3010, 1638].includes(code)) failed.push(inst.label);
    }
    if (!fs.existsSync(path.join(prefix, 'pfx'))) throw new Error('The Proton prefix was not created.');
    onStep({ percent: 100, message: 'Prefix ready.' });
    return { prefix, installed: installers.length - failed.length, failed };
}

async function injectGogRegistry(game, prefix, proton) {
    const installPath = expandTilde(game.install_path || '');
    if (!installPath || !game.app_id) return;
    if (!(game.store || '').toLowerCase().includes('gog')) return;

    const appId   = String(game.app_id);
    const winPath = host.runtime.toWindowsPath(installPath);
    const escaped = winPath.replace(/\\/g, '\\\\');

    const regContent =
        'Windows Registry Editor Version 5.00\r\n\r\n' +
        `[HKEY_LOCAL_MACHINE\\SOFTWARE\\GOG.com\\Games\\${appId}]\r\n` +
        `"path"="${escaped}"\r\n` +
        `"gameID"="${appId}"\r\n` +
        `"productID"="${appId}"\r\n\r\n` +
        `[HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\GOG.com\\Games\\${appId}]\r\n` +
        `"path"="${escaped}"\r\n` +
        `"gameID"="${appId}"\r\n` +
        `"productID"="${appId}"\r\n`;

    const regFile = path.join(os.tmpdir(), `gog_reg_${appId}.reg`);
    fs.writeFileSync(regFile, regContent, 'utf8');

    const reg = await host.runtime.regeditCommand({ prefix, runtimePath: proton, regFile });

    await new Promise(resolve => {
        const proc = spawn(reg.cmd, reg.args, { env: reg.env, stdio: 'ignore' });
        proc.on('close', () => { try { fs.unlinkSync(regFile); } catch {} resolve(); });
        proc.on('error', () => { try { fs.unlinkSync(regFile); } catch {} resolve(); });
    });
}

// ── Per-game fix: Fallout: London One-click Edition (GOG 1897848199) ─────────
//
// Same class of fault as New California above, and the same cause: gogdl downloads the depot
// and never performs the finishing steps GOG's Windows installer would.
//
// Without them two things go wrong, and the player sees the second one first:
//   • Loose file loading stays off, so a bundled checker puts up "Check if loose files
//     enabled. PRKF will NOT works properly." and opens the ArchiveInvalidation page on
//     Nexus. The game exits.
//   • No Plugins.txt or DLCList.txt in AppData\Local\Fallout4, so London's plugins never
//     load. Even a game that got past the checker would boot to music over a black screen.
//
// ⚠️ The [Archive] block has to reach Fallout4Custom.ini, NOT the Fallout4.ini that GOG's own
// script targets. Measured on a real install: with the block only in Fallout4.ini the checker
// still refused and still opened Nexus; the same block in Fallout4Custom.ini is what let the
// game start, and it survives the INI rewriting Fallout 4 does on every launch. Custom is the
// file the engine reads last, and the one every modding guide uses for exactly this reason.
//
// ⚠️ Copied only when absent, like New California's, because after the first run these hold
// the player's own settings and re-copying would reset the game every launch. Custom.ini is
// the exception: it is APPENDED to, and only when it carries no [Archive] of its own, so a
// player who has already set this up by hand is left alone.
const FL_APP_ID = '1897848199';

// gog-support/<appId>/<source> → <windows user dir>/<destination>, mirroring the supportData
// actions in goggame-1897848199.script.
const FL_SUPPORT_FILES = [
    ['docs/Fallout4.ini',                 'Documents/My Games/Fallout4/Fallout4.ini'],
    ['docs/Fallout4Prefs.ini',            'Documents/My Games/Fallout4/Fallout4Prefs.ini'],
    ['appdata/Plugins.txt',               'AppData/Local/Fallout4/Plugins.txt'],
    ['appdata/DLCList.txt',               'AppData/Local/Fallout4/DLCList.txt'],
    ['appdata/UserDownloadedContent.txt', 'AppData/Local/Fallout4/UserDownloadedContent.txt'],
    ['appdata/Plugins.fo4viewsettings',   'AppData/Local/Fallout4/Plugins.fo4viewsettings'],
];

function isFalloutLondon(game) {
    return (game?.store || '').toLowerCase() === 'gog' && String(game?.app_id) === FL_APP_ID;
}

// Lift [Archive] out of the INI GOG ships and put it where Fallout 4 will actually read it.
function seedLooseFileSettings(supportDir, docsDir) {
    let block = '';
    try {
        const src = fs.readFileSync(path.join(supportDir, 'docs', 'Fallout4.ini'), 'utf8');
        const m = src.match(/^\[Archive\][^\[]*/mi);
        if (!m) return false;
        block = m[0].trimEnd().replace(/\r?\n/g, '\r\n');
    } catch { return false; }

    const custom = resolvePathCaseInsensitive(path.join(docsDir, 'Fallout4Custom.ini'))
                || path.join(docsDir, 'Fallout4Custom.ini');
    let existing = '';
    try { existing = fs.readFileSync(custom, 'utf8'); } catch {}
    if (/^\[Archive\]/mi.test(existing)) return false;      // the player's own, leave it

    try {
        fs.mkdirSync(path.dirname(custom), { recursive: true });
        const gap = existing && !/\n$/.test(existing) ? '\r\n' : '';
        fs.writeFileSync(custom, existing + gap + '\r\n' + block + '\r\n', 'utf8');
        fs.chmodSync(custom, 0o644);   // the game rewrites this as it runs
        return true;
    } catch { return false; }
}

function applyFalloutLondonFix(installPath, prefix) {
    const support = path.join(installPath, 'gog-support', FL_APP_ID);
    if (!fs.existsSync(support)) return;   // not the GOG build this fix describes

    // Every real user directory in the prefix, for the same reason as New California: Proton
    // runs games as `steamuser`, a prefix built by bare wine uses the unix login name.
    const usersRoot = path.join(prefix, 'drive_c', 'users');
    let userDirs = [];
    try {
        userDirs = fs.readdirSync(usersRoot, { withFileTypes: true })
            .filter(e => e.isDirectory() && e.name !== 'Public')
            .map(e => path.join(usersRoot, e.name));
    } catch {}
    if (!userDirs.length) userDirs = [path.join(usersRoot, 'steamuser')];

    let seeded = 0;
    for (const userDir of userDirs) {
        for (const [from, to] of FL_SUPPORT_FILES) {
            const src = path.join(support, ...from.split('/'));
            const dst = path.join(userDir, ...to.split('/'));
            // Case-insensitive: the game writes FALLOUT4.INI, which on a case-sensitive
            // filesystem is a different name from the Fallout4.ini we would copy.
            if (!fs.existsSync(src) || fs.existsSync(resolvePathCaseInsensitive(dst))) continue;
            try {
                fs.mkdirSync(path.dirname(dst), { recursive: true });
                fs.copyFileSync(src, dst);
                fs.chmodSync(dst, 0o644);
                seeded++;
            } catch {}
        }
        if (seedLooseFileSettings(support, path.join(userDir, 'Documents', 'My Games', 'Fallout4'))) seeded++;
    }
    if (seeded) console.log(`[launch] Fallout: London, restored ${seeded} file(s) GOG's installer would have written`);
}

// ── Per-game fix: Omikron: The Nomad Soul (GOG 1207659190) ───────────────────
// GOG's patch.dll plays the game's three films by handing DirectShow's VMR9 renderer a
// picture buffer of its own, and that buffer is always 24-bit RGB: 3 bytes a pixel, whatever
// was asked for. Windows' renderer copes. Wine's offers YV12 first, is told yes, and then
// copies planar video into the wrong shape of buffer until it runs off the end, so the game
// dies on the Eidos logo.
//
// Wine tries its formats in turn, YV12, YUY2, UYVY, RGB24, and moves on whenever the
// allocator refuses one. So the whole repair is to make patch.dll's InitializeDevice refuse
// what it cannot hold: a jump at its entry to 29 bytes in the empty space after its code,
// which return E_FAIL unless the format asked for is D3DFMT_R8G8B8. RGB24 then arrives in a
// buffer that was RGB24 all along. No override does this: quartz=d also stops the crash, by
// losing all three films, the 107 second intro among them.
//
// ⚠️ Only the exact file GOG ships is touched, known by its checksum, and the original stays
// beside it. Any other build of patch.dll is left as it is.
const OMIKRON_APP_ID = '1207659190';
const OMIKRON_DLL_SHA256 = '94e71a3c09e1c3d79b8b84217437dc1e66b36d31c913c15bc2b50c4de8a93d7c';
const OMIKRON_PATCHES = [
    // InitializeDevice, just past its prologue: mov eax, fs:[0]  →  jmp to the check
    [0x2f83, 'e908e4000090'],
    // mov eax,[ebp+10h]; cmp [eax+0Ch],14h; jne refuse; mov eax,fs:[0]; jmp back;
    // refuse: mov eax,E_FAIL; pop ebp; ret 10h
    [0x11390, '8b451083780c14750b64a100000000e9e51bffffb8054000805dc21000'],
];

function isOmikron(game) {
    return (game?.store || '').toLowerCase() === 'gog' && String(game?.app_id) === OMIKRON_APP_ID;
}

function applyOmikronFix(installPath, prefix) {
    const dll = resolvePathCaseInsensitive(path.join(installPath, 'patch.dll'));
    if (fs.existsSync(dll)) {
        const bytes = fs.readFileSync(dll);
        if (crypto.createHash('sha256').update(bytes).digest('hex') === OMIKRON_DLL_SHA256) {
            fs.copyFileSync(dll, `${dll}.original`);
            for (const [at, hex] of OMIKRON_PATCHES) Buffer.from(hex, 'hex').copy(bytes, at);
            // Written aside and renamed, so an interrupted write cannot leave half a DLL.
            fs.writeFileSync(`${dll}.new`, bytes);
            fs.renameSync(`${dll}.new`, dll);
            console.log('[launch] Omikron: patch.dll now takes only the picture format it can hold');
        }
    }

    // The one file GOG's installer puts in the prefix. It turns InventoryFix off, which
    // patch.dll otherwise defaults to on.
    const src = path.join(installPath, 'gog-support', OMIKRON_APP_ID, 'userappdata', 'config.ini');
    if (!fs.existsSync(src)) return;
    for (const userDir of prefixUserDirs(prefix)) {
        const dst = path.join(userDir, 'AppData', 'Roaming', 'GOG', 'Nomad', 'Config.ini');
        if (fs.existsSync(resolvePathCaseInsensitive(dst))) continue;
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
        fs.chmodSync(dst, 0o644);
        console.log("[launch] Omikron: restored the settings file GOG's installer would have written");
    }
}

// ── Per-game fix: Fallout: New California (GOG 1168267909) ───────────────────
// ── GOG bonus manuals ────────────────────────────────────────────────────────
// GOG sells the extras alongside the game, manuals, cluebooks, reference cards, and
// exposes them through the same authenticated API Installer already uses for installs. They
// are the scanned originals, so a game whose folder ships nothing can still get its manual.
//
// Two categories are worth offering. "manuals" is the obvious one; "guides & reference" is
// where GOG files cluebooks and the reference cards RPGs of that era shipped in the box.
// Everything else it serves (wallpapers, soundtracks, avatars) is not reading material.
const GOG_MANUAL_TYPES = ['manuals', 'guides & reference'];

async function gogListManuals(appId) {
    const token = await getGogToken();
    if (!token) return { ok: false, error: 'Not signed in to GOG.' };
    try {
        const data = await gogFetch(`https://api.gog.com/products/${appId}?expand=downloads`, token);
        const bonus = data?.downloads?.bonus_content || [];
        const items = bonus
            .filter(b => GOG_MANUAL_TYPES.includes(String(b.type || '').toLowerCase()))
            .map(b => ({
                id: b.id,
                name: b.name || b.type,
                type: b.type,
                size: b.total_size || 0,
                downlink: (b.files || [])[0]?.downlink || '',
            }))
            .filter(b => b.downlink);
        return { ok: true, items };
    } catch (e) { return { ok: false, error: e.message }; }
}

// Download one bonus item and hand back the documents inside it. GOG serves these as ZIPs
// even when the payload is a single PDF, so the archive is unpacked and thrown away,
// what the library ends up pointing at is a plain readable file.
async function gogDownloadManual(appId, bonusId, destDir, onProgress) {
    const token = await getGogToken();
    if (!token) return { ok: false, error: 'Not signed in to GOG.' };

    let url;
    try {
        const list = await gogListManuals(appId);
        if (!list.ok) return list;
        const item = list.items.find(i => String(i.id) === String(bonusId));
        if (!item) return { ok: false, error: 'That download is no longer offered for this game.' };
        const res = await gogFetch(item.downlink, token);
        url = res?.downlink;
    } catch (e) { return { ok: false, error: e.message }; }
    if (!url) return { ok: false, error: 'GOG did not return a download link.' };

    fs.mkdirSync(destDir, { recursive: true });
    const tmp = path.join(destDir, `.download-${bonusId}.tmp`);
    try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
        const total = Number(res.headers.get('content-length') || 0);
        const chunks = []; let got = 0;
        for await (const c of res.body) {
            chunks.push(c); got += c.length;
            if (onProgress) { try { onProgress(got, total); } catch {} }
        }
        fs.writeFileSync(tmp, Buffer.concat(chunks));
    } catch (e) {
        try { fs.unlinkSync(tmp); } catch {}
        return { ok: false, error: e.message };
    }

    // Zip or not is decided by the file's own magic bytes, never by whether the unpacker
    // threw: a failing unpacker on a real archive would otherwise be "handled" by saving
    // the archive under a .pdf name, which looks like success and opens as garbage.
    let isZip = false;
    try {
        const fd = fs.openSync(tmp, 'r');
        const head = Buffer.alloc(2);
        fs.readSync(fd, head, 0, 2, 0);
        fs.closeSync(fd);
        isZip = head[0] === 0x50 && head[1] === 0x4B;   // "PK"
    } catch {}

    const out = [];
    if (isZip) {
        try {
            const AdmZip = require('adm-zip');
            const zip = new AdmZip(tmp);
            for (const entry of zip.getEntries()) {
                if (entry.isDirectory) continue;
                const base = path.basename(entry.entryName);
                if (!/\.(pdf|html?|txt)$/i.test(base)) continue;
                const dst = path.join(destDir, base);
                fs.writeFileSync(dst, entry.getData());
                out.push({ path: dst, label: path.basename(base, path.extname(base)) });
            }
        } catch (e) {
            try { fs.unlinkSync(tmp); } catch {}
            return { ok: false, error: `Could not unpack GOG's archive: ${e.message}` };
        }
    } else {
        // GOG occasionally serves the document directly rather than zipped.
        try {
            const dst = path.join(destDir, `manual-${bonusId}.pdf`);
            fs.renameSync(tmp, dst);
            return { ok: true, files: [{ path: dst, label: 'Manual' }] };
        } catch (e) { return { ok: false, error: e.message }; }
    }
    try { fs.unlinkSync(tmp); } catch {}

    if (!out.length) return { ok: false, error: 'That download contained no readable document.' };
    return { ok: true, files: out };
}

// ── Native DOSBox for GOG's DOS games ────────────────────────────────────────
// GOG ships a Windows DOSBox 0.74 from 2010 and runs it through Proton: an emulator inside
// a translation layer, when the host can run the emulator directly. A native build is
// faster, gets working sound and fullscreen without Proton's help, and is still maintained.
//
// The reason this is even possible is that GOG's per-game .conf files are ordinary DOSBox
// configuration, the same format a native build reads, and their paths are relative:
//
//     [autoexec]
//     mount C ".."
//     c:
//     intro
//     bladem
//
// So every tweak GOG made for the game (cycles, machine type, sound cards, the autoexec
// that actually starts it) is preserved exactly. We change what runs the config, not the
// config. Nothing is rewritten on disk.
//
// WHICH native DOSBox, and how a person installs one, is the host's business, see the
// platform backend. Everything above is about GOG's own files and is true everywhere.

// Installer's own settings table, read the same way the GOG credentials are.
function engineSetting(key, fallback = null) {
    try { return db.prepare("SELECT value FROM settings WHERE key=?").get(key)?.value ?? fallback; }
    catch { return fallback; }
}

// { cmd, args, label } or null, args is non-empty only for a sandboxed form (Flatpak).
const findNativeDosbox  = () => host.dosbox.find();
const dosboxInstallHint = () => host.dosbox.installHint();

// A GOG DOS game is one whose launch target is the bundled DOSBox.
function isGogDosGame(game, resolvedExe) {
    if ((game?.store || '').toLowerCase() !== 'gog') return false;
    const rel = String(game.launch_target || game.executable || '').replace(/\\/g, '/').toLowerCase();
    if (/(^|\/)dosbox\/dosbox\.exe$/.test(rel)) return true;
    return /(^|\/)dosbox\.exe$/i.test(String(resolvedExe || '').replace(/\\/g, '/'));
}

// GOG's Windows DOSBox invocation, translated for whatever native build this host has.
const nativeDosboxArgs = (gogArgs) => host.dosbox.translateArgs(gogArgs);

// ── CD audio for GOG's DOS games ─────────────────────────────────────────────
// A lot of GOG's classic releases ship the original disc as a CD image beside the game,
// a cue sheet plus its binary, where the binary is renamed .gog so nobody burns it. When
// the disc carried redbook audio, that image is the only copy of the soundtrack in the
// release, and the game plays its music from the CD or not at all.
//
// GOG usually mounts it themselves. Albion's config does it once, at the top:
//
//     imgmount d "..\game.ins" -t iso -fs iso
//
// Quake's does it per campaign, inside the launcher menu in dosbox_quake_single.conf
// (:quake → game.cue, :mp1 → gamea.cue, :mp2 → gamed.cue). Both are detected and both
// are left completely alone. This exists for the releases where they did not bother, and
// as of today it fires for nothing in the tested library. That is the intended resting
// state, not a bug. Verify against the real .conf before concluding a game needs it:
// they are ISO-8859 with CRLF, so plain grep calls them binary and prints nothing (use
// grep -a), and GOG passes a second -conf that plain dosbox_<game>.conf gives no hint of.
//
// Nothing of GOG's is edited. DOSBox accepts repeated -conf and concatenates the
// [autoexec] blocks in the order given, so a generated overlay config passed *before*
// GOG's own runs its imgmount first and GOG's autoexec still starts the game. Every
// setting in GOG's config wins, because a later -conf overrides an earlier one.
//
// Paths inside are relative and backslashed, the same convention GOG's own configs use,
// DOSBox rewrites those separators for the host, so one file serves both the native
// binary and the bundled Windows DOSBox under Proton.
const CD_AUDIO_CONF = 'dosbox_clarity_cdaudio.conf';

// Cue sheets are plain text. All we need is whether any track is audio: a data-only image
// (Albion's is a lone MODE2/2352 track) has no soundtrack to recover and is left alone.
function cueAudioTrackCount(text) {
    return (String(text).match(/^\s*TRACK\s+\d+\s+AUDIO\s*$/gim) || []).length;
}

// Depth-1 scan of the install root for cue sheets carrying audio, newest convention first.
// .ins is GOG's older name for the same thing; .cue is what current releases use. Both are
// verified against the binary they name, so a stray sheet without its image is skipped.
// Alphabetical order happens to be disc order for the releases that ship several
// (game.cue, gamea.cue, gamed.cue → Quake, Mission Pack 1, Mission Pack 2).
function findGogCdAudioImages(installPath) {
    let entries = [];
    try { entries = fs.readdirSync(installPath, { withFileTypes: true }); } catch { return []; }

    const out = [];
    for (const e of entries) {
        if (!e.isFile() || !/\.(cue|ins)$/i.test(e.name)) continue;
        const full = path.join(installPath, e.name);
        let text = '';
        try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }

        const tracks = cueAudioTrackCount(text);
        if (!tracks) continue;

        // The sheet is useless without the binary it points at, and GOG's casing is not
        // dependable (FILE "GAME.GOG" against game.gog on disk).
        const named = (text.match(/^\s*FILE\s+"([^"]+)"/im) || [, ''])[1];
        if (named && !fs.existsSync(resolvePathCaseInsensitive(path.join(installPath, named)))) continue;

        out.push({ name: e.name, path: full, audioTracks: tracks });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
}

// The .conf files GOG's launch command names, resolved against the working directory the
// game actually starts from, the paths in those arguments are relative to it.
function gogConfPaths(gogArgs, launchCwd) {
    const out = [];
    for (let i = 0; i < gogArgs.length; i++) {
        if (gogArgs[i] !== '-conf' || gogArgs[i + 1] === undefined) continue;
        const rel = gogArgs[++i].replace(/\\/g, '/');
        const p = resolvePathCaseInsensitive(path.resolve(launchCwd, rel));
        if (fs.existsSync(p)) out.push(p);
    }
    return out;
}

// Drive letters the game's own configs already claim, so the CD lands somewhere free.
// Both commands take the letter as their first argument: `mount c ".."`, `imgmount d …`.
function driveLettersInUse(confTexts) {
    const used = new Set();
    for (const t of confTexts) {
        for (const m of String(t).matchAll(/^\s*(?:img)?mount\s+([a-z])\b/gim)) used.add(m[1].toLowerCase());
    }
    return used;
}

// Build the overlay and return the -conf arguments to prepend, or [] when there is
// nothing to do. Never throws: a game that would have launched without music must not
// fail to launch because of this.
function gogCdAudioConfArgs(installPath, launchCwd, gogArgs) {
    try {
        if (!installPath || !launchCwd) return [];

        const images = findGogCdAudioImages(installPath);
        if (!images.length) return [];

        const confs = gogConfPaths(gogArgs, launchCwd);
        const texts = confs.map(p => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } });

        // GOG already mounts a disc for this game (Albion, and every release where they
        // bothered), leave it entirely alone. Mounting a second copy would only shift
        // the drive letters the game was configured against.
        if (texts.some(t => /^\s*imgmount\s/im.test(t))) return [];

        // D upwards. X and Y are skipped: dosbox-staging auto-mounts its own drives there,
        // and Z is DOSBox's internal drive on every build.
        const used = driveLettersInUse(texts);
        const letter = 'defghijklmnopqrstuvw'.split('').find(l => !used.has(l));
        if (!letter) return [];

        // Relative to the working directory, exactly like GOG writes its own paths, so the
        // same file works under a native DOSBox and under the Windows one via Proton.
        const rel = p => path.relative(launchCwd, p).replace(/\//g, '\\');
        const discs = images.map(i => `"${rel(i.path)}"`).join(' ');
        const body =
            `# Generated by Clarity, regenerated on every launch, edits will be lost.\n` +
            `# Mounts the CD image(s) GOG ships with this game so its soundtrack plays.\n` +
            (images.length > 1 ? `# Several discs on one letter: press Ctrl+F4 in DOSBox to swap.\n` : '') +
            `\n[autoexec]\n` +
            `imgmount ${letter} ${discs} -t iso -fs iso\n`;

        const confPath = path.join(installPath, CD_AUDIO_CONF);
        let existing = null;
        try { existing = fs.readFileSync(confPath, 'utf8'); } catch {}
        if (existing !== body) fs.writeFileSync(confPath, body, 'utf8');

        console.log(
            `[launch] CD audio: mounting ${images.map(i => `${i.name} (${i.audioTracks} audio tracks)`).join(', ')} ` +
            `on ${letter.toUpperCase()}:`
        );
        return ['-conf', rel(confPath)];
    } catch (e) {
        console.error('[launch] CD audio setup failed:', e.message);
        return [];
    }
}

// ── gog-support/<appId>/app → the install root ───────────────────────────────
// The generic half of the .script problem. GOG stages a game's shipped config files under
// gog-support/<appId>/app/ and its installer copies them into the game folder; gogdl
// downloads the depot and stops there, so those files are simply absent afterwards.
//
// DOS games are where this bites hardest, because their whole launch depends on it:
// Realms of Arkania is started as `dosbox.exe -conf "..\dosbox_realms1.conf" …` and that
// conf only ever existed under gog-support, so DOSBox opened with no configuration and
// exited on the spot. Blade of Destiny, Star Trail and Albion all fail this way.
//
// Only plain files, only one level, and only where nothing of that name is already in
// place, after the first run these hold the player's own settings (screen mode, sound,
// cycles), and re-copying them on every launch would quietly undo their choices. Unlike
// running .script itself, which can execute bundled .exe files, copying a config is safe
// to do for every GOG game rather than one title at a time.
function applyGogSupportFiles(installPath, appId) {
    if (!installPath || !appId) return 0;
    const appDir = path.join(installPath, 'gog-support', String(appId), 'app');
    let entries = [];
    try { entries = fs.readdirSync(appDir, { withFileTypes: true }); } catch { return 0; }

    let copied = 0;
    for (const e of entries) {
        if (!e.isFile()) continue;
        const src = path.join(appDir, e.name);
        const dst = path.join(installPath, e.name);
        if (fs.existsSync(resolvePathCaseInsensitive(dst))) continue;
        try {
            fs.copyFileSync(src, dst);
            fs.chmodSync(dst, 0o644);   // the game and GOGDOSConfig rewrite these
            copied++;
        } catch {}
    }
    if (copied) console.log(`[launch] restored ${copied} GOG support file(s) into ${installPath}`);
    return copied;
}

// ── The config half of goggame-<id>.script ───────────────────────────────────
// Some config files GOG ships are incomplete on purpose: the installer adds what only it can
// know, chiefly where the game went. Sanitarium's sanitarium.ini has no `path`, so ScummVM
// opened, had nowhere to look for the game, and quit without a word in the log.
//
// Applied like the registry values: a key that is there is the player's and is never changed,
// and a file that is not there is not created, since a config holding one lone key could stand
// in the way of the one the game writes for itself. A folder the script asks for is made only
// when a value written here names it (Sanitarium's saves/).
// ⚠️ Not every folder it asks for: GOG's DOS games list a cloud_saves/, and their DOSBox confs
// can mount it over the game, so making it would move where a working game keeps its saves.
// Runs after applyGogSupportFiles, which is what puts these files in place.
function applyGogScriptIni(installPath, appId) {
    let script;
    try { script = JSON.parse(fs.readFileSync(resolvePathCaseInsensitive(path.join(installPath, `goggame-${appId}.script`)), 'utf8')); }
    catch { return 0; }
    // Only paths under {app}; the rest name folders inside the prefix.
    const inApp = p => {
        const m = String(p || '').replace(/\\/g, '/').match(/^\{app\}\/(.+)$/i);
        if (!m || m[1].split('/').includes('..')) return '';
        return resolvePathCaseInsensitive(path.join(installPath, m[1]));
    };
    const winPath = host.runtime.toWindowsPath(installPath).replace(/\\+$/, '');
    const folderKey = p => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const folders = (script.actions || []).map(a => a.install)
        .filter(i => i?.action === 'supportData' && i.arguments?.type === 'folder')
        .map(i => folderKey(i.arguments.target));
    let written = 0;
    for (const a of script.actions || []) {
        const langs = a.languages || ['*'];
        if (!langs.includes('*') && !langs.some(l => /^en/i.test(l))) continue;
        const args = a.install?.arguments || {};
        if (a.install?.action !== 'setIni' || !args.section || !args.keyName) continue;
        const file = inApp(args.filename);
        if (!file || !fs.existsSync(file)) continue;
        // latin1 maps every byte to itself, so whatever the file is encoded in survives.
        const text = fs.readFileSync(file, 'latin1');
        const eol = text.includes('\r\n') ? '\r\n' : '\n';
        const lines = text.split(/\r?\n/);
        const isHead = l => /^\s*\[.+\]\s*$/.test(l);
        const head = lines.findIndex(l => isHead(l) && l.trim().slice(1, -1).toLowerCase() === args.section.toLowerCase());
        const next = head < 0 ? -1 : lines.findIndex((l, i) => i > head && isHead(l));
        const body = head < 0 ? [] : lines.slice(head + 1, next < 0 ? undefined : next);
        if (body.some(l => l.split('=')[0].trim().toLowerCase() === args.keyName.toLowerCase() && l.includes('='))) continue;
        const value = String(args.keyValue ?? '').replace(/\{app\}/gi, winPath);
        const line = Buffer.from(`${args.keyName}=${value}`, 'utf8').toString('latin1');
        if (head < 0) lines.push(`[${args.section}]`, line, '');
        else lines.splice(head + 1, 0, line);
        fs.writeFileSync(file, lines.join(eol), 'latin1');
        const dir = folders.includes(folderKey(args.keyValue)) && inApp(args.keyValue);
        if (dir) fs.mkdirSync(dir, { recursive: true });
        written++;
    }
    if (written) console.log(`[launch] wrote ${written} config value(s) from GOG's install script`);
    return written;
}

// GOG ships post-install steps in goggame-<id>.script, registry values, plus config
// files copied out of the game's own gog-support/ folder, that only Galaxy's installer
// performs. gogdl downloads the depot and nothing else, so a title that depends on those
// steps installs perfectly and then misbehaves. We deliberately don't run .script
// generically (its actions include executing bundled .exe files), so affected titles are
// fixed here one at a time. So far that is exactly one.
//
// New California is a standalone total conversion that bundles Fallout: New Vegas.
// Without the .script steps three things go wrong, in sequence:
//   • No FalloutPrefs.ini in My Games\FalloutNV → FalloutNV.exe hands off to
//     FalloutNVLauncher.exe instead of starting the game.
//   • No "Installed Path" under HKLM\Software\Bethesda Softworks\FalloutNV → that
//     launcher decides New Vegas isn't installed and offers to install it from a
//     DVD-ROM drive that doesn't exist. This is the dead end the player actually hits.
//   • No plugins.txt in AppData\Local\FalloutNV → New California's plugins never load,
//     so even a game that did start would be plain New Vegas.
const FNC_APP_ID = '1168267909';

// Every real user directory in a prefix: Proton runs games as `steamuser`, while a prefix
// built by bare wine uses the unix login name. A prefix not built yet gets steamuser,
// which is what Proton is about to create.
function prefixUserDirs(prefix) {
    const usersRoot = path.join(prefix, 'drive_c', 'users');
    let dirs = [];
    try {
        dirs = fs.readdirSync(usersRoot, { withFileTypes: true })
            .filter(e => e.isDirectory() && e.name !== 'Public')
            .map(e => path.join(usersRoot, e.name));
    } catch {}
    return dirs.length ? dirs : [path.join(usersRoot, 'steamuser')];
}

// gog-support/<appId>/<source> → <windows user dir>/<destination>, mirroring the
// supportData actions in goggame-1168267909.script.
const FNC_SUPPORT_FILES = [
    ['docs/Fallout.ini',      'Documents/My Games/FalloutNV/Fallout.ini'],
    ['docs/FalloutPrefs.ini', 'Documents/My Games/FalloutNV/FalloutPrefs.ini'],
    ['appdata/plugins.txt',   'AppData/Local/FalloutNV/plugins.txt'],
];

function isFalloutNewCalifornia(game) {
    return (game?.store || '').toLowerCase() === 'gog' && String(game?.app_id) === FNC_APP_ID;
}

async function applyFalloutNewCaliforniaFix(installPath, prefix, proton) {
    const support = path.join(installPath, 'gog-support', FNC_APP_ID);
    if (!fs.existsSync(support)) return;   // not the GOG build these fixes describe

    // Seed config into every real user directory in the prefix. Only files that are
    // genuinely absent get written, after the first run these hold the player's own
    // settings, and re-copying them every launch would reset the game each time.
    for (const userDir of prefixUserDirs(prefix)) {
        for (const [from, to] of FNC_SUPPORT_FILES) {
            const src = path.join(support, ...from.split('/'));
            const dst = path.join(userDir, ...to.split('/'));
            // Case-insensitive check: the game writes FALLOUT.INI, which on a
            // case-sensitive filesystem is a different name from the Fallout.ini we would
            // copy, leaving wine two files to pick between.
            if (!fs.existsSync(src) || fs.existsSync(resolvePathCaseInsensitive(dst))) continue;
            try {
                fs.mkdirSync(path.dirname(dst), { recursive: true });
                fs.copyFileSync(src, dst);
                fs.chmodSync(dst, 0o644);   // the game rewrites these as it runs
            } catch {}
        }
    }

    // Reading system.reg directly keeps the common case free: once the value is in the
    // prefix we never spawn wine for this again. A missing system.reg means the prefix was
    // never built, runRedist returns early for a game GOG lists no dependencies for, so
    // this is reachable on a first launch, and we go ahead and let wine create it rather
    // than skip, or the player meets the launcher's dead end exactly once before it heals.
    const systemReg = path.join(prefix, 'system.reg');
    const prefixBuilt = fs.existsSync(systemReg);
    if (prefixBuilt) {
        try {
            if (fs.readFileSync(systemReg, 'utf8').includes('Bethesda Softworks\\\\FalloutNV')) return;
        } catch { return; }
    }

    // Trailing backslash matches the {app}\ GOG writes. FalloutNV.exe and its launcher are
    // both 32-bit, so on a win64 prefix they read HKLM\Software through the WoW64 view,
    // the Wow6432Node copy is the one they actually see.
    const winPath = host.runtime.toWindowsPath(installPath) + '\\';
    const escaped = winPath.replace(/\\/g, '\\\\');

    const regContent =
        'Windows Registry Editor Version 5.00\r\n\r\n' +
        '[HKEY_LOCAL_MACHINE\\SOFTWARE\\Bethesda Softworks\\FalloutNV]\r\n' +
        `"Installed Path"="${escaped}"\r\n\r\n` +
        '[HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\Bethesda Softworks\\FalloutNV]\r\n' +
        `"Installed Path"="${escaped}"\r\n`;

    const regFile = path.join(os.tmpdir(), `fnc_reg_${FNC_APP_ID}.reg`);
    try { fs.writeFileSync(regFile, regContent, 'utf8'); } catch { return; }

    // The runtime's own wine, same as injectGogRegistry. It runs outside umu's container,
    // which is what lets regedit read a file from the host's /tmp at all.
    const reg = await host.runtime.regeditCommand({ prefix, runtimePath: proton, regFile });

    await new Promise(resolve => {
        const finish = () => { try { fs.unlinkSync(regFile); } catch {} resolve(); };
        const proc = spawn(reg.cmd, reg.args, { env: reg.env, stdio: 'ignore' });
        // A wedged wine must never hold the game hostage, give up and launch anyway. Merging
        // into a built prefix takes seconds; building one from scratch is a wineboot, so don't
        // pull the plug on that half way through.
        const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} finish(); },
                                 prefixBuilt ? 30000 : 180000);
        proc.on('close', () => { clearTimeout(timer); finish(); });
        proc.on('error', () => { clearTimeout(timer); finish(); });
    });
}

// ── The registry half of goggame-<id>.script, for every GOG game ─────────────
// The script is not run (its actions can execute bundled programs), but its setRegistry actions
// are plain values and safe to apply. Without them a launcher that looks itself up in the
// registry refuses to start: Fallout 3's said "Fallout 3 does not appear to be installed" on a
// complete install, because "Installed Path" under Bethesda Softworks\Fallout3 was never written.
//
// Applied only when a value is missing, so a launch normally costs one read of the prefix's
// registry files. A HKLM\Software key is written to WOW6432Node too: GOG's installer is 32-bit,
// so on Windows that is where it lands, and where a 32-bit launcher reads it.
//
// ⚠️ GOG's scripts are not written one way. Measured across 23 installed games: roots come as
// HKEY_LOCAL_MACHINE or as HKLM (Diablo, Wolfenstein 3D, Daggerfall), types as string or String
// (seven games), and binary values as base64 of a hex string. Reading only the long, lowercase
// form skipped eleven of them whole, Diablo among them, whose game finds its own data through
// Archives\DiabloCD and otherwise asks for the CD in an empty dialog.
const REG_ROOTS = { HKLM: 'HKEY_LOCAL_MACHINE', HKEY_LOCAL_MACHINE: 'HKEY_LOCAL_MACHINE',
                    HKCU: 'HKEY_CURRENT_USER', HKEY_CURRENT_USER: 'HKEY_CURRENT_USER' };
function gogScriptRegistry(installPath, appId) {
    let script;
    // A game with no script still gets Galaxy's own values, below.
    try { script = JSON.parse(fs.readFileSync(resolvePathCaseInsensitive(path.join(installPath, `goggame-${appId}.script`)), 'utf8')); }
    catch { script = {}; }
    const winPath = host.runtime.toWindowsPath(installPath);
    const out = [];
    for (const a of script?.actions || []) {
        const i = a?.install;
        if (i?.action !== 'setRegistry' || !i.arguments) continue;
        const langs = a.languages || ['*'];
        if (!langs.includes('*') && !langs.some(l => /^en/i.test(l))) continue;
        const args = i.arguments;
        const root = REG_ROOTS[String(args.root || '').toUpperCase()];
        const subkey = args.subkey;
        if (!root || !subkey) continue;
        const valueName = args.valueName || '';
        // No name and no data: the action only makes sure the key exists.
        const keyOnly = !valueName && (args.valueData === undefined || args.valueData === '');
        const valueType = keyOnly ? 'key' : String(args.valueType || 'string').toLowerCase();
        let data = String(args.valueData ?? '');
        if (valueType === 'string') data = data.replace(/\{app\}/gi, winPath);
        else if (valueType === 'binary') {
            data = Buffer.from(data, 'base64').toString('latin1');
            if (!/^(?:[0-9a-f]{2})*$/i.test(data)) continue;
        } else if (valueType !== 'dword' && valueType !== 'key') continue;
        const keys = [subkey];
        if (root === 'HKEY_LOCAL_MACHINE' && /^software\\/i.test(subkey) && !/wow6432node/i.test(subkey)) {
            keys.push(subkey.replace(/^software\\/i, 'Software\\WOW6432Node\\'));
        }
        for (const k of keys) out.push({ root, subkey: k, valueName, data, valueType });
    }
    // What Galaxy itself records for every game, under GOG.com\Games\<id>, and which no script
    // lists because Galaxy writes it on its own. GOG's launchers read it: Diablo's builds every
    // button's command from "path" and, without it, tried to start "ERROR\DX\Diablo.exe", so its
    // menu opened nothing. "path" carries no trailing backslash, the launcher appends "\DX\...".
    for (const v of gogGalaxyValues(installPath, appId)) {
        for (const k of [`Software\\GOG.com\\Games\\${appId}`, `Software\\WOW6432Node\\GOG.com\\Games\\${appId}`]) {
            out.push({ root: 'HKEY_LOCAL_MACHINE', subkey: k, valueName: v[0], data: v[1], valueType: 'string' });
        }
    }
    return out;
}

function gogGalaxyValues(installPath, appId) {
    let info = {};
    try { info = JSON.parse(fs.readFileSync(resolvePathCaseInsensitive(path.join(installPath, `goggame-${appId}.info`)), 'utf8')); }
    catch {}
    const win = host.runtime.toWindowsPath(installPath).replace(/\\+$/, '');
    const vals = [['path', win], ['gameID', String(appId)], ['productID', String(appId)]];
    if (info.name) vals.push(['gameName', String(info.name)]);
    const primary = (info.playTasks || []).find(t => t.isPrimary && t.path) || (info.playTasks || []).find(t => t.category === 'game' && t.path);
    if (primary) {
        const exe = `${win}\\${String(primary.path).replace(/\//g, '\\')}`;
        vals.push(['exe', exe], ['exeFile', exe.split('\\').pop()]);
        vals.push(['workingDir', primary.workingDir ? `${win}\\${String(primary.workingDir).replace(/\//g, '\\')}` : win]);
    }
    return vals;
}

function regHas(prefix, v) {
    const file = path.join(prefix, 'pfx', v.root === 'HKEY_LOCAL_MACHINE' ? 'system.reg' : 'user.reg');
    let text = '';
    try { text = fs.readFileSync(file, 'utf8').toLowerCase(); } catch { return false; }
    const key = v.subkey.replace(/\\/g, '\\\\').toLowerCase();
    // Wine writes a key with no values of its own only through its subkeys, so for an action
    // that just makes sure a key exists, a subkey under it is proof enough.
    if (v.valueType === 'key') return text.includes(`\n[${key}]`) || text.includes(`\n[${key}\\\\`);
    const head = `[${key}]`;
    const at = text.indexOf(head);
    if (at < 0) return false;
    const end = text.indexOf('\n[', at + head.length);
    const block = text.slice(at, end < 0 ? undefined : end);
    return block.includes(v.valueName ? `"${v.valueName.toLowerCase()}"=` : '@=');
}

async function applyGogScriptRegistry(game, installPath, prefix, proton) {
    if (!(game.store || '').toLowerCase().includes('gog') || !game.app_id) return 0;
    const missing = gogScriptRegistry(installPath, String(game.app_id)).filter(v => !regHas(prefix, v));
    if (!missing.length) return 0;
    const esc = s => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    let reg = 'Windows Registry Editor Version 5.00\r\n';
    for (const v of missing) {
        reg += `\r\n[${v.root}\\${v.subkey}]\r\n`;
        if (v.valueType === 'key') continue;
        const name = v.valueName ? `"${esc(v.valueName)}"` : '@';
        const val = v.valueType === 'dword' ? `dword:${(Number(v.data) >>> 0).toString(16).padStart(8, '0')}`
                  : v.valueType === 'binary' ? `hex:${(v.data.match(/../g) || []).join(',')}`
                  : `"${esc(v.data)}"`;
        reg += `${name}=${val}\r\n`;
    }
    const regFile = path.join(os.tmpdir(), `gog_script_reg_${game.app_id}.reg`);
    fs.writeFileSync(regFile, reg, 'utf8');
    const cmd = await host.runtime.regeditCommand({ prefix, runtimePath: proton, regFile });
    await new Promise(resolve => {
        const finish = () => { try { fs.unlinkSync(regFile); } catch {} resolve(); };
        const proc = spawn(cmd.cmd, cmd.args, { env: cmd.env, stdio: 'ignore' });
        const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} finish(); }, 30000);
        proc.on('close', () => { clearTimeout(timer); finish(); });
        proc.on('error', () => { clearTimeout(timer); finish(); });
    });
    console.log(`[launch] wrote ${missing.length} registry value(s) from GOG's install script`);
    return missing.length;
}

// ── OpenMW (GOG) ─────────────────────────────────────────────────────────────
// GOG sells OpenMW as its own product beside Morrowind, the engine plus a complete copy of
// the game in BaseGame/. Pressed Play, it opened nothing at all, and its log said why:
// "No content file given (esm/esp, nor omwgame/omwaddon). Aborting...".
//
// The content list lives in openmw.cfg, and the one that matters is the player's own in
// Documents\My Games\OpenMW. GOG ships it, Morrowind, Tribunal and Bloodmoon already
// listed and the data path pointing at BaseGame, in gog-support/<id>/config, and the
// first action of goggame-1632787758.script copies that folder into place. Galaxy runs the
// script. gogdl downloads the files and nothing else, so OpenMW started with an empty
// user folder of its own making, found no game to load, and quit.
//
// The folder is put in place at launch, file by file and only where a file is missing:
// once OpenMW has run, settings.cfg and the rest are the player's, and GOG's copy would
// reset them. GOG's Tamriel Rebuilt is built on OpenMW too and is not affected: its
// openmw.cfg points at a Config folder inside the game's own directory, which ships full.
const OPENMW_APP_ID = '1632787758';

function isGogOpenMW(game) {
    return (game?.store || '').toLowerCase() === 'gog' && String(game?.app_id) === OPENMW_APP_ID;
}

/*
 * GOG's settings.cfg is a high-end preset: shadows on everything (indoors too), distant terrain,
 * groundcover, 64 lights, every shader forced on. On an Intel HD 4600 OpenMW stuttered on the
 * first cell and its watchdog then reported it frozen. On a GPU that cannot run Proton's Vulkan
 * paths (the same test as the OpenGL default) those are turned down as the file is copied in.
 * Only a file Clarity has just put there: one OpenMW or the player has written is never edited.
 */
const OPENMW_LIGHT = {
    Shadows: { 'enable shadows': 'false', 'enable indoor shadows': 'false' },
    Terrain: { 'distant terrain': 'false', 'object paging': 'false' },
    Groundcover: { enabled: 'false' },
    Shaders: { 'force shaders': 'false', 'max lights': '8' },
};

// Set keys in an OpenMW settings.cfg, keeping every other line as it was.
function setOpenMWSettings(file, wanted = OPENMW_LIGHT) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    const left = JSON.parse(JSON.stringify(wanted));
    let section = '';
    const flush = (at) => {
        const rest = left[section];
        if (!rest) return 0;
        const add = Object.entries(rest).map(([k, v]) => `${k} = ${v}`);
        delete left[section];
        lines.splice(at, 0, ...add);
        return add.length;
    };
    for (let i = 0; i < lines.length; i++) {
        const sec = lines[i].match(/^\s*\[([^\]]+)\]\s*$/);
        if (sec) {
            // Keys this section still lacks go at its end, before any blank lines.
            let at = i; while (at > 0 && !lines[at - 1].trim()) at--;
            i += flush(at);
            section = sec[1];
            continue;
        }
        const kv = lines[i].match(/^\s*([^=#]+?)\s*=/);
        if (kv && left[section] && kv[1] in left[section]) {
            lines[i] = `${kv[1]} = ${left[section][kv[1]]}`;
            delete left[section][kv[1]];
        }
    }
    let end = lines.length; while (end > 0 && !lines[end - 1].trim()) end--;
    flush(end);
    const tail = Object.entries(left).map(([s, kv]) => `\n\n[${s}]\n` + Object.entries(kv).map(([k, v]) => `${k} = ${v}`).join('\n')).join('');
    fs.writeFileSync(file, lines.join('\n').replace(/\n*$/, '') + tail + '\n');
}

function applyOpenMWFix(installPath, prefix) {
    const support = path.join(installPath, 'gog-support', OPENMW_APP_ID, 'config');
    let files = [];
    try { files = fs.readdirSync(support, { withFileTypes: true }).filter(e => e.isFile()).map(e => e.name); }
    catch { return 0; }   // not the GOG build this describes
    let copied = 0;
    for (const userDir of prefixUserDirs(prefix)) {
        const dest = path.join(userDir, 'Documents', 'My Games', 'OpenMW');
        for (const name of files) {
            const dst = path.join(dest, name);
            if (fs.existsSync(dst)) continue;
            try {
                fs.mkdirSync(dest, { recursive: true });
                fs.copyFileSync(path.join(support, name), dst);
                fs.chmodSync(dst, 0o644);   // OpenMW rewrites settings.cfg and the storage files
                copied++;
                if (name === 'settings.cfg' && host.runtime.gpuLimited?.()) {
                    setOpenMWSettings(dst);
                    console.log('[launch] OpenMW: older GPU, GOG\'s graphics preset turned down');
                }
            } catch {}
        }
    }
    if (copied) console.log(`[launch] OpenMW: put ${copied} of GOG's configuration file(s) where OpenMW reads them`);
    return copied;
}

// ── The Way (GOG, native Linux) ──────────────────────────────────────────────
// A Java game (libGDX on LWJGL 2.9.2) that asks for fullscreen and opens as an ordinary
// window anyway. Measured on Hyprland: LWJGL reports the switch a success, 3440x1440 and
// fullscreen=true, while the window stays where it was at its starting size. LWJGL 2 asks the
// window manager for fullscreen with the standard X11 request, and on this compositor that
// request is not honoured for it; its legacy path (LWJGL_DISABLE_NETWM) changed nothing either.
//
// gamescope sidesteps the window manager entirely: the game gets a display of its own at the
// size it asked for, and gamescope fills the screen with it. The size is read from the game's
// own settings, so it is whatever the player chose in its menu, and a player who chose a
// window gets a window. Before the game has written settings at all it is run at 1280x720,
// which gamescope would pick for itself anyway.
const THEWAY_APP_ID = '1207667163';

function isTheWay(game) {
    return (game?.store || '').toLowerCase() === 'gog' && String(game?.app_id) === THEWAY_APP_ID;
}

function theWayScale(file = path.join(os.homedir(), '.theway', 'settings.pref')) {
    let gfx = '';
    try { gfx = (fs.readFileSync(file, 'utf8').match(/<gfx\b[^>]*>/) || [''])[0]; }
    catch { return { w: 1280, h: 720, fit: true }; }
    if (/isFullscreen="false"/.test(gfx)) return null;
    const w = Number((gfx.match(/displayWidth="(\d+)"/) || [])[1]);
    const h = Number((gfx.match(/displayHeight="(\d+)"/) || [])[1]);
    return w > 0 && h > 0 ? { w, h, fit: true } : { w: 1280, h: 720, fit: true };
}

// ── The Way's controllers ────────────────────────────────────────────────────
// The game reads pads through libGDX's desktop controllers, which number buttons and axes in
// the order the kernel lists them, and its defaults are the Windows numbering of an Xbox pad
// (com.ac.libgdx.Xbox: left stick Y on axis 0 and X on axis 1, both triggers on axis 4).
// Measured with the game's own library on this machine: a PS3 pad reads cross 0, circle 1,
// triangle 2, square 3, then the shoulders, select, start, PS, the sticks' buttons, and the
// d-pad as buttons 13 to 16; sticks on axes 0/1 and 3/4, the triggers on 2 and 5. So the
// stick read sideways, the face buttons and triggers in the wrong places, and the d-pad not at
// all. Two things no setting can reach: pause is fixed to button 7, which on a PS3 is R2, the
// trigger that also shoots, and the d-pad is only read as a hat, which a PS3 pad does not have.
//
// So the game is run behind padrelay (padrelay.py): every pad reaches it as the same
// Xbox-layout pad, as Linux's xpad reports one, which puts Start on 7 and the d-pad on a hat.
// The bindings in its settings are then translated to that layout, once, from whatever they
// were: the player's own, read as the physical controls they name on the pad connected now,
// or the untouched Windows defaults. If a later launch cannot be relayed with a pad present,
// they are translated back, so the game is never left bound to a layout it is not given.
//
// A game that has never run has no settings yet, and its first-run defaults (the language
// especially) are its own to choose, so nothing is written for it: its bindings are translated
// on the launch after it has saved them.
const THEWAY_DIR = path.join(os.homedir(), '.theway');
const THEWAY_MARKER = 'clarity-pad-layout';   // present while the bindings are in relay layout

const RELAY_LAYOUT = { buttons: ['A', 'B', 'X', 'Y', 'LB', 'RB', 'BACK', 'START', 'GUIDE', 'L3', 'R3'],
                       axes: ['LX', 'LY', 'LT', 'RX', 'RY', 'RT'], hat: true };
// The Windows build's numbering of an Xbox pad, and its default bindings in slot order:
// down, up, left, right, action, jump, run, journal, shoot, next weapon, aim down/up/left/right, back.
const WINDOWS_XBOX = { buttons: ['A', 'B', 'X', 'Y', 'LB', 'RB', 'BACK', 'START', 'L3', 'R3'],
                       axes: ['LY', 'LX', 'RY', 'RX', 'TRIGGERS'], hat: true };
const THEWAY_DEFAULT_PADBINDS = [
    ['PadAxis', 0, false], ['PadAxis', 0, true], ['PadAxis', 1, true], ['PadAxis', 1, false],
    ['PadButton', 2], ['PadButton', 0], ['PadButton', 4], ['PadButton', 3], ['PadAxis', 4, true],
    ['PadButton', 4], ['PadAxis', 2, false], ['PadAxis', 2, true], ['PadAxis', 3, true],
    ['PadAxis', 3, false], ['PadButton', 1],
];
const POV_DPAD = { north: 'DPAD_UP', south: 'DPAD_DOWN', west: 'DPAD_LEFT', east: 'DPAD_RIGHT' };
const DPAD_POV = Object.fromEntries(Object.entries(POV_DPAD).map(([k, v]) => [v, k]));

function parsePadbinds(xml) {
    const block = xml.match(/<padbinds>([\s\S]*?)<\/padbinds>/);
    if (!block) return null;
    return [...block[1].matchAll(/<padbind\b([^>]*)\/>/g)].map(m => {
        const a = Object.fromEntries([...m[1].matchAll(/(\w+)="([^"]*)"/g)].map(x => [x[1], x[2]]));
        return { type: a.type, key: Number(a.key), negative: a.isNegative === 'true', dir: a.dir || 'none' };
    });
}

function padbindXml(b) {
    return `<padbind dir="${b.dir || 'none'}" isNegative="${b.negative ? 'true' : 'false'}" key="${b.key}" type="${b.type}"/>`;
}

// What a binding means on a pad: a button, an axis direction, or a d-pad direction.
function bindRole(b, layout) {
    if (b.type === 'PadPov') return POV_DPAD[b.dir] ? { pov: b.dir } : null;
    if (b.type === 'PadButton') {
        const r = layout.buttons[b.key];
        if (!r) return null;
        if (DPAD_POV[r]) return { pov: DPAD_POV[r] };
        if (r === 'LT_BTN' || r === 'RT_BTN') return { axis: r.slice(0, 2), negative: false };
        return { button: r };
    }
    if (b.type === 'PadAxis') {
        const r = layout.axes[b.key];
        if (!r) return null;
        if (r === 'TRIGGERS') return { axis: b.negative ? 'RT' : 'LT', negative: false };
        return { axis: r, negative: b.negative };
    }
    return null;
}

// The binding for that meaning on another pad, or null where it has nothing like it.
function roleBind(role, layout) {
    if (!role) return null;
    if (role.button) {
        const i = layout.buttons.indexOf(role.button);
        return i >= 0 ? { type: 'PadButton', key: i, negative: false, dir: 'none' } : null;
    }
    if (role.axis) {
        const i = layout.axes.indexOf(role.axis);
        if (i >= 0) return { type: 'PadAxis', key: i, negative: !!role.negative, dir: 'none' };
        const d = layout.buttons.indexOf(role.axis + '_BTN');     // digital-only triggers
        return d >= 0 ? { type: 'PadButton', key: d, negative: false, dir: 'none' } : null;
    }
    if (role.pov) {
        if (layout.hat) return { type: 'PadPov', key: 0, negative: false, dir: role.pov };
        const i = layout.buttons.indexOf(POV_DPAD[role.pov]);
        return i >= 0 ? { type: 'PadButton', key: i, negative: false, dir: 'none' } : null;
    }
    return null;
}

function translateBinds(binds, from, to) {
    return binds.map(b => roleBind(bindRole(b, from), to) || b);
}

function isTheWayDefault(binds) {
    return binds.length === THEWAY_DEFAULT_PADBINDS.length && binds.every((b, i) => {
        const [type, key, neg] = THEWAY_DEFAULT_PADBINDS[i];
        return b.type === type && b.key === key && (type !== 'PadAxis' || b.negative === neg);
    });
}

function syncTheWayBinds(relay, configDir, dir = THEWAY_DIR) {
    const file = path.join(dir, 'settings.pref');
    const marker = path.join(dir, THEWAY_MARKER);
    let xml;
    try { xml = fs.readFileSync(file, 'utf8'); } catch { return 'no settings yet'; }
    const binds = parsePadbinds(xml);
    if (!binds) return 'no padbinds';
    const relayed = fs.existsSync(marker);
    const pad = relay.ok ? (padrelay.describe(configDir).pads || [])[0] : null;

    let next = null, to = null;
    if (relay.ok && !relayed) {
        // Into the relay's layout, from the Windows defaults or from the player's own choices
        // as the physical controls they name on the pad that is connected now.
        const from = isTheWayDefault(binds) ? WINDOWS_XBOX : pad && { buttons: pad.buttons, axes: pad.axes, hat: pad.hat };
        if (!from) return 'no pad to read the bindings against';
        next = translateBinds(binds, from, RELAY_LAYOUT); to = 'relay';
    } else if (!relay.ok && relayed && (relay.pads || []).length) {
        // A pad is here but cannot be relayed this time: hand the game its own numbering back.
        const raw = (padrelay.describe(configDir).pads || [])[0];
        if (!raw) return 'no pad';
        next = translateBinds(binds, RELAY_LAYOUT, { buttons: raw.buttons, axes: raw.axes, hat: raw.hat }); to = 'raw';
    } else {
        return relayed ? 'already in relay layout' : 'nothing to do';
    }

    const backup = file + '.clarity-backup';
    if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
    const eol = xml.includes('\r\n') ? '\r\n' : '\n';
    let i = 0;
    const out = xml.replace(/(<padbinds>)([\s\S]*?)(<\/padbinds>)/, (_, open, body, close) =>
        open + body.replace(/<padbind\b[^>]*\/>/g, () => padbindXml(next[i++])) + close);
    fs.writeFileSync(file, out.replace(/\r?\n/g, eol));
    if (to === 'relay') fs.writeFileSync(marker, 'Bindings translated by Clarity for its controller relay. Delete this file to have them translated again.\n');
    else try { fs.unlinkSync(marker); } catch {}
    console.log(`[launch] The Way: controller bindings translated to the ${to} layout`);
    return to;
}

// ── The Witcher: Enhanced Edition (GOG) ──────────────────────────────────────
// Installs perfectly and then does nothing at all. Pressing Play runs GOG's launcher.exe,
// which exits with code 0 before it draws a window: a clean exit, so nothing upstream has
// anything to report and the press looks like it never registered. Starting the game
// directly is no better, witcher.exe is gone again in about three seconds.
//
// Both executables read HKLM\Software\CD Projekt RED\The Witcher → InstallFolder before
// they do anything else, and neither has a fallback. gogdl downloads the depot and never
// performs the registry step GOG's installer would, so the value is simply not there.
// Same class of fault as New California and London, a third way for it to show up.
//
// Measured on the real install rather than reasoned about, with everything else held still:
// with the value absent witcher.exe reaches the C++ runtime's teardown and exits 255
// (2 runs of 2); with it present the very next thing in the log is the Game Explorer check
// on TheWitcherGDF.dll, then ddraw and audio init, and the game stays up (2 runs of 2).
// launcher.exe behaves the same way, exiting 0 without the value and holding a window with
// it.
//
// ⚠️ The Wow6432Node copy is the one that matters. Both executables are PE32, so on a win64
// prefix they read HKLM\Software through the WoW64 view: with ONLY the plain key the game
// still died at three seconds, with ONLY the Wow6432Node key it ran. Both are written all
// the same, because a 32-bit prefix has no Wow6432Node and the plain key is what it reads.
//
// ⚠️ Rewritten whenever the stored path is not the install path we are launching from, not
// merely when the key is missing. A library moved to another disk otherwise leaves a value
// pointing at a folder that is gone, which fails in exactly the same silent way and would
// look like the fix had stopped working.
//
// ── and then the menus have no text ─────────────────────────────────────────
// With the path in place the game starts, and every string it should draw is missing: the
// main menu is the background art and nothing else, no New Game, no Options, no error.
//
// The same omission, one key further on. Every string the game draws comes out of
// Data/dialog_<id>.tlk, and which id it reads is TextLanguage under
// HKCU\Software\CD Projekt RED\Witcher\Settings, written by GOG's installer and so never
// written here. The game has a message for exactly this, "Invalid text language set in
// registry. Reinstall the game...", which it does not get as far as showing.
//
// ⚠️ Not a resolution fault, though it looks exactly like one on an ultrawide. Ruled out by
// measurement before this was found: 3440x1440, 2560x1440 (correct 16:9, art properly
// pillarboxed) and 1024x768 all draw the same textless menu. The aspect ratio was never
// what was wrong, so nothing here touches the player's resolution.
//
// ⚠️ Strings, not DWORDs. Every other value the game keeps in that key is a string, and
// dword:00000003 is not read as three: written that way the game stopped starting at all,
// and came back the moment the ids were strings again.
//
// ⚠️ The language is taken from GOG's own .info rather than assumed, and the chosen id is
// checked against the .tlk files actually on disk, because naming a language this copy does
// not carry is precisely what produces a textless menu.
const TW1_APP_ID = '1207658924';

// The language ids the game uses to pick Data/dialog_<id>.tlk, which is where every string
// it draws comes from, menus included. GOG's .info names the language in words, so this is
// the bridge between the two. Corroborated against this release: it ships exactly ten .tlk
// files and they are exactly these ten ids.
const TW1_LANGUAGES = {
    english: 3, polish: 5, german: 10, french: 11, spanish: 12,
    italian: 13, russian: 14, czech: 15, hungarian: 16, chinese: 21,
};

/*
 * Road Rash (1996, Windows), installed off its own disc.
 *
 * Two faults, both of them the disc's fault rather than the game's.
 *
 * ⚠️ AWEMAN32.DLL. The game imports it, and it does not sit beside the game: it is
 * in SETUP/ on the disc, and the Windows installer put it in place. Copy the disc and the
 * import fails before a window exists, which Wine reports as status c0000135 and the
 * player sees as nothing at all. Measured here: without the file, "Importing dlls for
 * ROADRASH.EXE failed"; with it, zero import failures and the game reaches its own code.
 *
 * ⚠️ And then it asks the display to become 640x480, which on a modern multi-head
 * setup fails ("Changing DISPLAY2 display settings returned -2") and the game gives up
 * with a Fatal Error box. A virtual desktop is the answer rather than a fight: the game
 * gets its 640x480, drawn into a window, and the real display is never touched. It is a
 * 1996 game, so a small window is the correct outcome, not a compromise.
 *
 * The desktop is set per prefix, and every game here gets a prefix of its own, so this
 * cannot follow anything else around.
 */
// ── Fallout 3 (GOG) on Intel graphics ────────────────────────────────────────
// The game quits before its first frame when Direct3D reports an Intel adapter, a known fault
// in its hardware detection, measured on an HD 4600 under Proton's OpenGL path. Wine lets a
// prefix report another adapter; an NVIDIA GeForce 9800 GT (10de:0614) era card is what the game
// was built for. Applied only on a host whose graphics are Intel, and only into the game's own
// prefix, where nothing else reads it.
const F3_APP_IDS = new Set(['1454315831', '1248282609']);
function isFallout3(game) {
    return (game?.store || '').toLowerCase() === 'gog' && F3_APP_IDS.has(String(game?.app_id));
}
function hostGpuIsIntel() {
    try {
        return fs.readdirSync('/sys/class/drm').filter(d => /^card\d+$/.test(d)).some(d => {
            const dev = path.join('/sys/class/drm', d, 'device');
            try { return fs.readFileSync(path.join(dev, 'vendor'), 'utf8').trim() === '0x8086'
                      && fs.readFileSync(path.join(dev, 'boot_vga'), 'utf8').trim() === '1'; }
            catch { return false; }
        });
    } catch { return false; }
}
async function applyFallout3Fix(prefix, proton) {
    if (!hostGpuIsIntel()) return;
    let user = '';
    try { user = fs.readFileSync(path.join(prefix, 'pfx', 'user.reg'), 'utf8'); } catch { return; }
    if (/^\[Software\\\\Wine\\\\Direct3D\][^[]*"VideoPciVendorID"/mi.test(user)) return;
    const regFile = path.join(os.tmpdir(), 'fallout3_gpu.reg');
    fs.writeFileSync(regFile, 'Windows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Software\\Wine\\Direct3D]\r\n'
        + '"VideoPciVendorID"=dword:000010de\r\n"VideoPciDeviceID"=dword:00000614\r\n"VideoMemorySize"="1024"\r\n');
    const cmd = await host.runtime.regeditCommand({ prefix, runtimePath: proton, regFile });
    await new Promise(resolve => {
        const finish = () => { try { fs.unlinkSync(regFile); } catch {} resolve(); };
        const proc = spawn(cmd.cmd, cmd.args, { env: cmd.env, stdio: 'ignore' });
        const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} finish(); }, 30000);
        proc.on('close', () => { clearTimeout(timer); finish(); });
        proc.on('error', () => { clearTimeout(timer); finish(); });
    });
    console.log('[launch] Fallout 3: Intel graphics, reporting another GPU to the game');
}

function isRoadRash(game) {
    return (game?.store || '').toLowerCase() === 'custom' && /^cn_roadrash$/i.test(String(game?.id || ''));
}

async function applyRoadRashFix(installPath, prefix, proton) {
    // The game's own executable, not the folder name, for the same reason as The Witcher.
    const exe = resolvePathCaseInsensitive(path.join(installPath, 'ROADRASH', 'ROADRASH.EXE'));
    if (!fs.existsSync(exe)) return;
    const gameDir = path.dirname(exe);

    // 1. The DLL the installer would have placed. Nothing else can start without it.
    if (!fs.existsSync(resolvePathCaseInsensitive(path.join(gameDir, 'AWEMAN32.DLL')))) {
        const src = resolvePathCaseInsensitive(path.join(installPath, 'SETUP', 'AWEMAN32.DLL'));
        if (fs.existsSync(src)) {
            try { fs.copyFileSync(src, path.join(gameDir, 'AWEMAN32.DLL')); }
            catch (e) { console.error('[launch] Road Rash: could not place AWEMAN32.DLL:', e.message); }
        }
    }

    /*
     * 3. The registry the installer writes, so nobody has to run it.
     *
     * Without this the game says "You need to install RoadRash before you can run it.
     * Please run the Setup program." The disc does carry an InstallShield setup, and it
     * works, but it is a wizard: a destination page, a Windows 95 warning, several Next
     * clicks. All it leaves behind that the game reads is one string. Confirmed by running
     * it here and reading the prefix afterwards: Path, under Electronic Arts\RoadRash 95.
     *
     * Pointed at the folder the game actually runs from rather than the installer's
     * C:\ElectronicArts\RoadRash, because that is where the data is.
     */
    const winGameDir = host.runtime.toWindowsPath(gameDir);
    const pathLine = `"Path"="${winGameDir.replace(/\\/g, '\\\\')}"`;

    const read = (f) => { try { return fs.readFileSync(path.join(prefix, f), 'utf8'); } catch { return null; } };
    const systemReg = read('system.reg');
    const userReg   = read('user.reg');
    const prefixBuilt = systemReg !== null;

    const needPath    = !prefixBuilt || !systemReg.includes(pathLine);
    const needDrive   = !prefixBuilt || !/^"d:"="cdrom"$/m.test(systemReg || '');
    const needDesktop = !prefixBuilt || !/^"RoadRash"="640x480"$/m.test(userReg || '');
    if (!needPath && !needDrive && !needDesktop) return;

    let regContent = 'Windows Registry Editor Version 5.00\r\n\r\n';
    if (needPath) {
        regContent +=
            '[HKEY_LOCAL_MACHINE\\SOFTWARE\\Electronic Arts\\RoadRash 95]\r\n' +
            `${pathLine}\r\n\r\n` +
            '[HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\Electronic Arts\\RoadRash 95]\r\n' +
            `${pathLine}\r\n\r\n`;
    }
    if (needDrive) {
        regContent += '[HKEY_LOCAL_MACHINE\\Software\\Wine\\Drives]\r\n"d:"="cdrom"\r\n\r\n';
    }
    if (needDesktop) {
        // 4. 640x480, drawn into a window. The game asks the real display to change mode and
        //    a modern multi-head setup refuses, which it treats as fatal. It is a 1996 game,
        //    so a small window is the right answer rather than a fight.
        regContent +=
            '[HKEY_CURRENT_USER\\Software\\Wine\\Explorer]\r\n"Desktop"="RoadRash"\r\n\r\n' +
            '[HKEY_CURRENT_USER\\Software\\Wine\\Explorer\\Desktops]\r\n"RoadRash"="640x480"\r\n\r\n';
    }

    const regFile = path.join(os.tmpdir(), 'roadrash_fix.reg');
    try { fs.writeFileSync(regFile, regContent, 'utf8'); } catch { return; }

    /*
     * ⚠️ Build the prefix first, as its own step.
     *
     * This game is installed from a disc, so nothing has ever built its prefix: a store
     * install does that at install time and this never came through there. Handing regedit
     * an empty directory does not build one and merge, it hangs, and the first attempt at
     * this was killed by its own timeout with the prefix at 8KB and not one value written.
     * wineboot on the same directory takes seven seconds. Both measured here.
     */
    if (!prefixBuilt && host.runtime.winebootCommand) {
        const boot = host.runtime.winebootCommand({ prefix, runtimePath: proton });
        await new Promise(resolve => {
            const proc = spawn(boot.cmd, boot.args, { env: boot.env, stdio: 'ignore' });
            const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 120000);
            proc.on('close', () => { clearTimeout(timer); resolve(); });
            proc.on('error', () => { clearTimeout(timer); resolve(); });
        });
    }

    /*
     * The CD drive, mapped only now that the prefix exists.
     *
     * ⚠️ Order matters, and getting it wrong cost an evening. wineboot against a
     * directory that does not exist builds a 633MB prefix in seven seconds. wineboot
     * against a directory that exists and holds nothing but a dosdevices folder makes no
     * progress at all: 4KB and still nothing after ninety seconds. Creating the drive
     * first is precisely what put it in that state, so the drive goes second.
     *
     * Rewritten every launch rather than once, because Proton clears dosdevices when it
     * upgrades a prefix and the mapping does not survive it.
     */
    try {
        const devices = path.join(prefix, 'dosdevices');
        fs.mkdirSync(devices, { recursive: true });
        const letter = path.join(devices, 'd:');
        try { fs.unlinkSync(letter); } catch {}
        try { fs.unlinkSync(path.join(devices, 'd::')); } catch {}   // a real device here wins over ours
        fs.symlinkSync(installPath, letter, 'dir');
    } catch (e) { console.error('[launch] Road Rash: could not map the CD drive:', e.message); }

    const reg = await host.runtime.regeditCommand({ prefix, runtimePath: proton, regFile });
    await new Promise(resolve => {
        const finish = () => { try { fs.unlinkSync(regFile); } catch {} resolve(); };
        const proc = spawn(reg.cmd, reg.args, { env: reg.env, stdio: 'ignore' });
        // 60s either way now: the prefix exists by this point, built above if it had to be.
        const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} finish(); }, 60000);
        proc.on('close', () => { clearTimeout(timer); finish(); });
        proc.on('error', () => { clearTimeout(timer); finish(); });
    });
}

function isWitcher1EnhancedEdition(game) {
    return (game?.store || '').toLowerCase() === 'gog' && String(game?.app_id) === TW1_APP_ID;
}

// Which dialog_<id>.tlk this copy can actually read strings out of. GOG's own .info is asked
// first; English is the fallback, and whatever is chosen has to be on disk, because naming a
// language the install does not carry is the one thing that produces the game's own "Invalid
// text language set in registry" and no text at all.
function witcher1TextLanguage(installPath) {
    const has = id => fs.existsSync(resolvePathCaseInsensitive(path.join(installPath, 'Data', `dialog_${id}.tlk`)));
    let declared = '';
    try {
        const info = JSON.parse(fs.readFileSync(
            resolvePathCaseInsensitive(path.join(installPath, `goggame-${TW1_APP_ID}.info`)), 'utf8'));
        declared = String(info.language || '').trim().toLowerCase();
    } catch {}
    const id = TW1_LANGUAGES[declared];
    if (id && has(id)) return id;
    return has(3) ? 3 : null;
}

async function applyWitcher1EnhancedEditionFix(installPath, prefix, proton) {
    // The game's own executable, not the folder name: the check is about this being the
    // release the fix describes, and a folder can be called anything.
    if (!fs.existsSync(resolvePathCaseInsensitive(path.join(installPath, 'System', 'witcher.exe')))) return;

    // Trailing backslash, which is the form this was verified with. The game appends
    // "TheWitcherGDF.dll" to it and the path it built came out with a single separator,
    // visible in the Game Explorer line of the launch log.
    const winPath = host.runtime.toWindowsPath(installPath) + '\\';
    const escaped = winPath.replace(/\\/g, '\\\\');
    const installLine = `"InstallFolder"="${escaped}"`;

    // Reading the registry files directly keeps the common case free: once both values are in
    // the prefix we never spawn wine for this again. A prefix that was never built has neither
    // file, and then both are wanted, which is right: it is a first launch.
    const read = (f) => { try { return fs.readFileSync(path.join(prefix, f), 'utf8'); } catch { return null; } };
    const systemReg = read('system.reg');
    const userReg   = read('user.reg');
    const prefixBuilt = systemReg !== null;

    // Two independent faults, two independent questions. Either one alone is worth a wine run.
    const needInstall  = !prefixBuilt || !systemReg.includes(installLine);
    // Any existing value is left alone: a player who has switched language in the D'jinni
    // editor, or by hand, meant to, and this must not put English back every launch.
    const needLanguage = !prefixBuilt || !/^"TextLanguage"=/m.test(userReg || '');
    if (!needInstall && !needLanguage) return;

    const lang = needLanguage ? witcher1TextLanguage(installPath) : null;

    let regContent = 'Windows Registry Editor Version 5.00\r\n\r\n';
    if (needInstall) {
        regContent +=
            '[HKEY_LOCAL_MACHINE\\SOFTWARE\\CD Projekt RED\\The Witcher]\r\n' +
            `${installLine}\r\n\r\n` +
            '[HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\CD Projekt RED\\The Witcher]\r\n' +
            `${installLine}\r\n\r\n`;
    }
    if (lang) {
        // ⚠️ Strings, not DWORDs. Every other value the game keeps in this key is a string,
        // and dword:00000003 is not read as three: the game stopped starting at all with the
        // ids written that way, and came back the moment they were strings again.
        regContent +=
            '[HKEY_CURRENT_USER\\SOFTWARE\\CD Projekt RED\\Witcher\\Settings]\r\n' +
            `"TextLanguage"="${lang}"\r\n` +
            `"VoiceLanguage"="${lang}"\r\n`;
    }

    const regFile = path.join(os.tmpdir(), `tw1_reg_${TW1_APP_ID}.reg`);
    try { fs.writeFileSync(regFile, regContent, 'utf8'); } catch { return; }

    // The runtime's own wine, same as applyFalloutNewCaliforniaFix. It runs outside umu's
    // container, which is what lets regedit read a file from the host's /tmp at all.
    const reg = await host.runtime.regeditCommand({ prefix, runtimePath: proton, regFile });

    await new Promise(resolve => {
        const finish = () => { try { fs.unlinkSync(regFile); } catch {} resolve(); };
        const proc = spawn(reg.cmd, reg.args, { env: reg.env, stdio: 'ignore' });
        // A wedged wine must never hold the game hostage, give up and launch anyway. Merging
        // into a built prefix takes seconds; building one from scratch is a wineboot, so don't
        // pull the plug on that half way through.
        const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} finish(); },
                                 prefixBuilt ? 30000 : 180000);
        proc.on('close', () => { clearTimeout(timer); finish(); });
        proc.on('error', () => { clearTimeout(timer); finish(); });
    });
}

async function gogFetch(url, token) {
    const res = await fetch(url, {
        headers: { 'Authorization': `Bearer ${token}`, 'User-Agent': 'Installer/1.0' },
    });
    if (!res.ok) throw new Error(`GOG API ${res.status}: ${url}`);
    return res.json();
}

async function getGogToken() {
    const get = k => db.prepare("SELECT value FROM settings WHERE key=?").get(k)?.value;
    const access  = get('gog_access_token');
    const refresh = get('gog_refresh_token');
    const expiry  = parseInt(get('gog_token_expiry') || '0');

    if (!refresh) return null;
    if (access && Date.now() < expiry - 60000) return access;

    try {
        const res = await fetch('https://auth.gog.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                client_id:     GOG_CLIENT_ID,
                client_secret: GOG_CLIENT_SECRET,
                grant_type:    'refresh_token',
                refresh_token: refresh,
            }).toString(),
        });
        const data = await res.json();
        if (!data.access_token) return null;
        const set = (k, v) => db.prepare("INSERT OR REPLACE INTO settings VALUES (?,?)").run(k, v);
        set('gog_access_token', data.access_token);
        set('gog_token_expiry', String(Date.now() + data.expires_in * 1000));
        if (data.refresh_token) set('gog_refresh_token', data.refresh_token);
        return data.access_token;
    } catch { return null; }
}

/*
 * ── Handing gogdl the GOG login, and taking it back ───────────────────────────
 *
 * gogdl decides a token has expired when `time.time() >= loginTime + expires_in`, read out of
 * its own bytecode rather than assumed. loginTime used to be written as an hour before expiry
 * and expires_in as the time remaining, which adds up to (2 x expiry - 1 hour - now): with under
 * thirty minutes left, gogdl took a perfectly good token for an expired one and renewed it.
 *
 * ⚠️ Renewing hands back a NEW refresh token, and gogdl writes it into this file
 * (AuthorizationManager.__write_config). Every caller then deleted the file, so the new token
 * went with it and Clarity kept the old one, already spent. The next renewal from that fails,
 * and GOG is signed out for no visible reason. That is a sign-out Jose had already hit, and
 * pause and resume start a fresh gogdl run each time, so it would have come round more often.
 *
 * Fixed at both ends: the expiry handed over is the real one, and releaseGogAuthConfig reads
 * the file back before deleting it and keeps anything gogdl renewed.
 */
function writeGogAuthConfig() {
    const get    = k => db.prepare("SELECT value FROM settings WHERE key=?").get(k)?.value || '';
    const expiry = parseInt(get('gog_token_expiry') || '0');
    const now    = Date.now();
    // gogdl expects the Heroic auth format: keyed by client_id
    const authPath = path.join(configDir, 'gogdl_auth.json');
    fs.writeFileSync(authPath, JSON.stringify({
        [GOG_CLIENT_ID]: {
            access_token:  get('gog_access_token'),
            refresh_token: get('gog_refresh_token'),
            user_id:       get('gog_user_id'),
            token_type:    'Bearer',
            // loginTime + expires_in == the real expiry, which is what gogdl compares against.
            expires_in:    Math.max(0, Math.floor((expiry - now) / 1000)),
            loginTime:     Math.floor(now / 1000),
        }
    }), { mode: 0o600 });                       // a login, so not readable by anyone else
    try { fs.chmodSync(authPath, 0o600); } catch {}   // and tightened if it already existed
    return authPath;
}

// Read back what gogdl left in the auth file, keep a renewed login, then delete the file.
function releaseGogAuthConfig(authPath) {
    try {
        const entry = JSON.parse(fs.readFileSync(authPath, 'utf8'))[GOG_CLIENT_ID] || {};
        const get = k => db.prepare("SELECT value FROM settings WHERE key=?").get(k)?.value || '';
        const renewed = entry.refresh_token && entry.access_token &&
            (entry.refresh_token !== get('gog_refresh_token') || entry.access_token !== get('gog_access_token'));
        if (renewed) {
            const set = (k, v) => db.prepare("INSERT OR REPLACE INTO settings VALUES (?,?)").run(k, v);
            set('gog_access_token', entry.access_token);
            set('gog_refresh_token', entry.refresh_token);
            const exp = (Number(entry.loginTime) || Math.floor(Date.now() / 1000)) + (Number(entry.expires_in) || 3600);
            set('gog_token_expiry', String(exp * 1000));
            console.log('[gog] kept the login gogdl renewed during this run');
        }
    } catch {}
    try { fs.unlinkSync(authPath); } catch {}
}

// ── Headless sign-in ────────────────────────────────────────────────────────────
// The interactive OAuth window is owned by the calling face's main process; these
// functions take the extracted auth code and do the token exchange / CLI auth. That
// lets GOG and Epic sign-in work identically whether it happens inside Installer or
// headlessly from the Manager / Couch, so the average user never has to open the
// Installer GUI to connect their stores.

// Exchange a GOG OAuth `code` for tokens, persist them in library.db and return the
// signed-in account name. Mirrors Installer's gog-login handler.
async function gogExchangeCode(code) {
    if (!db) return { ok: false, error: 'Installer database not available.' };
    try {
        const res = await fetch('https://auth.gog.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                client_id:     GOG_CLIENT_ID,
                client_secret: GOG_CLIENT_SECRET,
                grant_type:    'authorization_code',
                code,
                redirect_uri:  GOG_REDIRECT_URI,
            }).toString(),
        });
        const data = await res.json();
        if (!data.access_token) return { ok: false, error: `No token returned: ${JSON.stringify(data)}` };
        const set = (k, v) => db.prepare("INSERT OR REPLACE INTO settings VALUES (?,?)").run(k, v);
        set('gog_access_token',  data.access_token);
        set('gog_refresh_token', data.refresh_token);
        set('gog_token_expiry',  String(Date.now() + data.expires_in * 1000));
        let username = null;
        try {
            const user = await gogFetch('https://embed.gog.com/userData.json', data.access_token);
            if (user.userId) set('gog_user_id', String(user.userId));
            username = user.username || null;
        } catch {}
        return { ok: true, username };
    } catch (e) { return { ok: false, error: e.message }; }
}

// Current GOG sign-in state (refreshes the access token if it has expired).
async function gogStatus() {
    const token = await getGogToken();
    if (!token) return { loggedIn: false };
    try {
        const user = await gogFetch('https://embed.gog.com/userData.json', token);
        return { loggedIn: true, username: user.username || null };
    } catch { return { loggedIn: false }; }
}

// Drop stored GOG tokens (sign out).
function gogLogout() {
    if (!db) return { ok: false };
    try {
        for (const k of ['gog_access_token', 'gog_refresh_token', 'gog_token_expiry', 'gog_user_id'])
            db.prepare("DELETE FROM settings WHERE key=?").run(k);
        return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
}

// Hand an Epic OAuth `code` to legendary so it stores its own credentials.
async function epicAuthCode(code) {
    const leg = findLegendary();
    if (!leg) return { ok: false, error: 'legendary not found.' };
    const r = await runLegendary(['auth', '--code', code]);
    return { ok: r.ok, error: r.ok ? null : (r.stderr || r.error || 'legendary auth failed.') };
}

// Current Epic sign-in state (via legendary status). Mirrors Installer's legendary-status.
async function epicStatus() {
    const r = await runLegendary(['status']);
    if (!r.ok && r.error) return { loggedIn: false, error: r.error };
    const text     = (r.stdout || '') + (r.stderr || '');
    const loggedIn = !text.includes('<not logged in>');
    const account  = text.match(/Epic account:\s*(.+)/)?.[1]?.trim() || null;
    const games    = parseInt(text.match(/Games available:\s*(\d+)/)?.[1] || '0');
    return { loggedIn, account: loggedIn ? account : null, games };
}

// Headless owned-library refresh. Pulls the full owned-games list from the GOG
// and Epic store APIs into library.db (installed=0 = imported, NOT installed), so
// any face can pick up newly-purchased titles without opening the Installer GUI.
// Mirrors Installer's legendary-list-owned/legendary-import + gog-list-owned/gog-import,
// but does list+import in one pass (no interactive picker). Returns per-store
// { loggedIn, total, added, error }.
async function syncOwnedLibrary() {
    const result = {
        epic: { loggedIn: false, total: 0, added: 0, removed: 0, removedIds: [], error: null },
        gog:  { loggedIn: false, total: 0, added: 0, removed: 0, removedIds: [], error: null },
    };
    if (!db) return result;

    // Drop store rows the user no longer owns (refunds/removals). Only NOT-installed rows
    // are pruned, a still-installed title is left alone so its on-disk files are never
    // orphaned. Guarded by the caller on a non-empty owned list. Returns the removed installer
    // ids (store_appid) so the caller can drop the matching Clarity library rows too.
    const pruneUnowned = (store, ownedSet) => {
        const removedIds = [];
        const rows = db.prepare("SELECT id, app_id FROM games WHERE store=? AND installed=0").all(store);
        const del  = db.prepare("DELETE FROM games WHERE store=? AND app_id=? AND installed=0");
        db.transaction(() => {
            for (const r of rows) if (!ownedSet.has(String(r.app_id))) { del.run(store, r.app_id); removedIds.push(r.id); }
        })();
        return removedIds;
    };

    // ── Epic (legendary) ──────────────────────────────────────────────────────
    if (findLegendary()) {
        const r = await runLegendary(['list', '--json']);
        if (r.ok) {
            try {
                const all = JSON.parse(r.stdout || '[]');
                result.epic.loggedIn = true;
                result.epic.total = all.length;
                const stmt = db.prepare(`
                    INSERT OR IGNORE INTO games (id, title, store, app_id, install_path, executable, installed, version)
                    VALUES (?, ?, 'epic', ?, ?, ?, 0, ?)
                `);
                const tx = db.transaction(list => {
                    let n = 0;
                    for (const g of list) {
                        const title = g.app_title || g.metadata?.title || 'Unknown';
                        const info = stmt.run('epic_' + g.app_name, title, g.app_name, null, null, null);
                        if (info.changes) n++;
                    }
                    return n;
                });
                result.epic.added = tx(all);
                // legendary always lists the FULL owned set → a non-empty list means we can
                // safely prune Epic titles that dropped out of it (refunds/revoked keys).
                if (all.length) {
                    result.epic.removedIds = pruneUnowned('epic', new Set(all.map(g => String(g.app_name))));
                    result.epic.removed = result.epic.removedIds.length;
                }
            } catch { result.epic.error = 'Failed to parse legendary output.'; }
        } else {
            // Not logged in / legendary error, surface quietly (loggedIn stays false).
            result.epic.error = (r.error || r.stderr || '').trim() || 'Not logged in to Epic.';
        }
    }

    // ── GOG ────────────────────────────────────────────────────────────────────
    const token = await getGogToken();
    if (token) {
        result.gog.loggedIn = true;
        try {
            const owned = await gogFetch('https://embed.gog.com/user/data/games', token);
            const ids   = owned.owned || [];
            result.gog.total = ids.length;
            const games = [];
            for (let i = 0; i < ids.length; i += 50) {
                const batch = ids.slice(i, i + 50).join(',');
                const data  = await gogFetch(`https://api.gog.com/products?ids=${batch}&expand=downloads`, token);
                const items = Array.isArray(data) ? data : [data];
                for (const item of items) {
                    if (!item?.id) continue;
                    const oses      = [...new Set((item.downloads?.installers || []).map(x => x.os).filter(Boolean))];
                    // `platform` is what we would run here; `platforms` is everything GOG
                    // offers that this machine could ever use.
                    const nativeOs  = host.nativeOsKey;
                    const runsAs    = oses.includes(nativeOs) ? nativeOs : 'windows';
                    const platforms = oses.filter(o => o === nativeOs || o === 'windows').join(',') || runsAs;
                    const is_dlc    = item.game_type && item.game_type !== 'game' ? 1 : 0;
                    games.push({ id: String(item.id), title: item.title || 'Unknown', platform: runsAs, platforms, is_dlc });
                }
            }
            const stmtInsert = db.prepare(
                "INSERT OR IGNORE INTO games (id, title, store, app_id, platform, platforms, installed, is_dlc) VALUES (?, ?, 'gog', ?, ?, ?, 0, ?)"
            );
            const stmtUpdate = db.prepare(
                "UPDATE games SET platforms = ?, is_dlc = ? WHERE app_id = ? AND store = 'gog'"
            );
            const tx = db.transaction(list => {
                let n = 0;
                for (const g of list) {
                    const plats  = g.platforms || g.platform || 'windows';
                    const is_dlc = g.is_dlc ? 1 : 0;
                    const info = stmtInsert.run('gog_' + g.id, g.title, g.id, g.platform || 'windows', plats, is_dlc);
                    if (info.changes) n++;
                    stmtUpdate.run(plats, is_dlc, g.id);   // refresh platforms/is_dlc on existing rows too
                }
                return n;
            });
            result.gog.added = tx(games);
            // `ids` is GOG's full owned-product list (games + DLCs). A non-empty list lets us
            // prune GOG rows the user no longer owns (refunds) without risking a purge on a
            // transient/empty API response.
            if (ids.length) {
                result.gog.removedIds = pruneUnowned('gog', new Set(ids.map(String)));
                result.gog.removed = result.gog.removedIds.length;
            }
        } catch (e) { result.gog.error = e.message; }
    }

    return result;
}

function findGogInstallResult(baseDir, appId, preExistingDirs = null) {
    try {
        const entries = fs.readdirSync(baseDir, { withFileTypes: true });
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const gameDir = path.join(baseDir, entry.name);

            // ── Windows path ──────────────────────────────────────────────────
            const infoFile = path.join(gameDir, `goggame-${appId}.info`);
            if (fs.existsSync(infoFile)) {
                try {
                    const info = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
                    const task = (info.playTasks || []).find(t => t.isPrimary && t.type === 'FileTask');
                    return { install_path: gameDir, executable: task?.path || null };
                } catch { return { install_path: gameDir, executable: null }; }
            }

            // ── Native path ───────────────────────────────────────────────────
            // How a build native to THIS host announces itself is the backend's business
            // (on Linux, gogdl's .gogdl-linux-manifest). null → not this game, keep looking.
            const native = host.findNativeInstallResult(gameDir, appId, preExistingDirs);
            if (native) return native;
        }
    } catch {}
    return null;
}

// Still exported under its old name: the Installer face destructures it.
const findLinuxGameExe = (gameDir) => host.findNativeGameExe(gameDir);

// ── Pre-install size info + free disk space (shared by Manager & Couch) ──────
// Available bytes at a path (walks up to the first existing parent).
async function getDiskSpace(dirPath) {
    let check = expandTilde(dirPath) || HOME;
    while (!fs.existsSync(check) && path.dirname(check) !== check) check = path.dirname(check);
    try { const st = await fs.promises.statfs(check); return st.bavail * st.bsize; }
    catch { return null; }
}

/*
 * ── How big a GOG install actually is ─────────────────────────────────────────
 *
 * Every GOG install is fetched in one language, and this is it. One constant so the download
 * and the size estimate in front of it can never disagree about which language that is.
 */
const GOG_INSTALL_LANG = 'en-US';

/*
 * gogdl's size map is keyed by language: '*' holds the depots every language shares, and each
 * language key holds only that language's own. An install is '*' plus ONE language.
 *
 * ⚠️ Summing every key was the bug. It multiplied the estimate by the number of languages a
 * game is sold in: Mad Max ships one 31.6 GB depot tagged with all nine of its languages, so
 * the install dialog read 284.6 GB and declared a disk with 269 GB free too small for it.
 * The opposite mistake is just as easy, and the DLC list made it: taking the language key
 * alone drops the shared part. Dungeon Siege III is the game that settles which is right,
 * being the one where both halves are large: '*' 3.76 GB plus en-US 0.43 GB is 4.19 GB,
 * and 4.19 GB is what sits on disk. Checked against 31 installed GOG games here, the sum of
 * the two matched the folder on disk to the hundredth of a GB every time.
 */
function gogSizeForLanguage(sizeMap, lang = GOG_INSTALL_LANG) {
    const common = (sizeMap && sizeMap['*']) || {};
    let own = sizeMap && sizeMap[lang];
    if (!own) {
        // Not sold in the language we install: gogdl falls back to one it does have. Take the
        // largest, so the free-space warning can only ever err towards warning.
        own = Object.entries(sizeMap || {})
            .filter(([k]) => k !== '*')
            .map(([, v]) => v || {})
            .sort((a, b) => (b.disk_size || 0) - (a.disk_size || 0))[0] || {};
    }
    return {
        download_size: (common.download_size || 0) + (own.download_size || 0),
        disk_size:     (common.disk_size     || 0) + (own.disk_size     || 0),
    };
}

// GOG download/disk size. Linux uses the GOG API (installer files); Windows uses gogdl info.
async function gogInstallInfo(appId, platform) {
    if (platform === 'linux') {
        try {
            const token = await getGogToken(); if (!token) return null;
            const data = await gogFetch(`https://api.gog.com/products/${appId}?expand=downloads`, token);
            const linux = (data.downloads?.installers || []).filter(i => i.os === 'linux');
            /*
             * One installer per language here too, and the same bug: Enclave's six Linux
             * installers summed to 11.1 GB, where the English one gogdl actually downloads is
             * 1.9 GB. The API speaks two-letter codes ('en', 'de'), gogdl speaks 'en-US'.
             */
            const want = GOG_INSTALL_LANG.split('-')[0].toLowerCase();
            const bytesOf = inst => (inst.files || []).reduce((n, f) => n + (f.size || 0), 0);
            let chosen = linux.filter(i => String(i.language || '').toLowerCase() === want);
            // Not offered in that language: the largest single one, for the same reason as above.
            if (!chosen.length && linux.length) chosen = [linux.reduce((a, b) => (bytesOf(b) > bytesOf(a) ? b : a))];
            const download_size = chosen.reduce((n, i) => n + bytesOf(i), 0);
            return download_size > 0 ? { download_size, disk_size: download_size } : null;
        } catch { return null; }
    }
    const gogdl = findGogdl(); if (!gogdl) return null;
    try { fs.chmodSync(gogdl, '755'); } catch {}
    const authPath = writeGogAuthConfig();
    return new Promise(resolve => {
        let out = '';
        const proc = spawn(gogdl, ['--auth-config-path', authPath, 'info', appId, '--platform', platform || 'windows'],
            { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GOGDL_CONFIG_PATH: configDir } });
        proc.stdout.on('data', d => out += d);
        proc.stderr.on('data', d => out += d);
        proc.on('close', () => {
            releaseGogAuthConfig(authPath);
            try {
                const data = JSON.parse(out.split('\n').find(l => l.trim().startsWith('{')));
                const { download_size, disk_size } = gogSizeForLanguage(data.size);
                resolve({ download_size, disk_size, version: data.versionName });
            } catch { resolve(null); }
        });
        proc.on('error', () => { releaseGogAuthConfig(authPath); resolve(null); });
    });
}

// Owned DLCs for a GOG game via `gogdl info --with-dlcs`. Returns { ok, dlcs:[{id,title,download_size,disk_size}] }.
async function gogListDlcs(baseAppId, platform) {
    const gogdl = findGogdl(); if (!gogdl) return { ok: false, error: 'gogdl not found.', dlcs: [] };
    try { fs.chmodSync(gogdl, '755'); } catch {}
    await getGogToken().catch(() => {});
    const authPath = writeGogAuthConfig();
    return new Promise(resolve => {
        let out = '';
        const proc = spawn(gogdl, ['--auth-config-path', authPath, 'info', String(baseAppId),
            '--platform', platform || 'windows', '--with-dlcs'],
            { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GOGDL_CONFIG_PATH: configDir } });
        proc.stdout.on('data', d => out += d);
        proc.stderr.on('data', d => out += d);
        proc.on('close', () => {
            releaseGogAuthConfig(authPath);
            try {
                const data = JSON.parse(out.split('\n').find(l => l.trim().startsWith('{')));
                const dlcs = (data.dlcs || []).map(x => {
                    const sz = gogSizeForLanguage(x.size);
                    return { id: String(x.id), title: x.title || 'DLC', download_size: sz.download_size, disk_size: sz.disk_size };
                });
                resolve({ ok: true, dlcs });
            } catch { resolve({ ok: false, error: 'Could not read the DLC list. Make sure you are signed into GOG in Installer.', dlcs: [] }); }
        });
        proc.on('error', () => { releaseGogAuthConfig(authPath); resolve({ ok: false, error: 'gogdl failed to run.', dlcs: [] }); });
    });
}

// Which owned DLCs are ACTUALLY installed, from gogdl's manifest HGLdlcs field, the only reliable
// signal. A completed --with-dlcs install records each installed DLC there (verified). We deliberately
// do NOT fall back to products[]/depots[]: those hold the full OWNED/planned set whenever --with-dlcs
// is passed, so they list DLCs that were only planned, not downloaded → false "installed" badges.
function gogInstalledDlcs(baseAppId) {
    try {
        const j = JSON.parse(fs.readFileSync(path.join(configDir, 'gogdl', 'manifests', String(baseAppId)), 'utf8'));
        return Array.isArray(j.HGLdlcs) ? j.HGLdlcs.map(d => String((d && d.id) ?? d)).filter(Boolean) : [];
    } catch { return []; }
}

// Epic update check via `legendary list-installed --check-updates --json`. legendary compares
// each installed game's local version against the store manifest and sets `update_available`.
// Returns a Map of app_name → { current, latest, update } (empty on failure).
async function epicListUpdates() {
    const r = await runLegendary(['list-installed', '--check-updates', '--json']);
    const out = new Map();
    if (!r.ok) return out;
    try {
        for (const g of JSON.parse(r.stdout) || []) {
            out.set(g.app_name, {
                current: g.version || '',
                latest: g.latest_version || g.version || '',
                update: !!g.update_available,
            });
        }
    } catch {}
    return out;
}

// Epic download/disk size via legendary info.
async function epicInstallInfo(appName) {
    const leg = findLegendary(); if (!leg) return null;
    return new Promise(resolve => {
        let out = '';
        const proc = spawn(leg, ['info', appName], { stdio: ['ignore', 'pipe', 'pipe'] });
        proc.stdout.on('data', d => out += d);
        proc.stderr.on('data', d => out += d);
        proc.on('close', () => {
            const toBytes = (n, u) => { const v = parseFloat(n); return u.toLowerCase().startsWith('g') ? v*1024**3 : u.toLowerCase().startsWith('m') ? v*1024**2 : v*1024; };
            const dl   = out.match(/Download size[^:]*:\s*([\d.]+)\s*(\w+)/i);
            const disk = out.match(/Disk size[^:]*:\s*([\d.]+)\s*(\w+)/i);
            resolve(dl && disk ? { download_size: toBytes(dl[1], dl[2]), disk_size: toBytes(disk[1], disk[2]) } : null);
        });
        proc.on('error', () => resolve(null));
    });
}

/*
 * ── Which Recipe applies to this game, if any ────────────────────────────────
 *
 * One answer, shared. The cover badge and the launcher must never disagree about
 * whether a game has a Recipe, so this asks the same questions launchGame asks and
 * in the same order: the per-game predicates that recognise a title by its GOG
 * application id or its catalogue id, then the filename match in game-fixes.
 *
 * ⚠️ Entries with no `exe` are not matched here either, and that is deliberate.
 * Biohazard 2 is recognised by the engine's shipped-wrapper handling rather than by
 * name, and the only thing to match it on would be ddraw.dll, which half the library
 * ships. Better an unbadged cover than a badge on the wrong game.
 */
function recipeFor(game) {
    if (!game) return null;
    const byId = (id) => {
        const f = gameFixes.FIXES.find(x => x.id === id);
        return f ? { id: f.id, title: f.title, handledBy: f.handledBy || 'per-game fix' } : null;
    };
    if (isFalloutLondon(game))           return byId('falloutlondon');
    if (isOmikron(game))                 return byId('omikron');
    if (isFalloutNewCalifornia(game))    return byId('falloutnewcalifornia');
    if (isWitcher1EnhancedEdition(game)) return byId('witcher1ee');
    if (isRoadRash(game))                return byId('roadrash');
    if (isFallout3(game))                return byId('fallout3');
    if (isGogOpenMW(game))               return byId('openmw');
    if (isTheWay(game))                  return byId('theway');
    const named = gameFixes.fixFor(game.executable || game.launch_target || '');
    return named ? byId(named.id) : null;
}

module.exports = {
    init, setDb, ensureSchema, openborEngines, writeProgress, recipeFor,
    sanitizeLogName, expandTilde, resolvePathCaseInsensitive,
    quoteArg, commandLine,
    which, findLegendary, findGogdl, findComet, findUmu, findWineCached, findRuntime,
    scanProtonVersions, resolveProton, isProtonDir, diagnoseLaunchFailure,
    GOG_CLIENT_ID, GOG_CLIENT_SECRET, GOG_REDIRECT_URI,
    syncSharedDb, headlessInstall, headlessUninstall, launchGame, runLegendary, prefixPathForGame,
    getGameInstallInfo, runRedist, setUpPrefix, injectGogRegistry, gogFetch, getGogToken,
    writeGogAuthConfig, releaseGogAuthConfig, findGogInstallResult, findLinuxGameExe,
    getDiskSpace, gogInstallInfo, epicInstallInfo, epicListUpdates, syncOwnedLibrary, cancelActiveInstall, pauseActiveInstall,
    gogListDlcs, gogInstalledDlcs,
    gogExchangeCode, gogStatus, gogLogout, epicAuthCode, epicStatus,
    isFalloutLondon, applyFalloutLondonFix, isOmikron, applyOmikronFix,
    isWitcher1EnhancedEdition, applyWitcher1EnhancedEditionFix,
    isRoadRash, applyRoadRashFix, isFallout3, applyFallout3Fix, hostGpuIsIntel,
    isGogOpenMW, applyOpenMWFix, setOpenMWSettings, gogScriptRegistry, applyGogScriptRegistry, applyGogScriptIni,
    isTheWay, theWayScale, syncTheWayBinds, translateBinds, parsePadbinds, RELAY_LAYOUT, WINDOWS_XBOX,
    findNativeDosbox, dosboxInstallHint, isGogDosGame, applyGogSupportFiles, engineSetting,
    findShippedWrappers,
    gogPlayTasks, setGogLaunchTarget,
    findGogCdAudioImages, gogCdAudioConfArgs,
    gogListManuals, gogDownloadManual,
};
