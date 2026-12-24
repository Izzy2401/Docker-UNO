/* Card visual rendering — pure DOM, no framework */
'use strict';

const CardArt = (() => {
  const SYM = {
    skip: '∅',
    reverse: '⇄',
    skipEveryone: '∅',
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
    if (disp.kind === 'txt') {
      wrap.className = 'cval txt';
      wrap.innerHTML = disp.big;
    } else {
      wrap.className = 'cval' + (disp.kind === 'sym' ? ' sym' : '');
      wrap.textContent = disp.big;
    }
    d.appendChild(wrap);
    const corner = document.createElement('div');
    corner.className = 'corner';
    corner.textContent = disp.kind === 'num' ? disp.big : '';
    d.appendChild(corner);
    if (face && face.value === 'flexNumber') d.classList.add('has-flex');
    return d;
  }

  function label(face) {
    if (!face) return '';
    if (face.kind === 'number') return `${cap(face.color)} ${face.value}`;
    const v = face.value;
    const nice = {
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
    }[v] || v;
    if (face.kind === 'wild' && face.color === 'wild') return nice;
    return `${cap(face.color)} ${nice}`;
  }

  function cap(c) {
    return c ? c.charAt(0).toUpperCase() + c.slice(1) : '';
  }

  const COLORS = { red: '#e74c3c', yellow: '#f1c40f', green: '#2ecc71', blue: '#3498db', wild: '#2f3542' };

  return { el, label, display, COLORS };
})();
