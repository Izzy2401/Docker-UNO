'use strict';
/*
 * Headless engine test — plays many random games across pack/rule combos
 * to shake out crashes and verify invariants.
 */

const { Game } = require('../server/game/engine');
const { validateSettings, HOUSE_RULES, PACKS, DECK_PACKS, ADDITIVE_PACKS } = require('../server/game/packs');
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
  // noMercy forces some rules; allow validateSettings to apply them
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
        if (pend.type === 'roulette') {
          game.respond(pend.seat, 'roulette', { color: ['red', 'yellow', 'green', 'blue'][Math.floor(Math.random() * 4)] });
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

  return { actions, rounds: game.roundNo, phase: game.phase, gameWinner: game.gameWinner };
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
}

function testSettingsValidation() {
  console.log('• settings validation');
  const s = validateSettings({ deckPack: 'noMercy', rules: { stacking: false } });
  assert(s.rules.stacking === true, 'noMercy implies stacking');
  assert(s.stackingMode === 'strict', 'noMercy implies strict stacking');
  assert(s.mercy === 25, 'noMercy implies mercy 25');
  const s2 = validateSettings({ deckPack: 'bogus' });
  assert(s2.deckPack === 'classic', 'bogus deckPack falls back to classic');
  const s3 = validateSettings({ packs: ['winter', 'evil', 'party'] });
  assert(s3.packs.includes('winter') && s3.packs.includes('party') && !s3.packs.includes('evil'), 'pack filtering');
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

console.log('=== Docker-UNO engine tests ===');
try {
  testSettingsValidation();
  testDeckIntegrity();
  testFixedScenarios();
  testManyRandomGames();
} catch (e) {
  failures++;
  console.error('FATAL:', e);
}

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log('\nAll tests passed ✓');
