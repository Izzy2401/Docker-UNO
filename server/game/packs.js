'use strict';
/*
 * Pack registry — DLC-style packs modelled on Ubisoft UNO's DLC catalogue.
 *
 * Pack types:
 *  - deck      : replaces the base deck composition (only ONE deck pack at a time)
 *  - additive  : adds special cards / mechanics on top of the current deck
 *  - cosmetic  : table / card-back theme only
 *
 * House rules follow Ubisoft UNO's 8 combinable modifiers (6 classic + the two
 * added in the October 2025 update).
 */

const HOUSE_RULES = [
  {
    id: 'stacking',
    name: 'Stacking',
    desc: 'When a Draw card is played, the next player may play another Draw card to add to the penalty and pass it on.',
  },
  {
    id: 'sevenZero',
    name: '7-0',
    desc: 'Playing a 7 lets you swap hands with a player of your choice. Playing a 0 makes everyone pass their hands in the current direction.',
  },
  {
    id: 'jumpIn',
    name: 'Jump-In',
    desc: 'Hold a card identical (same colour + symbol) to the top discard? Slam it down out of turn and take over play.',
  },
  {
    id: 'forcePlay',
    name: 'Force Play',
    desc: 'If you draw a playable card, you must play it immediately.',
  },
  {
    id: 'noBluffing',
    name: 'No Bluffing',
    desc: 'Wild draw cards (+2/+4/+6/+10…) may be played freely — nobody can challenge you.',
  },
  {
    id: 'infiniteDeck',
    name: 'Infinite Deck',
    desc: 'When the draw pile and discard are both empty, a fresh deck is shuffled in instead of the game stalling. (On by default.)',
  },
  {
    id: 'drawToMatch',
    name: 'Draw to Match',
    desc: 'If you have no playable card, you must keep drawing until you draw one you can play.',
  },
  {
    id: 'skipNFlip',
    name: "Skip n' Flip",
    desc: 'While facing a draw penalty you may play a matching Skip to pass it along, or a Reverse to send it back. (Added to Ubisoft UNO Oct 2025)',
  },
  {
    id: 'drawAndPlay',
    name: 'Draw & Play',
    desc: 'After drawing cards or taking a penalty you may play a card on the same turn instead of losing it. (Added to Ubisoft UNO Oct 2025)',
  },
];

const DEFAULT_RULES = {
  stacking: false,
  sevenZero: false,
  jumpIn: false,
  forcePlay: false,
  noBluffing: false,
  drawToMatch: false,
  skipNFlip: false,
  drawAndPlay: false,
  infiniteDeck: true, // decks never run dry by default
};

