'use strict';
/*
 * Headless engine test — plays many random games across pack/rule combos
 * to shake out crashes and verify invariants.
 */

const { Game } = require('../server/game/engine');
const { validateSettings, applyPackImplies, HOUSE_RULES, PACKS, DECK_PACKS, ADDITIVE_PACKS, COSMETIC_PACKS } = require('../server/game/packs');
const { buildDeck } = require('../server/game/cards');

let failures = 0;
function assert(cond, msg) {
  if (!cond) {
    failures++;
    console.error(`  ✗ ${msg}`);
  }
}

function randomSettings() {
  const rules = {};
  for (const r of HOUSE_RULES) rules[r.id] = Math.random() < 0.4;
  const deckPack = Math.random() < 0.6 ? 'classic' : DECK_PACKS[Math.floor(Math.random() * DECK_PACKS.length)];
  const packs = ADDITIVE_PACKS.filter(() => Math.random() < 0.25);
  // pack implies are seeded separately via applyPackImplies; validate only normalises
  return validateSettings({
    mode: Math.random() < 0.2 ? 'teams' : 'standard',
    targetScore: [100, 250, 500][Math.floor(Math.random() * 3)],
    deckPack,
    packs,
    rules,
    turnTimer: 0,
  });
}

function playRandomGame(settings, maxActions = 3000) {
  const names = ['A', 'B', 'C', 'D', 'E', 'F'].slice(0, 2 + Math.floor(Math.random() * 4));
  const players = names.map((name, i) => ({ id: `p${i}`, name }));
  if (settings.mode === 'teams' && players.length % 2 !== 0) players.pop();
  if (players.length < 2) return { actions: 0, rounds: 0 };

  const game = new Game(settings, players);
  let actions = 0;
  let lastPhase = game.phase;

  while (game.phase !== 'gameEnd' && actions < maxActions) {
    actions++;
    try {
      // respond to pendings first
      if (game.pending) {
        const pend = game.pending;
        if (pend.type === 'draw') {
          const seat = pend.seat;
          const opts = { cardId: null };
          const roll = Math.random();
          if (pend.needsColorPick) {
            if (pend.challenge && roll < 0.5) {
              game.respond(seat, 'challenge');
            } else {
              game.respond(seat, 'pickColor', { color: ['red', 'yellow', 'green', 'blue'][Math.floor(Math.random() * 4)] });
            }
            continue;
          }
          if (pend.stackable && roll < 0.3) {
            const stackable = game.players[seat].hand.filter((c) => {
              const f = game.face(c);
              const val = f.value;
              const isDraw = ['draw1', 'draw2', 'draw4', 'draw5', 'wildDraw2', 'wildDraw4', 'wildDraw6', 'wildDraw10'].includes(val);
              if (!isDraw) return false;
              if (settings.stackingMode === 'strict') {
                const vMap = { draw1: 1, draw2: 2, wildDraw2: 2, draw4: 4, wildDraw4: 4, draw5: 5, wildDraw6: 6, wildDraw10: 10 };
                return vMap[val] >= pend.stackTop;
              }
              if (settings.stackingMode === 'same') return val === 'draw2' || val === 'wildDraw4' || val === pend.stackTop;
              return true;
            });
            if (stackable.length) {
              opts.cardId = stackable[Math.floor(Math.random() * stackable.length)].id;
              if (game.face({ value: game.face(stackable[0]).value }).kind === 'wild') opts.color = 'red';
              // fix: check wild properly
              const chosen = stackable.find((c) => c.id === opts.cardId);
              const cf = game.face(chosen);
              if (cf.kind === 'wild') opts.color = ['red', 'yellow', 'green', 'blue'][Math.floor(Math.random() * 4)];
              game.respond(seat, 'stack', opts);
              continue;
            }
          }
          if (pend.challenge && roll < 0.5) {
            game.respond(seat, 'challenge');
            continue;
          }
          game.respond(seat, 'accept');
          continue;
        }
        if (pend.type === 'roulette') {
          game.respond(pend.seat, 'roulette', { color: ['red', 'yellow', 'green', 'blue'][Math.floor(Math.random() * 4)] });
          continue;
        }
        if (pend.type === 'point') {
          for (const i of game.activeSeats()) {
            if (pend.choices[i] == null) {
              game.respond(i, 'point', { target: (i + 1) % game.players.length });
            }
          }
          continue;
        }
        if (pend.type === 'curse') {
          game.respond(pend.seat, Math.random() < 0.5 ? 'draw' : 'discard', {});
          continue;
        }
        if (pend.type === 'swap7') {
          const others = game.activeSeats().filter((i) => i !== pend.seat);
          if (others.length) game.respond(pend.seat, 'swap7', { target: others[0] });
          else game.respond(pend.seat, 'swap7', { target: pend.seat });
          continue;
        }
        // unknown pending — tick to auto-resolve
        game.tick();
        continue;
      }

      if (game.jump) {
        // sometimes jump
        if (Math.random() < 0.5) {
          const eligible = game.jump.eligible;
          const seat = eligible[Math.floor(Math.random() * eligible.length)];
          const top = game.topFace();
          const card = game.players[seat].hand.find((c) => {
            const f = game.face(c);
            return f.color === top.color && f.value === top.value && f.kind === top.kind;
          });
          if (card) {
            game.play(seat, card.id, {});
            continue;
          }
        }
        game.jump = null;
        if (!game.pending) game.endTurn();
        continue;
      }

      // normal turn
      const seat = game.current;
      const playable = game.playableCards(seat);
      const st = game.turnState;
      const roll = Math.random();

      if (st && st.mustPlay) {
        const card = game.players[seat].hand.find((c) => c.id === st.mustPlay);
        if (card) {
          const f = game.face(card);
          const opts = {};
          if (f.kind === 'wild' && game.needsColor(f)) opts.color = pickColor();
          game.play(seat, card.id, opts);
          continue;
        }
      }

      if (game.miniPile) {
        const pile = game.miniPile;
        const matching = game.players[pile.current].hand.filter((c) => {
          const f = game.face(c);
          return f.color === pile.color || f.kind === 'wild';
        });
        if (pile.current === seat && matching.length) {
          game.play(seat, matching[Math.floor(Math.random() * matching.length)].id, {});
        } else if (pile.current === seat) {
          // engine tick should auto-take; force via tick
          game.tick();
        } else {
          // not our pile seat — force tick to resolve
          game.tick();
        }
        continue;
      }

      if (playable.length && roll < 0.7) {
        // respect drawn-card-only restriction after a voluntary draw
        let pool = playable;
        if (st && st.mayPlayIds) pool = playable.filter((c) => st.mayPlayIds.includes(c.id));
        if (st && st.mustPlay) pool = playable.filter((c) => c.id === st.mustPlay);
        if (!pool.length && st && st.mayPass) {
          game.passAction(seat);
          continue;
        }
        if (!pool.length) {
          game.drawAction(seat);
          continue;
        }
        const card = pool[Math.floor(Math.random() * pool.length)];
        const f = game.face(card);
        const opts = {};
        if (f.kind === 'wild' && game.needsColor(f)) opts.color = pickColor();
        if (f.kind === 'wild' && ['wildForcedSwap', 'typhonsTrick', 'targetedDraw2', 'targetedDraw4', 'wildRaid'].includes(f.value)) {
          const others = game.activeSeats().filter((i) => i !== seat);
          if (others.length) opts.target = others[0];
        }
        if (f.value === 'wildDrawnTogether') {
          const others = game.activeSeats().filter((i) => i !== seat);
          if (others.length >= 2) opts.targets = [others[0], others[1]];
        }
        if (f.value === 'wild5050') {
          const act = game.activeSeats();
          if (act.length >= 2) opts.targets = [act[0], act[1]];
        }
        // FLEX sometimes
        if (card.flex && game.players[seat].flexPower === 'green') opts.flex = Math.random() < 0.5;
        game.play(seat, card.id, opts);
        continue;
      }

      if (st && st.mayPass && roll < 0.3) {
        game.passAction(seat);
        continue;
      }

      if (!st || (st.mayDraw !== false && !st.hasDrawn)) {
        game.drawAction(seat);
        continue;
      }

      // stuck with a drawn card but nothing legal to do
      if (st && st.hasDrawn && st.mayPass) {
        game.passAction(seat);
        continue;
      }

      game.endTurn();
    } catch (e) {
      // record unexpected errors (not game-rule errors from bad random choices)
      if (!e.game) {
        failures++;
        console.error(`  ✗ unexpected error: ${e.message}\n${e.stack}`);
        break;
      }
      // rule error from random choice — nudge the sim
      if (actions > maxActions - 10) break;
      try { game.tick(); } catch (e2) {
        failures++;
        console.error(`  ✗ tick error: ${e2.message}`);
        break;
      }
    }

    // safety tick occasionally (deadlines)
    if (actions % 20 === 0) {
      // fast-forward deadlines
      const now = Date.now();
      if (game.pending) game.pending.deadline = now - 1;
      if (game.jump) game.jump.at = now - 1;
      if (game.catchWin) game.catchWin.deadline = now - 1;
      if (game.turnAt) game.turnAt = now - 1;
      try { game.tick(); } catch (e) {
        failures++;
        console.error(`  ✗ tick error: ${e.message}\n${e.stack}`);
        break;
      }
    }

    if (game.phase !== lastPhase) {
      lastPhase = game.phase;
      if (game.phase === 'roundEnd' && Math.random() < 0.9) {
        try { game.nextRound(); } catch (e) {
          if (!e.game) { failures++; console.error(`  ✗ nextRound: ${e.message}`); break; }
        }
      }
    }
  }

  return { actions, rounds: game.roundNo, phase: game.phase, gameWinner: game.gameWinner, game };
}

