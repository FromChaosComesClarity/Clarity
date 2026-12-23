# Releasing Clarity 1.33.1, handoff

**Written 2026-12-22 on the Nobara machine, for the session on the Omarchy machine**, where
releases are cut and the website is published from. Jose asked whether the work done on Nobara
since 1.33.0 is ready to release from there. It is, once Omarchy has had the short check below and
Jose has merged.

## Where things stand

- **PR #37, `nobara` → `main`: "Clarity 1.33.1".** Open, mergeable, six commits on top of main:
  `3f5b9ca` OpenGL default · `7080d59` docs · `0d55fc2` version bump to 1.33.1 (package.json and
  the metainfo line, dated 2026-12-21) · `a47f51f` EGL for native Steam games · `64ed248` OpenMW
  preset · `3d825fd` GOG registry values, Fallout 3, Steam tools. The PR description has a section
  per change.
- **Jose merges.** Never merge or push to main yourself.
- **Other open PRs:** #36 (README and manual: built for Omarchy and Nobara) does not conflict with
  #37, checked with `git merge-tree`. #28 and #29 are older and unrelated.
- The AppImage Jose has been using on Nobara is a build of `3d825fd`. Its glibc floor: `clarity`
  GLIBC_2.25, `better_sqlite3.node` and `comet` GLIBC_2.34, same as every release.

## What 1.33.1 adds

Everything found by playing Jose's own library on the Nobara machine (Intel HD 4600, Vulkan 1.2,
Mesa 26.3, KDE Plasma 6.8). Facts for the release notes; write them the way Jose's memory there says.

1. **OpenGL by default on a GPU below Vulkan 1.3.** Every Vulkan path Proton has for Direct3D fails
   on such a chip, the D7VK/D8VK layers for Direct3D 7 and 8 included, not only DXVK. Windows games
   Clarity launches now get `PROTON_USE_WINED3D=1` there automatically, unless the game's own
   variables set it. Found with Fallout 1 and 2 (GOG and Steam), whose high-resolution patch died
   right after the "Play / Setup" launcher.
2. **One click for Steam games.** The Gaming Setup card's GPU note offers "Use OpenGL for my Windows
   Steam games" for every installed Steam game with a Proton prefix. Written into Steam's launch
   options only while Steam is closed; a game with its own `PROTON_USE_WINED3D` is left alone.
   Steam's own tools (Proton builds, runtimes) are skipped; an earlier build of this button wrote to
   them, and those options are taken back at the next sync.
3. **The GPU check no longer needs a display.** `vulkaninfo` failed outright when X refused its
   connection, so the report said "unknown" and the OpenGL default and offers never fired. It now
   runs with no display, where it still lists every device.
4. **Native Steam games that cannot open a window.** Steam runs native Linux games in Steam Linux
   Runtime 1.0, whose old SDL found no matching GLX visual on this machine: Forsaken Remastered quit
   with `Couldn't find matching GLX visual`. `SDL_VIDEO_X11_FORCE_EGL=1` fixes it. Clarity reads
   SDL's message from Steam's `logs/console-linux.txt`, names the game, and offers the variable in
   its launch options. MangoHud, OpenGL and EGL share one launch-options line in any order.
5. **OpenMW's preset fits the GPU.** GOG's OpenMW ships a high-end `settings.cfg` (shadows
   everywhere, distant terrain, groundcover, 64 lights, forced shaders) and froze on the HD 4600.
   On a GPU below Vulkan 1.3 those are turned down when Clarity first copies the file in; a file
   that already exists is never edited.
6. **GOG install-script registry values, for every GOG game.** Clarity still never runs
   `goggame-<id>.script` (it can execute bundled programs), but now writes its `setRegistry` values
   before launch when they are missing, with HKLM Software keys mirrored under WOW6432Node as GOG's
   32-bit installer would. Fallout 3's launcher said "does not appear to be installed" without
   `Installed Path`.
7. **Fallout 3 recipe on Intel graphics.** The game quits before its intro when Direct3D reports an
   Intel adapter. On Intel hosts only, Wine reports an NVIDIA card in the game's own prefix.
8. A silent D7VK/D8VK unload is diagnosed as the Vulkan limit, not as the Xalia "No displays
   available" message that follows it.

## Verified on Nobara

