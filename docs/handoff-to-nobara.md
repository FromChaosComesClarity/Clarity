# Back to the Nobara machine, handoff

**Written 2026-12-22 on the Omarchy machine, for the next session on the Nobara machine** (the
older PC: Intel HD 4600, Vulkan 1.2, Mesa 26.3, KDE Plasma 6.8, Nobara 44). This one replaces the
earlier version of this file, which was never read there; everything that matters from it is
below. Read this first, then `docs/omarchy-features.md` § "On every Linux desktop" for what the
code does.

## Start here

```bash
git fetch
git checkout nobara
git pull --ff-only
npm install
```

`nobara` now holds everything released up to **1.34.0** plus this file (`main` was merged into it
on the Omarchy machine; nothing was force-pushed). Every commit pushed to `nobara` from the Nobara
machine is already in it, so the pull is a fast-forward. **If it refuses, there is local work that
was never pushed:** look at it before doing anything else.

The AppImage on the Nobara machine is a build of `3d825fd` (1.33.1's code). To test what follows,
download `Clarity.AppImage` from the v1.34.0 release, or `npm run dist`, which deploys to
`~/Apps/Clarity` there.

## What was released while you were away

Three releases, all cut and published from the Omarchy machine, each with a website post.

### 1.33.0 (2026-12-20): Nobara support
PR #34, the work done on Nobara: the Gaming Setup card on any Linux desktop, the missing-gamescope
warning, the GPU's Vulkan level, OpenGL offered to Steam games, KDE Plasma colours, the tuning
report and power profile outside Omarchy.

- Checked on Omarchy before release: the old and new `omarchy.js` gave identical answers and
  identical `omarchy pkg add` commands; the Omarchy card, theme bridge, compact chrome default and
  window rules behaved as before.
- **Fixed during that check:** a Steam game with its own launch options (`-novid`) got
  `%command% -novid` back after OpenGL and MangoHud were both removed, in two of the four orders.
  The feature that inserts `%command%` records `insertedCommand`, hands it to the other feature if
  it leaves first, and the last one out removes it. The EGL feature you added later inherits this.
- Post: "Clarity now officially supports Nobara, as well as Omarchy".

### 1.33.1 (2026-12-22): older GPUs
PR #37, also your work: OpenGL by default below Vulkan 1.3, the Steam bulk button, the GPU check
without a display, EGL for native Steam games, OpenMW's preset, GOG registry values, Fallout 3 on
Intel, Steam tools skipped.

- Checked on Omarchy (NVIDIA RTX 4060 Ti plus an AMD iGPU, no `vulkaninfo` installed): `compatEnv`
  gives exactly what 1.33.0 gave, no `PROTON_USE_WINED3D`; no GPU note on the card; the Steam log
  scan finds nothing; GOG registry values written once on reflink copies of two real prefixes.
  ⚠️ Run twice within a few seconds the values are written again, because wineserver saves
  `system.reg` a moment after regedit exits. In real use a game runs in between. Harmless; do not
  "fix" a phantom rewrite.
- Jose confirmed afterwards that **Fallout 1 and Fallout 2 have both been played and work.**
- Post: "On an older graphics chip, Fallout stopped right after its launcher. Now it plays".

### 1.34.0 (2026-12-22): Diablo, DevilutionX, desktop shortcuts
PR #39, built on the Omarchy machine. **None of it has run on Nobara yet; that is the first job.**

1. **GOG registry values, read properly.** 1.33.1 only understood `HKEY_LOCAL_MACHINE` and
   lowercase `string`. Measured across 23 installed GOG games: roots also come as `HKLM`/`HKCU`,
   types as `String` (seven games), binary values as base64 of a hex string. Eleven games were
   getting none of their values, Diablo, Wolfenstein 3D, Daggerfall and Albion among them. Key-only
   actions now create the key, and count as present when Wine wrote only their subkeys (Wine never
   writes an empty parent key, which made Diablo rewrite one value every launch).
2. **Diablo + Hellfire (GOG) recipe** (`game-fixes.js` id `diablo`). The game finds its data
   through `Archives\DiabloCD` and without it asks for the CD in an empty dialog (item 1). Then
   GOG's `ddraw.dll` in `dx/` and `hellfire/`, a DirectDraw-to-Direct3D wrapper, draws a white
   rectangle on black under Wine; the recipe keeps Wine's own ddraw (`wrapperExceptions` plus
   `ddraw=b`). Recipes may now list several executables (`exe: [...]`), because GOG's launcher
   starts the games as children that inherit its environment.
   - Verified on Omarchy through the engine's own launch: the launcher floats at 532x358; the DX
     build reaches the Blizzard North intro; Hellfire's intro plays.
   - Not verified: clicking inside the launcher (no input into Wine windows from a session), and
     **"Diablo (Classic)"**: the root `Diablo.exe` opened no window with its own `ddraw.dll` and drew
     a tiled screen with Wine's. Worth a look on KDE, where nothing forces windows fullscreen.
   - Jose decided **Play opens GOG's launcher**, not the game directly.