function pickColor() {
  return ['red', 'yellow', 'green', 'blue'][Math.floor(Math.random() * 4)];
}

function testDeckIntegrity() {
  console.log('• deck integrity');
  const cases = [
    { deckPack: 'classic', packs: [] },
    { deckPack: 'flip', packs: [] },
    { deckPack: 'allWild', packs: [] },
    { deckPack: 'noMercy', packs: [] },
    { deckPack: 'flex', packs: [] },
    { deckPack: 'classic', packs: ['party', 'anniversary', 'rabbids', 'justdance', 'rayman', 'fenyx', 'valhalla', 'yara'] },
  ];
  for (const c of cases) {
    const s = validateSettings(c);
    const deck = buildDeck(s);
    assert(deck.length > 0, `${c.deckPack}: deck empty`);
    const ids = new Set(deck.map((x) => x.id));
    assert(ids.size === deck.length, `${c.deckPack}: duplicate ids (${deck.length - ids.size})`);
    for (const card of deck) {
      if (card.sides) {
        assert(card.sides.length === 2, `${c.deckPack}: flip card needs 2 sides`);
        for (const side of card.sides) {
          assert(side.color != null && side.value != null, `${c.deckPack}: malformed flip side`);
          assert(side.points != null, `${c.deckPack}: flip side missing points`);
        }
      } else {
        assert(card.color != null && card.value != null, `${c.deckPack}: malformed card ${JSON.stringify(card).slice(0, 80)}`);
        assert(card.points != null, `${c.deckPack}: missing points on ${card.value}`);
      }
    }
    console.log(`  ${c.deckPack}${c.packs.length ? '+packs' : ''}: ${deck.length} cards ✓`);
  }
  // official No Mercy composition is exactly 168
  const nm = buildDeck(validateSettings({ deckPack: 'noMercy' }));
  assert(nm.length === 168, `noMercy deck must be 168 cards (got ${nm.length})`);
  const count = (color, value) => nm.filter((cd) => cd.color === color && cd.value === value).length;
  assert(count('red', 0) === 2, 'noMercy: two red 0s');
  assert(count('red', 'skipEveryone') === 2, 'noMercy: two red Skip Everyones');
  assert(nm.filter((cd) => cd.value === 'wildDraw6').length === 4, 'noMercy: four Wild Draw Six');
  assert(nm.filter((cd) => cd.value === 'wildDraw10').length === 4, 'noMercy: four Wild Draw Ten');
  assert(nm.filter((cd) => cd.value === 'wildReverseDraw4').length === 8, 'noMercy: eight Wild Reverse Draw Four');
}

function testSettingsValidation() {
  console.log('• settings validation');
  // validateSettings must NOT force pack rules — user overrides stick
  const s = validateSettings({ deckPack: 'noMercy', rules: { stacking: false } });
  assert(s.rules.stacking === false, 'user stacking:false survives validateSettings');
  assert(s.mercy === 25, 'noMercy still sets mercy 25');

  // applyPackImplies seeds defaults when the deck pack changes…
  const seeded = applyPackImplies({ deckPack: 'noMercy', rules: { stacking: false, jumpIn: true } }, 'classic');
  assert(seeded.rules.stacking === true, 'deck change seeds stacking');
  assert(seeded.rules.jumpIn === true, 'unrelated user rule kept');
  assert(seeded.stackingMode === 'strict', 'deck change seeds strict stacking');
  assert(seeded.targetScore === 1000, 'deck change seeds target 1000');
  // …and never re-forces when deck is unchanged
  const again = applyPackImplies({ deckPack: 'noMercy', rules: { stacking: false } }, 'noMercy');
  assert(again.rules.stacking === false, 'same deck does not re-force rules');
  // leaving noMercy relaxes stackingMode
  const left = applyPackImplies({ deckPack: 'classic', stackingMode: 'strict', rules: {} }, 'noMercy');
  assert(left.stackingMode === 'any', 'leaving noMercy relaxes stackingMode');

  const s2 = validateSettings({ deckPack: 'bogus' });
  assert(s2.deckPack === 'classic', 'bogus deckPack falls back to classic');
  const s3 = validateSettings({ packs: ['nebula', 'evil', 'party'] });
  assert(s3.packs.includes('nebula') && s3.packs.includes('party') && !s3.packs.includes('evil'), 'pack filtering');
  console.log('  ✓');
}

function testFixedScenarios() {
  console.log('• fixed scenarios');

  // 2-player game runs to completion deterministically-ish
  const s = validateSettings({ targetScore: 50, rules: {} });
  const r = playRandomGame(s, 4000);
  assert(r.phase === 'gameEnd' || r.rounds > 0, `2p game should progress (phase=${r.phase}, rounds=${r.rounds})`);
  console.log(`  2p classic: ${r.rounds} rounds, phase=${r.phase} ✓`);

  // each deck pack plays without crashing
  for (const deckPack of DECK_PACKS) {
    const st = validateSettings({ deckPack, targetScore: 100, rules: {} });
    const rr = playRandomGame(st, 4000);
    assert(rr.actions > 0, `${deckPack}: no actions`);
    console.log(`  ${deckPack}: ${rr.rounds} rounds, ${rr.actions} actions, phase=${rr.phase} ✓`);
  }

  // all additive packs at once
  const st = validateSettings({ packs: [...ADDITIVE_PACKS], targetScore: 100 });
  const rr = playRandomGame(st, 5000);
  assert(rr.actions > 0, 'all packs: no actions');
  console.log(`  all additive packs: ${rr.rounds} rounds, ${rr.actions} actions, phase=${rr.phase} ✓`);

  // teams mode
  const st2 = validateSettings({ mode: 'teams', targetScore: 100 });
  const rr2 = playRandomGame(st2, 4000);
  assert(rr2.actions > 0, 'teams: no actions');
  console.log(`  teams: ${rr2.rounds} rounds, phase=${rr2.phase} ✓`);

  // every house rule on
  const rules = {};
  for (const h of HOUSE_RULES) rules[h.id] = true;
  const st3 = validateSettings({ rules, targetScore: 100 });
  const rr3 = playRandomGame(st3, 5000);
  assert(rr3.actions > 0, 'all rules: no actions');
  console.log(`  all house rules: ${rr3.rounds} rounds, ${rr3.actions} actions, phase=${rr3.phase} ✓`);
}

function testManyRandomGames() {
  console.log('• random fuzz (30 games)');
  const before = failures;
  let totalActions = 0;
  let completed = 0;
  for (let i = 0; i < 30 && failures === before; i++) {
    const s = randomSettings();
    const r = playRandomGame(s, 3500);
    totalActions += r.actions;
    if (r.phase === 'gameEnd') completed++;
  }
  console.log(`  ${totalActions} total actions, ${completed}/30 reached gameEnd ✓`);
  assert(totalActions > 30 * 100, 'fuzz produced too few actions');
}

