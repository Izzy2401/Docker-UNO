'use strict';
/*
 * Game engine — state machine for one UNO game inside a room.
 *
 * Implements classic rules + Ubisoft's 8 house-rule modifiers + all packs
 * (Flip sides, All Wild, No Mercy stacking/mercy, FLEX power cards,
 * Party! Mania, 50th Anniversary, Rabbids, Just Dance, Rayman, Fenyx,
 * Valhalla, Call of Yara).
 *
 * Single-threaded & synchronous; deadlines are checked by tick(), driven
 * from the room's interval.
 */

const { buildDeck, faceOf, COLORS } = require('./cards');
const { validateSettings } = require('./packs');

const RESPONSE_MS = 30000;     // draw-penalty response window
const JUMP_MS = 4000;          // jump-in window
const SWAP7_MS = 15000;        // 7-swap target picker
const POINT_MS = 15000;        // Point Taken vote
const CURSE_MS = 15000;        // Typhon's curse decision
const CATCH_MS = 5000;         // UNO catch window
const HURRY_SECONDS = 3;
const HURRY_TURNS = 6;

const SEAT_COLORS = ['#e74c3c', '#3498db', '#2ecc71', '#f1c40f', '#9b59b6', '#e67e22', '#1abc9c', '#e84393', '#00cec9', '#fdcb6e'];

// Wild draw cards a challenger may contest when No Bluffing is off:
// the challenge is the ONLY enforcement of the colour rule (a hard
// play-block would guarantee every challenge finds the offender innocent).
const CHALLENGEABLE = new Set([
  'wildDraw4', 'wildDraw2', 'wildDrawColor', 'wildDraw6', 'wildDraw10',
  'wildReverseDraw4', 'targetedDraw2', 'targetedDraw4',
]);

const GODS = ['hephaistos', 'athena', 'aphrodite', 'ares'];
const GOD_NAMES = {
  hephaistos: 'Hephaistos',
  athena: 'Athena',
  aphrodite: 'Aphrodite',
  ares: 'Ares',
};

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/** Lifetime player stats (cumulative across rematch within a room). */
function makeStats() {
  return {
    gamesWon: 0,
    roundsWon: 0,
    cardsPlayed: 0,
    specialsPlayed: 0,
    wildsPlayed: 0,
    cardsDrawn: 0,
    unoCalls: 0,
    catches: 0,
    jumpIns: 0,
    stacks: 0,
    penaltiesTaken: 0,
    penaltyCards: 0,
    challenges: 0,
    challengeWins: 0,
    pointsScored: 0,
    bestRound: 0,
    cardCounts: {},
  };
}

function mergeStats(base, extra) {
  if (!extra) return base;
  for (const k of Object.keys(base)) {
    if (k === 'cardCounts') continue;
    if (typeof base[k] === 'number' && typeof extra[k] === 'number') base[k] += extra[k];
  }
  if (extra.cardCounts) {
    base.cardCounts = base.cardCounts || {};
    for (const v of Object.keys(extra.cardCounts)) {
      base.cardCounts[v] = (base.cardCounts[v] || 0) + extra.cardCounts[v];
    }
  }
  return base;
}

function drawValue(f) {
  const v = f.value;
  if (v === 'draw1') return 1;
  if (v === 'draw2' || v === 'wildDraw2' || v === 'targetedDraw2') return 2;
  if (v === 'draw4') return 4;
  if (v === 'wildDraw4' || v === 'targetedDraw4' || v === 'wildReverseDraw4') return 4;
  if (v === 'draw5') return 5;
  if (v === 'wildDraw6') return 6;
  if (v === 'wildDraw10') return 10;
  if (v === 'experiment') return f.resolvedValue || 2;
  return null;
}

const KEEP_COLOR = new Set([
  'cominThrough', 'explosiveResults', 'hurryUp', 'crossFade', 'getDown',
  'hotNumber', 'danceMachine', 'dragon', 'escape', 'pointTaken', 'flip', 'colorRoulette',
]);

class Game {
  constructor(settings, players, prevStats) {
    this.settings = validateSettings(settings);
    this.createdAt = Date.now();
    this.roundNo = 0;
    this.turnGen = 0;
    this.players = players.map((p, i) => ({
      id: p.id,
      name: p.name,
      seat: i,
      seatColor: SEAT_COLORS[i % SEAT_COLORS.length],
      team: i % 2,
      hand: [],
      score: 0,
      connected: p.connected !== false,
      unoCalled: false,
      mercyOut: false,
      god: null,
      cargo: 0,
      plays: 0,
      pesos: 0,
      flexPower: 'green',
      curseTurns: 0,
      firstSkipUsed: false,
      firstDrawUsed: false,
      firstMatchFree: false,
      peekUntil: 0,
      _skip: false,
      // cumulative stats (seeded from previous match on rematch)
      stats: mergeStats(makeStats(), prevStats && prevStats[p.id]),
    }));
    this.phase = 'playing';
    this.log = [];
    this._fx = []; // transient animation events for clients (e.g. Discard All placements)
    this._fxSeq = 0;
    this.results = null;
    this.gameWinner = null;
    this.link = null;
    this.miniPile = null;
    this.hotNumber = false;
    this.nextDrawBoost = 0;
    this.hurryTurns = 0;
    this.side = 'light';
    this.pending = null;
    this.catchWin = null;       // parallel UNO catch window
    this.jump = null;
    this.turnAt = 0;
    this.turnState = null;
    this.mercyPile = [];
    this._pendingWinner = null; // emptied hand while a pending must resolve first
    this._underColor = null;
    this._lastWildPlayer = null;
    this._autoAcceptAt = 0;
    this._autoDrawAt = 0;
    this.current = 0;
    this.dir = 1;
    this.color = 'red';
    this.deck = [];
    this.discard = [];
    this.startRound();
  }

  /* ---------------------------------------------------------------- */
  /* Logging & helpers                                                 */
  /* ---------------------------------------------------------------- */
  recordFx(fx) {
    this._fx.push(Object.assign({ id: ++this._fxSeq, ts: Date.now() }, fx));
    if (this._fx.length > 12) this._fx.splice(0, this._fx.length - 12);
  }

  // Draws are FX events so clients can animate cards flying pile->hand one
  // by one (same proven path as Discard All), including roulette draws.
  recordDrawFx(seat, cards, opts = {}) {
    if (!cards.length || this.phase !== 'playing') return;
    this.recordFx({
      kind: 'draw', seat, count: cards.length, slow: !!opts.slow,
      faces: cards.map((c) => Object.assign({}, this.face(c), { rawId: c.id })),
    });
  }

  // Mass-discard effects tuck their discards UNDER the played card (like
  // Discard All) so the played card stays on top and the active colour /
  // top-card matching stays consistent. Concat avoids spread arg limits.
  buryDiscards(cards) {
    if (!cards.length || !this.discard.length) {
      for (const c of cards) this.discard.push(c);
      return;
    }
    const pos = this.discard.length - 1;
    this.discard = this.discard.slice(0, pos).concat(cards, this.discard.slice(pos));
  }

  logEvent(text) {
    this.log.push({ text, ts: Date.now() });
    if (this.log.length > 80) this.log.splice(0, this.log.length - 80);
  }

  activeSeats() {
    return this.players.map((p, i) => (p.mercyOut ? -1 : i)).filter((i) => i >= 0);
  }

  activeCount() {
    return this.activeSeats().length;
  }

  face(c) {
    return faceOf(c, this.side);
  }

  topFace() {
    if (!this.discard.length) return null;
    return this.face(this.discard[this.discard.length - 1]);
  }

  wrap(i) {
    const n = this.players.length;
    return ((i % n) + n) % n;
  }

  /** Next non-eliminated seat from i in direction d, honouring skip marks. */
  advanceFrom(i, d = this.dir) {
    const n = this.players.length;
    let idx = i;
    for (let guard = 0; guard < n * 2 + 2; guard++) {
      idx = this.wrap(idx + d);
      const p = this.players[idx];
      if (p.mercyOut) continue;
      if (p._skip) {
        p._skip = false;
        if (p.god === 'athena' && !p.firstSkipUsed) {
          p.firstSkipUsed = true;
          this.logEvent(`Athena protects ${p.name} from the skip!`);
          return idx;
        }
        this.logEvent(`${p.name} is skipped!`);
        continue;
      }
      return idx;
    }
    return i;
  }

  markSkip(i) {
    const p = this.players[i];
    if (!p || p.mercyOut) return;
    if (p.god === 'athena' && !p.firstSkipUsed) {
      p.firstSkipUsed = true;
      this.logEvent(`Athena protects ${p.name} from a skip!`);
      return;
    }
    p._skip = true;
  }

  /* ---------------------------------------------------------------- */
  /* Deck ops                                                          */
  /* ---------------------------------------------------------------- */
  reshuffle() {
    if (this.discard.length <= 1) return false;
    const top = this.discard.pop();
    const cards = this.discard.splice(0);
    this.deck = shuffle(cards.concat(this.deck));
    this.discard = [top];
    this.logEvent('Discard pile reshuffled into the draw pile.');
    return true;
  }

  drawOne() {
    if (!this.deck.length && !this.reshuffle()) {
      if (this.settings.rules.infiniteDeck) {
        this.deck = shuffle(buildDeck(this.settings));
        this.logEvent('The deck replenishes — Infinite Deck is on.');
      } else {
        return null;
      }
    }
    if (!this.deck.length) return null;
    return this.deck.pop();
  }

  /** Give n cards to seat; honours Drawn Together links & mercy. */
  giveCards(seat, n, sourceSeat = null, opts = {}) {
    const p = this.players[seat];
    if (!p || p.mercyOut || n <= 0) return 0;
    let drawn = 0;
    const got = [];
    for (let k = 0; k < n; k++) {
      const c = this.drawOne();
      if (!c) break;
      p.hand.push(c);
      got.push(c);
      drawn++;
    }
    // Count only this call's own loop — nested link/boost calls count theirs.
    if (drawn) p.stats.cardsDrawn += drawn;
    if (got.length) this.recordDrawFx(seat, got);
    // Drawing back above 1 card expires a UNO call made for the previous
    // 1-card state (zero-card draws keep a legitimate pre-arm at 2 intact).
    if (drawn && p.hand.length > 1) p.unoCalled = false;
    if (drawn && !opts.noLog) this.logEvent(`${p.name} draws ${drawn} card${drawn > 1 ? 's' : ''}.`);
    if (drawn && this.link && !opts.isLinkCopy) {
      const partner = this.link[0] === seat ? this.link[1] : this.link[1] === seat ? this.link[0] : -1;
      if (partner >= 0 && !this.players[partner].mercyOut) {
        this.logEvent(`Drawn Together! ${this.players[partner].name} draws too.`);
        this.giveCards(partner, drawn, sourceSeat, { isLinkCopy: true, noLog: opts.noLog });
      }
    }
    if (drawn && opts.consumeBoost && this.nextDrawBoost) {
      const need = this.nextDrawBoost;
      this.nextDrawBoost = 0;
      if (drawn < need) {
        drawn += this.giveCards(seat, need - drawn, sourceSeat, { isLinkCopy: true, noLog: true });
        if (!opts.noLog) this.logEvent(`Explosive Results! ${p.name} draws up to ${need}.`);
      }
    }
    this.checkMercy(seat, sourceSeat);
    return drawn;
  }

  checkMercy(seat, sourceSeat) {
    const mercy = this.settings.mercy;
    if (!mercy) return;
    const p = this.players[seat];
    if (!p || p.mercyOut || p.hand.length < mercy) return;
    p.mercyOut = true;
    this.mercyPile = this.mercyPile.concat(p.hand);
    this.logEvent(`MERCY! ${p.name} is eliminated with ${p.hand.length} cards!`);
    p.hand = [];
    if (sourceSeat != null && sourceSeat !== seat && !this.players[sourceSeat].mercyOut) {
      this.players[sourceSeat].score += 250;
      this.logEvent(`${this.players[sourceSeat].name} gains 250 bonus points!`);
    }
    if (this.activeCount() <= 1) {
      const last = this.activeSeats()[0];
      if (last != null) this.endRound(last, 'last standing');
    }
  }

