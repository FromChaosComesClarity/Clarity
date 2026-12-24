// ── Fixes for individual games ───────────────────────────────────────────────
// Most games that misbehave under Proton are fixed by something general: a shipped wrapper
// DLL that Wine was shadowing, a working directory, a missing runtime. Those belong in the
// engine, and they are there.
//
// This file is for the rest, the ones where the fix is knowledge about one specific game
// and nothing else will do. Every entry here was found the hard way, on a real machine,
// and the point of writing it down is that the next person never has to.
//
// A fix is one of three things, and an entry may carry any of them:
//   • env    , variables the game needs at launch. Applied every time it starts.
//   • settings, keys in the game's own configuration file. Written once, then left
//                alone: these are the user's files, and someone who changes a value back
//                meant to. Only keys we know are wrong get touched, never the whole file.
//   • wrapperExceptions, DLLs this game ships that must stay shadowed by the runtime's
//                own. The engine normally hands a game the wrapper it shipped with, which
//                is right nearly every time; a game listed here is one where that wrapper
//                cannot survive the runtime, so the exception has to be named.
//   • scale  , the fixed resolution a game of a certain age insists on. Games from the
//                mid-nineties ask the display to become 640x480 and draw into the corner
//                of anything larger. Named here, the launch is handed to gamescope, which
//                gives the game the small display it wants and scales the result up to
//                fill the screen. Ignored where gamescope is not installed: the game still
//                runs, just small.
//
// ⚠️ Nothing here fires on a guess. Each entry matches on the executable's own name, so a
// fix cannot land on a game that merely shares a folder or a title.
'use strict';

const fs = require('fs');
const path = require('path');