function testPlayerStats() {
  console.log('• player stats');

  const s = validateSettings({ targetScore: 50, rules: {}, turnTimer: 0 });
  const r = playRandomGame(s, 4000);
  const game = r.game;
  assert(game, 'stats game missing');
  if (!game) return;

  // every player has a stats object with expected keys
  const sample = game.players[0].stats;
  const keys = ['gamesWon', 'roundsWon', 'cardsPlayed', 'specialsPlayed', 'wildsPlayed',
    'cardsDrawn', 'unoCalls', 'catches', 'jumpIns', 'stacks', 'penaltiesTaken',
    'penaltyCards', 'challenges', 'challengeWins', 'pointsScored', 'bestRound'];
  for (const k of keys) {
    assert(typeof sample[k] === 'number' && Number.isFinite(sample[k]), `stats.${k} should be a finite number`);
  }

  // cumulative cards played / drawn across finished rounds
  let anyPlayed = false;
  let anyRounds = false;
  for (const p of game.players) {
    if (p.stats.cardsPlayed > 0) anyPlayed = true;
    if (p.stats.roundsWon > 0) anyRounds = true;
    assert(p.stats.pointsScored >= 0 && p.stats.bestRound >= 0, `${p.name}: points non-negative`);
    if (p.stats.gamesWon > 0) assert(p.stats.roundsWon > 0, `${p.name}: game win implies a round win`);
  }
  assert(anyPlayed, 'no cards were counted as played');
  if (r.phase === 'gameEnd' || r.rounds > 0) {
    assert(anyRounds || r.phase !== 'gameEnd', 'no rounds won recorded');
  }
  console.log(`  2p stats: cardsPlayed=[${game.players.map((p) => p.stats.cardsPlayed)}] roundsWon=[${game.players.map((p) => p.stats.roundsWon)}] ✓`);

  // snapshot + results expose stats
  const snap = game.snapshotFor(game.players[0].id);
  assert(snap && snap.players && snap.players[0].stats && typeof snap.players[0].stats.cardsPlayed === 'number',
    'snapshot players should include stats');
  assert(snap.you && snap.you.stats && typeof snap.you.stats.cardsPlayed === 'number',
    'snapshot you should include stats');
  if (game.results) {
    for (const row of game.results.scores) {
      assert(row.stats && typeof row.stats.cardsPlayed === 'number', `results.scores[${row.name}] missing stats`);
    }
  }

  // rematch carry: seed prevStats and verify they merge
  const prev = {};
  for (const p of game.players) {
    prev[p.id] = Object.assign({}, p.stats, {
      gamesWon: p.stats.gamesWon + 2,
      cardsPlayed: p.stats.cardsPlayed + 5,
    });
  }
  const g2 = new Game(s, game.players.map((p) => ({ id: p.id, name: p.name })), prev);
  for (let i = 0; i < g2.players.length; i++) {
    const before = game.players[i].stats;
    const after = g2.players[i].stats;
    assert(after.gamesWon === before.gamesWon + 2, `rematch should carry gamesWon for ${after.name}`);
    assert(after.cardsPlayed === before.cardsPlayed + 5, `rematch should carry cardsPlayed for ${after.name}`);
    assert(after.roundsWon === before.roundsWon, `rematch should carry roundsWon for ${after.name}`);
  }
  console.log('  rematch carries stats across games ✓');

  // makeStats starts zeroed
  const fresh = game.players[0].stats;
  assert(typeof fresh === 'object', 'stats object present');
}

function stealCard(game, value, seat, color) {
  const matches = (c) => {
    const f = game.face(c);
    return f.value === value && (color == null || f.color === color);
  };
  // 1) anywhere in the remaining deck
  let idx = game.deck.findIndex(matches);
  if (idx >= 0) {
    const [card] = game.deck.splice(idx, 1);
    game.players[seat].hand.push(card);
    return card;
  }
  // 2) dealt into another player's hand (both copies can be dealt)
  for (let i = 0; i < game.players.length; i++) {
    if (i === seat) continue;
    const hand = game.players[i].hand;
    idx = hand.findIndex(matches);
    if (idx >= 0) {
      const [card] = hand.splice(idx, 1);
      game.players[seat].hand.push(card);
      return card;
    }
  }
  // 3) last resort: take any card of that value from the deck and recolour it
  idx = game.deck.findIndex((c) => game.face(c).value === value);
  assert(idx >= 0, `deck has a ${value}${color ? ' ' + color : ''} to steal`);
  const [card] = game.deck.splice(idx, 1);
  if (color && !card.sides) card.color = color;
  game.players[seat].hand.push(card);
  return card;
}

function testLockedFixes() {
  console.log('• locked fixes (infinite deck, WRD4, skip-two, targeted, jump guard, challenge guilt, cardsDrawn)');
  const mk = (n, extra = {}) => new Game(
    validateSettings(Object.assign({ targetScore: 500, rules: {} }, extra)),
    Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `P${i}` })),
  );

  // infinite deck: rebuilds when deck + discard run dry; finite returns null
  {
    const g = mk(2, { rules: { infiniteDeck: true } });
    g.deck.length = 0;
    g.discard.length = 0;
    assert(g.drawOne() != null, 'infinite deck: drawOne rebuilds instead of null');
    assert(g.deck.length > 0, 'infinite deck: deck repopulated');
  }
  {
    const g = mk(2, { rules: { infiniteDeck: false } });
    g.deck.length = 0;
    g.discard.length = 0;
    assert(g.drawOne() == null, 'finite deck: drawOne returns null when exhausted');
  }

  // Wild Reverse Draw Four in 2p hits the opponent for 4 (no wrap-to-self)
  {
    const g = mk(2, { deckPack: 'noMercy' });
    const seat = g.current;
    const other = 1 - seat;
    const card = stealCard(g, 'wildReverseDraw4', seat);
    const before = g.players[other].hand.length;
    g.play(seat, card.id, { color: 'red' });
    assert(g.pending && g.pending.amount === 4 && g.pending.seat === other,
      `WRD4 2p: opponent faces +4 (pending=${JSON.stringify(g.pending && [g.pending.type, g.pending.amount, g.pending.seat])})`);
    g.respond(other, 'accept');
    assert(g.players[other].hand.length === before + 4, 'WRD4 2p: opponent drew 4');
    assert(g.players[other].stats.cardsDrawn >= 4, 'WRD4 victim cardsDrawn counted');
  }

  // Wild Skip Two skips the next two players
  {
    const g = mk(4, { deckPack: 'allWild' });
    const seat = g.current;
    const card = stealCard(g, 'wildSkipTwo', seat);
    g.play(seat, card.id, {});
    assert(g.current === (seat + 3) % 4, `wildSkipTwo: current should be seat+3 (got ${g.current} from ${seat})`);
  }

  // Wild Targeted Draw Two opens a +2 on the chosen target
  {
    const g = mk(3, { deckPack: 'allWild' });
    const seat = g.current;
    const target = (seat + 1) % 3;
    const card = stealCard(g, 'wildTargetedDraw2', seat);
    g.play(seat, card.id, { target });
    assert(g.pending && g.pending.amount === 2 && g.pending.seat === target,
      `wildTargetedDraw2: target faces +2 (pending seat=${g.pending && g.pending.seat}, amount=${g.pending && g.pending.amount})`);
  }

  // jump-in is blocked while a draw penalty is pending
  {
    const g = mk(2); // classic has plain Wild Draw Four
    const seat = g.current;
    const other = 1 - seat;
    const card = stealCard(g, 'wildDraw4', seat);
    g.play(seat, card.id, { color: 'red' });
    assert(g.pending && g.pending.seat === other, 'setup: +4 pending on opponent');
    const victimCard = g.players[other].hand[0];
    let threw = false;
    try { g.play(other, victimCard.id, {}); } catch (_) { threw = true; }
    assert(threw, 'play() during pending throws (no jump-in while facing penalty)');
  }

  // challenge guilt: bluffing with the under-colour in hand loses the challenge
  {
    const g = mk(2, { rules: { noBluffing: false } });
    const seat = g.current;
    const other = 1 - seat;
    const redTop = stealCard(g, 9, other, 'red');
    g.discard.push(redTop); // under-colour = red
    g.color = 'red';
    const wd4 = stealCard(g, 'wildDraw4', seat);
    const redFive = stealCard(g, 5, seat, 'red');
    g.players[seat].hand = [wd4, redFive];
    const oppBefore = g.players[other].hand.length;
    g.play(seat, wd4.id, { color: 'blue' });
    assert(g.pending && g.pending.type === 'draw', 'setup: +4 pending');
    g.respond(other, 'challenge');
    assert(g.players[seat].hand.length === 1 + 4, `guilty bluffer draws 4 (hand=${g.players[seat].hand.length})`);
    assert(g.players[other].hand.length === oppBefore, 'challenger draws nothing when bluff caught');
  }
  {
    // honest play: no under-colour card in hand → challenger pays
    const g = mk(2, { rules: { noBluffing: false } });
    const seat = g.current;
    const other = 1 - seat;
    const redTop = stealCard(g, 9, other, 'red');
    g.discard.push(redTop);
    g.color = 'red';
    const wd4 = stealCard(g, 'wildDraw4', seat);
    const greenFive = stealCard(g, 5, seat, 'green');
    g.players[seat].hand = [wd4, greenFive];
    const oppBefore = g.players[other].hand.length;
    g.play(seat, wd4.id, { color: 'blue' });
    g.respond(other, 'challenge');
    assert(g.players[seat].hand.length === 1, `honest player draws nothing (hand=${g.players[seat].hand.length})`);
    assert(g.players[other].hand.length === oppBefore + 4, 'wrong challenger draws 4');
  }

  // cardsDrawn counts penalty acceptance
  {
    const g = mk(2);
    const seat = g.current;
    const other = 1 - seat;
    const topColor = g.topFace().color;
    const card = stealCard(g, 'draw2', seat, topColor);
    const drawnBefore = g.players[other].stats.cardsDrawn;
    g.play(seat, card.id, {});
    assert(g.pending && g.pending.seat === other && g.pending.amount === 2, 'setup: +2 pending');
    g.respond(other, 'accept');
    assert(g.players[other].stats.cardsDrawn === drawnBefore + 2,
      `cardsDrawn +2 on accept (got ${g.players[other].stats.cardsDrawn - drawnBefore})`);
  }

  console.log('  ✓');
}


