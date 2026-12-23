# Back to the Omarchy machine, handoff

**Written 2026-12-22 on the Nobara machine, after working through `docs/handoff-to-nobara.md`.**
Read this first. Jose's first job on the Omarchy machine is **correcting the website**: the 1.34.0
post says Diablo + Hellfire now plays, and it does not, not properly, on either machine.

## 1. The website correction (do this first)

The 1.34.0 post is titled "Diablo + Hellfire asked for a CD in an empty box. Now it plays, and
DevilutionX runs on the copy you own". The first half is wrong. What is true, measured on Nobara and
confirmed by Jose on Omarchy:

- **The original Diablo and Hellfire do not play properly under Wine/Proton.** After the intro
  videos, the game's own menus (title screen, main menu, hero selection) draw as a blank white
  screen on current Wine/Proton, black on older ones. Sound works, and the menus still respond
  blind (the selected item repaints under the mouse or arrow keys), but nobody can play that way.
- **It is an upstream Wine fault, not Clarity's:** Wine bug 59782, "Diablo (GOG): Menu screen is
  completely white, though functional", filed 2026-05-21, still UNCONFIRMED. A Wine developer on it:
  "I'm not sure this is really a regression as I don't think Diablo's menu has ever worked
  correctly" (the old DirectDraw redraw problem, Wine bug 2082). GOG forum threads report the same:
  the menu is invisible under Wine and you navigate blind.
  http://bugs.winehq.org/show_bug.cgi?id=59782
- **What does work, on both machines (Jose played them):** **DevilutionX** from Fan Games & Source
  Ports, running the Diablo and Hellfire data from the GOG copy Clarity installed, menus and all; and
  the **Diablo 1 HD Mod (Belzebub)**. DevilutionX is the way to play it, and the forum threads say so
  too.
- **What 1.34.0 and this branch did fix:** the "insert the CD" empty box (registry values), the
  white rectangle from GOG's DirectDraw wrapper (Wine's own ddraw), and, on this branch, GOG's
  launcher opening nothing at all (section 2). Those were real faults. Fixing them led to the menus,
  which no fix reaches.

So the correction amounts to: the original game starts and plays its videos, but its menus are blank
under Wine, an upstream bug; play Diablo and Hellfire through DevilutionX, which Clarity installs
from your own copy. Wording is Jose's; the facts above are what was measured. Also check the 1.34.0
release notes on GitHub, which may make the same claim.

**Already corrected in the app on this branch:** the Diablo recipe's text on the Recipes page now
says the menus stay blank under Wine and points to DevilutionX (`game-fixes.js`, id `diablo`).

## 2. Diablo's launcher opened nothing, on both machines: fixed

Every button in GOG's Diablo launcher except Exit did nothing, on Nobara and on Omarchy. A
`WINEDEBUG=+process` trace of a click on DIABLO showed the launcher starting `ERROR\DX\Diablo.exe`:
it builds each command from `HKLM\Software\GOG.com\Games\1412601690` value `path`, and "ERROR" is
what it gets when that is missing. The key existed but was empty.

Galaxy writes those values on Windows for every game, outside any `goggame-<id>.script`, so 1.33.1
and 1.34.0 never wrote them. `injectGogRegistry` did, but only in the Installer window's setup
flow, which headless installs never go through.

**The fix** (`installer-engine.js`, `gogGalaxyValues()` feeding `gogScriptRegistry()`): before every
GOG launch, when missing, in both registry views: `path` (no trailing backslash; the launcher
appends `\DX\...`), `gameID`, `productID`, `gameName`, and from the primary play task `exe`,
`exeFile`, `workingDir`. A game with no install script gets these too.