const FIXES = [
    {
        id: 'outrun2006',
        title: 'OutRun 2006: Coast 2 Coast',
        exe: 'or2006c2c.exe',
        // What the player sees when this is wrong, so a bug report can be matched to it.
        symptom: 'Starts to a white screen and appears to hang on the SEGA logo.',
        why:
            "The game's intro is a sequence of Bink logo videos, and under Proton it can sit " +
            "on the white SEGA frame for a minute or more before the menu appears, long " +
            "enough that everyone kills it first. OutRun2006Tweaks can skip the sequence " +
            "outright, which removes the wait and the thing that stalls in it. Its own " +
            "SingleCoreAffinity option is left alone: it is that mod's remedy for launch " +
            "freezes on multi-core machines and costs only load time.",
        // The mod is an ASI loader named dinput8.dll, which Wine shadows with its builtin
        // unless told otherwise. The engine's wrapper list covers this for every game; it is
        // named here too so the fix stands on its own if that list ever changes.
        env: { WINEDLLOVERRIDES: 'dinput8=n,b' },
        settings: [
            { file: 'OutRun2006Tweaks.ini', key: 'SkipIntroLogos', value: 'true', was: 'false' },
        ],
    },
    {
        id: 'biohazard2',
        title: 'Biohazard 2 / Resident Evil 2 (Classic REbirth)',
        exe: null,                       // matched by its patch DLL rather than an exe name
        requiresFile: 'ddraw.dll',
        symptom: 'Runs untranslated and stops at a Japanese error box, or crashes at once.',
        why:
            "Classic REbirth is a ddraw.dll wrapper sitting beside the game. Wine loads its " +
            "own builtin ddraw first, so the patch never runs. The override has to be n,b " +
            "rather than a bare n, the wrapper forwards what it does not implement to the " +
            "builtin, and with nothing behind it the game dies on a null pointer at 0x0.",
        // Handled generally by the engine's shipped-wrapper detection; recorded here so the
        // game appears in the list of what the suite knows how to fix.
        env: {},
        settings: [],
        handledBy: 'shipped-wrapper detection',
    },
    {
        id: 'arcanum',
        title: 'Arcanum: Of Steamworks and Magick Obscura (GOG)',
        exe: 'arcanum.exe',
        symptom: 'Closes the instant it is launched. No window, no error.',
        why:
            "GOG's build ships DDrawCompat as ddraw.dll, a wrapper that fixes this 2001 game " +
            "on modern Windows by hooking DirectDraw's own internals. The engine hands a game " +
            "the wrapper it shipped with, which is the right call for Classic REbirth and for " +
            "Quake's 3dfx driver, but DDrawCompat cannot survive those hooks under Wine and " +
            "takes the game down before a window appears. Wine's own ddraw runs Arcanum " +
            "properly, so this is the one game so far that has to keep it. Measured on this " +
            "machine, same prefix, same Proton build: with the shipped wrapper the game never " +
            "produced a window in 26 seconds; with Wine's builtin it ran with a visible " +
            "window for 22 of those 26. DDrawCompat.ini is left on disk untouched, so the " +
            "file is still there for anyone who wants it back on Windows.",
        wrapperExceptions: ['ddraw.dll'],
        // Named as well as excepted: the exception decides what the engine does not force,
        // and this says out loud which library the game is meant to run on.
        env: { WINEDLLOVERRIDES: 'ddraw=b' },
        settings: [],
    },
    {
        id: 'fallout3',
        title: 'Fallout 3 (GOG), on Intel graphics',
        symptom: 'The launcher says Fallout 3 is not installed; past that, the game closes before its intro.',
        why:
            "Two faults. GOG's installer records the install folder under Bethesda Softworks\\Fallout3, "
            + "and the launcher refuses to start without it; downloads that skip the installer never "
            + "write it (Clarity now applies the registry half of every GOG install script). Then the "
            + "game itself quits silently on an Intel graphics chip, a long-standing fault in its GPU "
            + "detection, and runs once Wine reports another vendor's card. Found on an HD 4600.",
        env: {},
        settings: [],
        handledBy: "the launcher's registry value, and a non-Intel GPU reported to the game on Intel hosts",
    },
    {
        id: 'diablo',
        title: 'Diablo + Hellfire (GOG)',
        // The launcher starts dx/Diablo.exe or hellfire/hellfire.exe as child processes, which
        // inherit its environment, so the launcher has to carry the fix too.
        exe: ['diablolauncher.exe', 'diablo.exe', 'hellfire.exe'],
        symptom: 'An empty box asking nothing; or a black screen with a white rectangle in the corner.',
        why:
            "Two faults. The game finds its own data through two registry values GOG's installer "
            + "writes, Archives\\DiabloInstall and DiabloCD; without them it looks for the CD and says so "
            + "in a box whose text never draws. GOG's script writes them as HKLM and HKCU, which Clarity's "
            + "reading of install scripts used to skip. Then the DX build and Hellfire ship GOG's own "
            + "ddraw.dll, a DirectDraw-to-Direct3D wrapper, and under Wine it draws one white rectangle "
            + "on black. Wine's own ddraw runs both. Measured on this machine, same prefix and Proton: "
            + "with the shipped wrapper, the white rectangle; with Wine's, the Blizzard North intro and "
            + "Hellfire's. GOG's launcher also needs the folder Galaxy records for every game, or none "
            + "of its buttons start anything. What no fix reaches: the game's own menus. Wine draws "
            + "them white, or black on older Wine, a long-standing Wine fault (bug 59782) that no "
            + "renderer or DirectDraw replacement changes. They still work blind, and the game plays "
            + "once past them, but DevilutionX, in Fan Games & Source Ports, runs this same copy with "
            + "menus you can see.",
        wrapperExceptions: ['ddraw.dll'],
        env: { WINEDLLOVERRIDES: 'ddraw=b' },
        settings: [],
        handledBy: "GOG's registry values and Galaxy's, and Wine's own DirectDraw; the menus stay blank under Wine",
    },
    {
        id: 'roadrash',
        title: 'Road Rash (1996, PC)',
        exe: 'roadrash.exe',
        symptom: 'Nothing happens at all, then a Fatal Error box, then it asks you to run Setup.',
        why:
            "Four faults in a row, each one hiding the next, and all of them come from " +
            "installing off the disc rather than through the disc's installer. The game " +
            "imports AWEMAN32.DLL, which lives in SETUP/ and which the Windows installer " +
            "copied into place; without it the import fails before a window exists. Then it " +
            "asks the display to become 640x480, which a modern multi-head setup refuses and " +
            "the game treats as fatal. Then it looks for a CD-ROM drive and finds none, " +
            "because the disc is now a folder. Then it looks for the install record the " +
            "setup program writes, one string under Electronic Arts\\RoadRash 95, and gives " +
            "up without it. All four are settled at launch, so the disc is all anyone needs.",
        env: {},
        settings: [],
        // 640x480 was the whole point in 1996 and it is not negotiable now, so the game gets
        // exactly that and gamescope makes it fill the screen. 1440 is three times 480, which
        // is why the pixels stay square on the display this was found on.
        scale: { w: 640, h: 480 },
        handledBy: 'AWEMAN32.DLL, a CD-ROM drive, the install registry value, and a 640x480 desktop',
    },
    {
        id: 'rccars',
        title: 'RC Cars (2002, GOG)',
        exe: 'rccars.exe',
        symptom: 'A small black square in the top-left corner, then the intro plays and it hangs for good.',
        why:
            "Two faults stacked, and the first one hides how ordinary the second is.\n\n" +
            "GOG ships this with its own wrapper set, dxcfg: ddraw.dll, d3d8.dll and " +
            "dinput8.dll reading one dxcfg.ini, where display=desktop makes the window the " +
            "size of the screen and scaling=fit scales the game up into it. The engine's " +
            "shipped-wrapper detection knew about ddraw and dinput8 but not d3d8, so the game " +
            "got two thirds of a set that only works whole: DirectDraw opened a 3440x1440 " +
            "window and Wine's own d3d8 drew 640x480 into the corner of it with no idea it " +
            "was meant to scale. That is the black square. It is fixed in the engine rather " +
            "than here, because nothing about it is particular to this game.\n\n" +
            "What is particular to this game is the intro. AutoRunIntro runs an in-engine " +
            "sequence before the menu, and under Proton it never ends: the picture goes black " +
            "and the game sits there, no crash, no error, nothing further written to its own " +
            "game_dbg.log. Measured on this machine, same prefix, same Proton build: with the " +
            "intro on it was still black and still stuck after five minutes, the log frozen on " +
            "the same line; with it off the main menu came up in about seventy seconds and the " +
            "game ran, cycling its track carousel and rendering a car. So the intro is turned " +
            "off and the game starts. Config.gm is the game's own file and only this one key " +
            "is touched, so anyone who wants the intro back has one number to change.",
        env: {},
        /*
         * ⚠️ Config.gm is not an ini. Its lines read `Set "Key"   value`, so this carries its
         * own match; the default key=value shape would quietly find nothing.
         */
        settings: [
            {
                file: 'Config.gm',
                key: 'AutoRunIntro',
                value: '0',
                was: '1',
                match: /^(\s*Set\s+"AutoRunIntro"\s+)1\s*$/mi,
            },
        ],
        handledBy: "the engine's shipped-wrapper detection, for the d3d8 half of GOG's dxcfg set",
    },
    {
        id: 'witcher1ee',
        title: 'The Witcher: Enhanced Edition (GOG)',
        exe: null,                       // handled at launch by app id, not by exe name
        symptom: 'Pressing Play does nothing at all. Past that, menus with no text in them.',
        why:
            "Two values GOG's installer writes and gogdl never does. Without InstallFolder under "
            + "HKLM\\Software\\CD Projekt RED\\The Witcher, both the launcher and witcher.exe give up "
            + "before drawing anything, the launcher exiting 0, which is why nothing reports a "
            + "failure. Past that the game starts and every string is missing, the main menu being "
            + "background art and nothing else: TextLanguage under HKCU\\Software\\CD Projekt RED\\"
            + "Witcher\\Settings chooses which Data/dialog_<id>.tlk the text comes out of, and unset "
            + "there is no text anywhere. Both are written into the prefix at launch, the language "
            + "taken from GOG's own .info and checked against the .tlk files on disk. It looks like "
            + "an ultrawide fault and is not one: 3440x1440, 2560x1440 and 1024x768 all draw the "
            + "same textless menu, so the player's resolution is left alone.",
        env: {},
        settings: [],
        handledBy: 'GOG install-folder and language registry values',
    },

    {
        id: 'inquisitor',
        title: 'Inquisitor (GOG)',
        exe: 'inquisitor.exe',
        symptom: 'The intro video plays, then the screen goes black and stays black.',
        why:
            "The game asks for an exclusive 1024x768 fullscreen mode. Under Proton that leaves a "
            + "black fullscreen window over the game, which keeps running underneath with nothing "
            + "visible: no crash, no error, the intro video and then black. Set to windowed it draws, "
            + "but the compositor stretches its 4:3 picture across the whole display. Given a "
            + "1024x768 display of its own in gamescope it takes its fullscreen mode happily, and "
            + "gamescope fits the result to the screen, pillarboxed. Integer scaling would not do "
            + "here: 1440 is not a whole multiple of 768, so the picture would stay at 1x in a box.",
        env: {},
        settings: [],
        scale: { w: 1024, h: 768, fit: true },
        handledBy: 'a 1024x768 display of its own, fitted to the screen',
    },
    {
        id: 'theway',
        title: 'The Way (GOG, Linux)',
        exe: null,                       // handled at launch by app id: its launcher is start.sh
        symptom: 'Opens in a small window though set to fullscreen, and the controller is scrambled: stick directions swapped, face buttons and triggers wrong, no d-pad, and the shoot trigger pauses.',
        why:
            "Two faults. A Java game on LWJGL 2, which asks the window manager for fullscreen with "
            + "the standard X11 request; LWJGL reports success, at the right resolution, while the "
            + "window stays a window, because Hyprland does not honour it. It is run in gamescope "
            + "at the resolution chosen in its own settings, which gives it a display of its own to "
            + "be fullscreen on, and a player who set it to windowed keeps a window. "
            + "Controllers it reads straight from the kernel, numbered in the kernel's order, while "
            + "its defaults are the Windows numbering of an Xbox pad. Most of that could be rebound, "
            + "but pause is fixed to button 7 (on a PS3 pad that is R2, which also shoots) and the "
            + "d-pad is read only as a hat, which a PS3 pad does not have. So the game runs behind "
            + "Clarity's controller relay, which hands it every pad as the same Xbox-layout pad, "
            + "built from each control's position and seen by this game only; its bindings are "
            + "translated to that layout once, keeping the player's own choices.",
        env: {},
        settings: [],
        handledBy: 'gamescope at the resolution set in the game, and the controller relay',
        needs: ['gamescope'],
    },
    {
        id: 'openmw',
        title: 'OpenMW (GOG)',
        exe: null,                       // handled at launch by app id, not by exe name
        symptom: 'Pressing Play opens nothing. The log says no content file was given.',
        why:
            "GOG sells OpenMW beside Morrowind with the whole game inside it, and ships the "
            + "configuration that tells OpenMW where that game is: openmw.cfg, listing "
            + "Morrowind, Tribunal and Bloodmoon and pointing at BaseGame. GOG's installer copies "
            + "it into Documents\\My Games\\OpenMW, which is where OpenMW reads it. gogdl only "
            + "downloads the files, so OpenMW started with an empty folder of its own, found no "
            + "game to load and quit before opening a window. The configuration is put in place "
            + "at launch, only the files that are missing, so the player's settings survive.",
        env: {},
        settings: [],
        handledBy: "GOG's OpenMW configuration, put where OpenMW reads it",
    },

    /*
     * The two below carry no `exe`, so they never match at launch. They are repairs big
     * enough to live in the engine rather than in a table of environment variables, and
     * each one is recognised there by its GOG application id, in isFalloutLondon and
     * isFalloutNewCalifornia. They are written down here because this list is what the
     * Control Panel shows, and a Recipe missing from it is a Recipe nobody knows exists.
     */
    {
        id: 'falloutnewcalifornia',
        title: 'Fallout: New California',
        exe: null,
        symptom: 'Every file downloads perfectly and the mod is simply not there when you play.',
        why:
            "GOG's installer is not only a copy: it runs finishing steps once the files have "
            + "landed, and nothing on Linux performed them. The download is complete and correct "
            + "and the game loads none of it. Those steps are now carried out at launch, against "
            + "the install you already have, so nothing needs downloading again.",
        env: {},
        settings: [],
        handledBy: "the finishing steps GOG's installer performs after the copy",
    },
    {
        id: 'falloutlondon',
        title: 'Fallout: London (One-click Edition)',
        exe: null,
        symptom: 'It installs, it starts, and none of London is in it.',
        why:
            "The same shape as New California, one game later. GOG's installer has finishing "
            + "steps and nothing on Linux ran them, so the plugin list was never written and the "
            + "game loaded the base game instead. Applied at launch now, repairing the install "
            + "in place.",
        env: {},
        settings: [],
        handledBy: "the finishing steps GOG's installer performs after the copy",
    },
    {
        id: 'omikron',
        title: 'Omikron: The Nomad Soul (GOG)',
        // Its executable is Runtime.exe, a name anything could have, so the engine knows this
        // one by its GOG id instead.
        exe: null,
        symptom: 'It starts, the Eidos logo is about to play, and the game closes.',
        why:
            "GOG's patch.dll plays the films through a picture buffer of its own that is always "
            + "24-bit RGB, and never says so. Wine's video renderer offers YV12 first, is "
            + "accepted, and writes past the end of a buffer that was never that shape. Measured "
            + "on one machine: a page fault at the same address on the first film, every run, on "
            + "GE-Proton11-5 and on UMU-Proton-10.0-4, with DXVK and with Wine's own Direct3D. "
            + "patch.dll is now made to refuse the formats it cannot hold, 35 bytes changed in "
            + "all, so Wine works down its list to RGB24: no fault, all three films play and a "
            + "new game runs. Turning the video library off also stops the crash, but takes "
            + "the films with it, the intro included. The original DLL is kept beside the new "
            + "one, and only the exact file GOG ships is ever changed.",
        env: {},
        settings: [],
        handledBy: "a repair to GOG's patch.dll at launch",
    },
];

