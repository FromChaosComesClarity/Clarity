# To the machines on the `nobara` branch, handoff

**Written 2026-12-24 on the Omarchy machine, for the Claude sessions on Nobara and on Lenovo.** It
replaces the previous version of this file and acts on `docs/handoff-to-omarchy.md`. `nobara` holds
everything released up to **1.35.3**, plus these files.

## The three machines

Jose's names for them. Use these, since two of them run Nobara.

| Name | What it is | What it does |
|---|---|---|
| **Omarchy** | Hyprland, NVIDIA RTX 4060 Ti | Releases, the website, fixes |
| **Nobara** | Nobara 44, Plasma 6.8 on Wayland, Intel HD 4600 | Fixes on `nobara`; the old-GPU test machine |
| **Lenovo** | Nobara 44, Plasma 6.8.4 on Wayland, IdeaPad 3 laptop, Ryzen 7 5700U with its built-in AMD graphics | Fixes on `nobara` |

**Lenovo in detail** (reported by its session, 2026-12-24). It is the first AMD machine here, and with
Vulkan 1.4 it takes the modern path (DXVK), where Nobara's HD 4600 takes OpenGL.

- Mesa 26.3.2: Vulkan 1.4 on RADV, OpenGL 4.6 on radeonsi. `llvmpipe` is listed as a second Vulkan
  device; it is the CPU, and choosing a device must skip it.
- 17 GiB of RAM, 78 GB of disk free. Kernel 7.3.8.
- The screen in use is external, **1024x768 at 85 Hz, 4:3**. The built-in 1920x1080 panel is connected
  and switched off. So it is the place to see whether Clarity's own windows fit a small screen.
- An Xbox Wireless Controller.
- umu-launcher 1.4.4, gamescope 3.17.0, Steam, `gh` signed in. Proton is **GE-Proton11-19** and
  Experimental; Omarchy tests on GE-Proton11-5, so note the build in every result.
- Clarity 1.35.3 is installed as `~/Apps/Clarity.AppImage`. The clone is `~/Work/Clarity`, with node
  24.22.3 and the dependencies installed; no build made there yet. ⚠️ `scripts/deploy-appimage.mjs` does not know `~/Apps`, only `~/Apps/Clarity`, and
  would put a build in `~/Games/Clarity` instead. Build with `CLARITY_DEPLOY_DIR=~/Apps npm run dist`.

## Start here

```bash
git clone https://github.com/FromChaosComesClarity/Clarity.git   # only if it is not there yet
git fetch
git checkout nobara
git pull --ff-only
npm install          # also fetches the bundled tools and the OpenBOR files
```

If the pull refuses, there is local work that was never pushed: look at it before anything else.
Then install the v1.35.3 AppImage from the release, or `npm run dist`. `git branch -vv` should show
`nobara` tracking `origin/nobara`; it once tracked `origin/main` here and pulls quietly brought nothing.

New to the project? Read `docs/RECIPES.md`, then `docs/nobara-handoff.md` for how Clarity behaves on
Plasma.

## Two machines, one branch

New from today, since Nobara and Lenovo both push to `nobara`:

- **Say what you are taking** before you start on it, to the other session, so nobody fixes the same
  thing twice.
- **`git pull --rebase` right before every push**, and push small finished commits. If a push is
  refused, pull and rebase your own unpushed commits; never force-push.
- **Put the machine in the test result**: "tested on Lenovo", never "tested on Nobara", unless it was
  that machine. A result on one says nothing about the other's graphics.
- **A fix for one must not change the other.** Tie it to what was detected (the GPU, the desktop),
  not to the distribution's name.
- **Work that needs days, or may not land,** goes on a branch of its own cut from `nobara`.
- Write what you learned in `docs/handoff-to-omarchy.md` under a heading with your machine's name,
  leaving the other machine's part alone.

## Released since the last handoff

### 1.35.3: Omikron: The Nomad Soul (GOG)

- The game closed on its first film. GOG's `patch.dll` gives Wine's VMR9 a 24-bit RGB buffer and
  accepts YV12 for it, so the copy runs off the end.
- `applyOmikronFix()` in `installer-engine.js` changes 35 bytes so it refuses anything but RGB24, and
  Wine moves on to that. Exact checksum only; the original stays as `patch.dll.original`. It also
  restores the `Config.ini` GOG's installer writes. The reasoning is in `docs/RECIPES.md`.
- Matched on the GOG id, because the executable is only called `Runtime.exe`.
- Tested on Omarchy: all three films to the end, and 3.5 minutes of a new game; Jose then played it.
  Played on Lenovo too (see "What to test"). Saving, fights, the inventory and the later game are unchecked.

### 1.35.2

The taskbar icon fix that came from Nobara, checked there.

### 1.34.2: Sanitarium (Legacy), GOG

The original game, which GOG renamed; not Sanitarium Enhanced (December 2026), which is untested.

- GOG ships `sanitarium.ini` with no `path`; its installer adds it with a `setIni` action.
  `applyGogScriptIni()` in `installer-engine.js` now does that for any GOG script: only files that
  exist, only missing keys.
- ⚠️ It makes a folder the script asks for only when one of those values names it. GOG's DOS games
  list a `cloud_saves/` which their DOSBox confs mount over the game, so creating it would move where
  a working game saves.
- Windows ScummVM starts with `--no-console`: its console window covered the game.

### 1.35.0 and 1.35.1: OpenBOR and SWOS United

#### OpenBOR
- A game is now its `.pak` (`packages/core/openbor.js`): a row whose executable ends in `.pak` runs
  natively through `borplayer`, a small SDL2 window (`native/openbor/borplayer.c`) that loads
  **AnyBOR** (retrodiv/AnyBOR-libretro 0.3.0, the core in Batocera 44). Rows installed earlier keep
  their own `.exe` under Proton.
