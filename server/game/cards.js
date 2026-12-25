'use strict';
/*
 * Card model + deck builders.
 *
 * A card:
 *   { id, pack, color, kind, value, label?, points, flex? }
 *     color : 'red' | 'yellow' | 'green' | 'blue' | 'wild' | 'black'
 *             (+ flip dark-side colours: 'pink' | 'teal' | 'orange' | 'purple')
 *     kind  : 'number' | 'action' | 'wild'
 *     value : 0-9 | 'skip' | 'reverse' | 'draw2' | 'draw1' | 'draw5'
 *             | 'skipEveryone' | 'wild' | 'wildDraw2' | 'wildDraw4'
 *             | 'wildDrawColor' | 'flip' | 'wildReverseDraw4' | 'wildDraw6'
 *             | 'wildDraw10' | 'colorRoulette' | 'discardAll' | 'draw4'
 *             | 'pointTaken' | 'wildDrawnTogether' | 'wildPileUp'
 *             | 'wild5050' | 'cominThrough' | 'explosiveResults' | 'hurryUp'
 *             | 'wildBlueYonder' | 'crossFade' | 'getDown' | 'hotNumber'
 *             | 'danceMachine' | 'dragon' | 'escape' | 'punchingThings'
 *             | 'littleHelp' | 'typhonsTrick' | 'fenyxPower'
 *             | 'wildLongboat' | 'wildRaid' | 'wildGuerrillaRadio'
 *     flex  : { value } — FLEX! pack upgraded effect when power card flipped
 *
 * Flip! cards carry `sides: [lightFace, darkFace]`; the game selects the face
 * for the active side. Non-flip cards just have top-level face fields.
 */

const COLORS = ['red', 'yellow', 'green', 'blue'];
const DARK_COLORS = ['pink', 'teal', 'orange', 'purple'];

let uidCounter = 0;
function uid(prefix = 'c') {
  uidCounter += 1;
  return `${prefix}${uidCounter}`;
}

/* Points tables (Mattel/Ubisoft scoring) */
function pointsFor(kind, value, pack) {
  if (kind === 'number') return value;
  if (pack === 'flip') {
    const t = { draw1: 10, skip: 20, reverse: 20, flip: 20, draw5: 20, skipEveryone: 30, wild: 40, wildDraw2: 50, wildDrawColor: 60 };
    if (t[value] != null) return t[value];
  }
  if (kind === 'wild') return 50;
  return 20; // coloured action cards
}

function card(base) {
  const c = Object.assign({ id: uid(), pack: base.pack || 'classic' }, base);
  if (c.points == null) c.points = pointsFor(c.kind, c.value, c.pack);
  return c;
}

/* ------------------------------------------------------------------ */
/* Classic deck (108)                                                  */
/* ------------------------------------------------------------------ */
function classicDeck() {
  const deck = [];
  for (const color of COLORS) {
    deck.push(card({ pack: 'classic', color, kind: 'number', value: 0 }));
    for (let n = 1; n <= 9; n++) {
      deck.push(card({ pack: 'classic', color, kind: 'number', value: n }));
      deck.push(card({ pack: 'classic', color, kind: 'number', value: n }));
    }
    for (const v of ['skip', 'reverse', 'draw2']) {
      deck.push(card({ pack: 'classic', color, kind: 'action', value: v }));
      deck.push(card({ pack: 'classic', color, kind: 'action', value: v }));
    }
  }
  for (let i = 0; i < 4; i++) {
    deck.push(card({ pack: 'classic', color: 'wild', kind: 'wild', value: 'wild' }));
    deck.push(card({ pack: 'classic', color: 'wild', kind: 'wild', value: 'wildDraw4' }));
  }
  return deck;
}

/* ------------------------------------------------------------------ */
/* UNO Flip! deck — every card double-sided                            */
/* ------------------------------------------------------------------ */
function flipDeck() {
  // Map light colour -> dark colour (arbitrary but consistent pairing)
  const map = { red: 'pink', blue: 'teal', green: 'purple', yellow: 'orange' };
  const deck = [];

  const face = (pack, color, kind, value, extra = {}) =>
    Object.assign({ pack, color, kind, value, points: pointsFor(kind, value, pack) }, extra);

  const pushBoth = (light, dark) => {
    deck.push(card({ pack: 'flip', sides: [light, dark] }));
  };

  for (const color of COLORS) {
    const dark = map[color];
    // 0 (one each side-pair) — actually two of each number 1-9, one 0 per side logic:
    pushBoth(face('flip', color, 'number', 0), face('flip', dark, 'number', 0));
    for (let n = 1; n <= 9; n++) {
      pushBoth(face('flip', color, 'number', n), face('flip', dark, 'number', n));
      pushBoth(face('flip', color, 'number', n), face('flip', dark, 'number', n));
    }
    // actions
    pushBoth(face('flip', color, 'action', 'skip'), face('flip', dark, 'action', 'skipEveryone'));
    pushBoth(face('flip', color, 'action', 'reverse'), face('flip', dark, 'action', 'reverse'));
    pushBoth(face('flip', color, 'action', 'draw1'), face('flip', dark, 'action', 'draw5'));
    // two flip cards per colour (one on each side as the active face)
    pushBoth(face('flip', color, 'action', 'flip'), face('flip', dark, 'action', 'flip'));
    pushBoth(face('flip', color, 'action', 'flip'), face('flip', dark, 'action', 'flip'));
  }
  // wilds — 4 plain wild (both sides wild), 4 draw wilds
  for (let i = 0; i < 4; i++) {
    pushBoth(face('flip', 'wild', 'wild', 'wild'), face('flip', 'wild', 'wild', 'wild'));
  }
  for (let i = 0; i < 4; i++) {
    pushBoth(face('flip', 'wild', 'wild', 'wildDraw2'), face('flip', 'wild', 'wild', 'wildDrawColor'));
  }
  return deck;
}