function testCosmeticThemeExclusive() {
  console.log('• cosmetic themes: one at a time');
  assert(COSMETIC_PACKS.length === 6, 'six cosmetic themes in the lineup');
  for (const t of COSMETIC_PACKS) {
    assert(validateSettings({ packs: [t] }).packs.includes(t), `theme kept: ${t}`);
  }
  const one = validateSettings({ packs: ['nebula'] });
  assert(one.packs.includes('nebula'), 'single cosmetic theme kept');
  const multi = validateSettings({ packs: ['nebula', 'royal', 'party'] });
  assert(multi.packs.includes('royal') && !multi.packs.includes('nebula'), 'last cosmetic theme wins, earlier dropped');
  assert(multi.packs.includes('party'), 'additive packs unaffected by theme exclusivity');
  const reversed = validateSettings({ packs: ['royal', 'beach'] });
  assert(reversed.packs.includes('beach') && !reversed.packs.includes('royal'), 'theme exclusivity follows selection order');
  const g = new Game(validateSettings({ deckPack: 'classic', packs: ['nebula', 'sakura'] }),
    [{ id: 'p1', name: 'A' }, { id: 'p2', name: 'B' }]);
  const snap = g.snapshotFor('p1');
  assert(snap.settings.packs.length === 1 && snap.settings.packs[0] === 'sakura', 'snapshot carries exactly one theme');
  console.log('  ✓');
}

function testDrawFx() {
  console.log('• draw fx events (client animations)');
  const g = new Game(validateSettings({ deckPack: 'classic', rules: { jumpIn: false } }),
    [{ id: 'p1', name: 'A' }, { id: 'p2', name: 'B' }]);
  const before = g._fx.length;
  g.giveCards(0, 3, null, {});
  const ev = g._fx[g._fx.length - 1];
  assert(g._fx.length === before + 1, 'giveCards records one fx event');
  assert(ev && ev.kind === 'draw' && ev.seat === 0 && ev.count === 3, 'draw fx carries seat+count');
  assert(ev.faces.length === 3 && ev.faces[0].rawId != null, 'draw fx faces carry rawId for the owner');
  const evOther = (g.snapshotFor('p2').fx || []).find((e) => e.id === ev.id);
  assert(evOther && evOther.faces.length === 0 && evOther.count === 3, 'opponent snapshot strips drawn faces');
  const evOwn = (g.snapshotFor('p1').fx || []).find((e) => e.id === ev.id);
  assert(evOwn && evOwn.faces.length === 3, 'owner snapshot keeps drawn faces');
  console.log('  ✓');
}

function testSpecialCardAudit() {
  console.log('• special-card audit glitches');
  const mk = (n, extra = {}) => new Game(
    validateSettings(Object.assign({ deckPack: 'classic', targetScore: 500, rules: { jumpIn: false } }, extra)),
    Array.from({ length: n }, (_, i) => ({ id: 'p' + i, name: 'P' + i })),
  );
  const wild = (id, value) => ({ id, pack: 'classic', color: 'wild', kind: 'wild', value });

  // Fenyx's Power discards must not bury the played card (top stays Fenyx's Power)
  {
    const g = mk(3);
    const seat = g.current;
    const card = wild('audit-fenyx', 'fenyxPower');
    g.players[seat].hand.push(card);
    const other = (seat + 1) % 3;
    const beforeO = g.players[other].hand.length;
    g.play(seat, card.id, { color: 'red' });
    assert(g.discard[g.discard.length - 1].id === card.id, 'fenyxs power: played card stays on top');
    assert(g.players[other].hand.length === beforeO - 1, 'fenyxs power: opponent discarded one');
  }

  // Get Down trims everyone to the smallest hand; played card stays on top
  {
    const g = mk(3);
    const seat = g.current;
    const card = wild('audit-getdown', 'getDown');
    const keep = g.players[seat].hand.slice(0, 2);
    g.players[seat].hand = [card, ...keep];
    const o1 = (seat + 1) % 3;
    const o2 = (seat + 2) % 3;
    g.players[o1].hand = g.players[o1].hand.slice(0, 5);
    g.players[o2].hand = g.players[o2].hand.slice(0, 3);
    g.play(seat, card.id, {});
    assert(g.players[o1].hand.length === 2 && g.players[o2].hand.length === 2, 'getDown: everyone trimmed to smallest (2)');
    assert(g.discard[g.discard.length - 1].id === card.id, 'getDown: played card stays on top');
  }

  // Dragon redeal rechecks UNO: a player redealt to 1 card unarmed gets a catch window
  {
    const g = mk(2);
    const seat = g.current;
    const other = 1 - seat;
    const card = wild('audit-dragon', 'dragon');
    const keep = g.players[seat].hand.slice(0, 2);
    g.players[seat].hand = [card, ...keep];
    g.players[other].hand = g.players[other].hand.slice(0, 1);
    g.players[other].unoCalled = false;
    g.play(seat, card.id, {});
    assert(g.players[other].hand.length === 1, 'dragon: opponent redealt to 1');
    assert(g.catchWin && g.catchWin.seat === other, 'dragon: UNO catch window opens after redeal');
  }

  // Hot Number cost draw back to 2 closes a catch window opened by the same play
  {
    const g = mk(2);
    const seat = g.current;
    g.color = 'red';
    g.hotNumber = true;
    const skip = stealCard(g, 'skip', seat, 'red');
    const five = stealCard(g, 5, seat, 'red');
    g.players[seat].hand = [skip, five];
    g.play(seat, skip.id, {});
    assert(g.players[seat].hand.length === 2, 'hotNumber: cost draw brings hand back to 2');
    assert(!g.catchWin, 'hotNumber: catch window closed after drawing back to 2');
  }

  // Wild 50/50 with two chosen targets: loser draws 4, actor only shed the card
  {
    const g = mk(3);
    const seat = g.current;
    const t1 = (seat + 1) % 3;
    const t2 = (seat + 2) % 3;
    const card = wild('audit-5050', 'wild5050');
    g.players[seat].hand.push(card);
    const before = g.players.map((p) => p.hand.length);
    g.play(seat, card.id, { color: 'red', targets: [t1, t2] });
    assert(g.players[seat].hand.length === before[seat] - 1, '5050: actor only shed the played card');
    const gained = [t1, t2].filter((i) => g.players[i].hand.length === before[i] + 4);
    assert(gained.length === 1, '5050: exactly one target drew 4');
  }
  console.log('  ✓');
}