  /* ---------------------------------------------------------------- */
  /* Round lifecycle                                                   */
  /* ---------------------------------------------------------------- */
  startRound() {
    this.roundNo += 1;
    this.phase = 'playing';
    this.results = null;
    this.pending = null;
    this.catchWin = null;
    this.jump = null;
    this.turnState = null;
    this.link = null;
    this.miniPile = null;
    this.hotNumber = false;
    this.nextDrawBoost = 0;
    this.hurryTurns = 0;
    this.side = 'light';
    this.dir = 1;
    this.mercyPile = [];
    this.turnAt = 0;
    this._pendingWinner = null;
    this._underColor = null;
    this._lastWildPlayer = null;
    this._autoAcceptAt = 0;
    this._autoDrawAt = 0;

    for (const p of this.players) {
      p.hand = [];
      p.unoCalled = false;
      p.mercyOut = false;
      p.god = null;
      p.cargo = 0;
      p.plays = 0;
      p.pesos = 0;
      p.flexPower = 'green';
      p.curseTurns = 0;
      p.firstSkipUsed = false;
      p.firstDrawUsed = false;
      p.firstMatchFree = false;
      p.peekUntil = 0;
      p._skip = false;
    }

    this.deck = shuffle(buildDeck(this.settings));
    for (let r = 0; r < 7; r++) {
      for (const p of this.players) {
        const c = this.drawOne();
        if (c) p.hand.push(c);
      }
    }

    if (this.settings.packs.includes('fenyx')) {
      const gods = shuffle(GODS.slice());
      this.players.forEach((p, i) => { p.god = gods[i % gods.length]; });
      this.logEvent(`The gods bless the table: ${this.players.map((p) => `${p.name} → ${GOD_NAMES[p.god]}`).join(', ')}`);
    }

    // first discard: flip until a number card (all-wild decks: first card + random colour)
    let guard = 0;
    let first = null;
    const aside = [];
    while (this.deck.length && guard++ < this.deck.length + 10) {
      const c = this.deck.pop();
      const f = this.face(c);
      if (f.kind === 'number') { first = c; break; }
      if (!first) first = c;
      else aside.push(c);
    }
    if (aside.length) this.deck = this.deck.concat(aside);
    if (!first) {
      this.deck = shuffle(buildDeck(this.settings));
      first = this.deck.pop();
    }
    this.discard = [first];
    const ff = this.face(first);
    this.color = COLORS.includes(ff.color) ? ff.color : COLORS[Math.floor(Math.random() * 4)];
    if (ff.value === 'flip') this.side = this.side === 'light' ? 'dark' : 'light';

    this.current = Math.floor(Math.random() * this.players.length);
    this.logEvent(`Round ${this.roundNo} — ${this.players[this.current].name} goes first. Top card: ${this.cardLabel(ff)}.`);
    this.beginTurn();
  }

  cardLabel(f) {
    if (f.kind === 'number') return `${colorName(f.color)} ${f.value}`;
    return `${colorName(f.color)} ${valueName(f.value)}`;
  }

  /* ---------------------------------------------------------------- */
  /* Turn management                                                   */
  /* ---------------------------------------------------------------- */
  beginTurn() {
    if (this.phase !== 'playing') return;
    if (this.activeCount() <= 1) {
      const last = this.activeSeats()[0];
      if (last != null) this.endRound(last, 'last standing');
      return;
    }
    const p = this.players[this.current];
    if (p.mercyOut) {
      this.current = this.advanceFrom(this.current, this.dir);
      return this.beginTurn();
    }

    this.turnGen += 1;
    this.turnState = null;
    this.turnAt = 0;
    this._autoDrawAt = 0;
    this._autoAcceptAt = 0;

    // Nothing playable → auto-draw shortly (after any jump-in window closes)
    if (!this.pending && this.playableCards(this.current).length === 0) {
      this._autoDrawAt = Date.now() + 1600;
    }

    if (p.curseTurns > 0 && !this.pending) {
      this.pending = {
        type: 'curse',
        seat: this.current,
        at: Date.now(),
        deadline: Date.now() + CURSE_MS,
      };
      this.logEvent(`Typhon's Curse grips ${p.name}! Discard a card or draw one.`);
      return;
    }

    if (this.hurryTurns > 0) {
      this.hurryTurns -= 1;
      this.turnAt = Date.now() + HURRY_SECONDS * 1000;
      if (this.hurryTurns === 0) this.logEvent('Hurry Up! is over.');
    } else if (this.settings.turnTimer > 0) {
      this.turnAt = Date.now() + this.settings.turnTimer * 1000;
    }
  }

  endTurn() {
    if (this.phase !== 'playing') return;
    if (this.checkRoundOver()) return;
    this.turnState = null;
    this.turnAt = 0;
    this.pending = null;
    this.current = this.advanceFrom(this.current, this.dir);
    this.beginTurn();
  }

  checkRoundOver() {
    if (this.phase !== 'playing') return true;
    const active = this.activeSeats();
    if (active.length <= 1) {
      if (active.length === 1) this.endRound(active[0], 'last standing');
      return true;
    }
    return false;
  }

  /** After a pending resolves, honour a winner who already emptied their hand. */
  checkPendingWinner() {
    if (this._pendingWinner != null && this.phase === 'playing' && !this.pending) {
      const w = this._pendingWinner;
      this._pendingWinner = null;
      this.endRound(w, 'emptied hand');
      return true;
    }
    return false;
  }

  /* ---------------------------------------------------------------- */
  /* Playability                                                       */
  /* ---------------------------------------------------------------- */
  hasColorMatch(seat, color) {
    return this.players[seat].hand.some((c) => this.face(c).color === color);
  }

  isPlayable(seat, card) {
    const f = this.face(card);
    const top = this.topFace();
    if (this.settings.deckPack === 'allWild') return true;
    if (!top) return true;
    // Draw-wilds are always attemptable: when No Bluffing is OFF the
    // challenge itself enforces the colour rule (like physical UNO) —
    // a hard block would make every initial challenge find the offender
    // innocent, since they could never hold a matching colour.
    if (f.kind === 'wild') return true;
    if (f.color === this.color) return true;
    if (f.kind === 'number' && top.kind === 'number' && f.value === top.value) return true;
    if (f.value === top.value && f.kind !== 'number') return true;
    const p = this.players[seat];
    if (p.god === 'aphrodite' && p.firstMatchFree) return true;
    return false;
  }

  playableCards(seat) {
    return this.players[seat].hand.filter((c) => this.isPlayable(seat, c));
  }

  needsColor(f) {
    if (f.kind !== 'wild') return false;
    if (this.settings.deckPack === 'allWild') return false;
    if (KEEP_COLOR.has(f.value)) return false;
    if (f.value === 'littleHelp') {
      const top = this.topFace();
      if (!top) return false;
      return top.kind === 'wild' && !KEEP_COLOR.has(top.value) && top.value !== 'littleHelp';
    }
    return true;
  }

  needsColorFlex(v) {
    if (['allDrawOne', 'reverseSkip', 'skipEveryone', 'flexNumber'].includes(v)) return false;
    return true;
  }

  /* ---------------------------------------------------------------- */
  /* Actions                                                           */
  /* ---------------------------------------------------------------- */
  play(seat, cardId, opts = {}) {
    if (this.phase !== 'playing') throw new err('The round is not running.');
    const p = this.players[seat];

    // Pending penalties resolve before anything else — jumping in during
    // someone else's draw penalty would silently swallow that penalty.
    if (this.pending) throw new err(this.pendingHint(seat));

    // Jump-in window: eligible out-of-turn players may slam an identical card
    if (this.jump) {
      if (!this.jump.eligible.includes(seat)) throw new err('Jump-in window is not open for you.');
      const card = p.hand.find((c) => c.id === cardId);
      if (!card) throw new err('Card not in hand.');
      const f = this.face(card);
      const top = this.topFace();
      if (!top || f.color !== top.color || f.value !== top.value || f.kind !== top.kind) {
        throw new err('Jump-in needs a card identical to the top discard.');
      }
      this.jump = null;
      this.current = seat;
      p.stats.jumpIns += 1;
      this.logEvent(`${p.name} JUMPS IN with ${this.cardLabel(f)}!`);
      return this.resolvePlay(seat, card, opts);
    }

    if (this.miniPile) return this.playMiniPile(seat, cardId);
    if (this.turnState && this.turnState.mustPlay && this.turnState.mustPlay !== cardId) {
      throw new err('You must play the card you just drew (Force Play / Draw to Match).');
    }
    if (seat !== this.current) throw new err('It is not your turn.');

    const card = p.hand.find((c) => c.id === cardId);
    if (!card) throw new err('Card not in hand.');
    if (this.turnState && this.turnState.mayPlayIds && !this.turnState.mayPlayIds.includes(cardId)) {
      throw new err('After drawing you may only play the drawn card.');
    }
    if (!this.isPlayable(seat, card)) throw new err('That card does not match the colour or symbol.');

    return this.resolvePlay(seat, card, opts);
  }

  resolvePlay(seat, card, opts) {
    const p = this.players[seat];
    const f = this.face(card);
    const gen = this.turnGen;

    let useFlex = false;
    if (opts.flex && card.flex && p.flexPower === 'green' && this.settings.deckPack === 'flex') {
      useFlex = true;
    }

    p.hand = p.hand.filter((c) => c.id !== card.id);
    this.discard.push(card);
    p.plays += 1;
    p.stats.cardsPlayed += 1;
    if (f.kind !== 'number') p.stats.specialsPlayed += 1;
    if (f.kind === 'wild') p.stats.wildsPlayed += 1;
    {
      const cv = (useFlex && card.flex) ? card.flex.value : f.value;
      p.stats.cardCounts = p.stats.cardCounts || {};
      p.stats.cardCounts[cv] = (p.stats.cardCounts[cv] || 0) + 1;
    }
    if (p.plays % 3 === 0 && this.settings.packs.includes('valhalla')) {
      p.cargo += 1;
      this.logEvent(`${p.name} collects cargo! (${p.cargo} total)`);
    }

    if (p.god === 'aphrodite' && p.firstMatchFree && f.kind !== 'wild' && f.color !== this.color) {
      p.firstMatchFree = false;
      this.logEvent(`Aphrodite's charm lets ${p.name} ignore the colour!`);
    }

    if (this.settings.deckPack === 'flex' && card.powerFlip && !useFlex) {
      p.flexPower = p.flexPower === 'green' ? 'red' : 'green';
      this.logEvent(`${p.name}'s Power Card flips to ${p.flexPower}.`);
      this.checkFlexReset();
    }

    if (this.settings.packs.includes('yara') && f.kind === 'number') {
      p.pesos += f.value;
    }

    const flexValue = useFlex ? card.flex.value : null;
    if (useFlex) {
      p.flexPower = 'red';
      this.logEvent(`${p.name} FLEXES ${this.cardLabel(f)} → ${valueName(flexValue)}!`);
      this.checkFlexReset();
    } else {
      this.logEvent(`${p.name} plays ${this.cardLabel(f)}${opts.color && f.kind === 'wild' ? ' — ' + colorName(opts.color) : ''}${this.jumpWas ? '' : ''}.`);
    }

    const basePacks = ['classic', 'flip', 'allWild', 'noMercy', 'flex'];
    const isTheme = !basePacks.includes(f.pack);
    const hotCost = this.hotNumber && f.kind !== 'number' && !isTheme;

    // capture under-colour before a wild changes it (challenge rules)
    const needsColor = flexValue ? this.needsColorFlex(flexValue) : this.needsColor(f);
    if (f.kind === 'wild') {
      this._underColor = this.color;
      this._lastWildPlayer = seat;
    }
    if (needsColor) {
      if (!opts.color || !COLORS.includes(opts.color)) {
        // undo: put card back so client can retry with a colour
        this.discard.pop();
        p.hand.push(card);
        p.plays -= 1;
        throw new err('Choose a colour to continue play.');
      }
      this.color = opts.color;
    }

    // A coloured card carries the active colour with it — even when
    // played by value/symbol match onto a different colour (yellow
    // reverse on a blue reverse makes yellow the active colour).
    if (!useFlex && f.color !== 'wild') this.color = f.color;

    this.applyEffect(seat, f, opts, flexValue, card);

    this.unoOnLand(seat); // UNO check

    // Hot Number self-cost (after effect)
    if (hotCost && this.phase === 'playing') {
      const d = this.giveCards(seat, 1, null, {});
      if (d) this.logEvent(`Hot Number! ${p.name} pays 1 card.`);
      // drawing back above 1 closes a catch window this same play opened
      if (d && p.hand.length !== 1 && this.catchWin && this.catchWin.seat === seat) this.catchWin = null;
    }

    // 7-0 house rule hook
    if (this.phase === 'playing' && !this.pending) {
      this.postPlayHook(seat, card.id);
    }

    // emptied hand?
    if (p.hand.length === 0 && this.phase === 'playing') {
      if (this.pending) {
        this._pendingWinner = seat; // resolve penalty first, then score
      } else {
        this.endRound(seat, 'emptied hand');
        return;
      }
    }

    if (this.phase !== 'playing' || this.pending || this.turnGen !== gen) return;

    // mini-pile continues (Wild Pile Up)
    if (this.miniPile) {
      if (this.hurryTurns > 0 || this.settings.turnTimer > 0) this.armTurnTimer();
      else this.turnAt = Date.now() + 30000;
      this.autoCheckMiniPile();
      return;
    }

    // jump-in window
    if (!this.turnState && this.settings.rules.jumpIn && p.hand.length > 0) {
      const eligible = this.jumpEligible();
      if (eligible.length) {
        this.jump = { at: Date.now() + JUMP_MS, eligible };
        this.turnAt = 0;
        return;
      }
    }

    this.endTurn();
  }

