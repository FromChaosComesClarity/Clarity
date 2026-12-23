# To the Nobara machine, handoff

**Written 2026-12-23 on the Omarchy machine, for the next session on the Nobara machine** (Intel HD
4600, KDE Plasma 6.8, Nobara 44). It replaces the previous version of this file. It covers
everything since `docs/handoff-to-omarchy.md`, which was read and acted on here.

## Start here

```bash
git fetch
git checkout nobara
git pull --ff-only
npm install          # also fetches the new OpenBOR files, see below
```

`nobara` holds everything released up to **1.35.1** plus this file. If the pull refuses, there is
local work that was never pushed: look at it before anything else. Then install the v1.35.1
AppImage from the release, or `npm run dist`.

⚠️ On the Omarchy machine the local `nobara` branch was tracking `origin/main`, so a pull there
quietly brought nothing. `git branch -vv` shows it; `git branch -u origin/nobara` fixes it.

## What came out of your last handoff

- **The Diablo correction is published.** The 1.34.0 post, its homepage slide and the release notes
  now say Diablo's own menus are blank under Wine (bug 59782) and point to DevilutionX.
- **1.34.1** is your `gogGalaxyValues` fix, the recipe's corrected text and the `Clarity_old`
  shortcut fix. Checked on Omarchy by clicking with your XTest method: on 1.34.0's code DIABLO starts
  nothing; with the fix DIABLO, HELLFIRE and VIDEO SETTINGS all start.

## 1.34.2: Sanitarium (Legacy), GOG

The original game, which GOG renamed; not Sanitarium Enhanced (December 2026), which is untested.

- GOG ships `sanitarium.ini` with no `path`; its installer adds it with a `setIni` action.
  `applyGogScriptIni()` in `installer-engine.js` now does that for any GOG script: only files that
  exist, only missing keys.
- ⚠️ It makes a folder the script asks for only when one of those values names it. GOG's DOS games
  list a `cloud_saves/` which their DOSBox confs mount over the game, so creating it would move where
  a working game saves.
- Windows ScummVM starts with `--no-console`: its console window covered the game.

## 1.35.0: OpenBOR and SWOS United

### OpenBOR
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

### SWOS United
- `custom-installers.js` id `swosunited`: the native portable build, whose own `swosdata` makes the
  game data from the GOG copy of SWOS 96/97 (`convertData`, a new recipe field), only reading it.
- SWOS 2020's page now leads to SWOS United, so its entry has no link any more.

## What to test on Nobara

None of 1.34.2, 1.35.0 or 1.35.1 has run there.

1. **OpenBOR on the HD 4600:** any game, from a zip and from a bare `.pak`. Video is one scaled
   texture, so it should be light, but it has only run on an NVIDIA card. Check speed, sound, a
   controller, and that it opens fullscreen on Plasma.
2. **SWOS United**, installed from the app, with SWOS 96/97 installed first. It uses OpenGL; if it
   struggles, `--renderer=software` in Launch arguments is the thing to try.
3. **Sanitarium (Legacy)**, if it is in the library there.
4. The KDE screen picker with both: their classes, `openbor` and `swos.x86_64`, are in its list.

## Learned here

- **An intro is not a working game.** Diablo was published as fixed on the strength of its videos.
  Get past the menus and into play before saying something works.
- **Hyprland class patterns take no backslashes:** they go into a Lua string, where `\.` is an error
  that silently drops every rule using it. `applyWindowRules()` returning fewer than its total is the
  sign.
- **A background test keeps going after you think you stopped it.** One here opened and closed games
  on Jose's screen for twenty minutes. Check the process, not the intention.

## Decisions Jose made that still hold

- Officially supported: Omarchy and Nobara. The site keeps its "2.0 in progress" tag.
- Fixes for one machine must not change anything on a machine that works.
- Play opens GOG's launcher for Diablo. Belzebub is left alone.
- Emulators stay in EmuLatte. OpenBOR is in Clarity because its games are games, not ROMs.

## Open

- Diablo's blank menus (Wine), Diablo (Classic) asking for its CD.
- SWOS United's 2026/27 teams are a separate add-on and untried.
- apt support for the Gaming Setup card; Fallout 3 on an Intel plus NVIDIA laptop.

## Rules that still hold

- Work on `nobara`, open PRs to `main`. Jose merges, or tells you to. Never push to `main` or
  force-push a shared branch.
- Releases and website posts are made on the Omarchy machine. Leave a handoff in `docs/`.
- UI strings never name another distribution; the website and release notes may.
- Before calling a build ready: glibc no higher than GLIBC_2.34, and grep the asar for the change.