function testMercyViewer() {
  console.log('• mercy elimination viewer');
  const g = new Game(validateSettings({ deckPack: 'noMercy', rules: { jumpIn: false } }),
    [{ id: 'p0', name: 'A' }, { id: 'p1', name: 'B' }, { id: 'p2', name: 'C' }]);
  assert(g.settings.mercy === 25, 'noMercy mercy threshold is 25');
  g.giveCards(0, 30, null, {});
  assert(g.players[0].mercyOut === true, 'player eliminated at 25+ cards');
  assert(g.players[0].hand.length === 0, 'eliminated hand cleared to the mercy pile');
  const snapOut = g.snapshotFor('p0');
  const seen = snapOut.players[1];
  assert(seen.hand && seen.hand.length === seen.handCount && seen.handCount > 0, 'mercy viewer sees everyone\u2019s cards');
  const snapOther = g.snapshotFor('p1');
  assert(!snapOther.players[2].hand, 'active player cannot see others\u2019 hands');
  const snapSpec = g.snapshotFor('nobody');
  assert(!snapSpec.players[1].hand, 'spectator cannot see hands');
  console.log('  ✓');
}

function testSkipReview() {
  console.log('• skip vs skip everyone (No Mercy)');
  const nm = buildDeck(validateSettings({ deckPack: 'noMercy' }));
  assert(nm.length === 168, 'noMercy deck has 168 cards');
  const count = (pred) => nm.filter(pred).length;
  assert(count((c) => c.value === 'skip') === 12, 'noMercy: 12 single Skips (3 per colour)');
  assert(count((c) => c.value === 'skipEveryone') === 8, 'noMercy: 8 Skip Everyones (2 per colour)');
  assert(count((c) => c.color === 'red' && c.value === 'skipEveryone') === 2, 'noMercy: Skip Everyone is coloured, 2 per colour');
  const mk = (n) => new Game(
    validateSettings({ deckPack: 'classic', targetScore: 500, rules: { jumpIn: false } }),
    Array.from({ length: n }, (_, i) => ({ id: 'p' + i, name: 'P' + i })),
  );
  const act = (id, value, color) => ({ id, pack: 'noMercy', color, kind: 'action', value });
  // single Skip: only the next player is skipped
  {
    const g = mk(3);
    const seat = g.current;
    const card = act('skip-test', 'skip', 'red');
    g.players[seat].hand.push(card);
    g.color = 'red';
    g.play(seat, card.id, {});
    assert(g.current === (seat + 2) % 3, 'single skip: turn jumps over one player');
  }
  // Skip Everyone: every other player is skipped \u2014 turn comes back to the actor
  {
    const g = mk(3);
    const seat = g.current;
    const card = act('skipev-test', 'skipEveryone', 'red');
    g.players[seat].hand.push(card);
    g.color = 'red';
    g.play(seat, card.id, {});
    assert(g.current === seat, 'skip everyone: turn returns to the actor');
  }
  // 2 players: Skip Everyone behaves like Skip (opponent skipped, actor plays again)
  {
    const g = mk(2);
    const seat = g.current;
    const card = act('skipev2-test', 'skipEveryone', 'red');
    g.players[seat].hand.push(card);
    g.color = 'red';
    g.play(seat, card.id, {});
    assert(g.current === seat, 'skip everyone 2p: actor plays again');
  }
  console.log('  ✓');
}

function testAnimationFx() {
  console.log('• animation fx (swap / pass / skip-everyone)');
  const mk = (n, extra = {}) => new Game(
    validateSettings(Object.assign({ deckPack: 'classic', targetScore: 500, rules: { jumpIn: false, sevenZero: true } }, extra)),
    Array.from({ length: n }, (_, i) => ({ id: 'p' + i, name: 'P' + i })),
  );
  const lastFx = (g) => g._fx[g._fx.length - 1];

  // Skip Everyone: fx recorded for the stamp-around-the-table animation
  {
    const g = mk(3);
    const seat = g.current;
    const card = { id: 'ska-fx', pack: 'noMercy', color: 'red', kind: 'action', value: 'skipEveryone' };
    g.players[seat].hand.push(card);
    g.color = 'red';
    g.play(seat, card.id, {});
    const fx = lastFx(g);
    assert(fx && fx.kind === 'skipAll' && fx.seat === seat, 'skip everyone: skipAll fx carries the actor seat');
  }

  // swapHands: fx carries both seats and the pre-swap hand sizes
  {
    const g = mk(3);
    g.giveCards(1, 3, null, {});
    const countA = g.players[0].hand.length;
    const countB = g.players[1].hand.length;
    g.swapHands(0, 1);
    const fx = lastFx(g);
    assert(fx && fx.kind === 'swap' && fx.a === 0 && fx.b === 1, 'swapHands: swap fx carries both seats');
    assert(fx.countA === countA && fx.countB === countB, 'swapHands: fx counts are the pre-swap hand sizes');
    assert(g.players[0].hand.length === countB && g.players[1].hand.length === countA, 'swapHands: hands exchanged');
  }

  // 7 played in 2p (sevenZero): immediate swap also emits the fx
  {
    const g = mk(2);
    const seat = g.current;
    const other = 1 - seat;
    const card = { id: 'seven-fx', pack: 'classic', color: 'red', kind: 'number', value: 7 };
    g.players[seat].hand.push(card);
    const actorAfterPlay = g.players[seat].hand.length - 1;
    const otherBefore = g.players[other].hand.length;
    g.color = 'red';
    g.play(seat, card.id, {});
    const fx = lastFx(g);
    assert(fx && fx.kind === 'swap', '7 in 2p: swap fx emitted');
    assert(fx.countA === actorAfterPlay && fx.countB === otherBefore, '7 in 2p: fx counts match the hands at swap time');
    assert(g.players[seat].hand.length === otherBefore && g.players[other].hand.length === actorAfterPlay, '7 in 2p: hands swapped');
  }

  // 0 played: rotate fx carries direction + pre-rotation counts per seat
  {
    const g = mk(4);
    const zero = { id: 'zero-fx', pack: 'classic', color: 'red', kind: 'number', value: 0 };
    g.discard.push(zero);
    g.color = 'red';
    const countsBefore = g.players.map((p) => p.hand.length);
    g.postPlayHook(g.current, 'zero-fx');
    const fx = lastFx(g);
    assert(fx && fx.kind === 'rotate', '0: rotate fx emitted');
    assert(fx.dir === 1, '0: rotate fx carries the direction of play');
    assert(fx.counts.join(',') === countsBefore.join(','), '0: fx counts are the pre-rotation hand sizes');
    assert(g.players[1].hand.length === countsBefore[0], '0: seat 0 hand passed to the next player');
    assert(g.players[0].hand.length === countsBefore[3], '0: seat 3 hand passed to seat 0');
  }
  console.log('  ✓');
}

function testUnoRecallAfterDraw() {
  console.log('• uno recall after drawing back up');
  const mk = (n, extra = {}) => new Game(
    validateSettings(Object.assign({ deckPack: 'classic', targetScore: 500, rules: { jumpIn: false } }, extra)),
    Array.from({ length: n }, (_, i) => ({ id: 'p' + i, name: 'P' + i })),
  );

  // Saved at 1 card (unoCalled true), draws exactly 1 back to 2: the stale
  // call must expire so UNO can be called again — regression test.
  {
    const g = mk(2);
    const seat = 0;
    const p = g.players[seat];
    p.hand = p.hand.slice(0, 1);
    p.unoCalled = true; // e.g. saved inside the catch window
    g.giveCards(seat, 1, null, {});
    assert(p.hand.length === 2, 'drew back up to exactly 2 cards');
    assert(p.unoCalled === false, 'stale UNO call expires when drawing back to 2');
    g.unoAction(seat); // must not throw "already called UNO"
    assert(p.unoCalled === true, 'UNO callable again at 2 cards');
  }

  // A legitimate pre-arm at 2 is not expired by a zero-card draw.
  {
    const g = mk(2);
    const seat = 0;
    const p = g.players[seat];
    p.hand = p.hand.slice(0, 2);
    p.unoCalled = true; // pre-armed
    g.giveCards(seat, 0, null, {});
    assert(p.unoCalled === true, 'zero-card draw keeps a pre-arm at 2');
  }

  // Same expiry on the draw-until-colour path (roulette draws).
  {
    const g = mk(2);
    const seat = 0;
    const p = g.players[seat];
    p.hand = p.hand.slice(0, 1);
    p.unoCalled = true;
    const before = p.hand.length;
    const n = g.drawUntilColor(seat, 'red');
    assert(n >= 1 && p.hand.length === before + n, 'drew until red');
    assert(p.unoCalled === false, 'draw-until-colour: stale UNO call expires above 1 card');
  }
  console.log('  ✓');
}