  armTurnTimer() {
    if (this.hurryTurns > 0) this.turnAt = Date.now() + HURRY_SECONDS * 1000;
    else if (this.settings.turnTimer > 0) this.turnAt = Date.now() + this.settings.turnTimer * 1000;
    else this.turnAt = 0;
  }

  jumpEligible() {
    if (!this.settings.rules.jumpIn) return [];
    const top = this.topFace();
    if (!top || top.kind === 'wild' || top.color === 'wild') return [];
    return this.players
      .map((_, i) => i)
      .filter((i) => {
        // No exclusion for the player who just played: holding an
        // identical duplicate lets them jump-in on their own card
        // and chain-play it (two blue 5s in a row).
        if (this.players[i].mercyOut) return false;
        return this.players[i].hand.some((c) => {
          const f = this.face(c);
          return f.color === top.color && f.value === top.value && f.kind === top.kind;
        });
      });
  }

  // After a play drops `seat` to a new hand size: consume a pre-armed UNO
  // call at exactly 1 card, open the catch window if they forgot, and
  // expire any arm while they are back above 1. Returns true iff a catch
  // window was opened.
  unoOnLand(seat) {
    const p = this.players[seat];
    if (p.hand.length === 1) {
      if (p.unoCalled) {
        p.unoCalled = false;
        p.stats.unoCalls += 1;
        this.logEvent(`${p.name} calls UNO!`);
        return false;
      }
      this.openCatch(seat);
      return true;
    }
    if (p.hand.length > 1) p.unoCalled = false;
    return false;
  }

  openCatch(seat) {
    this.catchWin = {
      seat,
      at: Date.now(),
      deadline: Date.now() + CATCH_MS,
    };
    this.logEvent(`${this.players[seat].name} has one card — catch them!`);
  }

  /* ---------------------------------------------------------------- */
  /* Card effects                                                      */
  /* ---------------------------------------------------------------- */
  applyEffect(seat, f, opts, flexValue, card) {
    const v = flexValue || f.value;
    const nextSeat = () => {
      let idx = this.wrap(seat + this.dir);
      let guard = 0;
      while (this.players[idx].mercyOut && guard++ < this.players.length) idx = this.wrap(idx + this.dir);
      return idx;
    };

    switch (v) {
      case 'number':
        return;

      case 'skip':
        this.markSkip(nextSeat());
        return;

      case 'skipEveryone':
        for (const i of this.activeSeats()) if (i !== seat) this.markSkip(i);
        this.recordFx({ kind: 'skipAll', seat });
        return;

      case 'skipTwo': {
        let idx = seat;
        for (let k = 0; k < 2; k++) {
          idx = this.wrap(idx + this.dir);
          let guard = 0;
          while (this.players[idx].mercyOut && guard++ < this.players.length) idx = this.wrap(idx + this.dir);
          this.markSkip(idx);
        }
        return;
      }

      case 'reverse':
      case 'wildReverse':
        this.dir = -this.dir;
        if (this.activeCount() === 2) this.markSkip(nextSeat());
        return;

      case 'reverseSkip':
        this.dir = -this.dir;
        this.markSkip(nextSeat());
        return;

      case 'wildReverseDraw4':
        // Reverse direction, then hit whoever is now next — in a 2-player
        // game that is the OTHER player, never yourself.
        this.dir = -this.dir;
        return this.openDrawPenalty(seat, 4, nextSeat());

      case 'wildSkipTwo':
        return this.applyEffect(seat, { kind: 'action', value: 'skipTwo' }, opts);
      case 'wildTargetedDraw2':
        return this.openDrawPenalty(seat, 2, this.pickTarget(seat, opts));

      case 'draw1': return this.openDrawPenalty(seat, 1, nextSeat());
      case 'draw2': return this.openDrawPenalty(seat, 2, nextSeat());
      case 'draw4': return this.openDrawPenalty(seat, 4, nextSeat());
      case 'draw5': return this.openDrawPenalty(seat, 5, nextSeat());
      case 'wildDraw6': return this.openDrawPenalty(seat, 6, nextSeat());
      case 'wildDraw10': return this.openDrawPenalty(seat, 10, nextSeat());
      case 'wildDraw2': return this.openDrawPenalty(seat, 2, nextSeat());
      case 'wildDraw4': return this.openDrawPenalty(seat, 4, nextSeat());
      case 'targetedDraw2': return this.openDrawPenalty(seat, 2, this.pickTarget(seat, opts));
      case 'targetedDraw4': return this.openDrawPenalty(seat, 4, this.pickTarget(seat, opts));
      case 'experiment': {
        card.resolvedValue = Math.random() < 0.5 ? 2 : 4;
        this.logEvent(`Experiment Card becomes +${card.resolvedValue}!`);
        return this.openDrawPenalty(seat, card.resolvedValue, nextSeat());
      }

      case 'wildDrawColor': {
        const t = nextSeat();
        this.pending = {
          type: 'draw', seat: t, amount: null, untilColor: null, needsColorPick: true,
          source: seat, at: Date.now(), deadline: Date.now() + RESPONSE_MS,
          challenge: {
            kind: 'wdColor', offender: seat,
            underColor: this._underColor, chosen: this.color,
            guilty: this.players[seat].hand.some((c) => {
              const cf = this.face(c);
              return cf.color === this._underColor && cf.color !== 'wild';
            }),
          },
          stackable: false,
        };
        this.logEvent(`${this.players[t].name} picks a colour, then draws until they pull it!`);
        this.current = t;
        return;
      }

      case 'colorRoulette': {
        // The next active player picks the colour THEY draw until
        // (the drawer's choice, not the actor's) and draws until they pull it.
        const act = this.activeSeats();
        const victims = [];
        for (let k = 1; k <= this.players.length; k++) {
          const i = this.wrap(seat + this.dir * k);
          if (i === seat) break;
          if (act.includes(i)) { victims.push(i); break; } // next player only
        }
        this.logEvent(`${this.players[seat].name} spins the Wild Color Roulette — the next player picks a colour and draws until they pull it!`);
        if (victims.length) {
          this.pending = {
            type: 'roulette', seat: victims[0], queue: victims.slice(1), by: seat,
            countPenalty: true, at: Date.now(), deadline: Date.now() + RESPONSE_MS,
          };
          this.current = victims[0];
        }
        return;
      }

      case 'flip':
        this.side = this.side === 'light' ? 'dark' : 'light';
        this.logEvent(`FLIP! The table switches to the ${this.side === 'dark' ? 'Dark' : 'Light'} side.`);
        return;

      case 'wild':
      case 'flexNumber':
      case 'punchingThings':
      case 'wildBlueYonder':
        return;

      case 'littleHelp': {
        if (this.discard.length < 2) {
          this.logEvent('Nothing to clone — A Little Help acts as a Wild.');
          return;
        }
        const prev = this.discard[this.discard.length - 2];
        const pf = this.face(prev);
        if (pf.value === 'littleHelp' || pf.value === 'experiment') {
          this.logEvent('Clone loop avoided — A Little Help acts as a Wild.');
          return;
        }
        this.logEvent(`A Little Help clones ${this.cardLabel(pf)}!`);
        const cloneOpts = Object.assign({}, opts, { color: opts.color || this.color });
        return this.applyEffect(seat, pf, cloneOpts, null, prev);
      }

      case 'wildSkip': return this.markSkip(nextSeat());

      case 'wildForcedSwap':
        return this.swapHands(seat, this.pickTarget(seat, opts));

      case 'allDrawOne':
        for (const i of this.activeSeats()) if (i !== seat) this.giveCards(i, 1, seat, {});
        return;

      case 'discardAll': {
        const hand = this.players[seat].hand;
        const keep = [];
        const toss = [];
        for (const c of hand) {
          if (this.face(c).color === f.color) toss.push(c);
          else keep.push(c);
        }
        this.players[seat].hand = keep;
        if (toss.length) {
          this.discard.splice(this.discard.length - 1, 0, ...toss);
          this.logEvent(`${this.players[seat].name} discards ${toss.length} more ${colorName(f.color)} card${toss.length > 1 ? 's' : ''}.`);
          this.recordFx({
            kind: 'dropAll', seat, color: f.color,
            cards: toss.map((c) => Object.assign({}, this.face(c), { rawId: c.id })),
          });
        }
        return;
      }

      case 'pointTaken':
        this.link = null;
        this.pending = {
          type: 'point', at: Date.now(), deadline: Date.now() + POINT_MS,
          by: seat, choices: {},
        };
        this.logEvent('POINT TAKEN! Everyone point at someone…');
        return;

      case 'wildDrawnTogether': {
        const others = this.activeSeats().filter((i) => i !== seat);
        let a = -1; let b = -1;
        if (Array.isArray(opts.targets) && opts.targets.length >= 2) {
          [a, b] = opts.targets;
        } else if (others.length === 1) {
          a = seat; b = others[0];
        }
        const valid = (x) => x != null && x >= 0 && x < this.players.length && !this.players[x].mercyOut;
        if (!valid(a) || !valid(b) || a === b) throw new err('Pick two other players to link.');
        this.link = [a, b];
        this.logEvent(`Drawn Together: ${this.players[a].name} ⇄ ${this.players[b].name}`);
        return;
      }

      case 'wildPileUp': {
        const cards = [];
        let base = null;
        let guard = 0;
        while (guard++ < 200) {
          const c = this.drawOne();
          if (!c) break;
          const cf = this.face(c);
          if (cf.kind === 'wild' && !COLORS.includes(cf.color)) {
            this.deck.unshift(c);
            continue;
          }
          base = c;
          break;
        }
        if (!base) { this.logEvent('The draw pile is empty — Wild Pile Up fizzles.'); return; }
        const bf = this.face(base);
        cards.push(base);
        this.miniPile = { cards, color: bf.color, current: nextSeat() };
        this.logEvent(`Wild Pile Up! Mini-pile of ${colorName(bf.color)} starts.`);
        this.current = this.miniPile.current;
        return;
      }

      case 'cominThrough': {
        const opponents = this.activeSeats().filter((i) => i !== seat);
        for (let k = 0; k < 5 && opponents.length; k++) {
          const t = opponents[Math.floor(Math.random() * opponents.length)];
          this.giveCards(t, 1, seat, {});
        }
        const all = this.activeSeats();
        for (let k = 0; k < 5 && all.length; k++) {
          const t = all[Math.floor(Math.random() * all.length)];
          this.giveCards(t, 1, seat, {});
        }
        this.logEvent("Comin' Through! Cards for everyone!");
        return;
      }

      case 'explosiveResults':
        this.nextDrawBoost = 4;
        this.logEvent('Explosive Results! The next draw is at least 4 cards.');
        return;

      case 'hurryUp':
        this.hurryTurns = HURRY_TURNS;
        this.logEvent(`Hurry Up! ${HURRY_TURNS} turns with only ${HURRY_SECONDS} seconds each!`);
        return;

      case 'crossFade': {
        const n = this.players.length;
        const opp = n === 2 ? this.wrap(seat + 1) : this.wrap(seat + Math.floor(n / 2));
        if (opp !== seat) this.swapHands(seat, opp);
        return;
      }

      case 'getDown': {
        const act = this.activeSeats();
        const least = Math.min(...act.map((i) => this.players[i].hand.length));
        for (const i of act) {
          const pl = this.players[i];
          if (pl.hand.length > least) {
            const n = pl.hand.length - least;
            // Partial Fisher-Yates: bring n random cards to the front in
            // O(n) - repeated splices are O(n^2) on huge hands, and the
            // tossed pile must not be spread-pushed (argument limit).
            for (let k = 0; k < n; k++) {
              const idx = k + Math.floor(Math.random() * (pl.hand.length - k));
              const tmp = pl.hand[k];
              pl.hand[k] = pl.hand[idx];
              pl.hand[idx] = tmp;
            }
            const toss = pl.hand.splice(0, n);
            this.buryDiscards(toss);
            this.logEvent(`${pl.name} dances off ${n} card${n > 1 ? 's' : ''}.`);
          }
        }
        return;
      }

      case 'hotNumber':
        this.hotNumber = true;
        this.logEvent('HOT NUMBER! Non-number, non-theme cards cost you 1 card this round.');
        return;

      case 'danceMachine':
        for (const i of this.activeSeats()) {
          this.players[i].hand.push({
            id: `exp_${seat}_${i}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`,
            pack: 'justdance', color: 'wild', kind: 'wild', value: 'experiment',
          });
        }
        this.logEvent('Just Dance Machine hands out Experiment Cards!');
        return;

      case 'dragon': {
        const act = this.activeSeats();
        const counts = act.map((i) => this.players[i].hand.length);
        const pool = [];
        for (const i of act) {
          // Loop, not spread-push: a hand past ~125k cards (reachable with
          // Infinite Deck + draw-to-match) overflows the argument limit.
          for (const c of this.players[i].hand) pool.push(c);
          this.players[i].hand = [];
        }
        shuffle(pool);
        act.forEach((i, k) => {
          this.players[i].hand = pool.splice(0, counts[k]);
        });
        for (const i of act) this.unoOnLand(i); // redealt to 1 card = catch window
        this.logEvent('The dragon eats every hand and redeals them!');
        return;
      }

      case 'escape':
        card._peeker = seat;
        this.players[seat].peekUntil = Date.now() + 15000;
        this.logEvent(`${this.players[seat].name} escapes and peeks at everyone's hands!`);
        return;

      case 'typhonsTrick': {
        const t = this.pickTarget(seat, opts);
        this.players[t].curseTurns = 1;
        this.logEvent(`Typhon's Trick curses ${this.players[t].name}!`);
        return;
      }

      case 'fenyxPower': {
        const tossed = [];
        for (const i of this.activeSeats()) {
          if (i === seat) continue;
          const pl = this.players[i];
          if (!pl.hand.length) continue;
          const idx = Math.floor(Math.random() * pl.hand.length);
          tossed.push(pl.hand.splice(idx, 1)[0]);
        }
        this.buryDiscards(tossed);
        this.logEvent("Fenyx's Power! Everyone else discards a card.");
        break;
      }

      case 'wildLongboat': {
        const color = this.color;
        const pl = this.players[seat];
        let discarded = 0;
        const tossed = [];
        for (let k = 0; k < 3 && pl.hand.length; k++) {
          const idx = pl.hand.findIndex((c) => this.face(c).color === color);
          if (idx < 0) break;
          tossed.push(pl.hand.splice(idx, 1)[0]);
          discarded++;
        }
        this.buryDiscards(tossed);
        this.logEvent(`Longboat overboard! ${pl.name} jettisons ${discarded} card${discarded === 1 ? '' : 's'}.`);
        return;
      }

      case 'wildRaid': {
        const t = this.pickTarget(seat, opts);
        const victim = this.players[t];
        if (victim.hand.length) {
          const idx = Math.floor(Math.random() * victim.hand.length);
          const [c] = victim.hand.splice(idx, 1);
          this.players[seat].hand.push(c);
          this.logEvent(`${this.players[seat].name} raids ${victim.name} for a card!`);
          this.checkMercy(t, seat);
        }
        return;
      }

      case 'wildGuerrillaRadio':
        for (const i of this.activeSeats()) {
          if (i === seat) continue;
          const pl = this.players[i];
          if (Math.random() < 0.5) {
            const n = Math.min(2, pl.hand.length);
            const tossed = [];
            for (let k = 0; k < n; k++) {
              const idx = Math.floor(Math.random() * pl.hand.length);
              tossed.push(pl.hand.splice(idx, 1)[0]);
            }
            this.buryDiscards(tossed);
            this.logEvent(`Guerrilla Radio: ${pl.name} discards ${n}.`);
          } else {
            this.giveCards(i, 2, seat, {});
            this.logEvent(`Guerrilla Radio: ${pl.name} draws 2.`);
          }
        }
        return;

      case 'wildAllFlip':
        for (const pl of this.players) pl.flexPower = 'green';
        this.logEvent('WILD ALL FLIP! Every Power Card resets to green.');
        return;

      case 'wild5050': {
        let targets = (Array.isArray(opts.targets) ? opts.targets : []).slice(0, 2);
        const act = this.activeSeats();
        if (targets.length < 2 || targets[0] === targets[1]) {
          if (act.length < 2) throw new err('Not enough players for a coin toss.');
          targets = act.slice(0, 2);
        }
        const coin = Math.random() < 0.5 ? 0 : 1;
        const loser = targets[coin];
        const safe = targets[1 - coin];
        this.logEvent(`Gold coin toss — Heads: ${this.players[targets[0]].name}, Tails: ${this.players[targets[1]].name} → ${coin === 0 ? 'HEADS' : 'TAILS'}!`);
        this.logEvent(`${this.players[safe].name} is safe; ${this.players[loser].name} loses the toss and draws 4!`);
        this.giveCards(loser, 4, seat, { consumeBoost: true });
        return;
      }

      default:
        return;
    }
  }

