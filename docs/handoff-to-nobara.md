# Back to the Nobara machine, handoff

**Written 2026-12-22 on the Omarchy machine, for the next session on the Nobara machine** (the
older PC: Intel HD 4600, Vulkan 1.2, Mesa 26.3, KDE Plasma 6.8, Nobara 44). Read this first, then
`docs/omarchy-features.md` § "On every Linux desktop" for what the code does.

## Start here

```bash
git fetch
git checkout nobara
git pull --ff-only
npm install
```

`nobara` was fast-forwarded to `main` on the Omarchy machine, so it now holds everything released
plus this file. Every commit pushed to `nobara` before today is already in it, so the pull is a
fast-forward. **If it refuses, there is local work that was never pushed:** look at it before doing
anything else.

The AppImage on the Nobara machine is a build of `3d825fd`, which is 1.33.1's code minus docs. To
run the released build instead, download `Clarity.AppImage` from the v1.33.1 release, or
`npm run dist`, which deploys to `~/Apps/Clarity` there.

## What happened on Omarchy since the last handoff

### 1.33.0, released 2026-12-20
- PR #34 merged. Tested on Omarchy before release: the old and new `omarchy.js` gave identical
  answers and identical `omarchy pkg add` commands; the Omarchy card, theme bridge, compact chrome
  default, window rules (5/5) and the missing-gamescope dialog behaved as before.
- **Fixed there:** a Steam game with its own launch options (`-novid`) got `%command% -novid` back
  after OpenGL and MangoHud were both removed, in two of the four orders. The feature that inserts
  `%command%` now records `insertedCommand`, hands it to the other feature if it leaves first, and
  the last one out removes it. That fix is in `steam-launch-options.js` and the EGL feature added
  on Nobara inherited it.
- Website post: "Clarity now officially supports Nobara, as well as Omarchy".

### 1.33.1, released 2026-12-22
- PR #37 merged after the check the release handoff asked for. Results on Omarchy (NVIDIA RTX 4060
  Ti plus an AMD iGPU, no `vulkaninfo` installed):
  - `compatEnv` gives exactly what 1.33.0 gave: no `PROTON_USE_WINED3D`. `gpuLimited()` is false,
    `vulkanStatusSync()` is `unknown`. `gradeVulkan` grades a Vulkan 1.4 summary `ok` and a
    Haswell 1.2 one `old`.
  - The Gaming Setup card shows no GPU note; the startup Steam log scan finds nothing (no GLX line
    in `console-linux.txt`) and no dialog opens.
  - **GOG registry values, tested on reflink copies of two real prefixes** (Morrowind GOTY, 10
    values with WOW6432Node mirrors; Shadows: Awakening, whose script uses `/` in its key name):
    written once, nothing on the next run. ⚠️ Run twice within a few seconds it writes them again,
    because wineserver saves `system.reg` a moment after regedit exits and `regHas` reads the file.
    In real use a game runs in between, so this only costs a regedit on a very fast relaunch.
    Harmless, but worth knowing before anyone "fixes" a phantom rewrite.
  - Twelve installed GOG games here have `setRegistry` actions; all parse into sensible keys.
- Release notes are on the v1.33.1 release. The metainfo line is dated 2026-12-21, a day before the
  actual release. Cosmetic; fix it in the next version bump only if you touch that file anyway.
- Website post: "On an older graphics chip, Fallout stopped right after its launcher. Now it
  plays", covering the OpenGL default, the Steam button, Forsaken, Fallout 3 and OpenMW. Jose
  confirmed afterwards that **Fallout 1 and Fallout 2 have both been played and work**; the post
  says so.

### Also merged
- PR #35 and #38: `omarchy-features.md` names the release each Linux-wide feature shipped in.
- PR #36: README subtitle "the game manager for Omarchy and Nobara", a "Where it runs" section, and
  manual §21b no longer says Omarchy alone, nor that a theme change waits for the next start (the
  app follows it live).
- Website: the homepage says "Game Manager built for Omarchy and Nobara"; the theme card and the
  Omarchy page say the theme bridge works on KDE Plasma too. **Jose decided to keep the "2.0 in
  progress" tag** on the homepage.

## Decisions Jose made that still hold

- **Officially supported: Omarchy and Nobara.** Not "any Linux". Say it runs on most other recent
  Linux systems (glibc 2.34+), and that the install buttons work on Fedora and Arch based ones.
- **Version numbering stays normal** (1.33.x), no 2.0 yet; the site's 2.0 tag stays anyway.
- **Fixes made for the Intel machine must not change anything on a machine that works.** Everything
  GPU-specific is gated on `gpuLimited()` (Vulkan below 1.3) or, for Fallout 3, on Intel graphics,
  and an unknown answer means "leave it alone". Keep new work to that rule: gate on what was
  measured, and make the fallback the old behaviour.

## Open, if Jose asks

- **apt support** for the Gaming Setup card (Ubuntu, Debian, Mint): the cheapest step towards
  supporting more distributions. Package names would need checking on a real Debian-family box.
- **Fallout 3 on an Intel plus NVIDIA laptop** is untested; the spoof would tell the game it has an
  old NVIDIA card, which should be harmless.
- Old draft PRs #28 and #29 are unrelated and untouched.

## Rules that still hold

- Work on `nobara`, open PRs to `main`. **Jose merges**, or tells you to; never push to `main` or
  force-push a shared branch.
- Releases and website posts are cut from the Omarchy machine. Leave a handoff in `docs/` and say
  what was verified and what was not, as the last two did.
- UI strings never name another distribution; the website and release notes may.
- Builds: check the glibc floor (no higher than GLIBC_2.34) and grep the asar for the headline
  before calling a build ready; never copy over a running AppImage.