function testRouletteAndAutoSwap() {
  console.log('• colour roulette (drawer picks) + 7-swap auto (2p)');
  const mk = (n, extra = {}) => new Game(
    validateSettings(Object.assign({ targetScore: 500, rules: {} }, extra)),
    Array.from({ length: n }, (_, i) => ({ id: 'p' + i, name: 'P' + i })),
  );

  // Colour Roulette: every other player picks the colour THEY draw until
  // (the drawer's choice, not the actor's), one pending at a time.
  {
    const g = mk(2, { deckPack: 'classic', rules: { jumpIn: false } });
    const seat = g.current;
    const other = 1 - seat;
    const card = { id: 'cr-test-2p', pack: 'classic', color: 'wild', kind: 'wild', value: 'colorRoulette' };
    g.players[seat].hand.push(card);
    const before = g.players[other].hand.length;
    const drawnBefore = g.players[other].stats.cardsDrawn;
    g.play(seat, card.id, {}); // Roulette needs no colour pick from the actor
    assert(g.pending && g.pending.type === 'roulette' && g.pending.seat === other, 'roulette: pending for the drawer to pick a colour');
    g.respond(other, 'roulette', { color: 'green' }); // drawer chooses green, not the actor's red
    assert(g.pending === null, 'roulette: resolved after the drawer picks');
    assert(g.players[other].hand.length > before, 'roulette 2p: opponent drew');
    const last = g.players[other].hand[g.players[other].hand.length - 1];
    assert(g.face(last).color === 'green', 'roulette 2p: opponent drew until their colour green (last=' + g.face(last).color + ')');
    assert(g.players[other].stats.cardsDrawn > drawnBefore, 'roulette: cardsDrawn counted');
    assert(g.current === other, 'roulette 2p: turn passes to opponent');
    assert(g.color === 'green', 'roulette 2p: active colour becomes the drawer’s pick');
  }
  {
    const g = mk(4, { deckPack: 'classic', rules: { jumpIn: false } });
    const seat = g.current;
    const card = { id: 'cr-test-4p', pack: 'classic', color: 'wild', kind: 'wild', value: 'colorRoulette' };
    g.players[seat].hand.push(card);
    const before = g.players.map((p) => p.hand.length);
    g.play(seat, card.id, {});
    const order = [];
    let guard = 0;
    while (g.pending && g.pending.type === 'roulette' && guard++ < 10) {
      order.push(g.pending.seat);
      g.respond(g.pending.seat, 'roulette', { color: 'yellow' });
    }
    assert(g.pending === null, 'roulette 4p: queue drained');
    assert(g.color === 'yellow', 'roulette 4p: active colour becomes the drawer’s pick');
    assert(order.length === 1 && order[0] !== seat, 'roulette 4p: only the next player draws');
    assert(g.current === order[0], 'roulette 4p: drawer takes the turn after drawing');
    const drawnLast = g.players[order[0]].hand[g.players[order[0]].hand.length - 1];
    assert(g.face(drawnLast).color === 'yellow', 'roulette 4p: last drawn card matches the pick');
    const afterDraw = g.players.map((p) => p.hand.length);
    g.play(order[0], drawnLast.id, {});
    assert(g.players[order[0]].hand.length === afterDraw[order[0]] - 1, 'roulette 4p: drawer can play the drawn card on their turn');
    for (let i = 0; i < 4; i++) {
      if (i === seat) assert(afterDraw[i] === before[i] - 1, 'roulette 4p: actor only shed the played card');
      else if (i === order[0]) assert(afterDraw[i] > before[i], 'roulette 4p: next player drew');
      else assert(afterDraw[i] === before[i], 'roulette 4p: non-next player untouched');
    }
  }

  // Wild Draw-Colour: the victim picks their own colour before drawing.
  {
    const g = mk(3, { deckPack: 'classic', rules: { jumpIn: false } });
    const seat = g.current;
    const victim = (seat + 1) % 3;
    const card = { id: 'wdc-test', pack: 'classic', color: 'wild', kind: 'wild', value: 'wildDrawColor' };
    g.players[seat].hand.push(card);
    g.play(seat, card.id, { color: 'blue' });
    assert(g.pending && g.pending.type === 'draw' && g.pending.seat === victim && g.pending.needsColorPick, 'wdColor: victim must pick a colour');
    let threw = false;
    try { g.respond(victim, 'accept'); } catch (_) { threw = true; }
    assert(threw, 'wdColor: plain accept rejected until colour picked');
    const beforeV = g.players[victim].hand.length;
    g.respond(victim, 'pickColor', { color: 'green' });
    assert(g.pending === null, 'wdColor: resolved after pick');
    assert(g.players[victim].hand.length > beforeV, 'wdColor: victim drew');
    const lastV = g.players[victim].hand[g.players[victim].hand.length - 1];
    assert(g.face(lastV).color === 'green', 'wdColor: victim drew until their colour green');
  }

  // Challenging a bluffed Wild Draw-Colour: the offender picks their colour.
  {
    const g = mk(3, { deckPack: 'classic', rules: { jumpIn: false } });
    const seat = g.current;
    const victim = (seat + 1) % 3;
    const card = { id: 'wdc-bluff', pack: 'classic', color: 'wild', kind: 'wild', value: 'wildDrawColor' };
    g.players[seat].hand.push(card);
    const under = stealCard(g, 5, seat, g.color); // a card of the under-colour = bluff
    g.players[seat].hand.push(under);
    g.play(seat, card.id, { color: 'blue' });
    assert(g.pending && g.pending.challenge && g.pending.challenge.guilty === true, 'wdColor bluff: guilty flagged');
    g.respond(victim, 'challenge');
    assert(g.pending && g.pending.type === 'roulette' && g.pending.seat === seat && g.pending.then === 'challenge', 'wdColor bluff: offender roulette pending');
    g.respond(seat, 'roulette', { color: 'yellow' });
    assert(g.pending === null && g.phase === 'playing', 'wdColor bluff: resolved after offender picks');
    const lastO = g.players[seat].hand[g.players[seat].hand.length - 1];
    assert(g.face(lastO).color === 'yellow', 'wdColor bluff: offender drew until their colour yellow');
    assert(g.current === victim, 'wdColor bluff: challenger keeps the turn');
  }

  // 7-0 swap with 2 active players: swaps immediately, no prompt
  {
    const g = mk(2, { rules: { sevenZero: true, jumpIn: false } });
    const seat = g.current;
    const other = 1 - seat;
    g.color = 'red';
    const seven = stealCard(g, 7, seat, 'red');
    const a1 = stealCard(g, 5, seat, 'red');
    const a2 = stealCard(g, 3, seat, 'blue');
    const b1 = stealCard(g, 9, other, 'green');
    const b2 = stealCard(g, 2, other, 'yellow');
    g.players[seat].hand = [seven, a1, a2];
    g.players[other].hand = [b1, b2];
    g.play(seat, seven.id, {});
    assert(g.pending === null, '7-swap 2p: no pending prompt');
    assert(g.players[seat].hand.includes(b1) && g.players[seat].hand.includes(b2),
      "7-swap 2p: seat received opponent's hand");
    assert(g.players[other].hand.includes(a1) && g.players[other].hand.includes(a2),
      "7-swap 2p: opponent received seat's hand");
    assert(g.current === other, '7-swap 2p: turn passed');
  }

  // 7-0 swap with 3+ players still prompts as before
  {
    const g = mk(3, { rules: { sevenZero: true, jumpIn: false } });
    const seat = g.current;
    g.color = 'red';
    const seven = stealCard(g, 7, seat, 'red');
    const keep = stealCard(g, 5, seat, 'red');
    const keep2 = stealCard(g, 4, seat, 'blue');
    g.players[seat].hand = [seven, keep, keep2];
    g.play(seat, seven.id, {});
    assert(g.pending && g.pending.type === 'swap7' && g.pending.seat === seat, '7-swap 3p: prompt pending created');
    const target = (seat + 1) % 3;
    if (g.pending) g.respond(seat, 'swap7', { target });
    assert(g.phase === 'playing', '7-swap 3p: manual swap resolves');
  }

  console.log('  ✓');
}