- Fallout 1 (GOG): the game keeps running with OpenGL and dies within seconds without it; the
  Interplay intro played fullscreen.
- Fallout 3 (GOG): after the registry value, the launcher shows Play; after the Intel recipe, the
  Bethesda intro plays.
- Forsaken Remastered: runs inside Steam's runtime container with EGL (intro plays); the scan finds
  it by name in Steam's real log; the dialog draws with the right text and button.
- OpenMW: with the preset turned down, a new game ran 50 seconds in the Imperial Prison Ship, where
  it froze before. Frame rate not measured.
- The launch-options editor: all 144 add/remove orders of MangoHud, OpenGL and EGL, on lines with
  and without the player's own options, give the file back byte for byte. Removing OpenGL from
  Steam's tools was tested on copies of Jose's real games.db and localconfig.vdf.
- Release checks on the build of `3d825fd`: glibc as above; `steam-glx`, `applyGogScriptRegistry`,
  `setOpenMWSettings`, `gpuLimited`, `steam-proton-games` all found in the asar.
- Jose played: Fallout 1, the OpenGL-switched Unity games (Star Racer, SIGNALIS, Wizordum, New Star
  GP, Old School Rally), Forsaken, Repose and Road Rash after the Steam settings below.

Not verified: the bulk Steam button pressed on the real Steam config (Jose pressed it; its results
were read back and were right, apart from the tools, now fixed).

Update 2026-12-22, after the release: Jose confirmed that Fallout 1 and Fallout 2 have both been
played under OpenGL and work.

## Check on Omarchy before merging

Almost everything above is gated on a GPU below Vulkan 1.3, so on Omarchy it should not run at all.
Two parts run on every host and are worth one look there:

- **GOG registry values.** Launch any installed GOG Windows game and read its launch log: a game
  whose script has registry actions logs `wrote N registry value(s) from GOG's install script` once,
  and nothing on later launches. The game must still start.
- **The Steam log scan.** Clarity reads `~/.local/share/Steam/logs/console-linux.txt` at startup.
  With no GLX failure in it, nothing should appear.
- And that the Gaming Setup card on Omarchy shows no GPU note (its GPU reports Vulkan 1.3 or newer).

## Not code, but learned (for support answers and the post)

- **Steam games on an old GPU need settings in Steam itself**, and Steam applies changes made in its
  own Properties window immediately, even while running. Clarity can only write them while Steam is
  closed.
- **Road Rash 30th Anniversary's videos are MP4.** Valve's Proton 9 shows colour bars, then slanted,
  miscoloured frames once Steam has fetched converted copies. GE-Proton plays them: Properties →
  Compatibility → Proton-GE Latest. Clarity does not set Steam's compatibility tool.
- **Repose** (GameMaker) needs OpenGL like other Direct3D 11 games, and only offers 640x360 on a
  1024x768 screen because it scales by whole numbers. That is the game.
- **A Plasma panel restarted from an old terminal hands every app a dead X login.** After a logout
  or KWin restart, Jose's XP-theme `install.sh` ran `kstart plasmashell` from a terminal that still
  held the old `XAUTHORITY`; Clarity and Steam, opened from that panel, could not open X windows
  ("Unable to open a connection to X", Wine's "No displays available"). Fixed in that script (it now
  restarts the panel through systemd, repo `xp-plasma-theme`). Not a Clarity bug, but the symptom
  looks like one.

## Release steps

1. `git fetch`, check out `nobara`, `npm install`, run it, and do the Omarchy check above.
2. Tell Jose PR #37 is ready. **Jose merges.**
3. Tag `v1.33.1` on the merge commit, build from the tag, and run `docs/omarchy-handoff.md` rule 1:
   glibc no higher than GLIBC_2.34, and the headline in the asar, for example
   `grep -ac gpuLimited dist/linux-unpacked/resources/app.asar` and
   `grep -ac steam-glx dist/linux-unpacked/resources/app.asar`, both non-zero.
4. `gh release create v1.33.1`, notes in the style of v1.33.0.
5. The website, if Jose wants a post for a point release; ask. The 1.33.0 post already announced
   Nobara support, and this release is what made Jose's own Nobara library play.
6. Add the version to the "On every Linux desktop" entries in `omarchy-features.md` that say "after
   1.33.0".
