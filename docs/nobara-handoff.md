# Clarity on Nobara, handoff

**Written 2026-12-20 on the Omarchy desktop, for the session that picks this up on the Nobara
machine.** Read this first, then `docs/omarchy-features.md`, which is the inventory this work is
measured against.

## Status, 2026-12-20, from the Nobara machine

Release handoff for the Omarchy machine: `docs/nobara-release-handoff.md`.

Built on this branch: the tools card, the dnf adapter, the missing-gamescope warning, the GPU
report, the tuning report, the power profile, and a KDE colour bridge (Jose asked for it). See "On
every Linux desktop" in `omarchy-features.md`.

Corrections to the guesses below: Nobara has no package called `wine`, it ships `winehq-staging`;
DOSBox is `dosbox-staging`, which also provides `/usr/bin/dosbox`; everything else was right. The
GPU is Haswell (HD 4600), Vulkan 1.2. This kernel has no `split_lock_mitigate`, so that row reads
"not readable" rather than green.

Still open: the idle inhibitor has not been watched past the lock timeout on KDE; no game with a
gamescope recipe has been launched here; and Omarchy has to be tested before merging (the module
was compared with its previous version and answers the same, but not run there).

---

## The goal

Jose now also runs Clarity on an older computer with **Intel integrated graphics**, running
**Nobara** (Fedora based, gaming focused). Most of what was built for Omarchy is locked to
Omarchy. The job is to bring it to Nobara, and to give Clarity something it has never had on a
non-Omarchy host: **telling you whether the gaming tools it relies on are installed**
(gamescope, umu-launcher, MangoHud, and the rest).

The work happens **on the Nobara machine**, because every claim here has to be checked on the real
system (CLAUDE.md: verify, do not assume). Nothing below has been run on Nobara yet. Where this
file guesses, it says so.

History worth knowing: Clarity was born on Nobara. It was the original "reference host" until
2026-08-25, when that desktop was wiped for Omarchy. The comments in `omarchy.js` still call
Nobara the reference, because the gaming-tools list was built as "what Nobara ships that a fresh
Omarchy lacks". So on Nobara most of that list should already be present, which makes it a good
host to test the "all green" path, and this Intel machine a good one to test the "old GPU" path.

---

## Where things stand (main at 1.32.0)

There is **one gate** that hides almost all of it. `omarchy-status` in `apps/manager/main.js`
(~line 1173) returns `{ detected: false }` unless `/etc/os-release` says `ID=omarchy`, and every
surface fed by it removes itself:

| Feature (omarchy-features.md §) | Code | On Nobara today |
|---|---|---|
| Gaming-tools gap, three tiers (§3) | `omarchy.js` `TOOLS`, `toolStatus()`, `gapSummary()` | **Hidden.** Omarchy card removes itself (`renderer.js` `initOmarchyCard`), first-run card skips the tools line (`renderer.js` ~4495) |
| One-click install via a terminal (§4) | `installCommand()`, `openInstallTerminal()` | **Hidden**, and the commands are `omarchy pkg add`, which does not exist here |
| Omarchy's own installers: Steam, lib32 drivers, Xbox pads (§5) | `INSTALLERS`, `installerStatus()`, `pacmanHas()` | **Hidden.** Presence check uses `pacman -Qq` |
| System tuning report (§8) | `TUNING`, `systemTuning()`, `tuningCommand()` | **Hidden**, although nothing in it is Omarchy specific |
| Power profile to performance while playing (§9) | `setGamingPower()` | **Off**: returns early on `!isOmarchy()` |
| Screen does not lock mid-game (§9) | `inhibitIdle()` via Electron `powerSaveBlocker` | **Already works everywhere** (called unconditionally in `main.js` ~580). Verify on KDE |
| Theme bridge (§2) | `omarchy-theme.js`, `shared-ipc.js` | Omarchy only by nature. See "decisions" below |
| Compact chrome default (§7) | `index.html` ~1208, `preload.js` `isOmarchy` | Off by default, still toggleable |
| Window rules, floating games, Hyprland screen picker, geometry (§7, §10) | `omarchy.js`, `hypr-display.js` | Hyprland only. **Does not apply** to KDE |
| Per-game screen picker on KDE | `kwin-display.js` | **Works on KDE**, and this is the first chance since August to test it again |
| Vulkan-less GPU detection, "Use OpenGL for this game" | `installer-ops.js` (`PROTON_USE_WINED3D`) | **Already generic.** Very relevant to this Intel machine |
| MangoHud per game | `mangohud.js` | Generic. Verify |
| gamescope recipes (Inquisitor, The Way, small-resolution games) | `platform/linux.js` ~950 | Generic, but **silently skipped when gamescope is missing** (see below) |