  pickTarget(seat, opts) {
    if (opts.target != null) {
      const t = opts.target;
      if (t === seat || t < 0 || t >= this.players.length || this.players[t].mercyOut) {
        throw new err('Pick another player as the target.');
      }
      return t;
    }
    const others = this.activeSeats().filter((i) => i !== seat);
    if (!others.length) throw new err('No valid target.');
    return others[0];
  }

  swapHands(a, b) {
    if (a === b) return;
    const countA = this.players[a].hand.length;
    const countB = this.players[b].hand.length;
    const t = this.players[a].hand;
    this.players[a].hand = this.players[b].hand;
    this.players[b].hand = t;
    this.logEvent(`${this.players[a].name} swaps hands with ${this.players[b].name}!`);
    this.recordFx({ kind: 'swap', a, b, countA, countB });
    for (const i of [a, b]) {
      const p = this.players[i];
      if (p.hand.length !== 1) p.unoCalled = false;
      else if (!p.unoCalled) this.openCatch(i);
    }
    this.checkMercy(a, null);
    this.checkMercy(b, null);
  }

  /* ---------------------------------------------------------------- */
  /* Draw penalties / response pending                                 */
  /* ---------------------------------------------------------------- */
  openDrawPenalty(source, amount, target) {
    let amt = amount;
    const tp = this.players[target];
    if (tp.god === 'hephaistos' && amt > 0) {
      const before = amt;
      amt = Math.max(0, amt - 1);
      this.logEvent(`Hephaistos forges ${tp.name} a lighter penalty (${before} → ${amt}).`);
    }
    const sp = this.players[source];
    if (sp && sp.god === 'ares' && !sp.firstDrawUsed && source !== target) {
      sp.firstDrawUsed = true;
      amt += 1;
      this.logEvent(`Ares empowers the strike! +1 → ${amt}.`);
    }
    if (this.nextDrawBoost) {
      const before = amt;
      amt = Math.max(amt, this.nextDrawBoost);
      this.nextDrawBoost = 0;
      if (amt !== before) this.logEvent(`Explosive Results! Penalty is now ${amt}.`);
    }

    const top = this.topFace();
    const topVal = drawValue(top);
    this.pending = {
      type: 'draw',
      seat: target,
      amount: amt,
      source,
      at: Date.now(),
      deadline: Date.now() + RESPONSE_MS,
      stackable: !!(this.settings.rules.stacking && topVal != null),
      stackTop: topVal,
      challenge: this.challengeInfo(source, top),
    };
    this.logEvent(`${tp.name} faces +${amt}${this.pending.stackable ? ' (stackable)' : ''}.`);
    this.current = target;
    this.turnGen += 1;
    this.turnState = null;
    this.turnAt = 0;
    this._autoAcceptAt = 0;
    this._autoDrawAt = 0;
    // No jump-in window while a penalty is pending: every eligible jumper
    // would bypass the victim's owed draw, and the client hides the banner.
    this.jump = null;
  }

  /** Interactive response options for a draw penalty (stack/challenge/skip/deflect/pay). */
  drawResponseOptions(seat) {
    const pend = this.pending;
    if (!pend || pend.type !== 'draw' || pend.seat !== seat) return false;
    if (pend.challenge && !this.settings.rules.noBluffing) return true;
    if (pend.stackable && this.settings.rules.stacking && this.hasStackableCard(seat, pend.stackTop)) return true;
    if (this.settings.rules.skipNFlip && this.hasSkipFlip(seat)) return true;
    if (this.hasDeflect(seat)) return true;
    if (this.settings.packs.includes('yara') && pend.amount != null && this.players[seat].pesos >= pend.amount * 3) return true;
    return false;
  }

  hasStackableCard(seat, stackTop) {
    return this.players[seat].hand.some((c) => {
      const val = drawValue(this.face(c));
      if (val == null) return false;
      const mode = this.settings.stackingMode;
      if (mode === 'same') return val === stackTop;
      if (mode === 'strict') return val >= stackTop;
      return true;
    });
  }

  challengeInfo(source, top) {
    if (!top) return null;
    if (!CHALLENGEABLE.has(top.value)) return null;
    if (this.settings.rules.noBluffing) return null;
    const underColor = this._underColor != null ? this._underColor : this.color;
    const offender = source;
    const guilty = this.players[offender].hand.some((c) => {
      const f = this.face(c);
      return f.color === underColor && f.color !== 'wild';
    });
    return { kind: top.value, offender, underColor, guilty };
  }