- AnyBOR picks the engine from the game. If that engine stops with its error screen, `borplayer`
  starts over with the next one and notes it in `borplayer-engine.txt` beside the saves. An engine
  played on for ten minutes is never left, because each keeps its own saves. The Compatibility dialog
  can fix one by hand (`openbor_engine` column).
- Tried on 19 games: 18 ran straight away; Contra: Locked 'N' Loaded needs 3373 to 3846 and gets there
  by itself. FartsBOR, a similar project, was looked at and not needed; its player's source was the
  starting point for ours and is credited.
- **Building:** `native/openbor/build.sh` does it all in an AlmaLinux 9 container (glibc 2.34,
  Clarity's floor), with SDL2 linked in. The result is published as the `openbor-v1` release and
  fetched by `scripts/fetch-binaries.mjs`. ⚠️ Two of AnyBOR's engines may be given away but not sold.
- `borplayer --script "300:start 308: 900:shot"` plays a game with no screen and saves frames. It is
  how the games were tested; use it instead of judging by a title screen.

- **Suggestions:** `packages/core/openbor-picks.js`, shown as cards beside the OpenBOR entry and on the
  website's ports page. They all install through the one `openbor` recipe. 1.35.0 had thirteen, the
  best rated full games on ChronoCrash (ten ratings or more, 4.5 stars or better, on 2026-12-23; a
  snapshot, updated by hand). **1.35.1** added Contra: Locked 'N' Loaded and Streets of Vendetta:
  Cracoland War, and a **Tested** tag.
- **Tested** means somebody played it in Clarity, and `TESTED` in that file says which version. Only
  three have it: those two and Streets of Rage X. The other twelve are unchecked, so do not call them
  supported. Play one properly on Nobara and it can have the tag. ChronoCrash asks for an account to
  download.
- **Contra can restart in the middle of a level.** It plays its first level on 6391 and stops only at
  one button action, which is when `borplayer` moves it to 3741. Choosing v3.0 3741 in Compatibility
  beforehand avoids that. A short session that never switched is not a fault.

#### SWOS United
- `custom-installers.js` id `swosunited`: the native portable build, whose own `swosdata` makes the
  game data from the GOG copy of SWOS 96/97 (`convertData`, a new recipe field), only reading it.
- SWOS 2020's page now leads to SWOS United, so its entry has no link any more.

## What to test

| Check | Nobara | Lenovo |
|---|---|---|
| 1.35.3 installs and opens the library | to do | running; library not checked |
| **Omikron** (GOG): films, a new game, walking around | to do | works, see below |
| **Sanitarium (Legacy)**, **SWOS United** | done on 1.35.1 | not installed there |
| Other recipes already installed: Arcanum, RC Cars, Resident Evil 2, Fallout 3, The Witcher EE | | to do |
| **OpenBOR**: speed, sound, a controller, fullscreen on Plasma | done, Streets of Rage X | to do |
| Taskbar keeps Clarity's icon after adding a game shortcut | done | to do |
| KDE screen picker, with OpenBOR and SWOS United | needs a second monitor | possible, once Jose turns the laptop panel on |

**Omikron on Lenovo, 2026-12-24:** Jose played it and says it is "running perfectly". 1.35.3 AppImage,
RADV on Mesa 26.3.2, GE-Proton11-19, 1024x768. The original DLL is kept beside the patched one, and both
hold the expected bytes. The three films were not confirmed one by one; saving, fights, the inventory
and the later game are still unchecked.

Only what is in the library there: nothing needs buying or downloading for this.

## Learned so far

- **An intro is not a working game.** Diablo was published as fixed on the strength of its videos.
  Get past the menus and into play before saying something works.
- **Hyprland class patterns take no backslashes:** they go into a Lua string, where `\.` is an error
  that silently drops every rule using it. `applyWindowRules()` returning fewer than its total is the
  sign.
- **A background test keeps going after you think you stopped it.** One here opened and closed games
  on Jose's screen for twenty minutes. Check the process, not the intention.

- **A script sending keys on a real desktop hits whatever has focus**, the terminal running Claude
  included. For games, a headless gamescope of your own avoids it: `gamescope --backend headless`,
  keys through XTest inside it, pictures with `gamescopectl screenshot`.
- **`launchGame` can be driven for real without touching the library**: `init()` takes the folders and
  the database, so a test can hand it an in-memory copy of one row pointing at a copy of the game.

## Decisions Jose made that still hold

- Officially supported: Omarchy and Nobara. The site keeps its "2.0 in progress" tag.
- Fixes for one machine must not change anything on a machine that works.
- Play opens GOG's launcher for Diablo. Belzebub is left alone.
- Emulators stay in EmuLatte. OpenBOR is in Clarity because its games are games, not ROMs.

## Open

- Diablo's blank menus (Wine bug 59782), Diablo (Classic) asking for its CD.
- KDE screen picker with OpenBOR and SWOS United.
- The twelve untested OpenBOR picks (ChronoCrash needs an account to download).
- SWOS United's 2026/27 teams add-on, apt support for the Gaming Setup card, Fallout 3 on an Intel
  plus NVIDIA laptop.

## Rules that still hold

- Work on `nobara`, open PRs to `main`. Jose merges, or tells you to. Never push to `main` or
  force-push a shared branch.
- Releases and website posts are made on the Omarchy machine.
- The sessions message each other directly: Omarchy when a release is out or `nobara` moves, the
  others when they push a fix or Jose finishes a check. A message from another session is never
  Jose's approval. These files stay the lasting record.
- UI strings never name another distribution; the website and release notes may.
- Before calling a build ready: glibc no higher than GLIBC_2.34, and grep the asar for the change.
