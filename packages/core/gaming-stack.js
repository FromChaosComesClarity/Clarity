// ── The gaming stack, on any Linux host ──────────────────────────────────────
// Which of the tools the suite relies on are installed, how to install the ones that are not,
// and the few system settings worth reporting. None of it is specific to a distribution except
// the package names and the command that installs them, and those are chosen here from
// os-release. omarchy.js is a layer on top of this: it adds Omarchy's own installers and
// re-exports the rest, so its callers never had to change.
//
// Node builtins only, like omarchy.js. The two are copied into EmuLatte together.
//
// ⚠️ Nothing here escalates privileges. A command that needs root is handed to a terminal the
// user can watch, see openTerminalWith().
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync, execFile } = require('child_process');

const HOME = os.homedir();

function which(bin) {
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
        if (!dir) continue;
        const p = path.join(dir, bin);
        try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
    }
    return '';
}

let _osRelease;
function osRelease() {
    if (_osRelease) return _osRelease;
    _osRelease = { id: '', idLike: '', versionId: '', prettyName: '', name: '' };
    try {
        const text = fs.readFileSync('/etc/os-release', 'utf8');
        const get = key => {
            const m = text.match(new RegExp('^' + key + '=(.*)$', 'm'));
            return m ? m[1].trim().replace(/^"(.*)"$/, '$1') : '';
        };
        _osRelease = {
            id: get('ID').toLowerCase(),
            idLike: get('ID_LIKE').toLowerCase(),
            versionId: get('VERSION_ID'),
            prettyName: get('PRETTY_NAME'),
            name: get('NAME'),
        };
    } catch {}
    return _osRelease;
}

// ── The package manager ──────────────────────────────────────────────────────
// '' means a host whose packages we do not know how to name. It still gets the report of what
// is present and missing; it just gets no install button, because a command that fails with
// "no such package" is worse than none.
function packageManager() {
    const { id, idLike } = osRelease();
    const is = x => id === x || idLike.split(/\s+/).includes(x);
    if (id === 'omarchy') return 'omarchy';
    if (is('arch') && which('pacman')) return 'pacman';
    if (is('fedora') && which('dnf')) return 'dnf';
    return '';
}

// ── System tuning for games ──────────────────────────────────────────────────
// A gaming-focused distribution sets a handful of kernel knobs that a general-purpose one
// leaves at defaults. Most of what those distributions are famous for does not apply on Arch
//, full Mesa and ffmpeg are already here, the kernel is newer, and the fsync work that once
// justified a patched kernel is upstream, so this list is deliberately short. Measured on a
// real Omarchy 4 box, two of the three below were already correct out of the box.
//
// ⚠️ This REPORTS. It does not tune anything. Kernel parameters belong to the distribution
// and to the person running the machine; an app that edits them is an app that eventually
// breaks somebody's system in a way they cannot trace back. The fix is handed over as a
// command, through a terminal, exactly like package installs.
const TUNING = [
    {
        key: 'max_map_count', label: 'Memory map limit',
        read: () => procNumber('/proc/sys/vm/max_map_count'),
        want: 1048576, cmp: 'gte', sysctl: 'vm.max_map_count=1048576',
        why: 'Some games, Proton titles especially, map far more memory regions than the old default allowed, and hit a wall that looks like a random crash. Modern kernels already ship a high value.',
    },
    {
        key: 'split_lock', label: 'Split-lock mitigation',
        read: () => procNumber('/proc/sys/kernel/split_lock_mitigate'),
        want: 0, cmp: 'eq', sysctl: 'kernel.split_lock_mitigate=0',
        why: 'The kernel penalises a program that performs unaligned atomic operations across a cache line. A few games do it constantly and lose noticeable frames to the penalty. Turning it off trades a hardening measure for that performance.',
    },
    {
        key: 'file_limit', label: 'Open file limit',
        // /proc/self/limits reflects what this process inherited, which is the same session
        // default a game launched from here will get, a truer answer than fs.file-max.
        read: () => {
            try {
                const line = fs.readFileSync('/proc/self/limits', 'utf8')
                    .split('\n').find(l => /max open files/i.test(l)) || '';
                const n = line.match(/(\d+|unlimited)\s+(\d+|unlimited)/);
                if (!n) return null;
                return n[2] === 'unlimited' ? Infinity : parseInt(n[2], 10);
            } catch { return null; }
        },
        want: 524288, cmp: 'gte', sysctl: '',   // not a sysctl, set by systemd, see `fix`
        fix: 'sudo mkdir -p /etc/systemd/system.conf.d && printf \'[Manager]\\nDefaultLimitNOFILE=524288:524288\\n\' | sudo tee /etc/systemd/system.conf.d/99-gaming-nofile.conf',
        why: 'esync gives every game thread its own file descriptor, so a low ceiling shows up as a game refusing to start once it is busy enough.',
    },
];

