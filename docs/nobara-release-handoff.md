# Releasing Clarity with official Nobara support, handoff

**Written 2026-12-20 on the Nobara machine, for the session on the Omarchy machine** (Jose's main
development machine, where the website is published from and where Claude's memory holds how
Jose likes posts written). Read this, then `docs/omarchy-features.md` § "On every Linux desktop".

## What Jose asked for

Release the work on branch `nobara` as a new Clarity version, and announce on the website that
**Clarity now officially supports Nobara as well as Omarchy.** Jose prefers to publish from the
Omarchy machine; follow the memory you have there for how posts go on the site.

Clarity was born on Nobara and left it in August 2026, when the desktop was wiped for Omarchy. It
now has a second Nobara machine (an older PC, Intel HD 4600, KDE Plasma 6.8, Nobara 44) and was
developed and tested on it on 2026-12-20.

## Where things stand

- Branch `nobara`, pushed, two commits on top of main at 1.32.0, version not bumped:
  - `9c6cfb5` Gaming tools, GPU report and KDE colours on any Linux host
  - `a6fecc7` Offer OpenGL to Steam games that cannot start Direct3D
- `main` has not moved since the branch was cut. Nothing is merged; Jose merges.
- An AppImage of `a6fecc7` was built on Nobara and is what Jose has been using. Its glibc floor:
  `clarity` GLIBC_2.25, `better_sqlite3.node` and `comet` GLIBC_2.34. Same as Omarchy builds.

## What is new, for the release notes and the site

Facts, not copy. Write the words the way Jose's memory there says.

1. **Gaming Setup card, on any Linux desktop** (Control Panel → Desktop). Lists the tools Clarity
   uses (umu-launcher, DOSBox, Wine, gamescope, MangoHud, GameMode, winetricks, protontricks,
   Steam, 32-bit graphics drivers), says which are installed, and installs the missing ones through
   a terminal the user watches: `sudo dnf install` on Fedora and Nobara, `pacman` on Arch, Omarchy's
   own installers on Omarchy. Clarity never runs sudo itself. Tools that could do nothing on that
   system are left off the list (wmctrl on Wayland, pipx when umu-launcher is present).
2. **A missing gamescope is said out loud.** Recipes that need it (Inquisitor, The Way, Road Rash)
   used to run degraded in silence. Now the launch log records it, the Manager says so once per game
   with an Install button, and the Recipes page marks the recipe.
3. **Old graphics hardware is recognised.** Proton's Direct3D layers need Vulkan 1.3. On a GPU below
   that (Haswell and older Intel, for example) the card says Windows games will need OpenGL, and a
   game that fails that way is offered OpenGL instead of an unexplained crash.
4. **Steam games too.** On such a GPU, Unity games built for Direct3D 11/12 show their splash and
   quit, whether started from Steam or from Clarity. Clarity reads the log they leave, names them,
   and offers to put `PROTON_USE_WINED3D=1` into their Steam launch options (only while Steam is
   closed, or it restarts Steam when asked). MangoHud and OpenGL share the line correctly as
   `PROTON_USE_WINED3D=1 mangohud %command%`.
5. **Clarity wears your KDE Plasma colour scheme**, accent included, and follows it live when you
   change it in System Settings. Manager and Couch; the CRT face keeps its own look. Same rules as
   the Omarchy theme: the default on a fresh install, a "Wear …" button for everyone else.
6. **System tuning report and performance power profile while playing** now work outside Omarchy
   (the power profile wherever `powerprofilesctl` answers).
7. **Smaller:** KDE's Konsole (and GNOME's terminals) can now run installs; Control Panel cards are
   readable on light themes (they were a dark slab before, on every light theme).

## Verified on Nobara, and what was not

Verified on the real machine: the card and every package name (`dnf` names were checked one by one;
Nobara ships `winehq-staging`, not `wine`, and `dosbox-staging`); the install command running in
Konsole from inside the AppImage; the Vulkan report (HD 4600 reports 1.2); the power profile
switching and restoring; the KDE theme, including a live scheme switch; the missing-gamescope
dialog; gamescope itself running on this GPU (with a Vulkan test program). **Jose played Star Racer,
SIGNALIS, Wizordum, New Star GP and Old School Rally**, all of which crashed before and all of which
run after Clarity applied OpenGL. MangoHud showed on top of Star Racer under OpenGL. **Jose also played
The Way**, the recipe that runs a game inside gamescope, so gamescope works with a real game here.

The screen stayed unlocked through a controller session past the lock timeout on KDE (Jose).

Verified on Omarchy on 2026-12-20 (Omarchy 4, Hyprland), on the real machine:

- The old and new `omarchy.js` give identical answers to every question the app asks of them
  (tools, installers, tuning, terminal, power profile, geometry, describe), and identical
  `omarchy pkg add ...` commands with gamescope, MangoHud, umu and protontricks hidden from PATH.