  /* Response actions during pendings */
  respond(seat, kind, opts = {}) {
    if (kind === 'uno') return this.catchAction(seat, 'uno');
    if (kind === 'catch') return this.catchAction(seat, 'catch');

    const pend = this.pending;
    if (!pend) throw new err('Nothing to respond to.');
    if (pend.type === 'point') return this.respondPoint(seat, opts);
    if (pend.type === 'curse') return this.respondCurse(seat, kind, opts);
    if (pend.type === 'swap7') return this.resolveSwap7(seat, opts.target);
    if (pend.type === 'roulette') return this.respondRoulette(seat, opts);
    if (pend.type !== 'draw') throw new err('Cannot respond now.');
    if (pend.seat !== seat) throw new err('You are not the player facing this penalty.');

    const p = this.players[seat];

    if (kind === 'pickColor') {
      if (!pend.needsColorPick) throw new err('No colour pick needed.');
      if (!COLORS.includes(opts.color)) throw new err('Pick a colour first.');
      pend.untilColor = opts.color;
      pend.needsColorPick = false;
      return this.resolvePenaltyAccept(seat);
    }
    if (kind === 'accept') {
      if (pend.needsColorPick) throw new err('Pick a colour to draw until first.');
      return this.resolvePenaltyAccept(seat);
    }
    if (kind === 'challenge') {
      if (!pend.challenge) throw new err('This card cannot be challenged.');
      return this.resolveChallenge(seat);
    }

    if (kind === 'stack') {
      if (!pend.stackable) throw new err('This penalty cannot be stacked.');
      const card = p.hand.find((c) => c.id === opts.cardId);
      if (!card) throw new err('Card not in hand.');
      const f = this.face(card);
      const val = drawValue(f);
      if (val == null) throw new err('Only draw cards can be stacked.');
      const mode = this.settings.stackingMode;
      if (mode === 'same' && val !== pend.stackTop) throw new err('You must stack the same draw type.');
      if (mode === 'strict' && val < pend.stackTop) throw new err('Stacking needs an equal or higher draw value.');
      if (f.kind === 'wild') {
        this._underColor = this.color;
        this._lastWildPlayer = seat;
        if (COLORS.includes(opts.color)) this.color = opts.color;
      }
      p.hand = p.hand.filter((c) => c.id !== card.id);
      this.discard.push(card);
      p.stats.stacks += 1;
      p.stats.cardsPlayed += 1;
      if (f.kind !== 'number') p.stats.specialsPlayed += 1;
      const newAmount = (pend.amount || 0) + val;
      this.logEvent(`${p.name} stacks! Total is now +${newAmount}.`);
      this.unoOnLand(seat);
      if (p.hand.length === 0) {
        // went out via a stack — penalty still resolves for the next player first
        this._pendingWinner = seat;
      }
      const nextT = this.advanceFrom(seat, this.dir);
      const challengeable = CHALLENGEABLE.has(f.value) && !this.settings.rules.noBluffing;
      this.pending = {
        type: 'draw', seat: nextT, amount: newAmount, source: seat,
        at: Date.now(), deadline: Date.now() + RESPONSE_MS,
        stackable: true, stackTop: val,
        challenge: challengeable
          ? {
              kind: f.value, offender: seat, underColor: this._underColor,
              guilty: this.players[seat].hand.some((c) => {
                const cf = this.face(c);
                return cf.color === (this._underColor || this.color) && cf.color !== 'wild';
              }),
            }
          : null,
      };
      this.current = nextT;
      this.turnGen += 1;
      this.turnState = null;
      this.turnAt = 0;
      return;
    }

    if (kind === 'skipFlip') {
      if (!this.settings.rules.skipNFlip) throw new err("Skip n' Flip is not enabled.");
      const card = p.hand.find((c) => c.id === opts.cardId);
      if (!card) throw new err('Card not in hand.');
      const f = this.face(card);
      if (!['skip', 'reverse'].includes(f.value)) throw new err('Only Skip or Reverse cards work here.');
      if (f.color !== this.color) throw new err('The card must match the active colour.');
      p.hand = p.hand.filter((c) => c.id !== card.id);
      this.discard.push(card);
      if (f.value === 'reverse') this.dir = -this.dir;
      const verb = f.value === 'skip' ? 'passes the penalty with Skip' : 'reverses the penalty';
      const nextT = this.advanceFrom(seat, this.dir);
      this.logEvent(`${p.name} ${verb} → ${this.players[nextT].name}!`);
      this.unoOnLand(seat);
      if (p.hand.length === 0) this._pendingWinner = seat;
      this.pending = {
        type: 'draw', seat: nextT, amount: pend.amount, source: pend.source,
        at: Date.now(), deadline: Date.now() + RESPONSE_MS,
        stackable: pend.stackable, stackTop: pend.stackTop, challenge: null,
      };
      this.current = nextT;
      this.turnGen += 1;
      this.turnState = null;
      this.turnAt = 0;
      return;
    }

    if (kind === 'deflect') {
      const card = p.hand.find((c) => c.id === opts.cardId);
      if (!card) throw new err('Card not in hand.');
      const f = this.face(card);
      if (f.value === 'punchingThings') {
        p.hand = p.hand.filter((c) => c.id !== card.id);
        this.discard.push(card);
        const src = pend.source;
        const back = (pend.amount || 0) * 2;
        this.logEvent(`${p.name} deflects with Punching Things! ${this.players[src].name} draws ${back}!`);
        this.pending = null;
        this.giveCards(src, back, p, { consumeBoost: true });
        this.unoOnLand(seat);
        if (p.hand.length === 0) { this.checkPendingWinner() || this.endRound(seat, 'emptied hand'); return; }
        this.endTurnFrom(seat);
        return;
      }
      if (f.value === 'wildBlueYonder') {
        p.hand = p.hand.filter((c) => c.id !== card.id);
        this.discard.push(card);
        this.logEvent(`Wild Blue Yonder neutralises the penalty on ${p.name}!`);
        this.pending = null;
        this.unoOnLand(seat);
        if (p.hand.length === 0) { this.checkPendingWinner() || this.endRound(seat, 'emptied hand'); return; }
        this.endTurnFrom(seat);
        return;
      }
      throw new err('That card cannot deflect.');
    }

    if (kind === 'pay') {
      if (!this.settings.packs.includes('yara')) throw new err('Pesos are not in play.');
      const cost = (pend.amount || 0) * 3;
      if (p.pesos < cost) throw new err(`Not enough Pesos (need ${cost}).`);
      p.pesos -= cost;
      this.logEvent(`${p.name} pays ${cost} Pesos to skip the penalty!`);
      this.pending = null;
      if (this.checkPendingWinner()) return;
      this.endTurnFrom(seat);
      return;
    }

    throw new err('Unknown response.');
  }

  respondRoulette(seat, opts = {}) {
    const pend = this.pending;
    if (!pend || pend.type !== 'roulette') throw new err('No roulette draw to resolve.');
    if (pend.seat !== seat) throw new err('It is not your roulette draw.');
    if (!COLORS.includes(opts.color)) throw new err('Pick a colour first.');
    return this.resolveRouletteStep(seat, opts.color);
  }

  // One roulette drawer pulls cards until `color`; then the queue advances
  // or the originating flow (card roulette / challenge) completes.
  resolveRouletteStep(seat, color) {
    const pend = this.pending;
    const p = this.players[seat];
    const n = this.drawUntilColor(seat, color);
    if (!pend.quiet) this.logEvent(`${p.name} picks ${colorName(color)} and draws ${n} for the Roulette.`);
    if (pend.countPenalty) {
      p.stats.penaltiesTaken += 1;
      p.stats.penaltyCards += n;
    }
    if (this.phase !== 'playing') { this.pending = null; return; }
    if (!pend.then) this.color = color; // card roulette: the drawer's pick becomes the active colour

    if (pend.then === 'challenge') {
      this.pending = null;
      this.logEvent(`${p.name} draws ${n} until ${colorName(color)}.`);
      const offender = this.players[pend.offender];
      if (offender.hand.length === 0) { this._pendingWinner = null; this.endRound(pend.offender, 'emptied hand'); return; }
      if (this.checkPendingWinner()) return;
      this.current = pend.challenger;
      this.beginTurn();
      return;
    }
    if (pend.then === 'challengeInnocent') {
      this.pending = null;
      this.giveCards(seat, 2, pend.offender, {});
      this.logEvent(`${p.name} draws ${n} + 2 penalty.`);
      if (this.phase !== 'playing') return;
      if (this.checkPendingWinner()) return;
      if (p.mercyOut) { this.current = this.advanceFrom(seat, this.dir); this.beginTurn(); return; }
      if (this.unoOnLand(seat)) { this.endTurnFrom(seat); return; }
      if (p.hand.length === 0) { this.endRound(seat, 'emptied hand'); return; }
      this.endTurnFrom(seat);
      return;
    }

    // card roulette: next victim, or finish and pass the turn from the actor
    const next = (pend.queue || []).find((i) => !this.players[i].mercyOut);
    if (next != null) {
      const rest = pend.queue.filter((i) => i !== next && !this.players[i].mercyOut);
      this.pending = { type: 'roulette', seat: next, queue: rest, by: pend.by, countPenalty: true, at: Date.now(), deadline: Date.now() + RESPONSE_MS };
      this.current = next;
      return;
    }
    this.pending = null;
    if (this.checkPendingWinner()) return;
    this.endTurnFrom(pend.by);
  }

  resolvePenaltyAccept(seat) {
    const pend = this.pending;
    const p = this.players[seat];
    this.pending = null;
    // safety net (e.g. deadline auto-resolve): never draw "until null"
    if (pend.needsColorPick && !pend.untilColor) {
      pend.untilColor = this.bestColor(seat);
      pend.needsColorPick = false;
    }
    if (pend.untilColor) {
      let n = 0;
      let guard = 0;
      while (guard++ < 500) {
        const c = this.drawOne();
        if (!c) break;
        p.hand.push(c);
        n++;
        const f = this.face(c);
        if (f.color === pend.untilColor && f.color !== 'wild') break;
      }
      this.logEvent(`${p.name} draws ${n} until ${colorName(pend.untilColor)}.`);
      p.stats.cardsDrawn += n;
      p.stats.penaltiesTaken += 1;
      p.stats.penaltyCards += n;
      this.checkMercy(seat, pend.source);
      if (n && this.link) {
        const partner = this.link[0] === seat ? this.link[1] : this.link[1] === seat ? this.link[0] : -1;
        if (partner >= 0 && !this.players[partner].mercyOut) {
          this.giveCards(partner, n, pend.source, { isLinkCopy: true });
        }
      }
    } else {
      const amt = pend.amount || 0;
      this.giveCards(seat, amt, pend.source, { consumeBoost: false });
      // cardsDrawn is counted inside giveCards (actual cards, not nominal amt).
      p.stats.penaltiesTaken += 1;
      p.stats.penaltyCards += amt;
    }
    if (this.phase !== 'playing') return;
    if (this.checkPendingWinner()) return;
    if (p.mercyOut) {
      // eliminated by the penalty — carry on from the next player
      this.current = this.advanceFrom(seat, this.dir);
      this.beginTurn();
      return;
    }
    if (this.unoOnLand(seat)) { this.endTurnFrom(seat); return; }
    if (p.hand.length === 0) { this.endRound(seat, 'emptied hand'); return; }
    this.endTurnFrom(seat);
  }

  endTurnFrom(seat) {
    if (this.phase !== 'playing') return;
    if (this.checkPendingWinner()) return;
    if (this.settings.rules.drawAndPlay) {
      const p = this.players[seat];
      if (!p.mercyOut && this.playableCards(seat).length) {
        this.current = seat;
        this.turnGen += 1;
        this.turnState = { hasDrawn: true, anyPlayable: true, mayPass: true, afterPenalty: true };
        this.armTurnTimer();
        this.logEvent(`Draw & Play — ${p.name} may play a card.`);
        return;
      }
    }
    this.current = this.advanceFrom(seat, this.dir);
    this.beginTurn();
  }