/* ------------------------------------------------------------------ */
/* All Wild! deck (112) — every card is a wild effect                  */
/* ------------------------------------------------------------------ */
function allWildDeck() {
  const deck = [];
  const wildCard = (value, flex) =>
    card(Object.assign({ pack: 'allWild', color: 'wild', kind: 'wild', value }, flex ? { flex } : {}));
  const counts = {
    wildSkip: 16,
    wildReverse: 16,
    wildDraw2: 16,
    wildDraw4: 16,
    wildSkipTwo: 16,
    wildTargetedDraw2: 16,
    wildForcedSwap: 16,
  };
  for (const [value, n] of Object.entries(counts)) {
    for (let i = 0; i < n; i++) deck.push(wildCard(value));
  }
  return deck;
}

/* ------------------------------------------------------------------ */
/* Show 'Em No Mercy deck (168)                                        */
/* ------------------------------------------------------------------ */
function noMercyDeck() {
  // Official 168-card composition: per colour 36 cards (0×2, 1–9×2,
  // skip/reverse/draw2/discardAll ×3, draw4 ×2, skipEveryone ×2) = 144,
  // plus 24 wilds (wildReverseDraw4 ×8, colorRoulette ×8, wildDraw6 ×4,
  // wildDraw10 ×4).
  const deck = [];
  for (const color of COLORS) {
    deck.push(card({ pack: 'noMercy', color, kind: 'number', value: 0 }));
    deck.push(card({ pack: 'noMercy', color, kind: 'number', value: 0 }));
    for (let n = 1; n <= 9; n++) {
      deck.push(card({ pack: 'noMercy', color, kind: 'number', value: n }));
      deck.push(card({ pack: 'noMercy', color, kind: 'number', value: n }));
    }
    for (const v of ['skip', 'reverse', 'draw2']) {
      for (let i = 0; i < 3; i++) deck.push(card({ pack: 'noMercy', color, kind: 'action', value: v }));
    }
    for (let i = 0; i < 3; i++) deck.push(card({ pack: 'noMercy', color, kind: 'action', value: 'discardAll' }));
    for (let i = 0; i < 2; i++) deck.push(card({ pack: 'noMercy', color, kind: 'action', value: 'draw4' }));
    for (let i = 0; i < 2; i++) deck.push(card({ pack: 'noMercy', color, kind: 'action', value: 'skipEveryone' }));
  }
  for (let i = 0; i < 8; i++) deck.push(card({ pack: 'noMercy', color: 'wild', kind: 'wild', value: 'wildReverseDraw4' }));
  for (let i = 0; i < 8; i++) deck.push(card({ pack: 'noMercy', color: 'wild', kind: 'wild', value: 'colorRoulette' }));
  for (let i = 0; i < 4; i++) deck.push(card({ pack: 'noMercy', color: 'wild', kind: 'wild', value: 'wildDraw6' }));
  for (let i = 0; i < 4; i++) deck.push(card({ pack: 'noMercy', color: 'wild', kind: 'wild', value: 'wildDraw10' }));
  return deck;
}

/* ------------------------------------------------------------------ */
/* FLEX! deck — classic deck + flex sides + Power Flip modifiers       */
/* ------------------------------------------------------------------ */
function flexDeck() {
  const deck = classicDeck();
  // Flex upgrades for number/action/wild cards (numbers 1-8 only per FLEX rules)
  const flexValue = {
    draw2: 'allDrawOne',
    reverse: 'reverseSkip',
    skip: 'skipEveryone',
    wild: 'targetedDraw2',
    wildDraw4: 'targetedDraw4',
  };
  for (const c of deck) {
    c.pack = 'flex';
    if (c.kind === 'number' && c.value >= 1 && c.value <= 8) {
      c.flex = { value: 'flexNumber' };
    } else if (flexValue[c.value] != null && (c.kind === 'action' || c.kind === 'wild')) {
      c.flex = { value: flexValue[c.value] };
    }
    // Power Flip modifier: odd yellow/blue, even red/green number cards
    if (c.kind === 'number') {
      const odd = c.value % 2 === 1;
      const even = c.value % 2 === 0;
      if ((odd && (c.color === 'yellow' || c.color === 'blue')) ||
          (even && (c.color === 'red' || c.color === 'green'))) {
        c.powerFlip = true;
      }
    }
  }
  // Wild All Flip cards
  for (let i = 0; i < 4; i++) {
    deck.push(card({ pack: 'flex', color: 'wild', kind: 'wild', value: 'wildAllFlip' }));
  }
  return deck;
}