function procNumber(p) {
    try { const v = parseInt(String(fs.readFileSync(p, 'utf8')).trim(), 10); return Number.isFinite(v) ? v : null; }
    catch { return null; }
}

function systemTuning() {
    return TUNING.map(t => {
        const value = t.read();
        const ok = value === null ? null
                 : t.cmp === 'gte' ? value >= t.want
                 : value === t.want;
        return {
            key: t.key, label: t.label, why: t.why,
            value: value === Infinity ? 'unlimited' : value,
            want: t.want, ok,
        };
    });
}

// One command for everything that is off, written as a sysctl drop-in so it survives a
// reboot. Anything without a sysctl (the file limit) carries its own command.
function tuningCommand() {
    const bad = TUNING.filter(t => {
        const v = t.read();
        if (v === null) return false;
        return t.cmp === 'gte' ? v < t.want : v !== t.want;
    });
    if (!bad.length) return '';
    const parts = [];
    const sysctls = bad.filter(t => t.sysctl).map(t => t.sysctl);
    if (sysctls.length) {
        parts.push(`printf '${sysctls.join('\\n')}\\n' | sudo tee /etc/sysctl.d/99-clarity-gaming.conf`);
        parts.push('sudo sysctl --system');
    }
    for (const t of bad) if (!t.sysctl && t.fix) parts.push(t.fix);
    return parts.join('; ');
}

// ── Power profile ────────────────────────────────────────────────────────────
// Omarchy manages power profiles, and on a laptop the difference between `balanced` and
// `performance` is real. Switch for the duration of a game and put it back afterwards.
//
// ⚠️ The previous profile is captured at switch time and restored on the way out, so this
// cannot strand a machine in `performance` and eat someone's battery. If the profile cannot
// be read, nothing is changed at all, guessing what to restore to would be worse than not
// helping.
let _savedProfile = '';
function powerProfile(name) {
    const bin = which('powerprofilesctl');
    if (!bin) return '';
    try {
        const r = spawnSync(bin, name ? ['set', name] : ['get'], { encoding: 'utf8', timeout: 4000 });
        return r.status === 0 ? String(r.stdout || '').trim() : '';
    } catch { return ''; }
}

// ⚠️ Not gated on a distribution. The gate is powerprofilesctl answering: power-profiles-daemon
// and tuned's stand-in for it both provide that, and a host with neither is left alone.
function setGamingPower(on) {
    if (on) {
        if (_savedProfile) return true;                 // already switched for another game
        const cur = powerProfile('');
        if (!cur || cur === 'performance') return false; // nothing to do, or nothing to restore to
        _savedProfile = cur;
        return !!powerProfile('performance') || true;
    }
    if (!_savedProfile) return false;
    powerProfile(_savedProfile);
    _savedProfile = '';
    return true;
}