  resolveChallenge(seat) {
    const pend = this.pending;
    const ch = pend.challenge;
    const offender = this.players[ch.offender];
    this.logEvent(`${this.players[seat].name} CHALLENGES ${offender.name}'s ${valueName(ch.kind)}!`);
    this.pending = null;
    this.players[seat].stats.challenges += 1;

    if (ch.guilty) {
      this.players[seat].stats.challengeWins += 1;
      this.logEvent(`${offender.name} was bluffing — they had a ${colorName(ch.underColor)} card!`);
      if (ch.kind === 'wdColor') {
        // the bluffing offender picks the colour they draw until
        this.pending = { type: 'roulette', seat: ch.offender, queue: [], by: ch.offender, then: 'challenge', challenger: seat, offender: ch.offender, quiet: true, countPenalty: false, at: Date.now(), deadline: Date.now() + RESPONSE_MS };
        this.logEvent(`${offender.name} picks a colour and draws until they pull it!`);
        return;
      } else {
        this.giveCards(ch.offender, pend.amount || 4, null, {});
      }
      if (this.phase !== 'playing') return;
      if (offender.hand.length === 0) { this._pendingWinner = null; this.endRound(ch.offender, 'emptied hand'); return; }
      if (this.checkPendingWinner()) return;
      // defender keeps their turn
      this.current = seat;
      this.beginTurn();
      return;
    }

    this.logEvent(`${offender.name} was innocent!`);
    if (ch.kind === 'wdColor') {
      // innocent: the challenger picks the colour they draw until (+2 after)
      this.pending = { type: 'roulette', seat, queue: [], by: seat, then: 'challengeInnocent', challenger: seat, offender: ch.offender, quiet: true, countPenalty: false, at: Date.now(), deadline: Date.now() + RESPONSE_MS };
      this.logEvent(`${this.players[seat].name} picks a colour and draws until they pull it (+2).`);
      return;
    } else {
      this.giveCards(seat, pend.amount || 4, ch.offender, { consumeBoost: false });
    }
    if (this.phase !== 'playing') return;
    if (this.checkPendingWinner()) return;
    const p = this.players[seat];
    if (p.mercyOut) {
      this.current = this.advanceFrom(seat, this.dir);
      this.beginTurn();
      return;
    }
    if (this.unoOnLand(seat)) { this.endTurnFrom(seat); return; }
    if (p.hand.length === 0) { this.endRound(seat, 'emptied hand'); return; }
    this.endTurnFrom(seat);
  }

  drawUntilColor(seat, color) {
    const p = this.players[seat];
    let n = 0;
    const got = [];
    let guard = 0;
    while (guard++ < 500) {
      const c = this.drawOne();
      if (!c) break;
      p.hand.push(c);
      got.push(c);
      n++;
      const f = this.face(c);
      if (f.color === color && f.color !== 'wild') break;
    }
    if (n) p.stats.cardsDrawn += n;
    if (got.length) this.recordDrawFx(seat, got, { slow: true }); // draw-until-colour: clients pace these slowly
    if (n && p.hand.length > 1) p.unoCalled = false;
    this.checkMercy(seat, null);
    return n;
  }

  /* ---------------------------------------------------------------- */
  /* Catch window (parallel)                                           */
  /* ---------------------------------------------------------------- */
  catchAction(seat, kind) {
    const win = this.catchWin;
    if (!win) throw new err('No catch window open.');
    if (kind === 'uno') {
      if (seat !== win.seat) throw new err('Only the player with one card can call UNO here.');
      this.players[seat].unoCalled = true;
      this.players[seat].stats.unoCalls += 1;
      this.catchWin = null;
      this.logEvent(`${this.players[seat].name} yells UNO just in time!`);
      return;
    }
    if (kind === 'catch') {
      if (seat === win.seat) throw new err('You cannot catch yourself.');
      const target = win.seat;
      this.catchWin = null;
      this.players[seat].stats.catches += 1;
      this.players[target].stats.penaltyCards += 2;
      this.logEvent(`${this.players[seat].name} catches ${this.players[target].name}! +2 cards.`);
      this.giveCards(target, 2, seat, {});
      this.players[target].unoCalled = false;
      return;
    }
    throw new err('Unknown catch action.');
  }

  /* ---------------------------------------------------------------- */
  /* Point Taken / curse / swap7                                       */
  /* ---------------------------------------------------------------- */
  respondPoint(seat, opts) {
    const pend = this.pending;
    if (!pend || pend.type !== 'point') throw new err('No point-taking vote.');
    const target = opts.target;
    if (target == null || target === seat || this.players[target] || false) {
      // fall through to validation below
    }
    if (target == null || target === seat || target < 0 || target >= this.players.length || this.players[target].mercyOut) {
      const others = this.activeSeats().filter((i) => i !== seat);
      pend.choices[seat] = others.length ? others[Math.floor(Math.random() * others.length)] : seat;
    } else {
      pend.choices[seat] = target;
    }
    const done = this.activeSeats().every((i) => pend.choices[i] != null);
    if (done) this.resolvePoint();
    else this.logEvent(`${this.players[seat].name} points…`);
  }

  resolvePoint() {
    const pend = this.pending;
    if (!pend || pend.type !== 'point') return;
    const counts = {};
    for (const i of this.activeSeats()) {
      let t = pend.choices[i];
      if (t == null || t === i) {
        const others = this.activeSeats().filter((x) => x !== i);
        t = others.length ? others[Math.floor(Math.random() * others.length)] : i;
      }
      counts[t] = (counts[t] || 0) + 1;
    }
    this.pending = null;
    this.link = null;
    for (const i of this.activeSeats()) {
      const n = Math.min(5, counts[i] || 0);
      if (n > 0) {
        this.giveCards(i, n, null, {});
        this.logEvent(`${this.players[i].name} gets pointed at ${counts[i]}× → draws ${n}.`);
      }
    }
    if (this.phase !== 'playing') return;
    if (this.checkPendingWinner()) return;
    this.endTurnFrom(pend.by);
  }

  respondCurse(seat, kind, opts) {
    const pend = this.pending;
    if (!pend || pend.type !== 'curse' || pend.seat !== seat) throw new err('No curse to resolve.');
    const p = this.players[seat];
    this.pending = null;
    p.curseTurns = 0;
    if (kind === 'discard' && opts.cardId) {
      const card = p.hand.find((c) => c.id === opts.cardId);
      if (card) {
        p.hand = p.hand.filter((c) => c.id !== card.id);
        this.discard.push(card);
        this.logEvent(`${p.name} discards to break Typhon's Curse.`);
      } else {
        this.giveCards(seat, 1, null, {});
        this.logEvent(`Curse backfires — ${p.name} draws 1.`);
      }
    } else {
      this.giveCards(seat, 1, null, {});
      this.logEvent(`${p.name} draws 1 to feed the curse.`);
    }
    if (this.phase !== 'playing') return;
    if (this.checkPendingWinner()) return;
    if (p.hand.length === 0) { this.endRound(seat, 'emptied hand'); return; }
    this.beginTurn();
  }

  resolveSwap7(seat, target) {
    const pend = this.pending;
    if (!pend || pend.type !== 'swap7' || pend.seat !== seat) throw new err('No swap pending.');
    if (target === seat || target == null || target < 0 || target >= this.players.length || this.players[target].mercyOut) {
      throw new err('Pick another player.');
    }
    this.pending = null;
    this.swapHands(seat, target);
    if (this.phase !== 'playing') return;
    if (this.checkPendingWinner()) return;
    if (this.players[seat].hand.length === 0) { this.endRound(seat, 'emptied hand'); return; }
    this.endTurnFrom(seat);
  }

  /* ---------------------------------------------------------------- */
  /* Voluntary draw / turn actions                                     */
  /* ---------------------------------------------------------------- */
  drawAction(seat) {
    if (this.phase !== 'playing') throw new err('The round is not running.');
    if (this.pending) throw new err(this.pendingHint(seat));
    if (this.jump) throw new err('Jump-in window open — wait.');
    if (this.miniPile) throw new err('You must match the mini-pile or take it.');
    if (seat !== this.current) throw new err('It is not your turn.');
    if (this.turnState && this.turnState.hasDrawn) throw new err('You already drew this turn.');

    const p = this.players[seat];
    let count = 1;
    let consumeBoost = false;
    if (this.nextDrawBoost) {
      count = Math.max(1, this.nextDrawBoost);
      consumeBoost = true;
    }

    if (this.settings.rules.drawToMatch && !this.playableCards(seat).length) {
      let n = 0;
      const drawn = [];
      let guard = 0;
      while (guard++ < 500) {
        const c = this.drawOne();
        if (!c) break;
        p.hand.push(c);
        drawn.push(c);
        n++;
        if (this.isPlayable(seat, c)) break;
      }
      this.nextDrawBoost = 0;
      this.logEvent(`${p.name} draws ${n} to match.`);
      p.stats.cardsDrawn += n;
      if (drawn.length) this.recordDrawFx(seat, drawn);
      if (n && p.hand.length > 1) p.unoCalled = false;
      this.checkMercy(seat, null);
      if (this.phase !== 'playing') return;
      if (p.mercyOut) { this.current = this.advanceFrom(seat, this.dir); this.beginTurn(); return; }
      const playableDrawn = drawn.find((c) => this.isPlayable(seat, c));
      if (playableDrawn) {
        this.turnState = { hasDrawn: true, mustPlay: playableDrawn.id, mayPass: false };
        this.armTurnTimer();
        return;
      }
      this.endTurn();
      return;
    }

    const drawnCards = [];
    for (let k = 0; k < count; k++) {
      const c = this.drawOne();
      if (!c) break;
      p.hand.push(c);
      drawnCards.push(c);
    }
    if (consumeBoost) this.nextDrawBoost = 0;
    if (!drawnCards.length) {
      this.logEvent('No cards left to draw.');
      this.endTurn();
      return;
    }
    this.logEvent(`${p.name} draws ${drawnCards.length} card${drawnCards.length > 1 ? 's' : ''}.`);
    p.stats.cardsDrawn += drawnCards.length;
    this.checkMercy(seat, null);
    if (this.phase !== 'playing') return;
    if (p.mercyOut) { this.current = this.advanceFrom(seat, this.dir); this.beginTurn(); return; }

    const playableDrawn = drawnCards.filter((c) => this.isPlayable(seat, c));

    if (playableDrawn.length) {
      if (this.settings.rules.forcePlay) {
        this.turnState = { hasDrawn: true, mustPlay: playableDrawn[0].id, mayPass: false };
        this.logEvent('Force Play — you must play the drawn card!');
      } else {
        this.turnState = { hasDrawn: true, mayPlayIds: playableDrawn.map((c) => c.id), mayPass: true };
      }
      this.armTurnTimer();
      return;
    }

    if (this.settings.rules.drawAndPlay && this.playableCards(seat).length) {
      this.turnState = { hasDrawn: true, anyPlayable: true, mayPass: true };
      this.armTurnTimer();
      this.logEvent('Draw & Play — you may play a card.');
      return;
    }

    this.endTurn();
  }

  passAction(seat) {
    if (this.phase !== 'playing') throw new err('The round is not running.');
    if (this.pending) throw new err(this.pendingHint(seat));
    if (seat !== this.current) throw new err('It is not your turn.');
    if (!this.turnState || !this.turnState.mayPass) throw new err('You cannot pass now.');
    this.endTurn();
  }

  unoAction(seat) {
    const p = this.players[seat];
    if (p.unoCalled) throw new err('You already called UNO.');
    const inCatchWindow = !!(this.catchWin && this.catchWin.seat === seat);
    if (p.hand.length === 1 && !inCatchWindow) throw new err('Too late — the UNO catch window has closed.');
    if (p.hand.length > 2) throw new err('You can only call UNO with 1 or 2 cards.');
    p.unoCalled = true;
    if (inCatchWindow) {
      // Saved during the catch window — count it now (the play that
      // dropped us to 1 already passed the consumption check).
      p.stats.unoCalls += 1;
      this.catchWin = null;
      this.logEvent(`${p.name} yells UNO just in time!`);
    }
    // else: pre-armed at 2 cards — counted/logged when the play down
    // to 1 card lands (play() UNO check).
  }