**Verified on Nobara** by clicking the launcher from a script (see section 6): DIABLO starts
`...\Diablo\DX\Diablo.exe` (Blizzard intro), HELLFIRE starts `...\Hellfire\hellfire.exe` (its intro),
VIDEO SETTINGS starts `...\DX\dxcfg.exe` (GOG's DirectX configuration window). **Verified on
Omarchy 2026-12-23**, clicking the same way: on 1.34.0's code DIABLO started nothing; on this branch
DIABLO, HELLFIRE and VIDEO SETTINGS each start their program, a second launch writes no values, and
Missile Command: Recharged still starts after getting its own.

## 3. Diablo's menus: everything tried

On Nobara (HD 4600, Proton-GE 11 and Proton 9), all with the game's sound working:

| Tried | Result |
|---|---|
| Wine's ddraw on OpenGL (the recipe) | white menus |
| Wine's software renderer (`HKCU\Software\Wine\Direct3D` `renderer=gdi`) | white menus |
| A 640x480 Wine virtual desktop | white menus, in a 640x480 box |
| cnc-ddraw 7.1.0.0 (MIT) beside the DX build, loaded as native (`+loaddll`), OpenGL renderer | white menus |
| cnc-ddraw, GDI renderer | white menus |
| Proton 9.0, on a copy of the prefix | black menus |

Bundling cnc-ddraw was considered and dropped: it changes nothing here. Everything was undone: GOG's
`dx/ddraw.dll` restored (same hash), cnc-ddraw's files removed, registry experiments reverted, the
Proton 9 test run on a throwaway copy of the prefix.

**Diablo (Classic)** (the root `Diablo.exe`) is a separate case: the launcher now starts it, but it
asks for the CD. A `D:` drive mapped to the game folder and marked `cdrom` did not help; it probably
checks the disc label. Not pursued. Its own `ddraw.dll` gives no window at all, as on Omarchy.

## 4. State of the branch

`nobara`, pushed, on top of 1.34.0:

- `0bdbe4c` Write Galaxy's own registry values before a GOG launch
- the recipe's corrected text, the AppImage choice for shortcuts, and this handoff

Shipped as 1.34.1 on 2026-12-23; the 1.34.0 post and release notes were corrected the same day. If it ships, the release notes are the
launcher fix plus the honest Diablo note. Release steps as always: Jose merges, tag, build from the
tag, glibc no higher than GLIBC_2.34, grep the asar (`gogGalaxyValues`, `_old`). An AppImage of the branch is
deployed on Nobara (`~/Apps/Clarity`).

Not done from `handoff-to-nobara.md`: installing DevilutionX from the app UI. Jose confirmed
DevilutionX itself plays on both machines.

## 4b. The desktop shortcut on Plasma: verified

Checked on Nobara (KDE Plasma 6.8, Wayland) with Forsaken Remastered:

- The launcher lands in `~/Desktop` and `~/.local/share/applications` together, valid
  (`desktop-file-validate` silent), mode 755, `metadata::trusted` set. On the desktop it shows the
  game's cover as its icon and its name below.
- **No trust prompt:** opened through `kioclient exec` (the same KIO path and checks as a
  double-click), it started Clarity straight away on Forsaken's page, with the gamepage desktop
  button shown as on.
- Jose toggled it from all three places, the gamepage button, a right-click on the cover, and Ctrl+D
  in the palette (off, on, off): both files gone at the end, both folders changed in the same
  second. Only the final state was read, not each step.

**Fixed while testing:** the launcher's executable came from the first `Clarity*.AppImage` in the
app folder, and the deploy step keeps `Clarity_old.AppImage` beside the new one. Directory order is
not alphabetical, so a shortcut could have pointed at the old build. `suiteExecutable()`
(`desktop-descriptor.js`) now prefers `Clarity.AppImage` exactly, never takes an `_old` or backup
copy, and otherwise behaves as before. This also covers the menu entries and the Couch autostart,
which use the same function.

## 5. Other things from this Nobara session

- **Leftover Wine processes.** Jose saw old ones in btop (a Road Rash among them). Road Rash runs
  through Steam, so that one was Steam's. Two were from Claude's own test runs (umu wrappers waiting
  on a closed Wine session) and were stopped. Nothing Clarity-launched was found lingering; worth a
  look only if it recurs with a game Clarity started.

## 6. Learned here

- **python-xlib's XTest can click inside Wine's X11 windows** under XWayland on KDE: find the window
  by `_NET_WM_NAME` with `map_state == 2`, translate to root coordinates, `xtest.fake_input`. It made
  the launcher testable without a person.
- **Never send keys that way.** A key goes to whatever has focus; when the game did not, Escape
  landed in the terminal running Claude Code and interrupted it, twice. Mouse movement is safe.
- **Never pass a dummy Proton path to `regeditCommand`.** With no runtime it falls back to the
  system Wine, which starts upgrading the Proton prefix (it once popped a Wine Mono installer on
  Fallout 3's prefix, which was rebuilt).
- **Test a different Proton on a copy of the prefix.** Proton 9 on an 11 prefix says "Removing newer
  prefix" and rebuilds it, dropping its registry values.