/* ------------------------------------------------------------------ */
/* Additive pack cards                                                 */
/* ------------------------------------------------------------------ */
function partyCards() {
  const out = [];
  for (let i = 0; i < 4; i++) out.push(card({ pack: 'party', color: 'wild', kind: 'action', value: 'pointTaken' }));
  for (let i = 0; i < 4; i++) out.push(card({ pack: 'party', color: 'wild', kind: 'wild', value: 'wildDrawnTogether' }));
  for (let i = 0; i < 4; i++) out.push(card({ pack: 'party', color: 'wild', kind: 'wild', value: 'wildPileUp' }));
  return out;
}

function anniversaryCards() {
  const out = [];
  for (let i = 0; i < 4; i++) out.push(card({ pack: 'anniversary', color: 'wild', kind: 'wild', value: 'wild5050' }));
  return out;
}

function rabbidsCards() {
  const out = [];
  out.push(card({ pack: 'rabbids', color: 'wild', kind: 'wild', value: 'cominThrough' }));
  out.push(card({ pack: 'rabbids', color: 'wild', kind: 'wild', value: 'explosiveResults' }));
  out.push(card({ pack: 'rabbids', color: 'wild', kind: 'wild', value: 'hurryUp' }));
  out.push(card({ pack: 'rabbids', color: 'wild', kind: 'wild', value: 'wildBlueYonder' }));
  return out;
}

function justDanceCards() {
  const out = [];
  out.push(card({ pack: 'justdance', color: 'wild', kind: 'wild', value: 'crossFade' }));
  out.push(card({ pack: 'justdance', color: 'wild', kind: 'wild', value: 'getDown' }));
  out.push(card({ pack: 'justdance', color: 'wild', kind: 'wild', value: 'hotNumber' }));
  out.push(card({ pack: 'justdance', color: 'wild', kind: 'wild', value: 'danceMachine' }));
  return out;
}

function raymanCards() {
  const out = [];
  out.push(card({ pack: 'rayman', color: 'wild', kind: 'wild', value: 'dragon' }));
  out.push(card({ pack: 'rayman', color: 'wild', kind: 'wild', value: 'escape' }));
  out.push(card({ pack: 'rayman', color: 'wild', kind: 'wild', value: 'punchingThings' }));
  out.push(card({ pack: 'rayman', color: 'wild', kind: 'wild', value: 'littleHelp' }));
  return out;
}

function fenyxCards() {
  const out = [];
  out.push(card({ pack: 'fenyx', color: 'wild', kind: 'wild', value: 'typhonsTrick' }));
  out.push(card({ pack: 'fenyx', color: 'wild', kind: 'wild', value: 'fenyxPower' }));
  return out;
}

function valhallaCards() {
  const out = [];
  out.push(card({ pack: 'valhalla', color: 'wild', kind: 'wild', value: 'wildLongboat' }));
  out.push(card({ pack: 'valhalla', color: 'wild', kind: 'wild', value: 'wildRaid' }));
  return out;
}

function yaraCards() {
  const out = [];
  out.push(card({ pack: 'yara', color: 'wild', kind: 'wild', value: 'wildGuerrillaRadio' }));
  return out;
}

const ADDITIVE_BUILDERS = {
  party: partyCards,
  anniversary: anniversaryCards,
  rabbids: rabbidsCards,
  justdance: justDanceCards,
  rayman: raymanCards,
  fenyx: fenyxCards,
  valhalla: valhallaCards,
  yara: yaraCards,
};

const DECK_BUILDERS = {
  classic: classicDeck,
  flip: flipDeck,
  allWild: allWildDeck,
  noMercy: noMercyDeck,
  flex: flexDeck,
};

/** Build the full deck for a settings object. */
function buildDeck(settings) {
  const build = DECK_BUILDERS[settings.deckPack] || classicDeck;
  let deck = build();
  for (const p of settings.packs || []) {
    const b = ADDITIVE_BUILDERS[p];
    if (b) deck = deck.concat(b());
  }
  return deck;
}

/** Face of a card for the active side (Flip support). */
function faceOf(c, side) {
  if (c.sides) {
    const idx = side === 'dark' ? 1 : 0;
    const f = c.sides[Math.min(idx, c.sides.length - 1)];
    return Object.assign({}, c, f, { id: c.id, pack: c.pack, sides: c.sides, flex: c.flex, powerFlip: c.powerFlip });
  }
  return c;
}

module.exports = {
  COLORS,
  DARK_COLORS,
  buildDeck,
  faceOf,
  classicDeck,
  uid,
};