  /* ---------------------------------------------------------------- */
  /* Mini-pile (Wild Pile Up)                                          */
  /* ---------------------------------------------------------------- */
  playMiniPile(seat, cardId) {
    const pile = this.miniPile;
    if (!pile) throw new err('No mini-pile.');
    if (seat !== pile.current) throw new err('It is not your turn on the mini-pile.');
    const p = this.players[seat];
    const card = p.hand.find((c) => c.id === cardId);
    if (!card) throw new err('Card not in hand.');
    const f = this.face(card);
    const matches = f.color === pile.color || f.kind === 'wild';
    if (!matches) throw new err(`You need a ${colorName(pile.color)} card (or a wild).`);
    p.hand = p.hand.filter((c) => c.id !== card.id);
    pile.cards.push(card);
    p.stats.cardsPlayed += 1;
    if (f.kind !== 'number') p.stats.specialsPlayed += 1;
    this.logEvent(`${p.name} adds to the mini-pile.`);
    this.unoOnLand(seat);
    const nxt = this.advanceFrom(seat, this.dir);
    pile.current = nxt;
    this.current = nxt;
    this.turnGen += 1;
    if (this.hurryTurns > 0 || this.settings.turnTimer > 0) this.armTurnTimer();
    else this.turnAt = Date.now() + 30000;
    this.autoCheckMiniPile();
  }

  autoCheckMiniPile() {
    const pile = this.miniPile;
    if (!pile) return;
    const p = this.players[pile.current];
    const can = p.hand.some((c) => {
      const f = this.face(c);
      return f.color === pile.color || f.kind === 'wild';
    });
    if (!can) {
      p.hand = p.hand.concat(pile.cards);
      this.logEvent(`${p.name} can't match — takes the mini-pile (${pile.cards.length} cards)!`);
      this.miniPile = null;
      this.unoOnLand(pile.current);
      this.checkMercy(pile.current, null);
      if (this.phase !== 'playing') return;
      this.turnState = null;
      this.current = this.advanceFrom(pile.current, this.dir);
      this.beginTurn();
    }
  }

  /* ---------------------------------------------------------------- */
  /* FLEX helpers                                                      */
  /* ---------------------------------------------------------------- */
  checkFlexReset() {
    if (this.settings.deckPack !== 'flex') return;
    const act = this.activeSeats();
    if (act.length && act.every((i) => this.players[i].flexPower === 'red')) {
      for (const p of this.players) p.flexPower = 'green';
      this.logEvent('All Power Cards were red — everything flips back to green!');
    }
  }

  /* ---------------------------------------------------------------- */
  /* Scoring / round end                                               */
  /* ---------------------------------------------------------------- */
  handPoints(seat) {
    return this.players[seat].hand.reduce((s, c) => s + (this.face(c).points || 0), 0);
  }

  endRound(winner, reason) {
    if (this.phase !== 'playing') return;
    this.phase = 'roundEnd';
    this.pending = null;
    this.catchWin = null;
    this.jump = null;
    this.turnState = null;
    this.turnAt = 0;
    this._pendingWinner = null;

    const breakdown = [];
    let total = 0;
    for (const i of this.activeSeats()) {
      if (i === winner) continue;
      const pts = this.handPoints(i);
      total += pts;
      breakdown.push({ seat: i, name: this.players[i].name, points: pts, cards: this.players[i].hand.length });
    }
    const w = this.players[winner];
    const cargoBonus = w.cargo * 10;
    const gained = total + cargoBonus;
    w.score += gained;
    w.stats.roundsWon += 1;
    w.stats.pointsScored += gained;
    if (gained > w.stats.bestRound) w.stats.bestRound = gained;
    this.logEvent(`${w.name} wins the round (+${gained}${cargoBonus ? ` incl. ${cargoBonus} cargo` : ''}) — ${reason}.`);

    const teamScore = (t) => this.players.filter((p) => p.team === t).reduce((s, p) => s + p.score, 0);
    const target = this.settings.targetScore;
    const winnerTeamScore = this.settings.mode === 'teams' ? teamScore(w.team) : w.score;
    const gameOver = winnerTeamScore >= target;

    if (gameOver) {
      this.phase = 'gameEnd';
      this.gameWinner = this.settings.mode === 'teams'
        ? { team: w.team, names: this.players.filter((p) => p.team === w.team).map((p) => p.name) }
        : { seat: winner, name: w.name };
      if (this.settings.mode === 'teams') {
        for (const p of this.players) if (p.team === w.team) p.stats.gamesWon += 1;
      } else {
        w.stats.gamesWon += 1;
      }
    }

    this.results = {
      winner,
      winnerName: w.name,
      winnerTeam: w.team,
      reason,
      gained,
      breakdown,
      gameOver,
      scores: this.players.map((p, i) => ({
        seat: i, name: p.name, score: p.score,
        team: p.team, mercyOut: p.mercyOut, cargo: p.cargo,
        stats: Object.assign({}, p.stats, { cardCounts: Object.assign({}, p.stats.cardCounts) }),
      })),
      target,
    };

    if (gameOver) {
      const who = this.settings.mode === 'teams'
        ? `Team ${w.team === 0 ? 'A' : 'B'} (${this.gameWinner.names.join(', ')})`
        : w.name;
      this.logEvent(`${who} wins the game to ${target}!`);
    }
  }

  nextRound() {
    if (this.phase === 'playing') throw new err('The round is still running.');
    if (this.phase === 'gameEnd') throw new err('The game is over — start a rematch.');
    this.startRound();
  }

  /* ---------------------------------------------------------------- */
  /* Deadlines (tick)                                                  */
  /* ---------------------------------------------------------------- */
  tick() {
    if (this.phase !== 'playing') return false;
    const now = Date.now();
    let changed = false;

    // catch window expiry — just closes, flow continues in parallel
    if (this.catchWin && now >= this.catchWin.deadline) {
      this.catchWin = null;
      changed = true;
    }

    // jump-in window
    if (this.jump && now >= this.jump.at) {
      this.jump = null;
      changed = true;
      if (this.phase === 'playing' && this.pending && this.pending.type === 'draw') {
        this._autoAcceptAt = now + 1200; // re-arm auto-accept after jump window
      } else if (this.phase === 'playing' && !this.pending && !this.miniPile) {
        this.endTurn();
      }
    }

    // pendings
    if (this.pending) {
      const pend = this.pending;
      // Auto-accept draw penalty when the victim has no interactive options
      // (and the jump-in window, if any, has closed).
      if (pend.type === 'draw' && !this.jump && pend.seat >= 0) {
        if (!this._autoAcceptAt) this._autoAcceptAt = now + 1800;
        if (now >= this._autoAcceptAt && !this.drawResponseOptions(pend.seat)) {
          changed = true;
          this.logEvent('No response available — penalty taken automatically.');
          try { this.resolvePenaltyAccept(pend.seat); } catch (e) {
            this.pending = null;
            this.logEvent(`(auto-resolved: ${e.message})`);
            if (this.phase === 'playing') this.endTurn();
          }
          this._autoAcceptAt = 0;
        }
      } else if (pend.type === 'draw') {
        this._autoAcceptAt = 0;
      }
      if (this.pending && now >= pend.deadline) {
        changed = true;
        try {
          if (pend.type === 'draw') {
            this.logEvent('Time up — penalty taken.');
            this.resolvePenaltyAccept(pend.seat);
          } else if (pend.type === 'point') {
            this.resolvePoint();
          } else if (pend.type === 'curse') {
            this.respondCurse(pend.seat, 'draw', {});
          } else if (pend.type === 'roulette') {
            const color = this.bestColor(pend.seat);
            this.logEvent(`Time up — ${this.players[pend.seat].name} draws until ${colorName(color)}.`);
            this.resolveRouletteStep(pend.seat, color);
          } else if (pend.type === 'swap7') {
            const others = this.activeSeats().filter((i) => i !== pend.seat);
            this.pending = null;
            if (others.length) this.swapHands(pend.seat, others[Math.floor(Math.random() * others.length)]);
            if (this.phase === 'playing') this.endTurnFrom(pend.seat);
          } else {
            this.pending = null;
          }
        } catch (e) {
          this.pending = null;
          this.logEvent(`(auto-resolved: ${e.message})`);
          if (this.phase === 'playing') this.endTurn();
        }
      }
    }

    // mini-pile safety: current player cannot match → they take it
    if (this.miniPile && !this.pending && !this.jump) {
      const pile = this.miniPile;
      const p = this.players[pile.current];
      const can = p && !p.mercyOut && p.hand.some((c) => {
        const f = this.face(c);
        return f.color === pile.color || f.kind === 'wild';
      });
      if (!can) {
        this.autoCheckMiniPile();
        changed = true;
      } else if (this.miniPile && !this.turnAt) {
        // pile turns always get a deadline so an AFK player cannot stall the table
        this.turnAt = now + 30000;
      }
    }

    // auto-draw when the current player has nothing to play (post jump-in window)
    if (this.phase === 'playing' && !this.pending && !this.jump && !this.miniPile &&
        this._autoDrawAt && now >= this._autoDrawAt) {
      this._autoDrawAt = 0;
      const seat = this.current;
      const p = this.players[seat];
      if (p && !p.mercyOut && !this.turnState && this.playableCards(seat).length === 0) {
        changed = true;
        this.logEvent(`${p.name} has no valid card — draws automatically.`);
        try { this.drawAction(seat); } catch (e) {
          this.logEvent(`(auto-draw failed: ${e.message})`);
          try { if (this.phase === 'playing' && !this.pending) this.endTurn(); } catch (_) {}
        }
      }
    }

    // turn timer
    if (this.phase === 'playing' && !this.pending && !this.jump && this.turnAt && now >= this.turnAt) {
      changed = true;
      this.turnAt = 0;
      this.autoAct();
    }

    return changed;
  }

  autoAct() {
    const seat = this.current;
    const p = this.players[seat];
    if (!p || p.mercyOut) return;
    try {
      if (this.miniPile && this.miniPile.current === seat) {
        const pile = this.miniPile;
        const match = p.hand.find((c) => {
          const f = this.face(c);
          return f.color === pile.color || f.kind === 'wild';
        });
        if (match) return this.playMiniPile(seat, match.id);
        // no match: take the pile
        p.hand = p.hand.concat(pile.cards);
        this.logEvent(`${p.name} can't match — takes the mini-pile (${pile.cards.length} cards)!`);
        this.miniPile = null;
        this.checkMercy(seat, null);
        if (this.phase !== 'playing') return;
        this.current = this.advanceFrom(seat, this.dir);
        this.beginTurn();
        return;
      }
      if (this.turnState && this.turnState.mustPlay) {
        const card = p.hand.find((c) => c.id === this.turnState.mustPlay);
        if (card) {
          const f = this.face(card);
          return this.play(seat, card.id, { color: this.needsColor(f) || (f.kind === 'wild' && this.needsColor(f)) ? this.bestColor(seat) : undefined });
        }
      }
      const playable = this.playableCards(seat);
      if (playable.length) {
        const card = playable[0];
        const f = this.face(card);
        const opts = {};
        if (this.needsColor(f)) opts.color = this.bestColor(seat);
        return this.play(seat, card.id, opts);
      }
      return this.drawAction(seat);
    } catch (e) {
      this.logEvent(`(${p.name} times out: ${e.message})`);
      try {
        if (this.phase === 'playing' && !this.pending) this.endTurn();
      } catch (_) { /* noop */ }
    }
  }

  bestColor(seat) {
    const counts = { red: 0, yellow: 0, green: 0, blue: 0 };
    for (const c of this.players[seat].hand) {
      const f = this.face(c);
      if (counts[f.color] != null) counts[f.color]++;
    }
    let best = 'red';
    for (const k of Object.keys(counts)) if (counts[k] > counts[best]) best = k;
    return best;
  }