function testUnoFlow() {
  console.log('• colour/symbol matching + UNO arm/catch flow');
  const mk = (n, extra = {}) => new Game(
    validateSettings(Object.assign({ targetScore: 500, rules: {} }, extra)),
    Array.from({ length: n }, (_, i) => ({ id: 'p' + i, name: 'P' + i })),
  );

  // Colour AND symbol matching: blue 7 needs blue or a 7; blue skip
  // needs blue or a skip. True mismatches are rejected.
  {
    const g = mk(3, { deckPack: 'noMercy', rules: { jumpIn: false } });
    const seat = g.current;
    g.discard.push(stealCard(g, 5, seat, 'yellow'));
    g.color = 'yellow';
    const b7 = stealCard(g, 7, seat, 'blue');
    let threw = false;
    try { g.play(seat, b7.id, {}); } catch (_) { threw = true; }
    assert(threw, 'blue 7 on yellow 5 rejected');
    const bSkip = stealCard(g, 'skip', seat, 'blue');
    threw = false;
    try { g.play(seat, bSkip.id, {}); } catch (_) { threw = true; }
    assert(threw, 'blue skip on yellow 5 rejected');
  }
  {
    const g = mk(3, { deckPack: 'noMercy', rules: { jumpIn: false } });
    const seat = g.current;
    g.discard.push(stealCard(g, 7, seat, 'yellow'));
    g.color = 'yellow';
    const b7 = stealCard(g, 7, seat, 'blue');
    g.play(seat, b7.id, {});
    assert(g.phase === 'playing', 'blue 7 on yellow 7 accepted (value match)');
  }

  // Pre-arm UNO at 2 cards: playing down to 1 is safe, call consumed.
  {
    const g = mk(2, { rules: { jumpIn: false } });
    const seat = g.current;
    g.color = 'red';
    const five = stealCard(g, 5, seat, 'red');
    const nine = stealCard(g, 9, seat, 'red');
    g.players[seat].hand = [five, nine];
    g.unoAction(seat);
    assert(g.players[seat].unoCalled === true, 'UNO pre-armed at 2 cards');
    g.play(seat, five.id, {});
    assert(g.players[seat].hand.length === 1, 'played down to 1 card');
    assert(!g.catchWin, 'armed UNO: no catch window opens');
    assert(g.players[seat].unoCalled === false, 'UNO call consumed');
    assert(g.players[seat].stats.unoCalls === 1, 'UNO call counted');
    let caught = false;
    try { g.catchAction(1 - seat, 'catch'); } catch (_) { caught = true; }
    assert(caught, 'opponent cannot catch a legal pre-armed UNO');
  }

  // Mini-pile: playing down to 1 onto the pile consumes a pre-arm; unarmed opens catch.
  {
    const g = mk(2, { rules: { jumpIn: false } });
    const seat = g.current;
    const red5 = stealCard(g, 5, seat, 'red');
    const red9 = stealCard(g, 9, seat, 'red');
    g.players[seat].hand = [red5, red9];
    g.miniPile = { cards: [], color: 'red', current: seat };
    g.unoAction(seat);
    g.playMiniPile(seat, red5.id);
    assert(g.players[seat].hand.length === 1, 'mini-pile: played down to 1');
    assert(!g.catchWin, 'mini-pile: armed UNO consumed, no catch window');
    assert(g.players[seat].stats.unoCalls === 1, 'mini-pile: UNO call counted');
  }
  {
    const g = mk(2, { rules: { jumpIn: false } });
    const seat = g.current;
    const red5 = stealCard(g, 5, seat, 'red');
    const red9 = stealCard(g, 9, seat, 'red');
    g.players[seat].hand = [red5, red9];
    g.miniPile = { cards: [], color: 'red', current: seat };
    g.playMiniPile(seat, red5.id);
    assert(g.catchWin && g.catchWin.seat === seat, 'mini-pile: unarmed play to 1 opens catch window');
  }

  // Forgetting UNO: catch window opens, opponent catches for +2.
  {
    const g = mk(2, { rules: { jumpIn: false } });
    const seat = g.current;
    const other = 1 - seat;
    g.color = 'red';
    const five = stealCard(g, 5, seat, 'red');
    const nine = stealCard(g, 9, seat, 'red');
    g.players[seat].hand = [five, nine];
    g.play(seat, five.id, {});
    assert(g.catchWin && g.catchWin.seat === seat, 'catch window opens when UNO forgotten');
    g.catchAction(other, 'catch');
    assert(g.players[seat].hand.length === 3, 'caught player draws 2 (1 + 2)');
    assert(!g.catchWin, 'catch closes the window');
  }

  // Saving yourself during the window.
  {
    const g = mk(2, { rules: { jumpIn: false } });
    const seat = g.current;
    g.color = 'red';
    const five = stealCard(g, 5, seat, 'red');
    const nine = stealCard(g, 9, seat, 'red');
    g.players[seat].hand = [five, nine];
    g.play(seat, five.id, {});
    assert(g.catchWin && g.catchWin.seat === seat, 'setup: catch window open');
    g.unoAction(seat);
    assert(!g.catchWin && g.players[seat].unoCalled === true, 'UNO during window saves you');
  }

  // Guards: no early/late/double calls; arm expires when drawing above 2.
  {
    const g = mk(2, { rules: { jumpIn: false } });
    const seat = g.current;
    let threw = false;
    try { g.unoAction(seat); } catch (_) { threw = true; }
    assert(threw, 'UNO call rejected with 7 cards');
    g.color = 'red';
    const five = stealCard(g, 5, seat, 'red');
    const nine = stealCard(g, 9, seat, 'red');
    g.players[seat].hand = [five, nine];
    g.unoAction(seat);
    threw = false;
    try { g.unoAction(seat); } catch (_) { threw = true; }
    assert(threw, 'double UNO call rejected');
    g.giveCards(seat, 4, null, {});
    assert(g.players[seat].unoCalled === false, 'arm expires after drawing back to 6');
  }

  // Active colour follows the top card: a coloured card played by
  // value/symbol match onto another colour moves the active colour.
  {
    const g = mk(3, { deckPack: 'noMercy', rules: { jumpIn: false } });
    const seat = g.current;
    g.discard.push(stealCard(g, 'reverse', 1, 'blue'));
    g.color = 'blue';
    const yr = stealCard(g, 'reverse', seat, 'yellow');
    const dirBefore = g.dir;
    g.play(seat, yr.id, {});
    assert(g.color === 'yellow', 'active colour follows yellow reverse');
    assert(g.dir === -dirBefore, 'reverse flips play direction');
    assert(g.snapshotFor(g.players[seat].id).dir === g.dir, 'snapshot exposes play direction for the ring');
    const yn = stealCard(g, 5, g.current, 'yellow');
    const bn = stealCard(g, 5, g.current, 'blue');
    assert(g.isPlayable(g.current, yn), 'yellow number playable on yellow reverse');
    assert(!g.isPlayable(g.current, bn), 'blue number NOT playable on yellow reverse');
  }

  // Discard All records an fx event so clients animate placements one by one.
  {
    const g = mk(3, { deckPack: 'noMercy', rules: { jumpIn: false } });
    const seat = g.current;
    const da = stealCard(g, 'discardAll', seat, 'red');
    const r1 = stealCard(g, 3, seat, 'red');
    const r2 = stealCard(g, 8, seat, 'red');
    const b1 = stealCard(g, 4, seat, 'blue');
    const top9 = stealCard(g, 9, seat, 'red');
    g.discard.push(top9);
    g.color = 'red';
    g.players[seat].hand = [da, r1, r2, b1];
    g.play(seat, da.id, {});
    assert(g.players[seat].hand.length === 1 && g.players[seat].hand[0] === b1, 'discardAll sheds every red card');
    const fx = (g.snapshotFor(g.players[seat].id).fx || []).filter((f) => f.kind === 'dropAll');
    assert(fx.length === 1 && fx[0].seat === seat && fx[0].cards.length === 2, 'discardAll fx event recorded for animation');
  }
  {
    const g = mk(3, { deckPack: 'noMercy', rules: { jumpIn: false } });
    const seat = g.current;
    g.discard.push(stealCard(g, 9, 1, 'green'));
    g.color = 'green';
    const r9 = stealCard(g, 9, seat, 'red');
    g.play(seat, r9.id, {});
    assert(g.color === 'red', 'active colour follows red 9');
    const r3 = stealCard(g, 3, g.current, 'red');
    const gd = stealCard(g, 'draw2', g.current, 'green');
    assert(g.isPlayable(g.current, r3), 'red playable on red 9');
    assert(!g.isPlayable(g.current, gd), 'green draw2 NOT playable on red 9');
  }

  // Snapshot carries a bounded event log; wild colour choices announced.
  {
    const g = mk(2, { rules: { jumpIn: false } });
    assert(g.settings.turnTimer === 10, 'turn timer 10s by default');
    const seat = g.current;
    g.color = 'red';
    const five = stealCard(g, 5, seat, 'red');
    g.play(seat, five.id, {});
    const snap = g.snapshotFor(g.players[seat].id);
    assert(Array.isArray(snap.log) && snap.log.length > 0 && snap.log.length <= 16, 'snapshot log present and bounded');
    assert(snap.log.some((l) => /plays/.test(l.text)), 'log mentions the play');
    const wd = stealCard(g, 'wild', g.current);
    g.play(g.current, wd.id, { color: 'green' });
    const snap2 = g.snapshotFor(g.players[0].id);
    assert(snap2.log.some((l) => /green/i.test(l.text)), 'wild colour announced in log');
  }

  console.log('  ✓');
}