`isOmarchy()` gates the Omarchy-only things; `isHyprland()` gates window management. Keep that
split. Nobara needs a third idea: **"a Linux host whose package manager we know"**.

---

## The new feature: detect the gaming tools on any Linux host

### Why it matters

Today a missing tool fails quietly. `withGamescope()` in `platform/linux.js` returns the launch
spec untouched when `which('gamescope')` is empty. That is the right fallback (the game still
runs), but the user never learns that Inquisitor went black, or The Way opened in a small window,
**because gamescope was not installed**. The same goes for umu-launcher (falls back to raw Proton)
and DOSBox.

### Suggested shape (decide on the machine, after reading the code)

1. **Split the tools list from Omarchy.** `TOOLS` and `resolveTool()` already work on any host;
   only the package names and the install command are Arch's. Move the list into its own module
   (for example `packages/core/gaming-stack.js`), keep `omarchy.js` as the Omarchy layer on top
   (its installers, the theme bridge), and give each tool a package name **per package manager**
   instead of one `pkg`.
2. **A package-manager adapter** chosen from `/etc/os-release` (`ID`, `ID_LIKE`): `pacman` /
   `omarchy pkg` for Arch and Omarchy, `dnf` for Fedora and Nobara, with room for apt later.
   Presence of a non-binary package (the lib32 drivers) becomes `rpm -q` on Fedora where it is
   `pacman -Qq` on Arch.
3. **A generic status channel** (for example `gaming-stack-status`) that answers on every Linux
   host, and a Control Panel card that shows the tiers and the install button on any host with a
   known package manager. The Omarchy card becomes this card plus the Omarchy-only blocks.
4. **Say it where it bites.** When a recipe wants gamescope and it is missing, say so in the launch
   log and on the game's fix note, with the one-click install. This is the part Jose asked for
   most directly.
