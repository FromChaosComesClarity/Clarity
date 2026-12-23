'use strict';
/*
 * OpenBOR games worth starting with, shown in the catalogue under the entry that installs any of
 * them. The first thirteen are not our taste: the best rated full games on ChronoCrash, the engine's
 * own community, with at least ten ratings and 4.5 stars or better on 2026-12-23, in the order that
 * site ranks them. Demos and templates are left out. The rest are here because they were played in
 * Clarity and liked.
 *
 * Every link is the game's own page, never a file: authors update these, and the page is theirs.
 * TESTED names the ones somebody has really played in Clarity, and what was played. A game that is
 * not in it may well run, but nobody has checked; one that misbehaves can be given another engine.
 */
const CC = 'https://www.chronocrash.com/forum/resources/';
const PICKS = [
    ['Streets of Rage X', 'Kratus', 4.93, 75, 'All three Streets of Rage games as one, with a deeper fighting system.', 'https://fgames9000.itch.io/streets-of-rage-x'],
    ['Streets of Rage 2X', 'Kratus', 4.96, 27, 'The game Streets of Rage X grew out of.', 'streets-of-rage-2x.80/'],
    ['Double Dragon Reloaded Alternate', 'magggas', 4.88, 26, 'The Lee brothers, with a good deal of wrestling thrown in.', 'double-dragon-reloaded-alternate.45/'],
    ['Street Fighter 89', 'danno', 4.77, 30, 'Named after what Final Fight was nearly called: Metro City needs saving again.', 'street-fighter-89.133/'],
    ['Ultimate Double Dragon', 'Mr.Q!', 4.81, 21, 'Double Dragon by the author of Art of Fighting: Beats of Rage Remix III.', 'ultimate-double-dragon.58/'],
    ['Golden Axe Returns', 'ZVitor', 4.73, 22, 'Heroes from the whole Golden Axe series.', 'golden-axe-returns.259/'],
    ['Avengers United Battle Force', 'O Ilusionista', 4.79, 19, 'Built on the Data East arcade game, with much more of everything.', 'avengers-united-battle-force.43/'],
    ['Marvel Infinity War', 'ZVitor', 4.85, 13, 'A hundred Marvel characters to play as.', 'marvel-infinity-war.138/'],
    ['Teenage Mutant Ninja Turtles: Rescue Palooza', 'mersox', 4.79, 14, 'Everyone from the series, to be rescued from Shredder.', 'teenage-mutant-ninja-turtles-rescue-palooza.47/'],
    ['World Heroes Supreme Justice Extra', 'magggas', 4.79, 14, 'The fighting game\u2019s cast in a beat \u2019em up of their own.', 'world-heroes-supreme-justice-extra.30/'],
    ['He-Man', 'ABK', 4.64, 11, 'Masters of the Universe, played across a map of Eternia.', 'he-man.235/'],
    ['Silver Night\u2019s Crusaders', 'Crimsondeath', 4.50, 12, 'A new story in the world of Castlevania.', 'silver-nights-crusaders.3/'],
    ['Justice League Legacy', 'ZVitor', 4.60, 10, 'A large DC world and more than seventy characters.', 'justice-league-legacy.35/'],
    ['Contra: Locked \u2018N\u2019 Loaded', 'Bloodbane', 4.00, 7, 'Run and gun instead of a brawler, with twelve weapons and a motorbike.', 'contra-locked-and-loaded.11/'],
    ['Streets of Vendetta: Cracoland War', 'Felipe B. Silva', null, 0, 'Streets of Rage meets Vendetta, in the streets of S\u00e3o Paulo.', 'https://gamejolt.com/games/StreetsofVendetta/877470'],
];
const TESTED = {
    'Streets of Rage X': 'Beta 36',
    'Contra: Locked \u2018N\u2019 Loaded': 'the 2013 .pak',
    'Streets of Vendetta: Cracoland War': 'the 2024 version',
};

function source(by, page) {
    const add = 'then add the file here.';
    if (page.includes('itch.io')) return { name: `${by} on itch.io`, url: page, hint: `Free. Choose the Windows and Linux download, ${add}` };
    if (page.includes('gamejolt.com')) return { name: `${by} on Game Jolt`, url: page, hint: `Free. Choose the download, ${add}` };
    return { name: `${by} on ChronoCrash`, url: CC + page, hint: `Free, but the site asks for an account to download. Take the PC version, ${add}` };
}

// Shaped like a catalogue entry, so each gets the same card, search and Add button. They all
// install through the one OpenBOR recipe, which names a game from what is inside its download.
function picks(recipe) {
    return PICKS.map(([title, by, rating, votes, blurb, page]) => ({
        ...recipe, title, blurb, pick: { rating, votes, tested: TESTED[title] },
        source: source(by, page),
    }));
}

module.exports = { picks };