- In a dev run: `gaming-stack-status` returns exactly `omarchy-status`'s answer; the card keeps its
  Omarchy title, text, Steam installer and tuning block; the theme bridge picks the Omarchy palette
  (Wearing gojira); compact chrome defaults on; 5/5 window rules applied; the missing-gamescope
  dialog draws and its button builds the `omarchy pkg add` command.
- Found and fixed there: with a game that already had Steam launch options of its own (`-novid`),
  adding OpenGL and MangoHud and taking both off again left `%command% -novid` behind in two of the
  four orders. The `%command%` one feature inserted is now handed to the other and removed by the
  last one out. All ten add/remove orders now give back the original file byte for byte.

On Nobara, Star Racer renders at its own 640x360 with bars on a 4:3 monitor; that is the game, not
Clarity. Games under OpenGL are slower than under Vulkan. Say "older GPUs can run them", not "run
them well".

## Release steps

1. `git fetch`, check out `nobara`, `npm install`, run it, and test the Omarchy surfaces above.
2. Open the PR `nobara` → `main` and tell Jose. **Jose merges**; never merge or push to main yourself.
3. Version: **1.33.0**. Jose decided (2026-12-20) to keep the usual numbering, not 2.0.0, even
   though the release matters more than most. Bump `package.json`, and add the line to `build/io.github.fromchaoscomesclarity.clarity.metainfo.xml`.
4. Build from the tag, then the two checks from `docs/omarchy-handoff.md` rule 1: glibc no higher
   than GLIBC_2.34, and the headline in the asar, for example
   `grep -ac gaming-stack-status dist/linux-unpacked/resources/app.asar` and
   `grep -ac steam-use-opengl dist/linux-unpacked/resources/app.asar`, both non-zero.
5. `gh release create`, notes in the style of the previous releases (v1.32.0: a headline section,
   short paragraphs, "Also fixed" bullets).
6. The website post, by Jose's request: **Clarity officially supports Nobara too.**

## Rules that still hold

- **UI strings never name another distribution.** Nothing added names Nobara or Omarchy in the
  app outside the Omarchy-only blocks. The website and release notes may name both.
- **Keep `omarchy-features.md` honest.** It already has the "On every Linux desktop" section; add
  the version number once released.
- On the Nobara machine, builds deploy to `~/Apps/Clarity` (`scripts/deploy-appimage.mjs`). The
  Omarchy machine's own folders still come later in that list, so nothing changes there.

## After 1.33.0 (for the next release)

**Superseded by `docs/release-1.33.1-handoff.md`**, which has the full list, what was verified, and
the release steps for 1.33.1. The notes below are kept as they were written.

Found on Nobara after 1.33.0 shipped, commit 'OpenGL by default for Windows games on a GPU below
Vulkan 1.3' on `nobara`, not yet in main:

**OpenGL by default on such a GPU.** Windows games Clarity launches use OpenGL automatically
   there, and the Gaming Setup card can set it for every Windows Steam game in one click. Found
   with Fallout 1 and 2 (GOG and Steam), whose high-resolution patch uses Direct3D 7/9 and died
   after the "Play / Setup" launcher. Verified: GOG Fallout keeps running with OpenGL and dies
   without it.

   It also fixes a bug: `vulkaninfo` failed outright when X refused its connection, so the GPU
   report said "unknown" and the OpenGL offer and default never fired. It now runs with no
   display. Suggested as 1.33.1.

**Native Steam games that cannot open a window.** Forsaken Remastered (native Linux) quit with
`Couldn't find matching GLX visual`: the old SDL in Steam's "Linux Runtime 1.0" container cannot set
up GLX on this machine. `SDL_VIDEO_X11_FORCE_EGL=1` fixes it (verified: the intro plays). Clarity
now finds SDL's message in Steam's console log and offers that variable in the game's launch
options, sharing the line with MangoHud and OpenGL.

**OpenMW on an older GPU.** GOG's high-end OpenMW preset froze it on the HD 4600. On a GPU below
Vulkan 1.3 Clarity now turns shadows, distant terrain, groundcover, lights and forced shaders down
when it first copies GOG's settings in; a settings file that already exists is left alone.

**GOG registry values, and Fallout 3.** Clarity now applies the registry values a GOG install
script would write (never the script itself) before launch when they are missing; Fallout 3's
launcher needed one. Fallout 3 also gets a recipe on Intel graphics: Wine reports an NVIDIA card,
or the game quits before its intro. Verified on the HD 4600: launcher shows Play, Bethesda intro
plays. The "OpenGL for my Windows Steam games" button no longer touches Steam's own tools (Proton,
runtimes), and takes back what it wrote to them.