  /* sevenZero hook after a normal play */
  postPlayHook(seat, cardId) {
    if (!this.settings.rules.sevenZero) return;
    if (this.phase !== 'playing' || this.pending) return;
    const last = this.discard[this.discard.length - 1];
    if (!last || last.id !== cardId) return;
    const f = this.face(last);
    if (f.kind !== 'number') return;
    const p = this.players[seat];

    if (f.value === 7) {
      const others = this.activeSeats().filter((i) => i !== seat);
      if (others.length === 1) {
        // Only one possible swap partner — swap immediately, no prompt.
        // play()'s tail advances the turn as usual afterwards.
        this.swapHands(seat, others[0]);
        return;
      }
      this.pending = { type: 'swap7', seat, at: Date.now(), deadline: Date.now() + SWAP7_MS };
      this.logEvent(`${p.name} plays 7 — pick a player to swap hands with!`);
      this.turnAt = 0;
      this.turnGen += 1;
      return;
    }
    if (f.value === 0) {
      const n = this.players.length;
      const counts = this.players.map((p) => p.hand.length);
      const newHands = new Array(n);
      for (let i = 0; i < n; i++) newHands[this.wrap(i + this.dir)] = this.players[i].hand;
      for (let i = 0; i < n; i++) this.players[i].hand = newHands[i];
      this.logEvent('0! Everyone passes their hands in the current direction.');
      this.recordFx({ kind: 'rotate', dir: this.dir, counts });
      for (const pl of this.players) if (pl.hand.length !== 1) pl.unoCalled = false;
      this.checkMercyAll();
    }
  }

  checkMercyAll() {
    for (const i of this.activeSeats()) this.checkMercy(i, null);
  }

  pendingHint(seat) {
    const pend = this.pending;
    if (!pend) return 'Cannot do that now.';
    if (pend.type === 'draw') return pend.seat === seat ? 'Respond to the draw penalty first.' : 'Waiting on another player.';
    if (pend.type === 'point') return 'Point at someone!';
    if (pend.type === 'curse') return 'Resolve the curse first.';
    if (pend.type === 'swap7') return 'Pick a player to swap with.';
    return 'Cannot do that now.';
  }

  /* ---------------------------------------------------------------- */
  /* Snapshot per player                                               */
  /* ---------------------------------------------------------------- */
  snapshotFor(viewerId) {
    const vIdx = this.players.findIndex((p) => p.id === viewerId);
    const v = vIdx >= 0 ? this.players[vIdx] : null;
    const now = Date.now();

    const players = this.players.map((p, i) => {
      const canSee = v && (i === vIdx || v.peekUntil > now || v.mercyOut); // mercy-eliminated viewers watch everyone's cards
      return {
        seat: i,
        id: p.id,
        name: p.name,
        team: p.team,
        seatColor: p.seatColor,
        handCount: p.hand.length,
        hand: canSee ? p.hand.map((c) => this.face(c)) : undefined,
        score: p.score,
        connected: p.connected,
        uno: p.hand.length === 1 || p.unoCalled,
        unoCalled: p.unoCalled,
        mercyOut: p.mercyOut,
        god: p.god,
        cargo: p.cargo,
        pesos: p.pesos,
        flexPower: p.flexPower,
        curse: p.curseTurns > 0,
        peeking: p.peekUntil > now,
        isCurrent: this.phase === 'playing' && i === this.current,
        stats: p.stats,
      };
    });

    const top = this.topFace();
    const st = this.turnState;
    const isViewerTurn = this.phase === 'playing' && vIdx === this.current;

    let myPending = null;
    if (this.pending) {
      const pend = this.pending;
      const relevant = pend.type === 'point' || pend.seat === vIdx || vIdx >= 0;
      if (relevant) {
        myPending = {
          type: pend.type,
          seat: pend.seat,
          deadline: pend.deadline,
          you: pend.seat === vIdx,
          amount: pend.amount,
          untilColor: pend.untilColor || null,
          needsColorPick: !!pend.needsColorPick,
          queueLeft: pend.type === 'roulette' && pend.queue ? pend.queue.length : 0,
          stackTop: pend.stackTop,
          by: pend.by,
          canStack: !!(pend.type === 'draw' && pend.stackable && pend.seat === vIdx && this.settings.rules.stacking && this.hasStackableCard(vIdx, pend.stackTop)),
          canChallenge: !!(pend.type === 'draw' && pend.challenge && pend.seat === vIdx && !this.settings.rules.noBluffing),
          canSkipFlip: !!(pend.type === 'draw' && this.settings.rules.skipNFlip && pend.seat === vIdx && this.hasSkipFlip(vIdx)),
          canDeflect: !!(pend.type === 'draw' && pend.seat === vIdx && this.hasDeflect(vIdx)),
          canPay: !!(pend.type === 'draw' && pend.seat === vIdx && pend.amount != null &&
            this.settings.packs.includes('yara') && v && v.pesos >= (pend.amount || 0) * 3),
          canRespond: pend.type === 'draw' && pend.seat === vIdx,
        };
      }
    }

    return {
      phase: this.phase,
      roundNo: this.roundNo,
      settings: this.settings,
      you: v ? {
        seat: vIdx,
        id: v.id,
        name: v.name,
        team: v.team,
        seatColor: v.seatColor,
        hand: v.hand.map((c) => Object.assign({}, this.face(c), { rawId: c.id })),
        score: v.score,
        unoCalled: v.unoCalled,
        god: v.god,
        cargo: v.cargo,
        pesos: v.pesos,
        flexPower: v.flexPower,
        curse: v.curseTurns > 0,
        peeking: v.peekUntil > now,
        mercyOut: v.mercyOut,
        stats: v.stats,
      } : null,
      players,
      current: this.current,
      currentName: this.players[this.current] ? this.players[this.current].name : null,
      dir: this.dir,
      color: this.color,
      side: this.side,
      top: top ? Object.assign({}, top, { rawId: this.discard[this.discard.length - 1].id }) : null,
      deckCount: this.deck.length,
      discardCount: this.discard.length,
      link: this.link,
      miniPile: this.miniPile
        ? { color: this.miniPile.color, count: this.miniPile.cards.length, current: this.miniPile.current }
        : null,
      hotNumber: this.hotNumber,
      hurryTurns: this.hurryTurns,
      nextDrawBoost: this.nextDrawBoost || 0,
      jump: this.jump
        ? { deadline: this.jump.at, forYou: this.jump.eligible.includes(vIdx), eligibleSeats: this.jump.eligible }
        : null,
      catchWin: this.catchWin
        ? { seat: this.catchWin.seat, deadline: this.catchWin.deadline, you: this.catchWin.seat === vIdx, canCatch: vIdx >= 0 && vIdx !== this.catchWin.seat }
        : null,
      turnAt: this.turnAt || 0,
      turnState: isViewerTurn && st
        ? {
            hasDrawn: !!st.hasDrawn,
            mustPlay: st.mustPlay || null,
            mayPlayIds: st.mayPlayIds || null,
            anyPlayable: !!st.anyPlayable,
            mayPass: !!st.mayPass,
            afterPenalty: !!st.afterPenalty,
            mayDraw: !st.hasDrawn,
          }
        : isViewerTurn && !this.pending && !this.miniPile
          ? { mayDraw: true, mayPass: false }
          : null,
      canJump: !!(this.jump && this.jump.eligible.includes(vIdx)),
      pending: myPending,
      log: this.log.slice(-16),
      fx: this._fx.slice(-8).map((e) => (e.kind === 'draw' && e.seat !== vIdx)
        ? Object.assign({}, e, { faces: [] }) // never leak drawn faces to other clients
        : e),
      results: this.results,
      gameWinner: this.gameWinner,
      topCardLabel: top ? this.cardLabel(top) : null,
      turnTimer: this.settings.turnTimer,
      miniPileMust: this.miniPile && this.miniPile.current === vIdx
        ? this.players[vIdx].hand.filter((c) => {
            const f = this.face(c);
            return f.color === this.miniPile.color || f.kind === 'wild';
          }).map((c) => c.id)
        : null,
      stackableIds: myPending && myPending.canStack
        ? this.players[vIdx].hand.filter((c) => {
            const val = drawValue(this.face(c));
            if (val == null) return false;
            const mode = this.settings.stackingMode;
            if (mode === 'same') return val === myPending.stackTop;
            if (mode === 'strict') return val >= myPending.stackTop;
            return true;
          }).map((c) => c.id)
        : null,
      skipFlipIds: myPending && myPending.canSkipFlip
        ? this.players[vIdx].hand.filter((c) => {
            const f = this.face(c);
            return ['skip', 'reverse'].includes(f.value) && f.color === this.color;
          }).map((c) => c.id)
        : null,
      deflectIds: myPending && myPending.canDeflect
        ? this.players[vIdx].hand.filter((c) => {
            const f = this.face(c);
            return f.value === 'punchingThings' || f.value === 'wildBlueYonder';
          }).map((c) => c.id)
        : null,
      curseDiscardIds: myPending && myPending.type === 'curse' && myPending.you
        ? this.players[vIdx].hand.map((c) => c.id)
        : null,
    };
  }

  hasSkipFlip(seat) {
    if (!this.settings.rules.skipNFlip) return false;
    return this.players[seat].hand.some((c) => {
      const f = this.face(c);
      return ['skip', 'reverse'].includes(f.value) && f.color === this.color;
    });
  }

  hasDeflect(seat) {
    return this.players[seat].hand.some((c) => {
      const f = this.face(c);
      return f.value === 'punchingThings' || f.value === 'wildBlueYonder';
    });
  }
}

function err(msg) {
  const e = new Error(msg);
  e.game = true;
  return e;
}

function colorName(c) {
  const map = {
    red: 'Red', yellow: 'Yellow', green: 'Green', blue: 'Blue', wild: 'Wild',
    black: 'Black', pink: 'Pink', teal: 'Teal', orange: 'Orange', purple: 'Purple',
  };
  return map[c] || c;
}

function valueName(v) {
  const map = {
    skip: 'Skip', reverse: 'Reverse', draw1: 'Draw One', draw2: 'Draw Two', draw4: 'Draw Four',
    draw5: 'Draw Five', wild: 'Wild', wildDraw2: 'Wild Draw Two', wildDraw4: 'Wild Draw Four',
    wildDrawColor: 'Wild Draw Color', flip: 'Flip', skipEveryone: 'Skip Everyone',
    wildReverseDraw4: 'Wild Reverse Draw Four', wildDraw6: 'Wild Draw Six', wildDraw10: 'Wild Draw Ten',
    colorRoulette: 'Wild Color Roulette', discardAll: 'Discard All', pointTaken: 'Point Taken',
    wildDrawnTogether: 'Wild Drawn Together', wildPileUp: 'Wild Pile Up', wild5050: 'Wild 50/50',
    cominThrough: "Comin' Through", explosiveResults: 'Explosive Results', hurryUp: 'Hurry Up!',
    wildBlueYonder: 'Wild Blue Yonder', crossFade: 'Cross-Fade', getDown: 'Get Down',
    hotNumber: 'Hot Number', danceMachine: 'Just Dance Machine', dragon: 'Dragon', escape: 'Escape',
    punchingThings: 'Punching Things', littleHelp: 'A Little Help', typhonsTrick: "Typhon's Trick",
    fenyxPower: 'Fenyx Power', wildLongboat: 'Wild Longboat', wildRaid: 'Wild Raid',
    wildGuerrillaRadio: 'Wild Guerrilla Radio', wildAllFlip: 'Wild All Flip',
    wildSkip: 'Wild Skip', wildReverse: 'Wild Reverse', wildSkipTwo: 'Wild Skip Two',
    wildTargetedDraw2: 'Wild Targeted Draw Two', wildForcedSwap: 'Wild Forced Swap',
    experiment: 'Experiment Card', targetedDraw2: 'Wild Targeted Draw Two',
    targetedDraw4: 'Wild Targeted Draw Four', allDrawOne: 'All Draw One',
    reverseSkip: 'Reverse Skip', flexNumber: 'Flex Number',
  };
  return map[v] || v;
}

module.exports = { Game, err, colorName, valueName, SEAT_COLORS, GOD_NAMES, makeStats };