3. **Launchers float on Hyprland.** A game window titled Launcher, Setup or Configuration floats at
   its own size (`LAUNCHER_RULE` in `omarchy.js`, applied after the window-mode rule so it wins).
   Hyprland only; KDE never fullscreened them.
4. **The "what starts" picker saves again.** `ensureSchema` ran only for a freshly created
   `library.db`, so older libraries lacked `launch_task_index` and every choice failed with "no such
   column". It runs on every open now. **The Nobara library is probably affected too**; the first
   start of 1.34.0 adds the column. The picker also no longer lists manuals and readmes (26 games
   did, 10 of them had a picker only because of it).
5. **A game on the desktop in one click.** The gamepage button adds the launcher to the desktop and
   the app menu together; the same click removes both, and the button shows the state. Also a
   right-click over any cover or list row, and Ctrl+D on a game in the palette. The three-way
   dialog is gone. Icon order: the game's icon, then cover, then logo. **Jose asked for this with
   KDE in mind: check it on the Plasma desktop**, including that Plasma runs the launcher without a
   trust prompt (the file is written executable; `gio` trust is GNOME's).
6. **DevilutionX** in Fan Games & Source Ports (`custom-installers.js` id `devilutionx`, data spec
   `diablo`). From the Linux AppImage, `devilutionx-linux-x86_64.appimage`, unpacked with
   `--appimage-extract`: run whole, its base folder is inside its mount, and `--data-dir` replaces
   the base folder and loses its own `devilutionx.mpq` (it then dies on a missing font). Unpacked,
   `usr/bin/devilutionx` finds its libraries through its runpath and its data beside itself, where
   DIABDAT.MPQ and Hellfire's four MPQs are linked. The `.tar.xz` was not used: its binary needs
   SDL2_image from the system. The Belzebub HD mod's own DIABDAT.MPQ is excluded by name.
   - Verified: installed by `installFromArchive` into a scratch folder, opened Hellfire's new-hero
     screen. Not verified: the full install from the app UI. **Try it on Nobara.**
7. `devilutionx` joined the game window classes (KWin screen picker, Hyprland rules).

Post: "Diablo + Hellfire asked for a CD in an empty box. Now it plays, and DevilutionX runs on the
copy you own".

## Also changed on the site and in the repo
- README: "the game manager for Omarchy and Nobara", with a "Where it runs" section. Manual §21b
  no longer says Omarchy alone, nor that a theme change waits for the next start.
- Website homepage: "Game Manager built for Omarchy and Nobara"; the theme card and the Omarchy page
  say the theme bridge works on KDE Plasma too. **Jose decided to keep the "2.0 in progress" tag.**
- `omarchy-features.md` names the release each Linux-wide feature shipped in.
- Belzebub (Diablo 1 HD Mod) renders 1920x1080 regardless of the screen; **Jose said to leave it**,
  the game's own menu fixes it. Its settings live in `Data/game_data/settings.chuj` (zlib: width,
  height as little-endian u32, then flags), for reference only.

## First things to do on Nobara
1. Start 1.34.0 once (adds the missing column), then run the list above: Diablo through the
   launcher, Diablo Classic, Hellfire; the desktop toggle on Plasma from all three places;
   DevilutionX installed from the app.
2. Report what was and was not verified, in a handoff in `docs/`, as these do.

## Decisions Jose made that still hold
- **Officially supported: Omarchy and Nobara.** Not "any Linux". Say it runs on most other recent
  Linux systems (glibc 2.34+), and that install buttons work on Fedora and Arch based ones.
- **Version numbering stays normal** (1.x), no 2.0 yet; the site's 2.0 tag stays anyway.
- **Fixes made for one machine must not change anything on a machine that works.** Gate on what was
  measured (`gpuLimited()`, Intel graphics, a recipe's executable), and make the fallback the old
  behaviour.

## Open, if Jose asks
- apt support for the Gaming Setup card (Ubuntu, Debian, Mint).
- Diablo Classic (see above).
- Fallout 3 on an Intel plus NVIDIA laptop is untested.
- Old draft PRs #28 and #29 are unrelated and untouched.

## Rules that still hold
- Work on `nobara`, open PRs to `main`. **Jose merges**, or tells you to; never push to `main` or
  force-push a shared branch.
- Releases and website posts are cut from the Omarchy machine. Leave a handoff in `docs/`.
- UI strings never name another distribution; the website and release notes may.
- Builds: check the glibc floor (no higher than GLIBC_2.34) and grep the asar for the headline
  before calling a build ready; never copy over a running AppImage.