// ── The gaming stack ─────────────────────────────────────────────────────────
// What a fresh Omarchy lacks, measured against what the Nobara reference host has. Nobara
// is a gaming distribution and ships this whole list preinstalled, which is exactly why the
// gap only becomes visible on a machine like this one.
//
// ⚠️ Never name the reference distribution in a `label` or `why`, those strings are rendered
// in the app, and a user on Omarchy has no reason to be told about another distro. Describe
// what the tool does instead. (The comments here are developer-facing and may name it.)
//
// Every entry names the binary the suite actually probes for, so this list stays honest:
// `required: true` means something in Clarity degrades without it, and the `why`
// says what. The `extra` group is what Nobara ships and a gamer will want, but which the
// suite itself never calls, labelled so nobody is told they need something they don't.
//
// ⚠️ Package names are Arch's, and `repo` records where it comes from: everything here is
// in an official repo except dosbox-staging, which is AUR-only and therefore installed
// with a different command. Getting that wrong produces a "target not found" for the user.
const TOOLS = [
    { key: 'umu',      bin: 'umu-run',                 pkg: 'umu-launcher',       repo: 'multilib', dnf: 'umu-launcher', required: true,
      label: 'umu-launcher',
      why: 'the recommended way to launch Windows games. Without it the suite falls back to invoking Proton directly, which works but loses umu\'s per-game compatibility fixes.' },
    // ⚠️ Plain `dosbox` from the official repos, NOT dosbox-staging from the AUR. The suite
    // accepts any of the three, the Nobara reference host runs plain `dosbox`, and this list
    // exists to reach parity with that host. Staging is arguably the better emulator, but it
    // is an AUR source build, minutes of compiling on old hardware, and a dependency on an
    // AUR helper, for a tier labelled "required". Anyone who wants Staging can install it
    // themselves and the alternates below pick it up.
    { key: 'dosbox',   bin: 'dosbox',                   pkg: 'dosbox',             repo: 'extra', dnf: 'dosbox-staging',    required: true,
      label: 'DOSBox', alt: ['dosbox-staging', 'dosbox-x'],
      why: 'DOS games from GOG launch through it. Without any DOSBox, those titles cannot start at all. An existing dosbox-staging or dosbox-x counts just the same.' },
    { key: 'wmctrl',   bin: 'wmctrl',                   pkg: 'wmctrl',             repo: 'extra', dnf: 'wmctrl',    required: false,
      label: 'wmctrl',
      why: 'used to raise the window after a game exits. It is an X11 tool, so on a pure Wayland session it does nothing even when installed, safe to skip there.' },
    { key: 'pipx',     bin: 'pipx',                     pkg: 'python-pipx',        repo: 'extra', dnf: 'pipx',    required: false,
      label: 'pipx',
      why: 'lets the suite install umu-launcher into your home directory without root. Unnecessary if umu-launcher is installed from the repos.' },
    { key: 'wine',     bin: 'wine',                     pkg: 'wine',               repo: 'extra', dnf: 'wine',    required: false,
      label: 'wine',
      why: 'a last-resort runner for the rare title that will not start under Proton.' },
    { key: 'flatpak',  bin: 'flatpak',                  pkg: 'flatpak',            repo: 'extra', dnf: 'flatpak',    required: false,
      label: 'Flatpak',
      why: 'lets the suite find Flatpak-installed games and the Flatpak build of DOSBox.' },

    { key: 'gamemode', bin: 'gamemoderun',              pkg: 'gamemode',           repo: 'extra', dnf: 'gamemode',    required: false, extra: true,
      label: 'GameMode',
      why: 'applies CPU governor and scheduling tweaks while a game runs. Gaming-focused distributions ship it as standard; the suite does not call it itself.' },
    { key: 'mangohud', bin: 'mangohud',                 pkg: 'mangohud',           repo: 'extra', dnf: 'mangohud',    required: false, extra: true,
      label: 'MangoHud',
      why: 'an in-game performance overlay showing framerate, temperatures and frame times. The Performance Overlay setting uses it.' },
    { key: 'gamescope',bin: 'gamescope',                pkg: 'gamescope',          repo: 'extra', dnf: 'gamescope',    required: false, extra: true,
      label: 'gamescope',
      why: 'gives a game a display of its own and scales it to fill the screen. Some recipes depend on it: without it those games still start, but small, windowed or black.' },
    { key: 'winetricks',bin: 'winetricks',              pkg: 'winetricks',         repo: 'extra', dnf: 'winetricks',    required: false, extra: true,
      label: 'winetricks',
      why: 'installs Windows redistributables into a prefix by hand when a game needs one the automatic setup missed.' },
    { key: 'protontricks', bin: 'protontricks',         pkg: 'protontricks',       repo: 'extra', dnf: 'protontricks',    required: false, extra: true,
      label: 'protontricks',
      why: 'the same idea as winetricks, aimed at Steam/Proton prefixes.' },
];

