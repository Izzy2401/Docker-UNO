/* Card visual rendering — pure DOM, no framework */
'use strict';

const CardArt = (() => {
  const SYM = {
    skip: '∅',
    reverse: '⇄',
    skipEveryone: '⊘⊘',
    flip: '↕',
    wildSkip: '∅',
    wildReverse: '⇄',
    wildSkipTwo: '∅∅',
  };

  const SHORT = {
    draw1: '+1', draw2: '+2', draw4: '+4', draw5: '+5',
    wildDraw2: '+2', wildDraw4: '+4', wildDraw6: '+6', wildDraw10: '+10',
    targetedDraw2: '+2', targetedDraw4: '+4',
    wildDrawColor: '⟳', colorRoulette: '⟳',
    discardAll: 'ALL',
    pointTaken: '☞',
    wildDrawnTogether: '🔗', wildPileUp: '▮',
    wild5050: '50/50',
    cominThrough: '!!!', explosiveResults: '💥', hurryUp: '⏰',
    wildBlueYonder: '☁',
    crossFade: '⇄', getDown: '↓', hotNumber: '🔥', danceMachine: '♪',
    dragon: '🐉', escape: '👁', punchingThings: '👊', littleHelp: '✚',
    typhonsTrick: '♆', fenyxPower: '⚡',
    wildLongboat: '⛵', wildRaid: '⚔', wildGuerrillaRadio: '📻',
    wildAllFlip: '↻', wildForcedSwap: '⇋',
    wildTargetedDraw2: '+2',
    experiment: '?',
    allDrawOne: '+1', reverseSkip: '⇄∅',
    flexNumber: '◆',
    wildReverseDraw4: '+4',
    wildDrawColor2: '⟳',
  };

  const LONG = {
    wildDrawColor: 'Draw<br>Color', colorRoulette: 'Color<br>Roulette',
    discardAll: 'Discard<br>All', pointTaken: 'Point<br>Taken',
    wildDrawnTogether: 'Drawn<br>Together', wildPileUp: 'Pile<br>Up',
    cominThrough: "Comin'<br>Through", explosiveResults: 'Explosive<br>Results',
    hurryUp: 'Hurry<br>Up!', wildBlueYonder: 'Blue<br>Yonder',
    crossFade: 'Cross-<br>Fade', getDown: 'Get<br>Down',
    hotNumber: 'Hot<br>Number', danceMachine: 'Dance<br>Machine',
    dragon: 'Dragon', escape: 'Escape', punchingThings: 'Punching<br>Things',
    littleHelp: 'A Little<br>Help', typhonsTrick: "Typhon's<br>Trick",
    fenyxPower: 'Fenyx<br>Power', wildLongboat: 'Wild<br>Longboat',
    wildRaid: 'Wild<br>Raid', wildGuerrillaRadio: 'Guerrilla<br>Radio',
    wildAllFlip: 'All<br>Flip', wildForcedSwap: 'Forced<br>Swap',
    wildTargetedDraw2: 'Target<br>+2', experiment: 'Experi-<br>ment',
    allDrawOne: 'All Draw<br>One', reverseSkip: 'Reverse<br>Skip',
    wildReverseDraw4: 'Reverse<br>+4',
    skipEveryone: 'Skip<br>All', wildSkipTwo: 'Skip<br>Two',
    wildSkip: 'Wild<br>Skip', wildReverse: 'Wild<br>Reverse',
    flexNumber: 'Flex',
  };

  function faceClass(color) {
    return 'c-' + (color || 'wild');
  }

  function display(face) {
    if (!face) return { big: '?', kind: 'txt' };
    if (face.kind === 'number') return { big: String(face.value), kind: 'num' };
    const v = face.value;
    if (SYM[v]) return { big: SYM[v], kind: 'sym' };
    if (SHORT[v]) return { big: SHORT[v], kind: SHORT[v].length > 3 ? 'txt' : 'sym' };
    if (v === 'wild') return { big: 'W', kind: 'sym' };
    return { big: (LONG[v] || v || '?'), kind: 'txt' };
  }

  /** Build a card element from a face-like object. */
  function el(face, opts = {}) {
    const d = document.createElement('div');
    d.className = 'card ' + faceClass(face && face.color);
    if (opts.back) {
      d.classList.add('back');
      d.innerHTML = '<span>UNO</span>';
      return d;
    }
    const disp = display(face);
    const wrap = document.createElement('div');
    const isSkipAll = !!(face && face.value === 'skipEveryone');
    if (isSkipAll) {
      // Skip Everyone gets hero art (the PC game's big action-card moment):
      // the whole table crossed out, with the SKIP ALL callout underneath.
      d.classList.add('skipall');
      wrap.className = 'cval skipall-art';
      wrap.innerHTML = '<span class="sa-pips"><i>\u2298</i><i>\u2298</i><i>\u2298</i></span><span class="sa-word">SKIP ALL</span>';
    } else if (disp.kind === 'txt') {
      wrap.className = 'cval txt';
      wrap.innerHTML = disp.big;
    } else {
      wrap.className = 'cval' + (disp.kind === 'sym' ? ' sym' : '');
      wrap.textContent = disp.big;
    }
    d.appendChild(wrap);
    const corner = document.createElement('div');
    corner.className = 'corner';
    corner.textContent = isSkipAll ? '\u2298' : (disp.kind === 'num' ? disp.big : '');
    d.appendChild(corner);
    if (face && face.value === 'flexNumber') d.classList.add('has-flex');
    return d;
  }

  function valueName(v) {
    if (v == null) return '';
    if (/^\d+$/.test(String(v))) return String(v);
    return {
      skip: 'Skip', reverse: 'Reverse', draw1: 'Draw One', draw2: 'Draw Two',
      draw4: 'Draw Four', draw5: 'Draw Five', wild: 'Wild',
      wildDraw2: 'Wild Draw Two', wildDraw4: 'Wild Draw Four',
      wildDrawColor: 'Wild Draw Color', flip: 'Flip', skipEveryone: 'Skip Everyone',
      wildReverseDraw4: 'Wild Reverse Draw Four', wildDraw6: 'Wild Draw Six',
      wildDraw10: 'Wild Draw Ten', colorRoulette: 'Wild Color Roulette',
      discardAll: 'Discard All', pointTaken: 'Point Taken',
      wildDrawnTogether: 'Wild Drawn Together', wildPileUp: 'Wild Pile Up',
      wild5050: 'Wild 50/50', cominThrough: "Comin' Through",
      explosiveResults: 'Explosive Results', hurryUp: 'Hurry Up!',
      wildBlueYonder: 'Wild Blue Yonder', crossFade: 'Cross-Fade',
      getDown: 'Get Down', hotNumber: 'Hot Number', danceMachine: 'Just Dance Machine',
      dragon: 'Dragon', escape: 'Escape', punchingThings: 'Punching Things',
      littleHelp: 'A Little Help', typhonsTrick: "Typhon's Trick",
      fenyxPower: 'Fenyx Power', wildLongboat: 'Wild Longboat', wildRaid: 'Wild Raid',
      wildGuerrillaRadio: 'Wild Guerrilla Radio', wildAllFlip: 'Wild All Flip',
      wildSkip: 'Wild Skip', wildReverse: 'Wild Reverse', wildSkipTwo: 'Wild Skip Two',
      wildTargetedDraw2: 'Wild Targeted Draw Two', wildForcedSwap: 'Wild Forced Swap',
      experiment: 'Experiment Card', targetedDraw2: 'Wild Targeted Draw Two',
      targetedDraw4: 'Wild Targeted Draw Four', allDrawOne: 'All Draw One',
      reverseSkip: 'Reverse Skip', flexNumber: 'Flex Number',
    }[v] || String(v);
  }

  function label(face) {
    if (!face) return '';
    if (face.kind === 'number') return `${cap(face.color)} ${face.value}`;
    const nice = valueName(face.value);
    if (face.kind === 'wild' && face.color === 'wild') return nice;
    return `${cap(face.color)} ${nice}`;
  }

  function cap(c) {
    return c ? c.charAt(0).toUpperCase() + c.slice(1) : '';
  }

  const COLORS = { red: '#e74c3c', yellow: '#f1c40f', green: '#2ecc71', blue: '#3498db', wild: '#2f3542' };

  /* ---- effect descriptions (tooltips) ---- */
  const DESC = {
    number: 'Number card — play on the same colour or the same number.',
    skip: 'Skip — the next player loses their turn.',
    reverse: 'Reverse — direction of play flips. (2 players: acts as Skip.)',
    draw1: 'Draw One — next player draws 1 card.',
    draw2: 'Draw Two — next player draws 2 and loses their turn.',
    draw4: 'Draw Four — next player draws 4 and loses their turn.',
    draw5: 'Draw Five — next player draws 5 and loses their turn.',
    wild: 'Wild — choose the colour that continues play.',
    wildDraw2: 'Wild Draw Two — choose colour; next player draws 2.',
    wildDraw4: 'Wild Draw Four — choose colour; next player draws 4 (may be challenged).',
    wildDraw6: 'Wild Draw Six — choose colour; next player draws 6.',
    wildDraw10: 'Wild Draw Ten — choose colour; next player draws 10.',
    wildDrawColor: 'Wild Draw Color — choose colour; next player draws until they hit that colour.',
    wildReverseDraw4: 'Wild Reverse +4 — reverse and hit the previous player for 4.',
    flip: 'Flip — swap the whole table to the other side (light ⇄ dark).',
    skipEveryone: 'Skip Everyone — all other players are skipped; you go again.',
    wildSkip: 'Wild Skip — choose colour and skip the next player.',
    wildReverse: 'Wild Reverse — choose colour and reverse direction.',
    wildSkipTwo: 'Wild Skip Two — choose colour; skip the next two players.',
    colorRoulette: 'Color Roulette — the next player chooses a colour and draws until they pull it, then takes their turn.',
    discardAll: 'Discard All — throw away every card of this colour.',
    pointTaken: 'Point Taken — everyone points at someone; you draw 1 per finger (max 5).',
    wildDrawnTogether: 'Drawn Together — link two players; they copy each other\'s draws.',
    wildPileUp: 'Wild Pile Up — start a mini-pile of this colour to beat or take.',
    wild5050: 'Wild 50/50 — assign Heads & Tails; the loser draws 4.',
    cominThrough: "Comin' Through — deal 1 card to up to 5 random players.",
    explosiveResults: 'Explosive Results — the next draw penalty is at least as big as this card\'s value.',
    hurryUp: 'Hurry Up! — the next 6 turns only last 3 seconds.',
    wildBlueYonder: 'Wild Blue Yonder — choose colour; next player draws 3.',
    crossFade: 'Cross-Fade — swap hands with the player across from you.',
    getDown: 'Get Down — everyone except you discards one card of the active colour (or draws 1).',
    hotNumber: 'Hot Number — choose colour; after the effect you draw 1 unless this was a number.',
    danceMachine: 'Just Dance Machine — the next player dances: draw 2 or skip via coin flip.',
    dragon: 'Dragon — choose colour; next player discards 1 card of that colour or draws 3.',
    escape: 'Escape — look at another player\'s hand and steal one random card.',
    punchingThings: 'Punching Things — choose colour; deflect the next draw penalty to the player after you.',
    littleHelp: 'A Little Help — copy the effect of the card beneath the top discard.',
    typhonsTrick: "Typhon's Trick — choose a target; they must discard or draw next turn.",
    fenyxPower: 'Fenyx Power — choose colour; next player discards their hand size / 2 cards (min 1).',
    wildLongboat: 'Wild Longboat — choose colour; sail: next player draws 3.',
    wildRaid: 'Wild Raid — choose colour; steal 1 random card from a target.',
    wildGuerrillaRadio: 'Wild Guerrilla Radio — choose colour; everyone else draws 1.',
    wildAllFlip: 'Wild All Flip — choose colour and flip the table.',
    wildForcedSwap: 'Wild Forced Swap — choose colour and swap hands with a target.',
    wildTargetedDraw2: 'Targeted Draw Two — pick a player to draw 2.',
    experiment: 'Experiment Card — becomes +2 or +4 at random when played.',
    targetedDraw2: 'Targeted Draw Two — pick a player to draw 2.',
    targetedDraw4: 'Targeted Draw Four — pick a player to draw 4.',
    allDrawOne: 'All Draw One — every other player draws 1.',
    reverseSkip: 'Reverse Skip — reverse and skip the next player.',
    flexNumber: 'Flex Number — plays as a wild colour of your choice when FLEXed.',
    wildDraw4: 'Wild Draw Four — choose colour; next player draws 4.',
  };

  /** Human-readable effect of a face (for tooltips). */
  function describe(face) {
    if (!face) return '';
    if (face.kind === 'number') {
      return `${cap(face.color)} ${face.value} — matches colour or number.`;
    }
    const d = DESC[face.value];
    if (d) return d;
    return label(face) + ' — special effect.';
  }

  return { el, label, display, describe, COLORS, valueName };
})();