const PACKS = {
  /* ------------------------------ deck packs ------------------------------ */
  classic: {
    id: 'classic',
    name: 'Classic',
    type: 'deck',
    tagline: 'The original 108-card deck',
    desc: 'The standard UNO deck: 4 colours, numbers, Skip, Reverse, Draw Two, Wild and Wild Draw Four.',
    locked: true,
  },
  flip: {
    id: 'flip',
    name: 'UNO Flip!',
    type: 'deck',
    tagline: 'Double-sided light & dark deck',
    desc:
      'Every card has two faces. Play a Flip card and the whole table switches to the Dark Side — ' +
      'Draw Five, Skip Everyone and Wild Draw Color replace the milder light-side actions.',
    source: 'Based on the UNO Flip! DLC / Mattel Flip! deck',
  },
  allWild: {
    id: 'allWild',
    name: 'All Wild!',
    type: 'deck',
    tagline: 'Everything is a wild card',
    desc:
      'A deck of nothing but wild-effect cards: Wild Skip, Wild Reverse, Wild Draw Two/Four, ' +
      'Wild Skip Two, Wild Targeted Draw Two and Wild Forced Swap. No colours to match — ever.',
    source: 'Based on Mattel UNO All Wild!',
  },
  noMercy: {
    id: 'noMercy',
    name: "Show 'Em No Mercy",
    type: 'deck',
    tagline: '168 cards. No survivors.',
    desc:
      'The brutal 168-card deck: coloured Draw Fours, Discard All, Wild Reverse Draw Four, Wild Draw Six/ Ten, ' +
      'Wild Color Roulette. Suggests strict stacking, Draw to Match, 7-0, Jump-In and the 25-card Mercy Rule (you can ' +
      'still customise rules after selecting it). Scoring starts at 1000.',
    source: "Based on the Show 'Em No Mercy DLC / Mattel deck",
    implies: {
      rules: { stacking: true, drawToMatch: true, sevenZero: true, jumpIn: true },
      stackingMode: 'strict',
      mercy: 25,
      targetScore: 1000,
    },
  },
  flex: {
    id: 'flex',
    name: 'FLEX!',
    type: 'deck',
    tagline: 'Power cards with a green-check flex side',
    desc:
      'Everyone gets a Power Card. Flip it green→red to FLEX a card for a stronger effect: numbers become wild, ' +
      'Draw Two becomes All Draw One, Reverse becomes Reverse Skip, Skip becomes Skip Everyone, Wild gains a ' +
      'targeted draw, Wild Draw Four can hit anyone. When all Power Cards are red they all reset to green. ' +
      'Power Flip modifiers hide on odd yellow/blue and even red/green numbers.',
    source: 'Based on the FLEX! DLC (2026)',
  },

  /* ---------------------------- additive packs ---------------------------- */
  party: {
    id: 'party',
    name: 'Party! Mania',
    type: 'additive',
    tagline: 'Point Taken, Wild Drawn Together, Wild Pile Up',
    desc:
      'Point Taken: everyone points at someone — draw cards equal to the fingers aimed at you (max 5). ' +
      'Wild Drawn Together: link two players so whenever one draws, the other draws the same. ' +
      'Wild Pile Up: a mini-pile circles the table — first player who cannot match it takes the whole pile.',
    source: 'Based on the Party! Mania DLC / Mattel UNO Party',
  },
  anniversary: {
    id: 'anniversary',
    name: '50th Anniversary',
    type: 'additive',
    tagline: 'Velvety black cards & the Wild 50/50',
    desc:
      'Restyles the deck in glossy black and adds the Wild 50/50: pick two players, assign Heads and Tails, ' +
      'toss the gold coin — the loser draws four. You still choose the colour that continues play.',
    source: 'Based on the 50th Anniversary DLC / Mattel premium set',
    cosmetic: 'blackCards',
  },
  rabbids: {
    id: 'rabbids',
    name: 'Rabbids',
    type: 'additive',
    tagline: 'Bwaaah!',
    desc:
      "Comin' Through: five cards rain on your opponents, then five more on everyone. " +
      'Explosive Results: the next player to draw any card draws at least four. ' +
      'Hurry Up!: 3-second turns for the next six turns. ' +
      'Wild Blue Yonder: cancels a draw penalty targeting you — otherwise acts as a Wild.',
    source: 'Based on the free Rabbids theme DLC',
  },
  justdance: {
    id: 'justdance',
    name: 'Just Dance',
    type: 'additive',
    tagline: 'Get down tonight',
    desc:
      'Cross-Fade: swap hands with the player opposite you. Get Down: everyone discards down to the smallest hand. ' +
      'Hot Number: non-number, non-theme cards cost you 1 extra card for the rest of the round. ' +
      'Just Dance Machine: hands out Experiment Cards that become +2 or +4 when played.',
    source: 'Based on the Just Dance theme DLC',
  },
  rayman: {
    id: 'rayman',
    name: 'Rayman',
    type: 'additive',
    tagline: 'Everybody dance now',
    desc:
      'Dragon: the dragon eats every hand, shuffles and redeals them. Escape: peek at all opponents’ hands for 15 seconds. ' +
      'Punching Things: deflect a draw penalty — the player who caused it draws double. Acts as a Wild otherwise. ' +
      'A Little Help: clones the effect of the card currently on top of the discard.',
    source: 'Based on the Rayman theme DLC',
  },
  fenyx: {
    id: 'fenyx',
    name: "Fenyx's Quest",
    type: 'additive',
    tagline: 'Blessed by the cursed gods',
    desc:
      'Each player is blessed by a god each round: Hephaistos (draw penalties −1), Athena (first Skip against you is ignored), ' +
      'Aphrodite (your first Skip each round steals a card), Ares (your first Draw card each round hits for +1). ' +
      'Typhon’s Trick curses a player to draw 1 at the start of their next two turns. ' +
      'Fenyx Power makes every other player discard a random card.',
    source: "Based on the Fenyx's Quest DLC",
  },
  valhalla: {
    id: 'valhalla',
    name: 'Valhalla',
    type: 'additive',
    tagline: 'Raid, plunder, sail',
    desc:
      'Wild Longboat: choose a colour and jettison up to three cards of that colour overboard. ' +
      'Wild Raid: choose a colour and a victim — they hand you a random card. ' +
      'Eivor’s Path: every third card you play earns you a card from the deck (cargo!).',
    source: 'Based on the Assassin’s Creed Valhalla DLC (simplified — board element not modelled)',
  },
  yara: {
    id: 'yara',
    name: 'The Call of Yara',
    type: 'additive',
    tagline: 'Pesos & guerrilla radio',
    desc:
      'Number cards you play earn Pesos. While you can afford it, you may pay Pesos instead of drawing a penalty. ' +
      'Wild Guerrilla Radio: broadcast chaos — each opponent either discards 2 cards or draws 2, at random.',
    source: 'Based on The Call of Yara DLC (simplified resource system)',
  },

  /* --------------------------- cosmetic packs ----------------------------- */
  nebula: {
    id: 'nebula',
    name: 'Nebula',
    type: 'cosmetic',
    tagline: 'Deep-space starfield',
    desc: 'A deep-space table with nebula glows and matching starfield card backs. Purely cosmetic.',
  },
  aurora: {
    id: 'aurora',
    name: 'Aurora',
    type: 'cosmetic',
    tagline: 'Northern lights over snow',
    desc: 'Northern-lights ribbons over an arctic night table, with teal-violet card backs. Purely cosmetic.',
  },
  beach: {
    id: 'beach',
    name: 'Sunset Beach',
    type: 'cosmetic',
    tagline: 'Golden hour by the sea',
    desc: 'A golden-hour beach sunset table with matching warm card backs. Purely cosmetic.',
  },
  sakura: {
    id: 'sakura',
    name: 'Sakura',
    type: 'cosmetic',
    tagline: 'Blossomfall at dusk',
    desc: 'A plum-pink blossomfall table with matching pink card backs. Purely cosmetic.',
  },
  neon: {
    id: 'neon',
    name: 'Neon City',
    type: 'cosmetic',
    tagline: 'Cyberpunk nights',
    desc: 'A neon-glow cyberpunk table with dark, neon-rimmed card backs. Purely cosmetic.',
  },
  royal: {
    id: 'royal',
    name: 'Royal Casino',
    type: 'cosmetic',
    tagline: 'Burgundy & gold',
    desc: 'Classic burgundy-and-gold casino felt with matching royal card backs. Purely cosmetic.',
  },
};

