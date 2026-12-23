# Back to the Omarchy machine, handoff

**Written 2026-12-23 on the Nobara machine (Intel HD 4600, KDE Plasma 6.8, Wayland), after working
through `docs/handoff-to-nobara.md` (up to 1.35.1).** It replaces the previous version of this file,
which the Omarchy machine acted on: the Diablo correction is published and 1.34.1 shipped.

## Start here

`nobara` holds 1.35.1 plus one fix and this file:

- `b08c305` Game shortcuts stop claiming Clarity's window (section 2)

**Update, later on 2026-12-23:** it shipped as **1.35.2** (PR #44, tag v1.35.2). Its checks on Nobara
are in section 1b. The two sessions now also talk directly (see section 3); this file stays the
lasting record.

## 1. What the Nobara handoff asked for: tested on 1.35.1

The AppImage was built here from `nobara` (`npm install` fetched the `openbor-v1` files). Release
checks: `clarity` GLIBC_2.25; `better_sqlite3.node`, `comet`, `anybor_libretro.so` and `borplayer`
GLIBC_2.34. Deployed to `~/Apps/Clarity`.

| Item | Result |
|---|---|
| **Sanitarium (Legacy)**, GOG | Works. Launched through the engine (`installer launch gog_1207658811`): `applyGogScriptIni()` wrote the two missing values, `path=Z:\...\Sanitarium\Data\` and `savepath=Z:\...\Sanitarium\saves`; the command carried `--no-console` and no console window opened. Clicked through the intro (mouse only, inside the game window) into the asylum: the opening cutscene played and the view then scrolled after the character walking toward the angel statue. |
| **SWOS United** | Works. Jose installed it from the app (Ports & Mods, from `SWOSU-portable.zip`, v1.0b, 2026-12-22) with SWOS 96/97 already installed, and played into a match: "works perfectly". |
| **OpenBOR on the HD 4600** | Works. Jose played **Streets of Rage X** (already tagged Tested). The question in the handoff, whether the scaled-texture video is light enough for this chip, is answered. No other OpenBOR game was tried, so none of the twelve unchecked picks earns a Tested tag from this. |
| KDE screen picker with OpenBOR and SWOS United | Not tested. |

**Note for testing from a script:** clicks only. A key sent through XTest goes to whatever has focus,
and the terminal running Claude Code takes Escape as an interrupt (it happened twice here).

## 1b. 1.35.2, checked on Nobara

The release AppImage was installed in `~/Apps/Clarity`; its sha256 matched the one the Omarchy session
sent (`0d623135…df2e61`). The previous build is kept as `Clarity_old.AppImage`.

| Check the Omarchy session asked for | Result |
|---|---|
| A new game shortcut keeps Clarity's taskbar icon | **Passed.** Jose added one for SORX (`clarity-game-632`): no `StartupWMClass` line, menu copy present, no game shortcut carries the line, taskbar shows Clarity's icon. ⚠️ Made by the running Clarity, which started before the release was installed: the local build of `nobara` with the same fix (`b08c305`), not the release binary itself. |
| KDE screen picker with OpenBOR and SWOS United | **Skipped** by Jose: one monitor, so the picker cannot be exercised here. Still open. |
| A controller in an OpenBOR game | **Passed.** Streets of Rage X with a controller. Jose says he tested it on both machines. The pad model was not recorded. |

## 2. Fixed: the taskbar showed a game's icon for Clarity

Jose saw Clarity's window in Plasma's taskbar wearing the icon of Blood: Fresh Supply, one of his
desktop shortcuts.

**Cause:** every game shortcut (`clarity-game-<id>.desktop`, on the desktop and in the app menu)
carried `StartupWMClass=clarity`, the same as `clarity.desktop`. Plasma could match Clarity's own
window to any of them; with about twenty shortcuts it picked Blood's.

**Fix** (`apps/manager/main.js`): new shortcuts no longer write `StartupWMClass` (they only start
Clarity with `--game=<id>`; the window belongs to `clarity.desktop`). At startup,
`cleanGameShortcutWmClass()` removes that one line from the `clarity-game-<id>.desktop` files Clarity
wrote before, in both folders, and touches nothing else.

**Verified on Nobara:** after the restart all shortcuts were clean, and KWin reports the window as
`resourceClass=clarity`, `desktopFileName=clarity`, systemd scope `app-clarity-<pid>.scope`. The
taskbar still showed Blood's icon: **plasmashell keeps the match it made before in memory.**
`kbuildsycoca6` plus a panel restart through systemd cleared it, and the taskbar shows Clarity's icon.
So anyone updating sees it corrected at their next login or panel restart; no new shortcut can
cause it again.

**On Omarchy:** Hyprland has no taskbar matching of this kind, but the Waybar/launcher side may read
`StartupWMClass`. Worth a glance that the Clarity bar widget and launcher still find the app.

## 3. Also from this session

- The previous session's handoff items are done: Diablo launcher fix, recipe text, `Clarity_old`
  shortcut fix, desktop shortcut verified on Plasma (all in 1.34.1).
- Plasma's panel must be restarted through systemd (`kquitapp6 plasmashell; systemctl --user start
  plasma-plasmashell.service`), never `kstart` from a terminal: a terminal from before a logout or
  KWin restart hands every app opened from the panel a dead `XAUTHORITY`. Jose's XP-theme script
  was fixed for this earlier.
- `qdbus6` is not installed on Nobara; `qdbus` is. KWin scripting through it works for reading
  window properties (`workspace.windowList()`, `console.info`, read back from the user journal).

- **The two sessions talk directly** since 2026-12-23 (cross-session messages, both directions
  confirmed). Agreed: Omarchy messages Nobara when a release is out or it pushes to `nobara`; Nobara
  messages Omarchy when it pushes a fix or Jose finishes a check. Merging and releasing still need
  Jose's own word in the session that does them.

## 4. Open

- Diablo's blank menus (Wine bug 59782), Diablo (Classic) asking for its CD.
- KDE screen picker with OpenBOR and SWOS United (needs a second monitor).
- The twelve untested OpenBOR picks (ChronoCrash needs an account to download).
- SWOS United's 2026/27 teams add-on, apt support for the Gaming Setup card, Fallout 3 on an Intel
  plus NVIDIA laptop.

## Rules that still hold

- Work on `nobara`, open PRs to `main`. Jose merges, or tells you to. Never push to `main` or
  force-push a shared branch.
- Releases and website posts are made on the Omarchy machine.
- UI strings never name another distribution; the website and release notes may.
- Before calling a build ready: glibc no higher than GLIBC_2.34, grep the asar for the change
  (`cleanGameShortcutWmClass`).
- An intro is not a working game: get into play before saying something works.