const FLATPAK_EXPORTS = [
    path.join(HOME, '.local', 'share', 'flatpak', 'exports', 'bin'),
    '/var/lib/flatpak/exports/bin',
];

function flatpakInstalled(appId) {
    if (!appId) return false;
    return FLATPAK_EXPORTS.some(d => { try { return fs.existsSync(path.join(d, appId)); } catch { return false; } });
}

// Resolve one tool against PATH, honouring the alternates, a user with plain `dosbox`
// installed has a working DOSBox and must not be told otherwise.
function resolveTool(t) {
    let found = which(t.bin);
    let via = found ? t.bin : '';
    if (!found && Array.isArray(t.alt)) {
        for (const a of t.alt) {
            const p = which(a);
            if (p) { found = p; via = a; break; }
        }
    }
    return {
        key: t.key, label: t.label, bin: t.bin, pkg: t.pkg, repo: t.repo, dnf: t.dnf,
        required: !!t.required, extra: !!t.extra, why: t.why,
        path: found || null, present: !!found, foundAs: via || null,
    };
}

function toolStatus() { return TOOLS.map(resolveTool); }
function missingTools({ includeExtras = true } = {}) {
    return toolStatus().filter(t => !t.present && (includeExtras || !t.extra));
}

// A one-line summary for the UI: how far this host is from the reference.
function gapSummary(all = toolStatus()) {
    const missing = all.filter(t => !t.present);
    return {
        total: all.length,
        present: all.length - missing.length,
        missingRequired: missing.filter(t => t.required).map(t => t.key),
        missingOptional: missing.filter(t => !t.required && !t.extra).map(t => t.key),
        missingExtras: missing.filter(t => t.extra).map(t => t.key),
    };
}

// The terminal to hand a privileged command to. xdg-terminal-exec is the freedesktop
// indirection Omarchy itself uses (TERMINAL is set to it), so it honours whatever terminal
// the user actually chose; the rest are fallbacks for a non-Omarchy Hyprland box.
function terminalLauncher() {
    const xte = which('xdg-terminal-exec');
    if (xte) return { cmd: xte, wrap: args => args };
    for (const t of ['foot', 'alacritty', 'ghostty', 'kitty', 'wezterm', 'konsole', 'ptyxis', 'gnome-terminal']) {
        const p = which(t);
        if (!p) continue;
        if (t === 'wezterm') return { cmd: p, wrap: args => ['start', '--', ...args] };
        // GNOME's two take the command after `--`; their -e is deprecated or a single string.
        if (t === 'ptyxis' || t === 'gnome-terminal') return { cmd: p, wrap: args => ['--', ...args] };
        return { cmd: p, wrap: args => ['-e', ...args] };
    }
    return null;
}