// Everything the suite knows how to fix, for the Control Panel and the manual.
function listFixes() {
    return FIXES.map(f => ({
        id: f.id, title: f.title, symptom: f.symptom, why: f.why,
        handledBy: f.handledBy || 'per-game fix',
        // Tools the fix cannot work without. A pinned size is always gamescope's doing.
        needs: f.needs || (f.scale ? ['gamescope'] : []),
        wrapperExceptions: f.wrapperExceptions || [],
    }));
}

// Matched on the executable's own filename and nothing else. An entry without one, a game
// the engine already handles generally, recorded here so it shows up in the list, never
// matches, because a fix that fires on a shared filename like ddraw.dll would land on half
// the library.
function fixFor(resolvedExe) {
    if (!resolvedExe) return null;
    const exeName = path.basename(resolvedExe).toLowerCase();
    return FIXES.find(f => f.exe && [].concat(f.exe).includes(exeName)) || null;
}

// Variables to merge into the launch environment. Empty for a game with no fix, which is
// almost all of them.
function envFor(resolvedExe, installPath) {
    const fix = fixFor(resolvedExe, installPath);
    return fix && fix.env ? { ...fix.env } : {};
}

// Write the settings a game needs, once. Returns what changed so the caller can say so.
//
// ⚠️ Only rewrites a key that still holds the exact value known to be wrong. A player who
// has set it to something else, or the mod author who changes the default, is left alone,
// and a second call after the first does nothing.
function applySettings(resolvedExe, installPath) {
    const fix = fixFor(resolvedExe, installPath);
    if (!fix || !fix.settings || !fix.settings.length) return { applied: [], fix: fix ? fix.id : null };

    const dir = (resolvedExe && path.dirname(resolvedExe)) || installPath;
    const applied = [];
    for (const s of fix.settings) {
        const file = path.join(dir, s.file);
        let text;
        try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }

        /*
         * The default shape is an ini line, `key = value`, which covers everything here so
         * far. A game whose configuration is not an ini supplies its own `match` instead: RC
         * Cars' Config.gm reads `Set "AutoRunIntro"   1`, which the default would never find.
         * Silently failing to match is the worst outcome for a writer whose whole contract is
         * to be a no-op when the value is already right, because it looks identical.
         *
         * ⚠️ A custom match needs exactly one capture group, holding everything up to but not
         * including the value: the replacement below keeps $1 and writes the new value after
         * it, which is what stops this rewriting the key or the spacing around it.
         */
        const wrong = s.match instanceof RegExp
            ? s.match
            : new RegExp(`^(\\s*${s.key}\\s*=\\s*)${s.was}\\s*$`, 'mi');
        if (!wrong.test(text)) continue;                     // already right, or deliberately different
        try {
            /*
             * ⚠️ Put the carriage return back. These are Windows files and nearly all of them
             * are CRLF, but the `\s*$` that lets the match tolerate trailing spaces eats the
             * \r along with them, so a plain `$1value` replacement rewrites that one line as
             * LF and leaves every other line CRLF. A game that parses its own config by hand,
             * which is every game old enough to need a fix in here, is exactly the kind to
             * mind. Verified against RC Cars' Config.gm, which is CRLF throughout.
             */
            const fixed = text.replace(wrong, (m, pre) =>
                `${pre}${s.value}${m.endsWith('\r') ? '\r' : ''}`);
            fs.writeFileSync(file, fixed, 'utf8');
            applied.push(`${s.file}: ${s.key} = ${s.value}`);
        } catch {}
    }
    return { applied, fix: fix.id };
}

// Shipped wrapper DLLs this game must NOT be handed, lowercased. The engine asks before it
// decides to override anything, so a game with no entry keeps the normal behaviour.
function wrapperExceptions(resolvedExe, installPath) {
    const fix = fixFor(resolvedExe, installPath);
    return new Set((fix && fix.wrapperExceptions ? fix.wrapperExceptions : []).map(n => n.toLowerCase()));
}

// The resolution a game is pinned to, for the launcher to scale up. Null for everything
// that can size itself, which is almost everything.
function scaleFor(resolvedExe) {
    const fix = fixFor(resolvedExe);
    return fix && fix.scale ? { ...fix.scale } : null;
}

module.exports = { listFixes, fixFor, envFor, applySettings, wrapperExceptions, scaleFor, FIXES };