const DECK_PACKS = ['classic', 'flip', 'allWild', 'noMercy', 'flex'];
const ADDITIVE_PACKS = ['party', 'anniversary', 'rabbids', 'justdance', 'rayman', 'fenyx', 'valhalla', 'yara'];
const COSMETIC_PACKS = ['nebula', 'aurora', 'beach', 'sakura', 'neon', 'royal'];

const DEFAULT_SETTINGS = {
  mode: 'standard', // 'standard' | 'teams' (2v2)
  targetScore: 500,
  maxPlayers: 8,
  deckPack: 'classic',
  packs: [], // additive + cosmetic pack ids
  rules: { ...DEFAULT_RULES },
  turnTimer: 10, // seconds; 0 = off (idle players are auto-played)
  stackingMode: 'any', // 'any' | 'strict' (No Mercy forces 'strict')
};

function validateSettings(raw) {
  const s = { ...DEFAULT_SETTINGS, ...(raw || {}) };
  s.rules = { ...DEFAULT_RULES, ...((raw && raw.rules) || {}) };
  for (const k of Object.keys(s.rules)) s.rules[k] = !!s.rules[k];

  if (s.mode !== 'standard' && s.mode !== 'teams') s.mode = 'standard';
  s.targetScore = Math.min(10000, Math.max(50, parseInt(s.targetScore, 10) || 500));
  s.maxPlayers = Math.min(10, Math.max(2, parseInt(s.maxPlayers, 10) || 8));
  s.turnTimer = [0, 10, 15, 30, 60].includes(s.turnTimer) ? s.turnTimer : 0;
  if (!DECK_PACKS.includes(s.deckPack)) s.deckPack = 'classic';
  s.stackingMode = s.stackingMode === 'strict' ? 'strict' : 'any';

  const want = Array.isArray(raw && raw.packs) ? raw.packs : [];
  s.packs = [...new Set(want)].filter((p) => ADDITIVE_PACKS.includes(p) || COSMETIC_PACKS.includes(p));
  // Table themes are exclusive: if several cosmetic packs are sent, the last one wins.
  const lastTheme = [...s.packs].reverse().find((p) => COSMETIC_PACKS.includes(p));
  if (lastTheme) s.packs = s.packs.filter((p) => !COSMETIC_PACKS.includes(p) || p === lastTheme);

  // Pack-implied rules are seeded only when the deck pack changes (see Room.updateSettings),
  // never forced here — hosts may customise rules freely regardless of the selected pack.
  if (s.deckPack === 'noMercy') s.mercy = 25;
  return s;
}