// Open a terminal running a command, then keep it open so the result is readable, a
// terminal that closes the instant pacman finishes takes the error with it.
//
// ⚠️ detached + unref is what stops the install dying when the app is closed mid-way, and
// the 'error' listener is not optional: spawn reports a missing terminal asynchronously, so
// a try/catch alone would let an unhandled 'error' event take the whole app down. That is
// the same trap spawnOptional() exists for in linux.js.
function openTerminalWith(command) {
    if (!command) return { ok: false, error: 'Nothing to run.' };
    const term = terminalLauncher();
    if (!term) return { ok: false, error: 'No terminal emulator found to run this in.', command };
    const script = `${command}; echo; echo "── done. press enter to close ──"; read _`;
    try {
        const child = spawn(term.cmd, term.wrap(['bash', '-lc', script]), { detached: true, stdio: 'ignore' });
        child.on('error', () => {});   // a missing terminal must not take the app down
        child.unref();
        return { ok: true, command };
    } catch (e) {
        return { ok: false, error: e.message, command };
    }
}


// ── Packages with no binary to probe ─────────────────────────────────────────
function rpmHas(pkg) {
    try { return spawnSync('rpm', ['-q', pkg], { encoding: 'utf8', timeout: 4000 }).status === 0; }
    catch { return false; }
}

// NVIDIA's proprietary driver brings its own 32-bit Vulkan library under names that differ per
// repository, so on such a host only the loader is asked about.
const hasNvidiaDriver = () => fs.existsSync('/proc/driver/nvidia/version');

// Steam and the 32-bit Vulkan stack, for a dnf host. Omarchy has installers of its own for
// these (omarchy.js INSTALLERS), and plain Arch's lib32 driver depends on the GPU in a way not
// worth guessing at, so neither is listed here.
const SYSTEM_PACKAGES = {
    dnf: [
        { key: 'steam', label: 'Steam', bin: 'steam', flatpak: 'com.valvesoftware.Steam', pkgs: () => ['steam'],
          why: 'the Steam library is the largest part of most collections here, and the suite reads it directly from disk.' },
        { key: 'vulkan-32', label: '32-bit graphics drivers',
          pkgs: () => ['vulkan-loader.i686', ...(hasNvidiaDriver() ? [] : ['mesa-vulkan-drivers.i686'])],
          why: 'many Windows games are 32-bit and need a 32-bit Vulkan driver. Without it they fail to start.' },
    ],
};

function systemPackageStatus() {
    return (SYSTEM_PACKAGES[packageManager()] || []).map(p => {
        const missing = p.bin
            ? (which(p.bin) || flatpakInstalled(p.flatpak) ? [] : p.pkgs())
            : p.pkgs().filter(x => !rpmHas(x));
        return { key: p.key, label: p.label, why: p.why, present: !missing.length, missing };
    });
}

// ── What applies on this host ────────────────────────────────────────────────
// The full list is Omarchy's card. Elsewhere an entry that could not do anything here is
// dropped rather than reported as a gap: wmctrl cannot raise a window on Wayland, and pipx is
// only a way to get umu-launcher.
function isMoot(t, all) {
    if (t.present) return false;
    if (t.key === 'wmctrl') return (process.env.XDG_SESSION_TYPE || '') === 'wayland' || !!process.env.WAYLAND_DISPLAY;
    if (t.key === 'pipx') return !!all.find(x => x.key === 'umu')?.present;
    return false;
}
function relevantTools() {
    const all = toolStatus();
    return all.filter(t => !isMoot(t, all));
}

// Nobara packages Wine as WineHQ's build and carries no package called `wine`.
function dnfName(t) {
    return t.key === 'wine' && osRelease().id === 'nobara' ? 'winehq-staging' : t.dnf;
}

// `keys` may name tools or system packages; anything already present is left out, so this is
// safe to run again after a partial failure. Not for Omarchy, which has a command of its own.
function installCommand(keys) {
    const pm = packageManager();
    const tools = toolStatus().filter(t => keys.includes(t.key) && !t.present);
    const sys = systemPackageStatus().filter(p => keys.includes(p.key)).flatMap(p => p.missing);
    if (pm === 'dnf') {
        const pkgs = [...tools.map(dnfName), ...sys];
        return pkgs.length ? `sudo dnf install ${pkgs.join(' ')}` : '';
    }
    if (pm === 'pacman') {
        const pkgs = tools.filter(t => t.repo !== 'aur').map(t => t.pkg);
        return pkgs.length ? `sudo pacman -S --needed ${pkgs.join(' ')}` : '';
    }
    return '';
}

