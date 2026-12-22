# Back to the Omarchy machine, handoff

**Written 2026-12-22 on the Nobara machine, after reading `docs/handoff-to-nobara.md`.** Jose needed
the Omarchy machine for other work, so this covers only what was done here: the Diablo checks that
handoff asked for, and the fix they led to. The desktop-shortcut and DevilutionX-from-the-app checks
were not reached (Jose confirmed DevilutionX and Belzebub themselves play, on both machines).

## Diablo's launcher opened nothing, on both machines: fixed

Jose found every button in GOG's Diablo launcher dead except Exit, on Nobara and on Omarchy. A
`WINEDEBUG=+process` trace of a click on DIABLO showed why: the launcher started
`ERROR\DX\Diablo.exe`. It builds each button's command from the game's folder, read from
`HKLM\Software\GOG.com\Games\1412601690` value `path`, and "ERROR" is what it gets when the value is
missing. The key existed in the prefix but was empty.

Galaxy writes those values on Windows for every game, outside any `goggame-<id>.script`, so neither
1.33.1 nor 1.34.0 wrote them. `injectGogRegistry` did, but only in the Installer window's setup flow,
which headless installs never go through.

**The fix** (`installer-engine.js`, `gogGalaxyValues()` feeding `gogScriptRegistry()`): before every
GOG launch, Galaxy's own values are added to the list of values to write when missing, in both
registry views: `path` (no trailing backslash; the launcher appends `\DX\...`), `gameID`,
`productID`, `gameName`, and from the primary play task `exe`, `exeFile`, `workingDir`. A game with no
script now gets these too.

**Verified on Nobara**, clicking the launcher through X11's test extension (python-xlib), after the
values were written by the new code with the game's own Proton:

- DIABLO starts `...\Diablo\DX\Diablo.exe`: the Blizzard intro plays.
- HELLFIRE starts `...\Diablo\Hellfire\hellfire.exe`: its intro plays.
- VIDEO SETTINGS starts `...\DX\dxcfg.exe`: GOG's DirectX configuration window opens.
- The launcher itself opens at its own size on KDE.

Not verified on Omarchy. It is a registry write gated on nothing but a GOG game being launched, the
same path 1.33.1 already uses, so the check there is the Diablo launcher's buttons, and one other
GOG game still starting.

## Diablo's menus are white: not fixed

Jose found that DIABLO from the launcher plays the Blizzard intro and then shows a white window, and
closing it opens another. Both machines had only ever checked as far as the intro. Measured on
Nobara, with the game's own sound working throughout:

- Videos (Blizzard logo, Tristram intro) play; every DiabloUI screen, starting with the title, is
  pure white.
- Still white with: Wine's ddraw on OpenGL (the recipe), Wine's software renderer
  (`HKCU\Software\Wine\Direct3D` `renderer=gdi`), a 640x480 Wine desktop, and **cnc-ddraw 7.1.0.0**
  (MIT, FunkyFr3sh) beside the DX build, confirmed loaded as native by `+loaddll`, with its OpenGL
  renderer and with its GDI renderer.
- So it is not the DirectDraw implementation. Not yet looked at: whether the DX build reads its UI
  art (the menus come from the MPQs through Storm/DiabloUI, the videos through Smacker).

Everything tried was undone: GOG's `dx/ddraw.dll` restored (same hash), cnc-ddraw's files removed,
the registry experiments reverted. Jose plays Diablo through DevilutionX, which works on both
machines, and Belzebub.

## Diablo (Classic): still open

The launcher now starts it, but the original 1996 executable then asks for the Diablo CD. Tried on
Nobara, none of which fixed it:

- Its own root `ddraw.dll` (`ddraw=n,b`): no window at all, the same as on Omarchy.
- Wine's ddraw (`ddraw=b`, what the recipe sets): renders correctly, and shows the CD prompt.
- A `D:` drive mapped to the game folder and marked `cdrom` (the Road Rash recipe's method), with
  `DiabloCD` and `DiabloInstall` already pointing at the folder: still the CD prompt. It probably
  also checks the disc's volume label. Not pursued, and the experiment was undone.

The DX build and Hellfire are the versions most people play, so this is a known gap, not a blocker.

## State of the branch

`nobara` has the fix on top of 1.34.0 and this file. No version bump yet: whether it ships as 1.34.1
is Jose's call. An AppImage of it is deployed on Nobara (`~/Apps/Clarity`).

## Learned here

- **python-xlib's XTest can click inside Wine's X11 windows** under XWayland on KDE, from a script.
  Find the window by `_NET_WM_NAME` and `map_state == 2` (viewable), translate to root
  coordinates, then `xtest.fake_input`. It made the launcher testable without a person.
- **Never pass a dummy Proton path to `regeditCommand`.** With no runtime it falls back to the
  system Wine, which starts upgrading the Proton prefix (it popped a Wine Mono installer on Jose's
  screen once, on Fallout 3's prefix; that prefix was rebuilt).