/**
 * Seed pack-implied defaults when the deck pack changes (or on first set).
 * Never re-applied afterwards — hosts may customise rules freely.
 */
function applyPackImplies(settings, prevDeckPack) {
  const s = Object.assign({}, settings, { rules: Object.assign({}, settings.rules || {}) });
  if (s.deckPack === prevDeckPack) return s;
  const deck = PACKS[s.deckPack];
  const im = deck && deck.implies;
  if (im) {
    if (im.rules) s.rules = Object.assign({}, s.rules, im.rules);
    if (im.stackingMode) s.stackingMode = im.stackingMode;
    if (im.targetScore) s.targetScore = im.targetScore;
    if (im.mercy) s.mercy = im.mercy;
  } else if (prevDeckPack) {
    const prevIm = PACKS[prevDeckPack] && PACKS[prevDeckPack].implies;
    if (prevIm && prevIm.stackingMode) s.stackingMode = 'any';
  }
  return s;
}

function describeSettings(s) {
  const parts = [];
  const deck = PACKS[s.deckPack];
  parts.push(`Deck: ${deck ? deck.name : 'Classic'}`);
  const extra = s.packs.map((p) => PACKS[p] && PACKS[p].name).filter(Boolean);
  if (extra.length) parts.push(`Packs: ${extra.join(', ')}`);
  const on = HOUSE_RULES.filter((r) => s.rules[r.id]).map((r) => r.name);
  parts.push(`Rules: ${on.length ? on.join(', ') : 'classic'}`);
  parts.push(`First to ${s.targetScore}`);
  return parts.join(' · ');
}

module.exports = {
  HOUSE_RULES,
  DEFAULT_RULES,
  PACKS,
  DECK_PACKS,
  ADDITIVE_PACKS,
  COSMETIC_PACKS,
  DEFAULT_SETTINGS,
  validateSettings,
  applyPackImplies,
  describeSettings,
};