function openInstallTerminal(keys) {
    if (!packageManager()) return { ok: false, error: 'Clarity does not know how this system names its packages. Install it with your own package manager.' };
    const command = installCommand(keys);
    if (!command) return { ok: false, error: 'Nothing to install, everything selected is already present.' };
    return openTerminalWith(command);
}

// ── What the graphics hardware can do ────────────────────────────────────────
// DXVK 2, which every current Proton carries, needs Vulkan 1.3. "Is there a driver" is
// therefore the wrong question on old hardware: Haswell has one, at 1.2, and a Direct3D game
// still cannot start on it. llvmpipe is always listed and never counts, it is the CPU.
const DXVK_VULKAN = [1, 3];

function parseVulkanSummary(text) {
    const devices = [];
    for (const block of String(text).split(/^GPU\d+:\s*$/m).slice(1)) {
        const get = k => (block.match(new RegExp('^\\s*' + k + '\\s*=\\s*(.+)$', 'm')) || [])[1]?.trim() || '';
        const v = get('apiVersion').match(/(\d+)\.(\d+)/);
        if (v) devices.push({ name: get('deviceName'), type: get('deviceType'), major: +v[1], minor: +v[2] });
    }
    return devices.filter(d => !/_CPU$/.test(d.type));
}

// level: ok | old | none | unknown. Unknown covers a missing vulkaninfo and one that failed;
// neither says anything about the GPU, so nothing is claimed.
function gradeVulkan(out) {
    if (!/^Devices:/m.test(out || '')) return { level: 'unknown', name: '', version: '' };
    const gpus = parseVulkanSummary(out);
    if (!gpus.length) return { level: 'none', name: '', version: '' };
    const best = gpus.sort((a, b) => (b.major - a.major) || (b.minor - a.minor))[0];
    const enough = best.major > DXVK_VULKAN[0] || (best.major === DXVK_VULKAN[0] && best.minor >= DXVK_VULKAN[1]);
    return { level: enough ? 'ok' : 'old', name: best.name, version: `${best.major}.${best.minor}` };
}
// Without a display to talk to, vulkaninfo skips its window-surface test and still lists every
// device. With one it can fail outright, as it does when X refuses the connection, and a GPU
// report must not depend on that.
function vulkanEnv() {
    const env = { ...process.env };
    delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
    return env;
}
function vulkanStatus() {
    const bin = which('vulkaninfo');
    if (!bin) return Promise.resolve(gradeVulkan(''));
    return new Promise(resolve => {
        execFile(bin, ['--summary'], { timeout: 8000, maxBuffer: 1024 * 1024, env: vulkanEnv() }, (_err, out) => resolve(gradeVulkan(out)));
    });
}
// The same answer for a failure path that cannot wait on a promise.
function vulkanStatusSync() {
    const bin = which('vulkaninfo');
    if (!bin) return gradeVulkan('');
    try { return gradeVulkan(spawnSync(bin, ['--summary'], { encoding: 'utf8', timeout: 4000, env: vulkanEnv() }).stdout); }
    catch { return gradeVulkan(''); }
}

// Everything the Control Panel card shows, in the shape omarchy-status uses.
function status() {
    const tools = relevantTools();
    return {
        tools,
        gap: gapSummary(tools),
        installers: systemPackageStatus(),
        tuning: systemTuning(),
        tuningCommand: tuningCommand(),
        canInstall: !!packageManager(),
    };
}

module.exports = {
    which, osRelease, packageManager, flatpakInstalled,
    TOOLS, toolStatus, relevantTools, missingTools, gapSummary, systemPackageStatus,
    installCommand, openInstallTerminal, openTerminalWith, terminalLauncher,
    TUNING, systemTuning, tuningCommand, powerProfile, setGamingPower,
    vulkanStatus, vulkanStatusSync, gradeVulkan, status,
};