5. Same rules as Omarchy (§4): **never run sudo on the user's behalf.** Hand the command to a
   terminal the user watches. `terminalLauncher()` tries `xdg-terminal-exec` then foot,
   alacritty, ghostty, kitty, wezterm; **KDE's `konsole` is not in that list** and needs adding
   (Nobara's GNOME edition would want `ptyxis` or `gnome-terminal`).

### Package names on Nobara: check every one

These are educated guesses. Confirm each with `dnf info <name>` and `rpm -q <name>` on the
machine before writing it into code:

| Tool | Binary probed | Fedora/Nobara package (guess) |
|---|---|---|
| umu-launcher | `umu-run` | `umu-launcher` (Nobara repo) |
| DOSBox | `dosbox` / `dosbox-staging` | `dosbox-staging` (Fedora has it; plain `dosbox` may not exist) |
| gamescope | `gamescope` | `gamescope` |
| MangoHud | `mangohud` | `mangohud` (and `mangohud.i686` for 32-bit games; see the Omarchy note on lib32-mangohud) |
| gamemode | `gamemoderun` | `gamemode` |
| winetricks / protontricks | same | `winetricks`, `protontricks` |
| wine | `wine` | `wine` |
| 32-bit Vulkan drivers | (package) | `mesa-vulkan-drivers.i686`, `vulkan-loader.i686` |
| Steam | `steam` | Nobara ships it; Flatpak also counts (`com.valvesoftware.Steam`) |

`nobara-sync` / the Nobara updater exists and may be the preferred route for some of these. Check
what Nobara itself recommends before choosing `dnf install`.

---

## Bring the rest across

Each of these is small once the status channel is generic. Decide per item on the machine:

- **Tuning report (§8).** Lift it to every Linux host. Nobara already sets these knobs, so expect
  all three green; that is a useful test of the "nothing to do" path.
- **Power profile while playing (§9).** Replace the `isOmarchy()` gate with "`powerprofilesctl`
  exists and answers". Confirm Nobara/KDE runs power-profiles-daemon (or tuned-ppd) first.
- **Idle inhibitor.** Verify that KDE honours it: start a game, leave the pad alone past the lock
  timeout.
- **Compact chrome / narrow layout.** These help any small screen, not just a tiling one. Worth
  checking how they feel on the Intel machine's panel.

### Decisions that are Jose's (ask, do not assume)

- **A KDE theme bridge?** The Omarchy one reads `colors.toml`. A Plasma equivalent would read the
  active colour scheme from `~/.config/kdeglobals`. Real work; ask whether it is wanted.
- **Hyprland-only features stay Hyprland-only** unless Jose wants KDE versions (floating games,
  window rules). The KWin screen picker already covers the screen part.

---

## The Intel GPU: check this first

Old Intel iGPUs are where Windows games hit the Vulkan floor (omarchy-features.md, "Known limits
on older hardware"). DXVK is Vulkan-only. Mesa's Intel Vulkan driver covers Broadwell (Gen8) and
newer properly; Ivy Bridge and Haswell (Gen7) get a driver Mesa itself calls incomplete, and
anything older has none.

```bash
lspci -nn | grep -iE 'vga|3d|display'
vulkaninfo --summary 2>&1 | head -30
glxinfo -B | head -20
```

A gaming-stack card on this machine could reasonably **report the GPU's Vulkan status** too: no
Vulkan device, or an incomplete one, means "Windows games will need OpenGL mode", which the app can
already set per game.

---

## Setting up the machine

The repo is `FromChaosComesClarity/Clarity`. Clone it as `Clarity`, not as the name the Omarchy
checkout happens to have, because Claude Code's memory is keyed by the folder path:

```bash
mkdir -p ~/Documents/DEVELOPMENT/CLAUDE && cd ~/Documents/DEVELOPMENT/CLAUDE
git clone https://github.com/FromChaosComesClarity/Clarity.git
cd Clarity && git checkout nobara
sudo dnf install -y nodejs npm git gh fuse fuse-libs   # want Node 22.x (Omarchy builds on 22.24)
gh auth login
npm install && npm start
```

- `npm install` fetches the pinned helper binaries and rebuilds better-sqlite3. Never point the
  binaries pin at an upstream gogdl.
- **Read the terminal, not the window.** An Electron error dialog keeps the process alive.
- `npm run dist` builds the AppImage, and `postdist` deploys it to `~/Apps/Clarity`, where Clarity
  and its library live on the Nobara machine (other machines fall through to `~/Applications`,
  `~/Clarity`, then `~/Games/Clarity`). Every change Jose is meant to test ships as an AppImage
  there. Never copy over a running AppImage: remove it first.
- For dev runs against a real library: snapshot `GameManagerConfig/games.db` into
  `apps/manager/GameManagerConfig`, use your own `--user-data-dir`, and never write to the real
  library.

### Claude Code's memory

The reasoning behind most of this lives in Claude Code's memory on the Omarchy machine, not in
git. See `docs/MEMORY_RESTORE.md` (ClaudeMemKeeper). On the Omarchy machine the project memory
sits under the slug of the folder that checkout lives in (`ls ~/.claude/projects` there), and the
cross-project notes under `-home-jose-Work/`. On a fresh clone named `Clarity` the slug becomes
`-home-jose-Documents-DEVELOPMENT-CLAUDE-Clarity`, so restored memory has to be placed under that
name. `.claude/` is gitignored, so project settings
do not travel either.

---

## Rules that still hold

- **Branch `nobara`, PRs into main.** Never push to main, never force-push, merge only when Jose
  says so. `git fetch` first: the Omarchy machine keeps working on main.
- **`apps/*/main.js` stays host-agnostic.** Distro knowledge goes in `packages/core`.
- **KWin code is testable again here.** On Omarchy it could only be read. Do not regress the
  Hyprland paths in the other direction: they cannot be tested on Nobara, so keep their gates
  intact.
- **Release checks**, from whichever host builds (see `docs/omarchy-handoff.md`, rule 1): build
  from the tag, glibc floor no higher than `GLIBC_2.34`, and grep the asar with `grep -a` for the
  release's headline change. Version bumps also add a line to the metainfo.
- **UI strings never name another distribution.** A Nobara user is not told about Omarchy and the
  reverse. Comments may.
- **Keep `omarchy-features.md` honest**, and start a Nobara section (or a generic "Linux gaming
  setup" one) as things land, so the site and release notes have a source.

## Done looks like

1. On Nobara, Clarity shows which gaming tools are present and which are missing, with a working
   one-click install through a terminal.
2. A recipe that needs gamescope says so when gamescope is missing, instead of running degraded
   in silence.
3. The tuning report, power profile and idle inhibitor work on Nobara, verified there.
4. Omarchy behaviour is unchanged (tested on the Omarchy machine before merge).
5. An AppImage in `~/Apps/Clarity` on the Nobara machine that Jose has tried.