function testJumpChain() {
  console.log('• jump-in chain (identical duplicates)');
  const mk = (n, extra = {}) => new Game(
    validateSettings(Object.assign({ targetScore: 500, rules: {} }, extra)),
    Array.from({ length: n }, (_, i) => ({ id: 'p' + i, name: 'P' + i })),
  );

  // Two identical cards: play one on your turn, jump-in the second.
  {
    const g = mk(3, { rules: { jumpIn: true } });
    const seat = g.current;
    g.color = 'blue';
    const five1 = stealCard(g, 5, seat, 'blue');
    const five2 = stealCard(g, 5, seat, 'blue');
    const red9 = stealCard(g, 9, seat, 'red');
    g.players[seat].hand = [five1, five2, red9];
    g.play(seat, five1.id, {});
    assert(g.jump && g.jump.eligible.includes(seat), 'just-played player eligible to jump-in duplicate');
    let threw = false;
    try { g.play(seat, red9.id, {}); } catch (_) { threw = true; }
    assert(threw, 'non-identical card rejected during jump window');
    g.play(seat, five2.id, {});
    assert(!g.players[seat].hand.includes(five2), 'second identical card played via jump-in');
    assert(g.players[seat].stats.jumpIns === 1, 'self jump-in counted');
    assert(!g.jump, 'window closes when nobody else holds the card');
    assert(g.current !== seat, 'turn advances after chain');
  }

  // Triple chain: window reopens after each jump-in play.
  {
    const g = mk(2, { rules: { jumpIn: true } });
    const seat = g.current;
    g.color = 'blue';
    const a = stealCard(g, 5, seat, 'blue');
    const b = stealCard(g, 5, seat, 'blue');
    const c = stealCard(g, 5, seat, 'blue');
    const filler = stealCard(g, 9, seat, 'red');
    g.players[seat].hand = [a, b, c, filler];
    g.play(seat, a.id, {});
    g.play(seat, b.id, {});
    assert(g.jump && g.jump.eligible.includes(seat), 'window reopens for third copy');
    g.play(seat, c.id, {});
    assert(g.players[seat].hand.length === 1 && g.players[seat].hand.includes(filler), 'triple chain played all three');
  }

  // Jump-In off: no window, turn passes immediately.
  {
    const g = mk(2, { rules: { jumpIn: false } });
    const seat = g.current;
    g.color = 'blue';
    const a = stealCard(g, 5, seat, 'blue');
    const b = stealCard(g, 5, seat, 'blue');
    const filler = stealCard(g, 9, seat, 'red');
    g.players[seat].hand = [a, b, filler];
    g.play(seat, a.id, {});
    assert(!g.jump, 'no jump window when Jump-In is off');
    assert(g.current !== seat, 'turn passes immediately');
  }

  console.log('  ✓');
}

function testHugeHands() {
  console.log('• huge hands (dragon / get Down must not overflow the stack)');
  const mk = (n, extra = {}) => new Game(
    validateSettings(Object.assign({ targetScore: 500, rules: {} }, extra)),
    Array.from({ length: n }, (_, i) => ({ id: 'p' + i, name: 'P' + i })),
  );
  // The dragon/getDown cards exist once per deck and may be dealt into any
  // hand (stealCard skips the seat's own hand), so pull from deck or any hand.
  const extract = (g, value) => {
    let idx = g.deck.findIndex((c) => g.face(c).value === value);
    if (idx >= 0) return g.deck.splice(idx, 1)[0];
    for (const p of g.players) {
      idx = p.hand.findIndex((c) => g.face(c).value === value);
      if (idx >= 0) return p.hand.splice(idx, 1)[0];
    }
    throw new Error(`no ${value} card found to extract`);
  };
  const bulkCards = (count, tag) => {
    const out = [];
    for (let i = 0; i < count; i++) {
      out.push({ id: `${tag}${i}`, pack: 'classic', color: 'red', kind: 'number', value: 7 });
    }
    return out;
  };

  // Dragon redeals every hand; with >125k cards in one hand the old
  // spread-push (`pool.push(...hand)`) threw RangeError.
  {
    const g = mk(2, { packs: ['rayman', 'justdance'] });
    const seat = g.current;
    const other = (seat + 1) % 2;
    const dragon = extract(g, 'dragon');
    const filler = stealCard(g, 9, other, 'red');
    g.players[other].hand = [filler];
    g.players[seat].hand = [dragon, ...bulkCards(140000, 'bulkA')];
    const totalBefore = g.players[seat].hand.length + g.players[other].hand.length;
    g.play(seat, dragon.id, { color: 'red' });
    const totalAfter = g.players.reduce((s, p) => s + p.hand.length, 0);
    assert(totalAfter === totalBefore - 1, 'dragon conserves all cards (minus the played dragon)');
    assert(g.players[other].hand.length === 1, 'dragon redeals the original hand sizes');
  }

  // Get Down discards down to the smallest hand; the tossed pile was
  // spread-pushed onto the discard in one call - same overflow.
  {
    const g = mk(2, { packs: ['rayman', 'justdance'] });
    const seat = g.current;
    const other = (seat + 1) % 2;
    const getDown = extract(g, 'getDown');
    g.players[other].hand = bulkCards(2, 'small');
    g.players[seat].hand = [getDown, ...bulkCards(140000, 'bulkB')];
    g.play(seat, getDown.id, { color: 'red' });
    assert(g.players[seat].hand.length === 2, 'getDown trims big hand to smallest');
    assert(g.players[other].hand.length === 2, 'getDown leaves smallest hand untouched');
  }

  console.log('  ✓');
}


console.log('=== Docker-UNO engine tests ===');
try {
  testSettingsValidation();
  testDeckIntegrity();
  testLockedFixes();
  testRouletteAndAutoSwap();
  testCosmeticThemeExclusive();
  testDrawFx();
  testSpecialCardAudit();
  testMercyViewer();
  testSkipReview();
  testAnimationFx();
  testUnoRecallAfterDraw();
  testUnoFlow();
  testJumpChain();
  testHugeHands();
  testFixedScenarios();
  testManyRandomGames();
  testPlayerStats();
} catch (e) {
  failures++;
  console.error('FATAL:', e);
}

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log('\nAll tests passed ✓');
