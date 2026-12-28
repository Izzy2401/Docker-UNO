/* Docker-UNO client — WebSocket SPA */
'use strict';

(() => {
  /* ================= state ================= */
  let ws = null;
  let reconnectDelay = 500;
  let session = null;          // {code, token, playerId, name, hostId}
  let lobby = null;
  let state = null;
  let meta = null;
  let selectedCard = null;

  let toastId = 0;
  let seenResultsKey = null;
  let prevTopId = null;        // for play animation
  let prevHandIds = [];        // for draw animation
  let timerInterval = null;
  let soundOn = localStorage.getItem('uno-sound') !== '0';
  let audioCtx = null;

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => [...document.querySelectorAll(sel)];

  function show(screen) {
    for (const id of ['home', 'lobby', 'game', 'browse']) {
      $('#screen-' + id).hidden = id !== screen;
    }
    if (screen !== 'game') stopTimerTick();
    if (screen === 'browse') startBrowsePoll(); else stopBrowsePoll();
    if (screen === 'home') updateRejoinBtn();
  }

  function toast(msg, kind = '') {
    const stack = $('#toast-stack');
    if (!stack) return;
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.textContent = msg;
    stack.appendChild(el);
    setTimeout(() => el.remove(), 3800);
    while (stack.children.length > 4) stack.firstChild.remove();
  }

  function err(msg) { toast(msg, 'err'); }

  /* ================= sound ================= */
  function ac() {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }

  function beep(freq, dur, type = 'sine', vol = 0.12, delay = 0, slide = null) {
    if (!soundOn) return;
    try {
      const c = ac();
      const t = c.currentTime + delay;
      const o = c.createOscillator();
      const g = c.createGain();
      o.type = type;
      o.frequency.value = freq;
      if (slide) o.frequency.exponentialRampToValueAtTime(slide, t + dur);
      g.gain.setValueAtTime(vol, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + dur);
      o.connect(g);
      g.connect(c.destination);
      o.start(t);
      o.stop(t + dur);
    } catch (_) { /* audio unavailable */ }
  }

  // Short filtered-noise burst — the "card slap / shuffle" texture.
  function noise(dur, vol = 0.12, freq = 1800, delay = 0) {
    if (!soundOn) return;
    try {
      const c = ac();
      const t = c.currentTime + delay;
      const len = Math.max(1, Math.floor(c.sampleRate * dur));
      const buf = c.createBuffer(1, len, c.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
      const src = c.createBufferSource();
      src.buffer = buf;
      const f = c.createBiquadFilter();
      f.type = 'bandpass';
      f.frequency.value = freq;
      f.Q.value = 0.8;
      const g = c.createGain();
      g.gain.setValueAtTime(vol, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + dur);
      src.connect(f);
      f.connect(g);
      g.connect(c.destination);
      src.start(t);
    } catch (_) { /* audio unavailable */ }
  }

  const sfx = {
    draw: () => { noise(0.09, 0.14, 2400); beep(380, 0.07, 'triangle', 0.08, 0.02); },
    play: () => { noise(0.07, 0.16, 1600); beep(540, 0.06, 'square', 0.06); beep(720, 0.09, 'triangle', 0.08, 0.04); },
    penalty: () => { beep(160, 0.22, 'sawtooth', 0.11); beep(120, 0.26, 'sawtooth', 0.09, 0.08); noise(0.15, 0.1, 700); },
    uno: () => { beep(660, 0.1, 'square', 0.11); beep(880, 0.16, 'square', 0.11, 0.09); beep(1100, 0.2, 'triangle', 0.09, 0.18); },
    win: () => { [523, 659, 784, 1047].forEach((f, i) => beep(f, 0.22, 'triangle', 0.12, i * 0.13)); },
    round: () => { [440, 554, 659].forEach((f, i) => beep(f, 0.16, 'triangle', 0.1, i * 0.1)); },
    error: () => beep(200, 0.12, 'square', 0.07),
    turn: () => beep(740, 0.05, 'sine', 0.06),
    jump: () => { noise(0.06, 0.14, 2600); beep(880, 0.08, 'square', 0.09, 0.03); beep(1175, 0.12, 'square', 0.09, 0.1); },
    stack: () => { noise(0.08, 0.15, 1500); beep(330, 0.1, 'square', 0.09, 0.03); beep(495, 0.14, 'square', 0.09, 0.12); },
    challenge: () => { beep(220, 0.14, 'sawtooth', 0.1); beep(220, 0.14, 'sawtooth', 0.1, 0.18); beep(330, 0.2, 'sawtooth', 0.1, 0.36); },
    catch: () => { beep(990, 0.07, 'square', 0.11); beep(990, 0.07, 'square', 0.11, 0.12); },
    warn: () => { beep(980, 0.09, 'square', 0.11); beep(740, 0.15, 'square', 0.11, 0.1); },
    shuffle: () => { noise(0.25, 0.12, 2000); noise(0.2, 0.1, 1400, 0.08); },
    // Direction-reversal swoosh: glides down into counter-clockwise play,
    // up into clockwise - pitch follows the new direction of travel.
    reverse: (dir) => {
      const a = dir < 0 ? 900 : 300;
      const b = dir < 0 ? 300 : 900;
      beep(a, 0.24, 'sawtooth', 0.06, 0, b);
      beep(a * 1.5, 0.24, 'triangle', 0.09, 0.02, b * 1.5);
      noise(0.2, 0.1, 1200);
    },
    // Penalty booms: sub thump + noise crush, swelling as stacks grow.
    boom: (level = 1) => {
      const lv = Math.max(1, Math.min(10, level || 1));
      beep(52 + lv * 13, 0.34, 'sine', 0.34);
      beep((52 + lv * 13) * 1.5, 0.22, 'triangle', 0.2, 0.02);
      noise(0.16 + lv * 0.014, 0.22, 280 + lv * 70);
    },
    // Lightning crackle for the biggest hits (Wild Draw Four family).
    lightning: () => {
      noise(0.3, 0.26, 3400);
      beep(1600, 0.22, 'sawtooth', 0.12, 0.01, 180);
      beep(900, 0.18, 'square', 0.08, 0.05, 120);
    },
    zap: () => { beep(1200, 0.12, 'sawtooth', 0.1, 0, 2400); noise(0.1, 0.12, 4200); },
    spin: () => {
      for (let i = 0; i < 7; i++) {
        beep(700 + i * 90, 0.05, 'square', 0.09, i * 0.055);
        noise(0.03, 0.08, 3000, i * 0.055);
      }
    },
    thud: () => { beep(90, 0.12, 'sine', 0.22); noise(0.07, 0.14, 500); },
    stamp: () => { beep(160, 0.14, 'sine', 0.24, 0, 55); noise(0.09, 0.18, 900); beep(1100, 0.08, 'sawtooth', 0.07, 0.01, 500); },
    whoosh: () => { noise(0.28, 0.12, 1800); beep(500, 0.22, 'sine', 0.05, 0, 1100); },
    mercy: () => {
      beep(392, 0.3, 'triangle', 0.14);
      beep(311, 0.3, 'triangle', 0.14, 0.22);
      beep(262, 0.5, 'sine', 0.17, 0.44);
      noise(0.4, 0.05, 400, 0.05);
    },
  };

  function toggleSound() {
    soundOn = !soundOn;
    localStorage.setItem('uno-sound', soundOn ? '1' : '0');
    const btn = $('#btn-sound');
    if (btn) btn.textContent = soundOn ? '🔊' : '🔇';
    if (soundOn) sfx.turn();
    toast(soundOn ? 'Sound on' : 'Sound off');
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => toast('Copied: ' + text, 'good')).catch(() => fallbackCopy(text));
    } else fallbackCopy(text);
  }

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast('Copied: ' + text, 'good'); } catch (_) {}
    ta.remove();
  }

  /* ================= networking ================= */
  function setReconnectBanner(on) {
    const b = $('#reconnect-banner');
    if (b) b.hidden = !on;
  }

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${location.host}`);

    ws.onopen = () => {
      reconnectDelay = 500;
      setReconnectBanner(false);
      if (session && session.code && session.token) {
        send({ t: 'rejoin', code: session.code, token: session.token });
      }
    };

    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      handle(msg);
    };

    ws.onclose = () => {
      ws = null;
      setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 1.7, 8000);
      if (session) {
        setReconnectBanner(true);
        toast('Connection lost — reconnecting…', 'warn');
      }
    };

    ws.onerror = () => { try { ws.close(); } catch (_) {} };
  }

  function send(obj) {
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify(obj));
      return true;
    }
    err('Not connected — wait a moment…');
    return false;
  }

  function saveSession() {
    if (session) sessionStorage.setItem('uno-session', JSON.stringify(session));
  }

  function clearSession() {
    session = null;
    sessionStorage.removeItem('uno-session');
  }

  /* ================= message router ================= */
  function handle(msg) {
    switch (msg.t) {
      case 'joined':
        session = {
          code: msg.code,
          token: msg.token,
          playerId: msg.playerId,
          name: msg.name,
          hostId: msg.hostId,
          spectating: !!msg.spectating,
        };
        saveSession();
        try {
          localStorage.setItem('uno-last-room', JSON.stringify({ code: msg.code, token: msg.token, spectating: !!msg.spectating }));
        } catch (_) { /* storage unavailable */ }
        setReconnectBanner(false);
        $$('#lobby-code, #game-code').forEach((el) => { el.textContent = msg.code; });
        break;

      case 'lobby':
        lobby = msg;
        if (session) session.hostId = msg.hostId;
        if (state && msg.hasGame && msg.gamePhase && msg.gamePhase !== 'playing') {
          // stay on game for results
        } else if (!msg.hasGame) {
          state = null;
          show('lobby');
          renderLobby();
        } else if ($('#screen-game').hidden) {
          show('lobby');
          renderLobby();
        } else {
          renderLobby();
        }
        break;

      case 'state':
        onNewState(msg.state);
        break;

      case 'chat':
        if (lobby) {
          lobby.chat = lobby.chat || [];
          lobby.chat.push(msg.line);
          if (!$('#screen-lobby').hidden) renderChat();
        }
        toast(`${msg.line.from}: ${msg.line.text}`);
        break;

      case 'error':
        err(msg.message);
        sfx.error();
        break;

      case 'left':
        clearSession();
        lobby = null;
        state = null;
        show('home');
        break;

      default:
        break;
    }
  }

  function onNewState(s) {
    const prev = state;
    state = s;
    if (s.phase === 'playing' || s.phase === 'roundEnd' || s.phase === 'gameEnd') {
      show('game');
      if (prev && (prev.phase !== s.phase || prev.roundNo !== s.roundNo)) drawHoldback.clear();
      processFx(s); // first: queue draw flyers + stage just-drawn cards as hidden placeholders
      renderGame(prev);
      pumpFlyQueue(); // then launch the flyers toward their slots
      detectSounds(prev, s);
      updateDirRing(s, prev);
      checkRoulettePrompt(prev, s);
      // close results modal when a new round starts
      if (s.phase === 'playing' && !$('#modal-root').hidden && seenResultsKey && $('#modal').dataset.kind === 'results') {
        closeModal();
      }
    }
  }

  function detectSounds(prev, s) {
    if (!prev) return;
    // card played → top changed
    if (prev.top && s.top && prev.top.rawId !== s.top.rawId) {
      const v = s.top.value;
      const amt = s.pending && s.pending.type === 'draw' ? (s.pending.amount || 0) : 0;
      const drawVals = { draw2: 2, targetedDraw2: 2, wildDraw2: 2, draw4: 4, targetedDraw4: 4, wildDraw4: 4, wildDraw6: 6, draw5: 5, wildDraw10: 10, wildReverseDraw4: 4, draw1: 1 };
      if (amt >= 2 || drawVals[v]) {
        // boom scales with the running penalty (stacks get bigger); lightning on the huge ones
        sfx.boom(Math.max(amt, drawVals[v] || 0));
        if (amt >= 4 || (drawVals[v] || 0) >= 4) sfx.lightning();
      } else if (s.pending && s.pending.type === 'roulette' && !(prev.pending && prev.pending.type === 'roulette')) {
        sfx.spin();
      } else if (v === 'flip' || s.top.kind === 'wild') {
        sfx.zap();
      } else {
        sfx.play();
      }
    }
    // my hand grew → drew
    if (prev.you && s.you && s.you.hand.length > prev.you.hand.length) sfx.draw();
    // penalty on me
    if (s.pending && s.pending.you && s.pending.type === 'draw' && !(prev.pending && prev.pending.you)) {
      sfx.penalty();
      const area = $('.hand-area');
      if (area) {
        area.classList.remove('shake');
        void area.offsetWidth;
        area.classList.add('shake');
      }
    }
    // UNO calls — diff the per-player flag (the old log-regex broke once
    // the log scrolled past its cap).
    for (const p of s.players || []) {
      const pp = (prev.players || []).find((q) => q.seat === p.seat);
      if (pp && p.unoCalled && !pp.unoCalled) sfx.uno();
      if (pp && p.mercyOut && !pp.mercyOut) {
        sfx.mercy();
        if (state.you && p.seat === state.you.seat) toast('💀 MERCY! You hit 25 cards and are OUT \u2014 spectating now. You can see everyone\u2019s cards!', 'bad');
        else toast(`💀 ${p.name} hit 25 cards and is OUT!`);
      }
      // stat-diff cues
      if (pp && p.stats && pp.stats) {
        if ((p.stats.jumpIns || 0) > (pp.stats.jumpIns || 0)) sfx.jump();
        if ((p.stats.stacks || 0) > (pp.stats.stacks || 0)) sfx.stack();
        if ((p.stats.challenges || 0) > (pp.stats.challenges || 0)) sfx.challenge();
        if ((p.stats.catches || 0) > (pp.stats.catches || 0)) sfx.catch();
      }
    }
    // jump-in window opened for me
    if (s.jump && s.jump.forYou && !(prev.jump && prev.jump.forYou)) sfx.jump();
    // UNO catch window opened — warn me, or alert me to catch them
    if (s.catchWin && (!prev.catchWin || prev.catchWin.deadline !== s.catchWin.deadline)) {
      if (s.catchWin.you) sfx.warn(); else sfx.catch();
    }
    // (stack escalation is covered by the boom on the top-card change above)
    if (s.phase === 'gameEnd' && prev.phase !== 'gameEnd') sfx.win();
    if (s.phase === 'roundEnd' && prev.phase !== 'roundEnd') sfx.round();
    // my turn starts
    if (s.you && s.current === s.you.seat && prev.current !== s.you.seat && s.phase === 'playing' && !s.pending) sfx.turn();
  }

  /* ---- direction-of-play ring (PC UNO style) ----
     Circular arrows around the piles rotate continuously in the current
     direction of play. A Reverse card flips the spin direction with a
     pulse, a piles flip-wobble and a swoosh. Under reduced motion the ring
     does not spin; it is mirrored instead so the arrowheads still point
     the way play is travelling. */
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let dirSign = 1;
  let dirAngle = 0;
  let dirLastTs = null;
  let dirRingStarted = false;

  function startDirRing() {
    if (dirRingStarted) return;
    dirRingStarted = true;
    const spin = $('#dir-ring-spin');
    if (!spin) return;
    const SPEED = 42; // degrees per second - brisk but readable
    function frame(ts) {
      if (dirLastTs == null) dirLastTs = ts;
      const dt = Math.min(100, ts - dirLastTs);
      dirLastTs = ts;
      if (!reduceMotion.matches) {
        dirAngle = (dirAngle + dirSign * SPEED * (dt / 1000)) % 360;
        spin.style.transform = `rotate(${dirAngle}deg)`;
      }
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  }

  function updateDirRing(s, prev) {
    const ring = $('#dir-ring');
    if (!ring) return;
    startDirRing();
    const spin = $('#dir-ring-spin');
    if (s.dir === 1 || s.dir === -1) dirSign = s.dir;
    if (spin && reduceMotion.matches) spin.style.transform = dirSign < 0 ? 'scaleX(-1)' : '';
    ring.hidden = s.phase !== 'playing';
    if (prev && (prev.dir === 1 || prev.dir === -1) && prev.dir !== s.dir) {
      sfx.reverse(s.dir);
      ring.classList.remove('dir-flip');
      void ring.offsetWidth;
      ring.classList.add('dir-flip');
      const piles = $('.piles');
      if (piles) {
        piles.classList.remove('piles-flip');
        void piles.offsetWidth;
        piles.classList.add('piles-flip');
      }
    }
  }

  /* ---- draw flyers: cards visibly fly from the draw pile to whoever drew,
         ONE BY ONE through a queue so every draw is easy to follow.
         Your own cards land face-up; opponents show card backs. ---- */
  const flyQueue = [];
  let flyBusy = false;
  let lastFxId = 0;
  const drawHoldback = new Set(); // rawIds of just-drawn cards that have not landed in hand yet

  function enqueueDrawFly(seat, face, slow = false, gap = 240) {
    // queued only; onNewState pumps after renderGame so hand slots exist to aim at
    flyQueue.push({ seat, face, slow, gap });
  }

  function pumpFlyQueue() {
    if (flyBusy || !flyQueue.length) return;
    flyBusy = true;
    const job = flyQueue.shift();
    spawnDrawFly(job);
    setTimeout(() => { flyBusy = false; pumpFlyQueue(); }, job.gap || 240);
  }

  // A just-drawn card turns visible (with a landing pop) the moment its flyer lands.
  function releaseDrawCard(job) {
    const id = job.face && job.face.rawId;
    if (id == null || !drawHoldback.has(id)) return;
    drawHoldback.delete(id);
    if (!state || !state.you) return;
    renderHand(state);
    const el = document.querySelector('#my-hand .card[data-id="' + id + '"]');
    if (el) {
      el.classList.remove('landed');
      void el.offsetWidth;
      el.classList.add('landed');
    }
  }

  function spawnDrawFly(job) {
    const pile = $('#draw-pile');
    if (!pile) return;
    const from = pile.getBoundingClientRect();
    if (!from.width) return;
    const mine = job.seat === mySeat();
    let target = null;
    if (mine && job.face && job.face.rawId != null) {
      // aim at the exact (still-hidden) slot this card will occupy in the sorted hand
      target = document.querySelector('#my-hand .card[data-id="' + job.face.rawId + '"]');
    }
    if (!target) {
      target = mine ? ($('#my-hand') || $('.hand-area'))
        : (document.querySelector('.opp[data-seat="' + job.seat + '"] .opp-hand') || document.querySelector('.opp[data-seat="' + job.seat + '"]'));
    }
    if (!target) return;
    const toRect = target.getBoundingClientRect();
    const fromX = from.left + from.width / 2;
    const fromY = from.top + from.height / 2;
    const fly = document.createElement('div');
    fly.className = 'draw-flyer' + (job.face ? ' face-flyer' : '');
    document.body.appendChild(fly);
    const fw = fly.offsetWidth || 36;
    const fh = fly.offsetHeight || 52;
    fly.style.left = (fromX - fw / 2) + 'px';
    fly.style.top = (fromY - fh / 2) + 'px';
    const dx = (toRect.left + toRect.width / 2) - fromX + (Math.random() * 26 - 13);
    const dy = (toRect.top + toRect.height / 2) - fromY + (Math.random() * 16 - 8);
    const rot = Math.round(Math.random() * 36 - 18);
    const midX = Math.round(dx * 0.5);
    const midY = Math.round(dy * 0.5 - 65);
    const midT = 'translate(' + midX + 'px, ' + midY + 'px) rotate(' + Math.round(rot / 2) + 'deg) scale(0.92)';
    // your own draws land big and face-up in your hand (like Discard All placements);
    // opponents' backs arc to their tile
    const endScale = job.face ? 0.88 : 0.55;
    const endT = 'translate(' + Math.round(dx) + 'px, ' + Math.round(dy) + 'px) rotate(' + rot + 'deg) scale(' + endScale + ')';
    const anim = fly.animate([
      { transform: 'translate(0,0) rotate(0deg) scale(1)', opacity: 1 },
      { transform: midT, opacity: 1, offset: 0.5 },
      { transform: endT, opacity: 1 },
    ], { duration: job.slow ? (job.face ? 950 : 850) : (job.face ? 720 : 640), easing: 'cubic-bezier(.3,.7,.4,1)', fill: 'forwards' });
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      fly.remove();
      releaseDrawCard(job);
    };
    anim.onfinish = finish;
    setTimeout(finish, 2000);
    if (job.face) {
      // flip over to the real card face mid-flight
      setTimeout(() => {
        if (!document.body.contains(fly)) return;
        fly.classList.add('revealed');
        fly.innerHTML = '';
        fly.appendChild(CardArt.el(job.face));
      }, 250);
    }
  }

  /* ---- engine fx events (e.g. Discard All placements) ---- */
  function processFx(s) {
    if (!s || !s.fx || !s.fx.length) return;
    for (const fx of s.fx) {
      if (!fx || fx.id <= lastFxId) continue;
      lastFxId = fx.id;
      if (fx.kind === 'dropAll') animateDropAll(fx);
      else if (fx.kind === 'draw') animateDrawFx(fx);
      else if (fx.kind === 'skipAll') animateSkipAllFx(fx);
      else if (fx.kind === 'swap') animateSwapFx(fx);
      else if (fx.kind === 'rotate') animateRotateFx(fx);
    }
  }

  // Engine-recorded draws: flyers one by one (own cards face-up + staged
  // invisible until landing; opponents show backs). Works for every draw
  // source incl. Wild Color Roulette, unlike snapshot diffing.
  function animateDrawFx(fx) {
    const mine = fx.seat === mySeat();
    const faces = mine && fx.faces ? fx.faces.slice(0, 16) : null;
    const n = faces ? faces.length : Math.min(fx.count || 0, 16);
    for (let i = 0; i < n; i++) {
      const face = faces ? faces[i] : null;
      const gap = fx.slow ? 400 : (fx.count >= 8 ? 300 : 240);
      enqueueDrawFly(fx.seat, face, !!fx.slow, gap);
      if (face && face.rawId != null) drawHoldback.add(face.rawId);
    }
  }

  // Discard-All: the actor places each discarded card onto the pile, one by one.
  function animateDropAll(fx) {
    const cards = (fx.cards || []).slice(0, 20);
    if (!cards.length) return;
    const mine = fx.seat === mySeat();
    const fromEl = mine ? $('.hand-area') : document.querySelector('.opp[data-seat="' + fx.seat + '"]');
    const toEl = $('#discard-pile');
    if (!fromEl || !toEl) return;
    const from = fromEl.getBoundingClientRect();
    const to = toEl.getBoundingClientRect();
    if (!from.width || !to.width) return;
    const fromX = from.left + from.width / 2;
    const fromY = from.top + from.height / 2 - 20;
    const toX = to.left + to.width / 2;
    const toY = to.top + to.height / 2;
    cards.forEach((face, i) => {
      const fly = document.createElement('div');
      fly.className = 'draw-flyer drop-flyer';
      fly.appendChild(CardArt.el(face));
      document.body.appendChild(fly);
      const fw = fly.offsetWidth || 36;
      const fh = fly.offsetHeight || 52;
      fly.style.left = (fromX - fw / 2) + 'px';
      fly.style.top = (fromY - fh / 2) + 'px';
      const dx = (toX - fromX) + (Math.random() * 30 - 15);
      const dy = (toY - fromY) + (Math.random() * 20 - 10);
      const rot = Math.round(Math.random() * 24 - 12);
      const anim = fly.animate([
        { transform: 'translate(0,0) rotate(0deg) scale(1)', opacity: 1 },
        { transform: `translate(${Math.round(dx * 0.55)}px, ${Math.round(dy * 0.55 - 55)}px) rotate(${Math.round(rot / 2)}deg) scale(0.95)`, opacity: 1, offset: 0.55 },
        { transform: `translate(${Math.round(dx)}px, ${Math.round(dy)}px) rotate(${rot}deg) scale(0.8)`, opacity: 1 },
      ], { duration: 560, delay: i * 300, easing: 'cubic-bezier(.3,.7,.4,1)', fill: 'backwards' });
      setTimeout(() => sfx.thud(), i * 300);
      anim.onfinish = () => fly.remove();
      setTimeout(() => fly.remove(), 4000);
    });
    sfx.play();
  }

  /* ---- hand-swap / hand-pass / skip-everyone theatre ---- */

  function seatAnchorEl(seat) {
    if (seat === mySeat()) return $('.hand-area');
    return document.querySelector('.opp[data-seat="' + seat + '"]');
  }

  // Card-back flyers arcing from one seat to another (7-swaps, 0-passes,
  // forced swaps): the whole hand visibly changes owner.
  function flyCardsBetween(fromSeat, toSeat, count, opts = {}) {
    const fromEl = seatAnchorEl(fromSeat);
    const toEl = seatAnchorEl(toSeat);
    if (!fromEl || !toEl) return;
    const n = Math.max(0, Math.min(count || 0, opts.cap || 12));
    if (!n) return;
    const fr = fromEl.getBoundingClientRect();
    const tr = toEl.getBoundingClientRect();
    if (!fr.width || !tr.width) return;
    const fxC = fr.left + fr.width / 2;
    const fyC = fr.top + fr.height / 2;
    const txC = tr.left + tr.width / 2;
    const tyC = tr.top + tr.height / 2;
    const gap = opts.gap || 90;
    const dur = opts.duration || 650;
    const lift = Math.min(170, Math.hypot(txC - fxC, tyC - fyC) * 0.22 + 40);
    for (let i = 0; i < n; i++) {
      const fly = document.createElement('div');
      fly.className = 'draw-flyer swap-flyer';
      document.body.appendChild(fly);
      const fw = fly.offsetWidth || 36;
      const fh = fly.offsetHeight || 52;
      const jx = Math.random() * 40 - 20;
      const jy = Math.random() * 26 - 13;
      const sx = fxC + jx;
      const sy = fyC + jy;
      const dx = (txC + jx * 0.5) - sx;
      const dy = (tyC + jy * 0.5) - sy;
      const rot = Math.round(Math.random() * 50 - 25);
      fly.style.left = (sx - fw / 2) + 'px';
      fly.style.top = (sy - fh / 2) + 'px';
      const anim = fly.animate([
        { transform: 'translate(0,0) rotate(0deg) scale(1)', opacity: 1 },
        { transform: `translate(${Math.round(dx * 0.5)}px, ${Math.round(dy * 0.5 - lift)}px) rotate(${rot}deg) scale(0.92)`, opacity: 1, offset: 0.5 },
        { transform: `translate(${Math.round(dx)}px, ${Math.round(dy)}px) rotate(${Math.round(rot * 1.6)}deg) scale(0.8)`, opacity: 1 },
      ], { duration: dur, delay: i * gap, easing: 'cubic-bezier(.3,.7,.4,1)', fill: 'backwards' });
      anim.onfinish = () => fly.remove();
      setTimeout(() => fly.remove(), 4500);
    }
  }

  // Big centre-screen callout (the PC game's action-card moment).
  function flashCenter(main, sub) {
    const old = $('.fx-flash');
    if (old) old.remove();
    const el = document.createElement('div');
    el.className = 'fx-flash';
    const m = document.createElement('div');
    m.className = 'fx-flash-main';
    m.textContent = main;
    el.appendChild(m);
    if (sub) {
      const s = document.createElement('div');
      s.className = 'fx-flash-sub';
      s.textContent = sub;
      el.appendChild(s);
    }
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 1550);
  }

  function stampSeat(seat, text, cls) {
    const el0 = seatAnchorEl(seat);
    if (!el0) return;
    const r = el0.getBoundingClientRect();
    if (!r.width) return;
    const st = document.createElement('div');
    st.className = 'skip-stamp' + (cls ? ' ' + cls : '');
    st.textContent = text;
    st.style.left = (r.left + r.width / 2) + 'px';
    st.style.top = Math.max(26, r.top + r.height / 2) + 'px';
    document.body.appendChild(st);
    setTimeout(() => st.remove(), 1450);
  }

  function playerName(seat) {
    const p = (state.players || []).find((x) => x.seat === seat);
    return p ? p.name : '?';
  }

  // 7-swap / forced swap: both hands arc across the table at once.
  function animateSwapFx(fx) {
    flyCardsBetween(fx.a, fx.b, fx.countA, { gap: 85, duration: 680 });
    flyCardsBetween(fx.b, fx.a, fx.countB, { gap: 85, duration: 680 });
    sfx.whoosh();
    flashCenter('⇄ HANDS SWAPPED!', playerName(fx.a) + ' ⇄ ' + playerName(fx.b));
  }

  // 0 played: every hand passes to the next player in the direction of play.
  function animateRotateFx(fx) {
    const ps = (state.players || []).slice().sort((x, y) => x.seat - y.seat);
    const n = ps.length;
    if (!n) return;
    const dir = fx.dir === -1 ? -1 : 1;
    sfx.whoosh();
    flashCenter('0 — PASS YOUR HAND!', dir === 1 ? 'Everyone passes clockwise' : 'Everyone passes counter-clockwise');
    ps.forEach((p, idx) => {
      const count = (fx.counts && fx.counts[p.seat]) || 0;
      if (!count) return;
      const target = ps[(((idx + dir) % n) + n) % n];
      setTimeout(() => flyCardsBetween(p.seat, target.seat, count, { gap: 70, duration: 620, cap: 10 }), idx * 140);
    });
  }

  // Skip Everyone (PC UNO style): a SKIPPED stamp slams onto every other
  // player in turn order, then the actor gets a GOES AGAIN stamp.
  function animateSkipAllFx(fx) {
    const ps = (state.players || []).slice().sort((x, y) => x.seat - y.seat);
    const n = ps.length;
    if (!n) return;
    const dir = (state && state.dir === -1) ? -1 : 1;
    const startIdx = ps.findIndex((p) => p.seat === fx.seat);
    if (startIdx < 0) return;
    flashCenter('⊘ SKIP EVERYONE!', playerName(fx.seat) + ' goes again!');
    sfx.zap();
    let step = 0;
    for (let k = 1; k <= n; k++) {
      const p = ps[(((startIdx + dir * k) % n) + n) % n];
      if (!p || p.seat === fx.seat || p.mercyOut) continue;
      const at = 300 + step * 340;
      step++;
      setTimeout(() => { stampSeat(p.seat, 'SKIPPED ⊘', ''); sfx.stamp(); }, at);
    }
    setTimeout(() => { stampSeat(fx.seat, 'GOES AGAIN ↻', 'go-again'); sfx.jump(); }, 300 + step * 340);
  }


  /* ---- roulette colour prompts (the drawer picks their colour) ---- */
  let rouletteModalDeadline = null;

  function promptRouletteColour(p) {
    rouletteModalDeadline = p ? p.deadline : null;
    openColorModal(
      p.type === 'roulette' ? '🎡 Roulette — pick the colour you will draw until!' : '🌈 Draw until a colour — pick yours!',
      (color) => {
        if (p.type === 'roulette') send({ t: 'action', action: 'choose', kind: 'roulette', color });
        else send({ t: 'action', action: 'respond', kind: 'pickColor', color });
      }, false, undefined, 'roulette');
  }

  function checkRoulettePrompt(prev, s) {
    const p = s && s.pending;
    // If the roulette colour window is open but its step has timed out or
    // otherwise resolved, close it — never strand the modal over live play.
    const modalRoot = $('#modal-root');
    const modal = $('#modal');
    if (rouletteModalDeadline != null && modalRoot && modal && !modalRoot.hidden
        && modal.dataset.kind === 'roulette' && (!p || p.deadline !== rouletteModalDeadline)) {
      closeModal();
      rouletteModalDeadline = null;
    }
    if (!p || !p.you || p.type !== 'roulette') return; // colour-pick draw penalties use the action-bar button (challenge stays available)
    if (prev && prev.pending && prev.pending.deadline === p.deadline) return; // already prompted for this step
    promptRouletteColour(p);
  }
  /* ================= HOME ================= */
  function initHome() {
    const nameInput = $('#name-input');
    const savedName = localStorage.getItem('uno-name');
    if (savedName) nameInput.value = savedName;

    function getName() {
      const n = nameInput.value.trim();
      if (!n) {
        showHomeError('Enter your name first.');
        nameInput.focus();
        return null;
      }
      localStorage.setItem('uno-name', n);
      return n;
    }

    function showHomeError(m) {
      const el = $('#home-error');
      el.textContent = m;
      el.hidden = false;
    }

    $('#btn-create').onclick = () => {
      const name = getName();
      if (!name) return;
      $('#btn-create').disabled = true;
      send({ t: 'create', name, settings: {} });
      setTimeout(() => { $('#btn-create').disabled = false; }, 800);
      waitForLobby();
    };

    $('#btn-join').onclick = () => {
      const name = getName();
      if (!name) return;
      const code = $('#code-input').value.trim().toUpperCase();
      if (code.length < 4) {
        showHomeError('Enter the 5-letter room code.');
        return;
      }
      $('#btn-join').disabled = true;
      send({ t: 'join', code, name });
      setTimeout(() => { $('#btn-join').disabled = false; }, 800);
      waitForLobby();
    };

    $('#code-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') $('#btn-join').click();
    });
    $('#code-input').addEventListener('input', (e) => {
      e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
    });

    $('#btn-browse').onclick = () => show('browse');
    $('#btn-quick').onclick = () => quickPlay();
    $('#btn-rejoin').onclick = () => rejoinLast();
    updateRejoinBtn();

    $('#btn-browse-back').onclick = () => show('home');
    $('#btn-browse-refresh').onclick = () => refreshBrowse();
    $('#btn-browse-create').onclick = () => { show('home'); $('#btn-create').click(); };
    $('#browse-search').addEventListener('input', () => renderBrowse());
    $('#browse-waiting').addEventListener('change', () => renderBrowse());

    const roomParam = new URLSearchParams(location.search).get('room');
    if (roomParam) {
      const ci = $('#code-input');
      if (ci) ci.value = roomParam.toUpperCase().slice(0, 5);
      setTimeout(() => toast(`Room ${roomParam.toUpperCase()} — enter your name and tap Join.`), 400);
    }

    const saved = sessionStorage.getItem('uno-session');
    if (saved) {
      try {
        session = JSON.parse(saved);
        if (ws && ws.readyState === 1) {
          send({ t: 'rejoin', code: session.code, token: session.token });
        }
        setTimeout(() => {
          if (lobby || state) return;
          clearSession();
        }, 4000);
      } catch (_) { clearSession(); }
    }
  }

  function waitForLobby() {
    const iv = setInterval(() => {
      if (lobby) {
        clearInterval(iv);
        show('lobby');
        renderLobby();
      }
    }, 120);
    setTimeout(() => clearInterval(iv), 6000);
  }

  /* ================= LOBBY ================= */
  function isHost() {
    return !!(session && lobby && session.hostId === session.playerId);
  }

  /* ---- public games dashboard ---- */
  function storedName() {
    const el = $('#name-input');
    const n = ((el && el.value) || '').trim() || (localStorage.getItem('uno-name') || '').trim();
    return n || null;
  }

  function lastRoom() {
    try { return JSON.parse(localStorage.getItem('uno-last-room') || 'null'); } catch (_) { return null; }
  }

  function updateRejoinBtn() {
    const btn = $('#btn-rejoin');
    if (!btn) return;
    const last = lastRoom();
    btn.hidden = !(last && last.code);
    if (last && last.code) btn.textContent = `↩ Rejoin room ${last.code}`;
  }

  function rejoinLast() {
    const last = lastRoom();
    if (!last || !last.code) return;
    const name = storedName() || 'Player';
    localStorage.setItem('uno-name', name);
    send({ t: 'join', code: last.code, token: last.token, name, spectate: !!last.spectating });
    toast(`Rejoining room ${last.code}…`);
  }

  async function quickPlay() {
    const name = storedName();
    if (!name) {
      show('home');
      toast('Enter your name first — then Quick Play finds you a game.', 'err');
      const ni = $('#name-input');
      if (ni) ni.focus();
      return;
    }
    localStorage.setItem('uno-name', name);
    try {
      const r = await fetch('/api/rooms', { cache: 'no-store' });
      const d = await r.json();
      const open = (d.rooms || [])
        .filter((x) => x.phase === 'waiting' && x.players < x.maxPlayers)
        .sort((a, b) => b.players - a.players || a.createdAt - b.createdAt);
      if (open.length) {
        send({ t: 'join', code: open[0].code, name });
        toast(`Joining room ${open[0].code} — ${open[0].host}'s game…`);
        waitForLobby();
        return;
      }
    } catch (_) { /* fall through to creating a room */ }
    send({ t: 'create', name, settings: {} });
    toast('No open public games — created a fresh room for you.');
    waitForLobby();
  }

  let browseTimer = null;
  let browseRooms = [];
  let browseStats = null;

  function startBrowsePoll() {
    refreshBrowse();
    if (!browseTimer) browseTimer = setInterval(refreshBrowse, 3000);
  }

  function stopBrowsePoll() {
    if (browseTimer) { clearInterval(browseTimer); browseTimer = null; }
  }

  async function refreshBrowse() {
    try {
      const r = await fetch('/api/rooms', { cache: 'no-store' });
      const d = await r.json();
      browseRooms = d.rooms || [];
      browseStats = d.stats || null;
      renderBrowse();
    } catch (_) { /* keep showing the last list */ }
  }

  function renderBrowse() {
    const statsEl = $('#browse-stats');
    const listEl = $('#browse-list');
    const emptyEl = $('#browse-empty');
    if (!listEl) return;
    if (statsEl) {
      statsEl.textContent = browseStats
        ? `${browseStats.publicGames} public games · ${browseStats.waiting} waiting · ${browseStats.playing} in play · ${browseStats.playersOnline} players online`
        : 'Loading public games…';
    }
    const q = (($('#browse-search') && $('#browse-search').value) || '').trim().toLowerCase();
    const waitingOnly = !!($('#browse-waiting') && $('#browse-waiting').checked);
    const rows = browseRooms.filter((r) => {
      if (waitingOnly && r.phase !== 'waiting') return false;
      if (q && !(r.code.toLowerCase().includes(q) || String(r.host).toLowerCase().includes(q))) return false;
      return true;
    });
    listEl.innerHTML = '';
    emptyEl.hidden = rows.length > 0;
    listEl.hidden = rows.length === 0;
    for (const r of rows) {
      const row = document.createElement('div');
      row.className = 'room-row';

      const chip = document.createElement('span');
      chip.className = 'room-code-chip';
      chip.textContent = r.code;
      row.appendChild(chip);

      const meta = document.createElement('div');
      meta.className = 'room-meta';
      const hostLine = document.createElement('div');
      hostLine.className = 'host-line';
      hostLine.textContent = `${r.host}'s game`;
      const sub = document.createElement('div');
      sub.className = 'sub-line';
      const specTxt = r.spectators ? ` · 👀 ${r.spectators} watching` : '';
      sub.textContent = `${r.settingsLabel || ''} · 👥 ${r.players}/${r.maxPlayers}${specTxt}`;
      meta.appendChild(hostLine);
      meta.appendChild(sub);
      row.appendChild(meta);

      const badge = document.createElement('span');
      const waiting = r.phase === 'waiting';
      badge.className = 'badge ' + (waiting ? 'live-wait' : 'live-game');
      badge.textContent = waiting ? 'Waiting' : r.phase === 'playing' ? `In game · R${r.roundNo}` : r.phase === 'roundEnd' ? 'Between rounds' : 'Finished';
      row.appendChild(badge);

      const btn = document.createElement('button');
      if (waiting && r.players < r.maxPlayers) {
        btn.className = 'btn primary small';
        btn.textContent = 'Join';
        btn.onclick = () => joinFromDashboard(r.code, false);
      } else if (!waiting && r.phase !== 'gameEnd') {
        btn.className = 'btn small';
        btn.textContent = '👀 Watch';
        btn.onclick = () => joinFromDashboard(r.code, true);
      } else {
        btn.className = 'btn small';
        btn.textContent = 'Full';
        btn.disabled = true;
      }
      row.appendChild(btn);
      listEl.appendChild(row);
    }
  }

  function joinFromDashboard(code, spectate) {
    const name = storedName();
    if (!name) {
      show('home');
      const ci = $('#code-input');
      if (ci) ci.value = code;
      toast(`Enter your name first — then ${spectate ? 'watch' : 'join'} room ${code}.`, 'err');
      const ni = $('#name-input');
      if (ni) ni.focus();
      return;
    }
    localStorage.setItem('uno-name', name);
    send({ t: 'join', code, name, spectate: !!spectate });
    toast(spectate ? `👀 Watching room ${code}…` : `Joining room ${code}…`);
    waitForLobby();
  }

  function renderVisibility() {
    const visBtn = $('#btn-visibility');
    const visHint = $('#lobby-vis-hint');
    if (!visBtn || !lobby) return;
    const pub = lobby.public !== false;
    visBtn.textContent = pub ? '🌐 Public' : '🔒 Private';
    visBtn.classList.toggle('is-public', pub);
    visBtn.disabled = !isHost();
    visBtn.title = pub ? 'Public room — click to make it private' : 'Private room — click to list it on the dashboard';
    if (visHint) {
      visHint.textContent = pub
        ? (isHost() ? 'Listed on the public dashboard — tap the pill to make it private.' : 'This room is listed on the public dashboard.')
        : (isHost() ? 'Code-only room — tap the pill to list it on the dashboard.' : 'Private room — joinable by code only.');
    }
  }

  function renderLobby() {
    if (!lobby) return;
    $$('#lobby-code, #game-code').forEach((el) => { el.textContent = lobby.code; });

    const ul = $('#lobby-players');
    ul.innerHTML = '';
    $('#lobby-count').textContent = `(${lobby.players.length})`;
    for (const p of lobby.players) {
      const li = document.createElement('li');
      const av = document.createElement('div');
      av.className = 'avatar';
      av.style.background = p.seatColor;
      av.textContent = p.name.charAt(0).toUpperCase();
      li.appendChild(av);
      const nm = document.createElement('span');
      nm.className = 'pname';
      nm.textContent = p.name + (p.id === session.playerId ? ' (you)' : '');
      li.appendChild(nm);
      if (p.isHost) {
        const b = document.createElement('span');
        b.className = 'badge host';
        b.textContent = 'HOST';
        li.appendChild(b);
      }
      if (!p.connected) {
        const b = document.createElement('span');
        b.className = 'badge off';
        b.textContent = 'OFF';
        li.appendChild(b);
      }
      li.style.cursor = 'pointer';
      li.title = p.name + ' — tap for stats';
      li.addEventListener('click', () => openProfileModal(p.name));
      ul.appendChild(li);
    }

    renderChat();
    renderSettings();
    renderFooter();

    renderVisibility();
    const specLine = $('#lobby-spectators');
    if (specLine) {
      const names = (lobby.spectators || []).map((s) => s.name);
      specLine.textContent = names.length ? `👀 Watching: ${names.join(', ')}` : '';
      specLine.hidden = names.length === 0;
    }
  }

  function renderChat() {
    const box = $('#lobby-chat');
    if (!lobby) return;
    box.innerHTML = '';
    for (const line of lobby.chat || []) {
      const div = document.createElement('div');
      const who = document.createElement('span');
      who.className = 'who';
      who.textContent = line.from + ': ';
      div.appendChild(who);
      div.appendChild(document.createTextNode(line.text));
      box.appendChild(div);
    }
    box.scrollTop = box.scrollHeight;
  }

  function renderFooter() {
    const label = $('#lobby-settings-label');
    if (lobby) label.textContent = lobby.settingsLabel || '';
    const startBtn = $('#btn-start');
    const host = isHost();
    $('#settings-hint').textContent = host ? '' : 'host controls';
    $$('#settings-panel input, #settings-panel select, #settings-panel button').forEach((el) => {
      el.disabled = !host;
    });
    startBtn.hidden = !host;
    startBtn.disabled = lobby.players.length < 2;
    startBtn.textContent = lobby.players.length < 2 ? 'Need 2+ players' : 'Start game';
    if (lobby.settings && lobby.settings.mode === 'teams' && lobby.players.length % 2 !== 0) {
      startBtn.disabled = true;
      startBtn.textContent = 'Teams needs even players';
    }
  }

  function currentDraft() {
    const mode = ($('#mode-seg .seg-btn.on') || {}).dataset?.val || 'standard';
    return {
      mode,
      targetScore: parseInt($('#target-score').value, 10),
      turnTimer: parseInt($('#turn-timer').value, 10),
      deckPack: ($$('#deck-packs .pack-card.on')[0] || {}).dataset?.pack || 'classic',
      packs: $$('#additive-packs .pack-card.on, #cosmetic-packs .pack-card.on').map((el) => el.dataset.pack),
      rules: Object.fromEntries($$('#house-rules .rule-item').map((el) => [el.dataset.rule, el.classList.contains('on')])),
    };
  }

  function pushSettings() {
    if (!isHost()) return;
    send({ t: 'settings', settings: currentDraft() });
  }

  function renderSettings() {
    const s = (lobby && lobby.settings) || {};
    $$('#mode-seg .seg-btn').forEach((b) => {
      b.classList.toggle('on', b.dataset.val === (s.mode || 'standard'));
      b.disabled = !isHost();
    });
    if (s.targetScore) $('#target-score').value = String(s.targetScore);
    $('#turn-timer').value = String(s.turnTimer || 0);

    buildPackGrid('#deck-packs', meta.deckPacks, [s.deckPack || 'classic'], 'radio');
    buildPackGrid('#additive-packs', meta.additivePacks, s.packs || [], 'multi');
    buildPackGrid('#cosmetic-packs', meta.cosmeticPacks, s.packs || [], 'single');
    buildRules(s.rules || {});
  }

  function buildPackGrid(sel, ids, active, mode) {
    const root = $(sel);
    if (!root) return;
    root.innerHTML = '';
    const host = isHost();
    for (const id of ids) {
      const p = meta.packs[id];
      if (!p) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pack-card' + (active.includes(id) ? ' on' : '') + (p.locked ? ' locked' : '');
      btn.dataset.pack = id;
      btn.innerHTML = '<span class="pack-text"><span class="pn">' + esc(p.name) + '</span><span class="pt">' + esc(p.tagline || '') + '</span></span>';
      // picture preview: felt swatch for table themes
      let previewEl = null;
      if (sel === '#cosmetic-packs') {
        previewEl = document.createElement('span');
        previewEl.className = 'theme-swatch theme-' + id;
      }
      if (previewEl) btn.insertBefore(previewEl, btn.firstChild);
      btn.title = p.desc || '';
      btn.disabled = !host;
      btn.onclick = () => {
        if (!host) return;
        if (mode === 'radio') {
          $$(sel + ' .pack-card').forEach((c) => c.classList.remove('on'));
          btn.classList.add('on');
        } else if (mode === 'single') {
          // table themes: exactly one at a time; clicking the active one clears it
          const wasOn = btn.classList.contains('on');
          $$(sel + ' .pack-card').forEach((c) => c.classList.remove('on'));
          if (!wasOn) btn.classList.add('on');
        } else {
          btn.classList.toggle('on');
        }
        pushSettings();
      };
      root.appendChild(btn);
    }
  }

  function buildRules(rules) {
    const root = $('#house-rules');
    if (!root) return;
    root.innerHTML = '';
    const host = isHost();
    for (const r of meta.houseRules) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'rule-item' + (rules[r.id] ? ' on' : '');
      item.dataset.rule = r.id;
      item.disabled = !host;
      item.innerHTML = `<span class="switch"></span><span><span class="rt">${esc(r.name)}</span><span class="rd">${esc(r.desc)}</span></span>`;
      item.onclick = () => {
        if (!host) return;
        item.classList.toggle('on');
        pushSettings();
      };
      root.appendChild(item);
    }
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function initLobby() {
    $$('#mode-seg .seg-btn').forEach((b) => {
      b.onclick = () => {
        if (!isHost()) return;
        $$('#mode-seg .seg-btn').forEach((x) => x.classList.remove('on'));
        b.classList.add('on');
        pushSettings();
      };
    });
    $('#target-score').onchange = pushSettings;
    $('#turn-timer').onchange = pushSettings;
    $('#btn-start').onclick = () => send({ t: 'start' });
    $('#btn-visibility').onclick = () => {
      if (!isHost() || !lobby) return;
      const next = !(lobby.public !== false);
      lobby.public = next; // optimistic flip — the server broadcast confirms it
      renderVisibility();
      send({ t: 'visibility', public: next });
      toast(next ? '🌐 Room is now public — visible on the dashboard.' : '🔒 Room is now private — code only.');
    };
    $('#btn-invite').onclick = () => {
      if (!lobby) return;
      copyText(`${location.origin}/?room=${lobby.code}`);
      toast('Invite link copied 📋 — share it anywhere.');
    };
    $('#btn-leave-lobby').onclick = () => {
      send({ t: 'leave' });
      clearSession();
      lobby = null;
      show('home');
    };
    $('#lobby-code').onclick = () => lobby && copyText(lobby.code);
    $('#lobby-chat-form').onsubmit = (e) => {
      e.preventDefault();
      const input = $('#lobby-chat-input');
      const text = input.value.trim();
      if (!text) return;
      send({ t: 'chat', text });
      input.value = '';
    };
  }

  /* ================= GAME ================= */
  function initGame() {
    $('#btn-leave-game').onclick = () => {
      send({ t: 'leave' });
      clearSession();
      lobby = null;
      state = null;
      show('home');
    };
    $('#game-code').onclick = () => session && copyText(session.code);
    const soundBtn = $('#btn-sound');
    if (soundBtn) {
      soundBtn.textContent = soundOn ? '🔊' : '🔇';
      soundBtn.onclick = toggleSound;
    }

    $('#draw-pile').onclick = () => {
      if (!state) return;
      if (!state.you) { err('👀 You are spectating — sit back and enjoy!'); return; }
      if (state.pending && state.pending.you) return;
      if (state.turnState && state.turnState.mayDraw) {
        send({ t: 'action', action: 'draw' });
      } else if (state.canJump) {
        err('Jump-in ready — play an identical card from your hand!');
      } else {
        err('You can only draw on your turn.');
      }
    };

    const unoFloat = $('#btn-uno-float');
    if (unoFloat) unoFloat.onclick = () => {
      if (state && state.you && state.you.unoCalled && state.you.hand.length === 2) return; // already armed
      send({ t: 'action', action: 'uno' });
      if (state && state.you && state.you.hand.length === 2) toast('UNO armed — play a card to lock it in!');
    };
  }

  function updateUnoFloat() {
    const btn = $('#btn-uno-float');
    if (!btn) return;
    const inWindow = !!(state && state.catchWin && state.catchWin.you);
    const n = state && state.you ? state.you.hand.length : 0;
    const armed = !!(state && state.you && state.you.unoCalled && n === 2);
    // visible at 2 cards (pre-arm; stays visible showing the armed state) and
    // during your catch window at 1 card (last chance to save yourself)
    const show = !!(state && state.you && (n === 2 || inWindow));
    btn.hidden = !show;
    btn.classList.toggle('urgent', show && inWindow);
    btn.classList.toggle('armed', show && armed);
    btn.textContent = armed ? 'UNO ✓' : 'UNO!';
    btn.title = armed ? 'UNO armed — play a card to lock it in!' : 'Call UNO';
  }

  function mySeat() {
    return state && state.you ? state.you.seat : -1;
  }

  function isMyTurnNow() {
    return state && state.you && state.current === state.you.seat && state.phase === 'playing';
  }

  function renderGame(prev) {
    if (!state) return;
    applyTheme();
    renderTop();
    renderOpponents(prev);
    renderCenter(prev);
    renderLogTicker();
    renderHand(prev);
    renderActionBar();
    updateUnoFloat();
    renderAutoModals();
    startTimerTick();
  }

  const THEME_IDS = ['nebula', 'aurora', 'beach', 'sakura', 'neon', 'royal'];

  function applyTheme() {
    const table = $('#game-table');
    table.className = 'game-table';
    document.body.classList.remove(...THEME_IDS.map((t) => 'theme-' + t));
    const packs = (state.settings && state.settings.packs) || [];
    for (const t of THEME_IDS) {
      if (packs.includes(t)) {
        table.classList.add('theme-' + t);
        document.body.classList.add('theme-' + t); // card backs theme everywhere (fans, flyers, piles)
      }
    }
  }

  function renderTop() {
    const bits = [];
    bits.push(`Round ${state.roundNo}`);
    bits.push(`First to ${state.settings.targetScore}`);
    const deckP = meta.packs[state.settings.deckPack];
    if (deckP) bits.push(deckP.name);
    const extra = (state.settings.packs || []).map((p) => meta.packs[p] && meta.packs[p].name).filter(Boolean);
    if (extra.length) bits.push('+ ' + extra.join(', '));
    $('#game-meta').textContent = bits.join(' · ');
  }

  // Opponent seats around the table on an ellipse (own seat is bottom-centre,
  // reserved for your hand). Angles in screen coords: 0=right, 90=bottom, 270=top.
  const SLOT_ANGLES = {
    1: [270],
    2: [225, 315],
    3: [180, 270, 0],
    4: [180, 240, 300, 0],
    5: [135, 180, 270, 0, 45],
    6: [135, 180, 240, 300, 0, 45],
    7: [135, 180, 225, 270, 315, 0, 45],
    8: [135, 180, 225, 270, 315, 0, 45, 90],
  };
  function seatSlots(k) {
    const angles = SLOT_ANGLES[k] || SLOT_ANGLES[8] || [270];
    const narrow = window.innerWidth < 560;
    const rx = narrow ? 35 : 41;
    const ry = narrow ? 32 : 35;
    const cx = 50;
    const cy = narrow ? 44 : 47;
    return angles.map((deg) => {
      const r = (deg * Math.PI) / 180;
      return [cx + rx * Math.cos(r), cy + ry * Math.sin(r)];
    });
  }

  function renderOpponents(prev) {
    const root = $('#opponents');
    root.innerHTML = '';
    const me = mySeat();
    const slots = seatSlots(state.players.filter((p) => p.seat !== me).length);
    let slotIdx = 0;
    for (const p of state.players) {
      if (p.seat === me) continue;
      const div = document.createElement('div');
      const warnUno = p.handCount === 1 && !p.mercyOut;
      div.className = 'opp' + (p.isCurrent ? ' current' : '') + (p.mercyOut ? ' eliminated' : '') + (warnUno ? ' uno-warn' : '');
      div.dataset.seat = p.seat;
      const slot = slots[slotIdx++];
      if (slot) { div.style.left = slot[0] + '%'; div.style.top = slot[1] + '%'; }
      div.title = p.name + ' — tap for stats';
      div.style.cursor = 'pointer';
      div.addEventListener('click', () => openProfileModal(p.name));
      const av = document.createElement('div');
      av.className = 'avatar';
      av.style.background = p.seatColor;
      av.textContent = p.name.charAt(0).toUpperCase();
      div.appendChild(av);
      if (p.mercyOut) {
        const sk = document.createElement('span');
        sk.className = 'opp-skull';
        sk.textContent = '💀';
        sk.setAttribute('aria-label', 'Eliminated (mercy rule)');
        div.appendChild(sk);
        const out = document.createElement('span');
        out.className = 'opp-out';
        out.textContent = 'OUT';
        div.appendChild(out);
      }

      const col = document.createElement('div');
      col.style.minWidth = '0';
      const nm = document.createElement('div');
      nm.className = 'oname';
      nm.textContent = p.name + (p.mercyOut ? '' : ' \u00b7 ' + p.handCount + '\u{1F0CF}');
      col.appendChild(nm);

      const sub = document.createElement('div');
      sub.className = 'osub';
      const handInfo = document.createElement('span');
      if (p.mercyOut) handInfo.textContent = 'out';
      else if (warnUno) {
        handInfo.textContent = '1 card!';
        handInfo.className = 'uno-count';
      } else handInfo.textContent = `${p.handCount}🃏`;
      sub.appendChild(handInfo);

      if (p.god) {
        const g = document.createElement('span');
        g.className = 'god-chip';
        g.textContent = (meta.gods[p.god] || p.god).slice(0, 4);
        g.title = 'Blessed by ' + meta.gods[p.god];
        sub.appendChild(g);
      }
      if (state.settings.deckPack === 'flex') {
        const f = document.createElement('span');
        f.className = 'flex-chip ' + p.flexPower;
        f.textContent = p.flexPower === 'green' ? 'FLEX✓' : 'used';
        sub.appendChild(f);
      }
      if (p.curse) {
        const c = document.createElement('span');
        c.className = 'god-chip';
        c.textContent = 'CURSED';
        sub.appendChild(c);
      }
      if (p.peeking) {
        const c = document.createElement('span');
        c.className = 'link-chip';
        c.textContent = 'peeking';
        sub.appendChild(c);
      }
      col.appendChild(sub);
      div.appendChild(col);

      // fanned card backs, like your own hand (capped; overflow shown as +N)
      const fan = document.createElement('div');
      fan.className = 'opp-hand';
      const viewerOut = !!(state.you && state.you.mercyOut);
      const faces = viewerOut && Array.isArray(p.hand) ? p.hand : null;
      const shown = Math.min(p.handCount, 16);
      const narrow = window.innerWidth < 560;
      // the count is printed by the name now, so the cards themselves can be bigger
      let bw = p.handCount <= 6 ? 48 : p.handCount <= 10 ? 44 : p.handCount <= 16 ? 40 : 36;
      if (narrow) bw = Math.max(26, Math.round(bw * 0.72));
      fan.style.setProperty('--card-w', bw + 'px');
      // spread across a readable fan instead of a fixed heavy overlap
      const budget = narrow ? 140 : 228;
      const step = shown > 1 ? Math.max(bw * 0.3, Math.min(bw * 0.78, (budget - bw) / (shown - 1))) : bw;
      for (let i = 0; i < shown; i++) {
        const bc = faces ? CardArt.el(faces[i]) : CardArt.el(null, { back: true });
        if (i > 0) bc.style.marginLeft = (-(bw - step)) + 'px';
        fan.appendChild(bc);
      }
      if (p.handCount > shown) {
        const more = document.createElement('span');
        more.className = 'opp-more';
        more.textContent = '+' + (p.handCount - shown);
        fan.appendChild(more);
      }
      div.appendChild(fan);

      if (state.link && (state.link[0] === p.seat || state.link[1] === p.seat)) {
        const lk = document.createElement('span');
        lk.className = 'link-chip';
        lk.textContent = '🔗 link';
        div.appendChild(lk);
      }

      root.appendChild(div);
    }
  }

  let lastLogKey = '';
  function renderLogTicker() {
    const box = $('#game-log');
    if (!box || !state || !state.log) return;
    const lastText = state.log.length ? state.log[state.log.length - 1].text : '';
    const key = state.roundNo + ':' + state.phase + ':' + state.log.length + ':' + lastText;
    if (key === lastLogKey) return;
    lastLogKey = key;
    box.innerHTML = '';
    for (const line of state.log.slice(-5)) {
      const div = document.createElement('div');
      div.className = 'log-line';
      div.textContent = line.text;
      box.appendChild(div);
    }
    if (box.lastChild) box.lastChild.classList.add('log-new');
  }

  function renderCenter(prev) {
    const banner = $('#turn-banner');
    const mine = isMyTurnNow() && !state.pending;
    if (state.phase !== 'playing') {
      banner.textContent = state.phase === 'gameEnd' ? 'Game over' : 'Round over';
      banner.className = 'turn-banner';
    } else if (state.pending && state.pending.you) {
      banner.textContent = pendingTitle(state.pending);
      banner.className = 'turn-banner mine';
    } else if (state.catchWin && state.catchWin.you) {
      banner.textContent = '⚠️ You forgot to call UNO — press UNO now!';
      banner.className = 'turn-banner mine urgent';
    } else if (state.catchWin && state.catchWin.canCatch) {
      const nm = state.players[state.catchWin.seat] ? state.players[state.catchWin.seat].name : 'Someone';
      banner.textContent = '🚨 ' + nm + ' did not call UNO — CATCH them!';
      banner.className = 'turn-banner mine urgent';
    } else if (state.jump && state.jump.forYou) {
      banner.textContent = 'JUMP-IN! Play your identical card now!';
      banner.className = 'turn-banner mine';
    } else if (state.jump && !state.jump.forYou) {
      banner.textContent = 'Jump-in open — identical card takes the turn!';
      banner.className = 'turn-banner';
    } else if (mine) {
      const noPlay = state.turnState && !state.turnState.mustPlay &&
        state.you && !hasAnyPlayable();
      banner.textContent = noPlay
        ? 'No valid card — drawing…'
        : 'Your turn' + (state.turnState && state.turnState.hasDrawn ? ' — play or pass' : '');
      banner.className = 'turn-banner mine';
    } else if (state.pending) {
      const pp = state.pending;
      const nm = state.players[pp.seat] ? state.players[pp.seat].name : 'Someone';
      if (pp.type === 'draw') banner.textContent = pp.needsColorPick ? nm + ' is picking a colour to draw until…' : pp.untilColor ? nm + ' must draw until ' + pp.untilColor + '…' : nm + ' faces +' + (pp.amount != null ? pp.amount : '?') + ' — deciding…';
      else if (pp.type === 'roulette') banner.textContent = nm + ' is picking a Roulette colour…' + (pp.queueLeft ? ' (' + pp.queueLeft + ' more to draw)' : '');
      else if (pp.type === 'swap7') banner.textContent = nm + ' is picking who to swap hands with…';
      else if (pp.type === 'point') banner.textContent = 'Point Taken — everyone is pointing…';
      else if (pp.type === 'curse') banner.textContent = nm + ' is cursed — discard or draw…';
      else banner.textContent = 'Waiting for ' + nm + '…';
      banner.className = 'turn-banner';
    } else {
      banner.textContent = `${state.currentName}'s turn`;
      banner.className = 'turn-banner';
    }

    // countdown badge
    const cd = $('#turn-countdown');
    updateCountdownEl(cd);

    $('#deck-count').textContent = state.deckCount;

    const slot = $('#top-card');
    const topChanged = prev && state.top && prev.top && prev.top.rawId !== state.top.rawId;
    if (topChanged || slot.childNodes.length === 0) {
      slot.innerHTML = '';
      if (state.top) {
        const el = CardArt.el(state.top);
        if (topChanged) el.classList.add('anim-slam');
        slot.appendChild(el);
        slot.title = CardArt.label(state.top) + ' — ' + CardArt.describe(state.top);
      }
    }

    const orb = $('#active-color');
    const newColor = CardArt.COLORS[state.color] || '#888';
    if (orb.style.background !== newColor) {
      orb.style.background = newColor;
      orb.classList.remove('pulse');
      void orb.offsetWidth;
      orb.classList.add('pulse');
      // ring the top card itself in the active colour so wild picks are obvious at a glance
      const dp = $('#discard-pile');
      if (dp) dp.style.setProperty('--active-c', newColor);
      const slotEl = $('#top-card');
      if (slotEl) {
        slotEl.classList.remove('top-pop');
        void slotEl.offsetWidth;
        slotEl.classList.add('top-pop');
      }
    }

    const pileEl = $('#draw-pile');
    if (pileEl) {
      const mustTapDraw = !!(state.you && state.current === state.you.seat && state.phase === 'playing' &&
        !(state.pending && state.pending.you) && !state.miniPileMust && !hasAnyPlayable() &&
        !(state.turnState && state.turnState.hasDrawn) && !(state.turnState && state.turnState.mayDraw === false));
      pileEl.classList.toggle('tap-hint', mustTapDraw);
      pileEl.title = mustTapDraw ? 'No playable card \u2014 tap the deck to draw' : 'Draw pile';
    }

    const bits = [];
    if (state.side === 'dark') bits.push('🌙 DARK SIDE');
    if (state.hotNumber) bits.push('🔥 Hot Number');
    if (state.hurryTurns > 0) bits.push(`⏰ Hurry Up! ×${state.hurryTurns}`);
    if (state.nextDrawBoost) bits.push(`💥 next draw ≥${state.nextDrawBoost}`);
    if (state.miniPile) bits.push(`🃏 mini-pile: ${state.miniPile.count} cards (${state.miniPile.color})`);
    $('#table-status').textContent = bits.join('  ·  ');
  }

  function hasAnyPlayable() {
    if (!state || !state.you) return false;
    const st = state.turnState;
    if (st && st.mayPlayIds) return st.mayPlayIds.length > 0;
    if (st && st.mustPlay) return true;
    return state.you.hand.some((f) => heuristicPlayable(f));
  }

  function pendingTitle(p) {
    switch (p.type) {
      case 'draw':
        return p.needsColorPick ? '🌈 Pick the colour you draw until!' : p.untilColor ? `Draw until ${p.untilColor}!` : `Face +${p.amount} — respond!`;
      case 'point': return 'POINT TAKEN — pick someone!';
      case 'curse': return "Typhon's Curse — discard or draw!";
      case 'swap7': return '7-0 — swap hands with someone!';
      case 'roulette': return '🎡 Roulette — pick the colour you draw until!';
      default: return '…';
    }
  }

  /* ---- live countdown ---- */
  function currentDeadline() {
    if (!state || state.phase !== 'playing') return 0;
    if (state.pending && state.pending.deadline) return state.pending.deadline;
    if (state.jump && state.jump.deadline) return state.jump.deadline;
    if (state.catchWin && state.catchWin.deadline) return state.catchWin.deadline;
    if (state.turnAt) return state.turnAt;
    return 0;
  }

  function updateCountdownEl(el) {
    if (!el) return;
    const dl = currentDeadline();
    if (!dl) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    const left = Math.max(0, dl - Date.now());
    el.hidden = false;
    const secs = Math.ceil(left / 1000);
    el.textContent = secs + 's';
    el.classList.toggle('urgent', secs <= 5);
    el.classList.toggle('critical', secs <= 2);
  }

  function startTimerTick() {
    if (timerInterval) return;
    timerInterval = setInterval(() => {
      if (!state || $('#screen-game').hidden) return;
      updateCountdownEl($('#turn-countdown'));
      // update pending countdowns inside open modal
      const mc = document.querySelector('[data-countdown]');
      if (mc && currentDeadline()) {
        mc.textContent = Math.ceil(Math.max(0, currentDeadline() - Date.now()) / 1000) + 's';
      }
    }, 200);
  }

  function stopTimerTick() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  /* ---- hand: sorted by colour, grouped ---- */
  const COLOR_ORDER = { red: 0, yellow: 1, green: 2, blue: 3, pink: 4, teal: 5, orange: 6, purple: 7, black: 8, wild: 9 };

  function sortHand(hand) {
    return hand.slice().sort((a, b) => {
      const ca = COLOR_ORDER[a.color] != null ? COLOR_ORDER[a.color] : 50;
      const cb = COLOR_ORDER[b.color] != null ? COLOR_ORDER[b.color] : 50;
      if (ca !== cb) return ca - cb;
      const ka = a.kind === 'number' ? 0 : 1;
      const kb = b.kind === 'number' ? 0 : 1;
      if (ka !== kb) return ka - kb;
      if (a.kind === 'number' && b.kind === 'number') return a.value - b.value;
      return String(a.value).localeCompare(String(b.value));
    });
  }

  function canPlayCard(face, cardId) {
    if (!state || !state.you) return false;
    if (state.phase !== 'playing') return false;

    if (state.pending && state.pending.you) {
      const p = state.pending;
      if (p.type === 'draw') {
        if (state.stackableIds && state.stackableIds.includes(cardId)) return true;
        if (state.skipFlipIds && state.skipFlipIds.includes(cardId)) return true;
        if (state.deflectIds && state.deflectIds.includes(cardId)) return true;
        return false;
      }
      if (p.type === 'curse') {
        return !!(state.curseDiscardIds && state.curseDiscardIds.includes(cardId));
      }
      return false;
    }
    if (state.pending) return false;

    if (state.jump && state.jump.forYou) return isIdentical(face);
    if (state.miniPile) return !!(state.miniPileMust && state.miniPileMust.includes(cardId));
    if (!isMyTurnNow()) return false;
    const st = state.turnState;
    if (st && st.mustPlay) return cardId === st.mustPlay;
    if (st && st.mayPlayIds) return st.mayPlayIds.includes(cardId);
    return heuristicPlayable(face);
  }

  function isIdentical(face) {
    const top = state.top;
    if (!top) return false;
    return face.color === top.color && face.value === top.value && face.kind === top.kind;
  }

  function heuristicPlayable(face) {
    const top = state.top;
    if (!top) return true;
    if (state.settings.deckPack === 'allWild') return true;
    if (face.kind === 'wild') return true;
    if (face.color === state.color) return true;
    if (face.kind === 'number' && top.kind === 'number' && face.value === top.value) return true;
    if (face.value === top.value && face.kind !== 'number') return true;
    return false;
  }

  function renderHand(prev) {
    const root = $('#my-hand');
    root.innerHTML = '';
    if (!state.you) {
      // spectator view: no hand to render
      const info = $('#my-info');
      if (info) info.innerHTML = '<span class="chip hi">👀 Spectating</span>';
      root.innerHTML = '<div class="spectator-note">👀 You are spectating this game</div>';
      return;
    }
    if (state.you.mercyOut) {
      // eliminated at 25 cards (No Mercy): watching — and can see everyone's cards
      const info = $('#my-info');
      if (info) info.innerHTML = `<span class="chip hi">💀 OUT \u2014 ${esc(state.you.name)}</span>`;
      root.innerHTML = '<div class="spectator-note"><span class="big-skull">💀</span> You hit 25 cards \u2014 you\u2019re out and spectating. You can see everyone\u2019s cards!</div>';
      return;
    }
    const sorted = sortHand(state.you.hand);
    const handIdSet = new Set(state.you.hand.map((f) => f.rawId));
    for (const id of [...drawHoldback]) if (!handIdSet.has(id)) drawHoldback.delete(id);
    const pendingCount = sorted.filter((f) => drawHoldback.has(f.rawId)).length;
    const st = state.turnState;

    const info = $('#my-info');
    const chips = [];
    chips.push(`<span class="chip">${esc(state.you.name)}</span>`);
    if (state.you.score > 0) chips.push(`<span class="chip">${state.you.score} pts</span>`);
    chips.push(`<span class="chip">${state.you.hand.length - pendingCount} cards</span>`);
    if (state.settings.mode === 'teams') chips.push(`<span class="chip">Team ${state.you.team === 0 ? 'A' : 'B'}</span>`);
    if (state.you.god) chips.push(`<span class="chip hi">⚜ ${esc(meta.gods[state.you.god] || state.you.god)}</span>`);
    if (state.you.cargo) chips.push(`<span class="chip">📦 ${state.you.cargo}</span>`);
    if (state.settings.packs.includes('yara')) chips.push(`<span class="chip hi">💰 ${state.you.pesos}</span>`);
    if (state.settings.deckPack === 'flex') chips.push(`<span class="chip ${state.you.flexPower === 'green' ? 'hi' : ''}">${state.you.flexPower === 'green' ? 'FLEX ready ✓' : 'FLEX spent'}</span>`);
    if (state.you.unoCalled) chips.push(`<span class="chip hi">UNO!</span>`);
    if (state.you.hand.length === 1) chips.push(`<span class="chip warn-chip">1 card left!</span>`);
    if (state.you.curse) chips.push(`<span class="chip" style="border-color:#e74c3c">CURSED</span>`);
    if (state.you.peeking) chips.push(`<span class="chip hi">👁 peeking…</span>`);
    info.innerHTML = chips.join('');

    const newIds = sorted.map((f) => f.rawId);
    let animNewIdx = 0; // stagger for the deal / multi-card arrivals
    let lastColor = null;
    sorted.forEach((face, idx) => {
      const cardId = face.rawId;
      const el = CardArt.el(face);
      el.dataset.id = cardId;
      el.style.zIndex = idx;
      if (drawHoldback.has(cardId)) el.classList.add('draw-pending');

      // group gap between colours
      if (lastColor !== null && face.color !== lastColor) el.classList.add('group-start');
      lastColor = face.color;

      const playable = canPlayCard(face, cardId);
      if (playable) el.classList.add('playable');
      else el.classList.add('dim');
      if (st && st.mustPlay === cardId) el.classList.add('must');
      if (state.miniPileMust && state.miniPileMust.includes(cardId)) el.classList.add('playable');

      // tooltip
      const tip = CardArt.label(face) + ' — ' + CardArt.describe(face);
      el.title = tip;
      el.setAttribute('aria-label', tip);

      // draw animation for newly received cards (staggered so deals unroll)
      if (prev && prev.you) {
        const prevIds = new Set(prev.you.hand.map((f2) => f2.rawId));
        if (!prevIds.has(cardId)) {
          el.classList.add('anim-draw');
          el.style.animationDelay = Math.min(animNewIdx++ * 70, 800) + 'ms';
        }
      }

      el.onclick = () => onCardClick(face, cardId, playable);
      // long-press / right-click shows description toast (mobile friendly)
      let pressTimer = null;
      el.addEventListener('pointerdown', () => {
        pressTimer = setTimeout(() => toast(tip), 450);
      });
      ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => {
        el.addEventListener(ev, () => clearTimeout(pressTimer));
      });

      root.appendChild(el);
    });
    prevHandIds = newIds;
  }

  function onCardClick(face, cardId, playable) {
    if (state.phase !== 'playing') return;

    if (state.pending && state.pending.type === 'curse' && state.pending.you) {
      send({ t: 'action', action: 'choose', kind: 'curse', mode: 'discard', cardId });
      return;
    }

    if (state.pending && state.pending.you && state.pending.type === 'draw') {
      if (state.stackableIds && state.stackableIds.includes(cardId)) {
        if (face.kind === 'wild' && needsColorFor(face)) {
          openColorModal('Choose colour for your stack', (color) => {
            send({ t: 'action', action: 'respond', kind: 'stack', cardId, color });
          }, false, face);
        } else {
          send({ t: 'action', action: 'respond', kind: 'stack', cardId });
        }
        return;
      }
      if (state.skipFlipIds && state.skipFlipIds.includes(cardId)) {
        send({ t: 'action', action: 'respond', kind: 'skipFlip', cardId });
        return;
      }
      if (state.deflectIds && state.deflectIds.includes(cardId)) {
        send({ t: 'action', action: 'respond', kind: 'deflect', cardId });
        return;
      }
      err('That card cannot respond — use the buttons below.');
      return;
    }

    if (state.jump && state.jump.forYou) {
      if (isIdentical(face)) send({ t: 'action', action: 'play', cardId });
      else err('Jump-in needs a card identical to the top discard.');
      return;
    }

    if (!playable && !(state.miniPileMust && state.miniPileMust.includes(cardId))) {
      err('That card does not match.');
      return;
    }

    if (state.miniPile) {
      send({ t: 'action', action: 'play', cardId });
      return;
    }

    if (!isMyTurnNow() || state.pending) return;

    const wantsFlex = !!face.flex && state.settings.deckPack === 'flex';

    const doPlay = (flex) => {
      const colorNeeded = flex ? flexColorNeeded(face) : needsColorFor(face);
      if (colorNeeded) {
        openColorModal(flex ? 'FLEX! Choose colour' : 'Choose the colour to continue', (color) => {
          askTargetIfNeeded(face, cardId, color, flex);
        }, flex, face);
      } else {
        askTargetIfNeeded(face, cardId, null, flex);
      }
    };

    if (wantsFlex && state.you.flexPower === 'green') {
      openFlexModal(face, () => doPlay(true), () => doPlay(false));
    } else {
      doPlay(false);
    }
  }

  function flexColorNeeded(face) {
    const noColor = ['allDrawOne', 'reverseSkip', 'skipEveryone', 'flexNumber'];
    const fv = face.flex && face.flex.value;
    return !noColor.includes(fv);
  }

  function needsColorFor(face) {
    if (!state) return false;
    if (face.kind !== 'wild') return false;
    if (state.settings.deckPack === 'allWild') return false;
    const keepColor = ['cominThrough', 'explosiveResults', 'hurryUp', 'crossFade', 'getDown',
      'hotNumber', 'danceMachine', 'dragon', 'escape', 'pointTaken', 'flip', 'colorRoulette'];
    if (keepColor.includes(face.value)) return false;
    if (face.value === 'littleHelp') {
      const top = state.top;
      if (!top) return false;
      return top.kind === 'wild' && !keepColor.includes(top.value) && top.value !== 'littleHelp';
    }
    if (face.value === 'flexNumber') return false;
    if (['allDrawOne', 'reverseSkip', 'skipEveryone'].includes(face.value)) return false;
    return true;
  }

  function askTargetIfNeeded(face, cardId, color, flex) {
    const v = flex && face.flex ? face.flex.value : face.value;
    const needTarget = ['wildForcedSwap', 'typhonsTrick', 'targetedDraw2', 'targetedDraw4', 'wildTargetedDraw2', 'wildRaid'].includes(v);
    const needTargets2 = v === 'wildDrawnTogether';
    const needCoin = v === 'wild5050';

    if (needTarget) {
      openTargetModal('Choose a target', false, (target) => {
        send({ t: 'action', action: 'play', cardId, color, target, flex });
      }, face);
      return;
    }
    if (needTargets2) {
      openTargetModal('Link two players', true, (targets) => {
        send({ t: 'action', action: 'play', cardId, color, targets, flex });
      }, face);
      return;
    }
    if (needCoin) {
      openCoinModal(cardId, color, flex, face);
      return;
    }
    send({ t: 'action', action: 'play', cardId, color, flex });
  }

  /* ---- action bar: only applicable buttons ---- */
  function renderActionBar() {
    const bar = $('#action-bar');
    bar.innerHTML = '';
    if (!state || state.phase !== 'playing') {
      if (state && state.phase === 'roundEnd') {
        if (isHostInGame()) {
          bar.appendChild(mkBtn('Next round →', 'primary', () => openResultsModal(true)));
          bar.appendChild(mkBtn('Rematch (reset scores)', '', () => send({ t: 'rematch' })));
        } else {
          bar.appendChild(disabledBtn('Waiting for host to start the next round…'));
        }
      }
      if (state && state.phase === 'gameEnd') {
        bar.appendChild(mkBtn('Final standings', 'primary', () => openResultsModal(false)));
        if (isHostInGame()) bar.appendChild(mkBtn('New game', '', () => send({ t: 'rematch' })));
        else bar.appendChild(disabledBtn('Waiting for host…'));
      }
      return;
    }

    // spectators watch only — never offer them actions (point/curse/etc.)
    if (!state.you) {
      bar.appendChild(disabledBtn('👀 Spectating'));
      return;
    }

    // UNO catch window (parallel to any pending) — always surfaced so
    // opponents actually see the CATCH prompt.
    if (state.catchWin && state.catchWin.canCatch) {
      bar.appendChild(mkBtn('CATCH!', 'catch', () => send({ t: 'action', action: 'catch' })));
    }

    // response pending
    if (state.pending) {
      const p = state.pending;
      if ((p.type === 'roulette' || p.needsColorPick) && p.you) {
        bar.appendChild(mkBtn('🎨 Pick your colour — you draw until you pull it', 'primary', () => promptRouletteColour(p)));
        if (p.canChallenge) bar.appendChild(mkBtn('Challenge!', 'danger', () => send({ t: 'action', action: 'respond', kind: 'challenge' })));
      } else if (p.you && p.type === 'draw') {
        const stackOk = p.canStack && state.stackableIds && state.stackableIds.length > 0;
        const skipOk = p.canSkipFlip && state.skipFlipIds && state.skipFlipIds.length > 0;
        const deflectOk = p.canDeflect && state.deflectIds && state.deflectIds.length > 0;
        if (stackOk) bar.appendChild(mkBtn(`Stack${p.stackTop != null ? ` (≥${p.stackTop})` : ''}`, 'success', () => toast('Tap a glowing draw card in your hand to stack.')));
        if (p.canChallenge) bar.appendChild(mkBtn('Challenge!', 'danger', () => send({ t: 'action', action: 'respond', kind: 'challenge' })));
        if (skipOk) { const hint = document.createElement('span'); hint.className = 'hint-chip'; hint.textContent = 'Skip n\u2019 Flip: tap your glowing Skip/Reverse'; bar.appendChild(hint); }
        if (deflectOk) bar.appendChild(mkBtn('Deflect!', 'success', () => toast('Tap Punching Things or Wild Blue Yonder.')));
        if (p.canPay) bar.appendChild(mkBtn(`Pay ${p.amount * 3} 💰`, '', () => send({ t: 'action', action: 'respond', kind: 'pay' })));
        bar.appendChild(mkBtn(p.untilColor ? `Draw until ${p.untilColor}` : `Take +${p.amount != null ? p.amount : '?'}`, 'primary', () => send({ t: 'action', action: 'respond', kind: 'accept' })));
        if (!stackOk && !p.canChallenge && !skipOk && !deflectOk && !p.canPay) {
          // nothing interactive — auto-take countdown handled server-side
          bar.appendChild(disabledBtn('Auto-taking shortly…'));
        }
      } else if (p.type === 'point') {
        bar.appendChild(mkBtn('Point at someone →', 'primary', () => openPointModal(state.top)));
      } else if (p.you && p.type === 'curse') {
        bar.appendChild(mkBtn('Draw 1 (curse)', '', () => send({ t: 'action', action: 'choose', kind: 'curse', mode: 'draw' })));
        bar.appendChild(mkBtn('Discard a card ↗', 'success', () => toast('Tap a card in your hand to discard it.')));
      } else if (p.you && p.type === 'swap7') {
        bar.appendChild(mkBtn('Swap hands with…', 'primary', () => openTargetModal('Choose a player to swap hands with', false, (target) => send({ t: 'action', action: 'choose', kind: 'swap7', target }), state.top)));
      } else if (!p.you) {
        bar.appendChild(disabledBtn(`Waiting for ${state.players[p.seat] ? state.players[p.seat].name : 'player'}…`));
      }
      return;
    }

    // jump window
    if (state.jump) {
      if (state.jump.forYou) {
        bar.appendChild(mkBtn('⚡ JUMP-IN — tap identical card', 'primary', () => toast('Tap the highlighted card in your hand!')));
      } else {
        bar.appendChild(disabledBtn('Waiting for jump-in…'));
      }
      return;
    }

    if (!isMyTurnNow()) {
      bar.appendChild(disabledBtn(state.currentName ? `Waiting for ${state.currentName}…` : 'Waiting…'));
      return;
    }

    const st = state.turnState;
    if (st && st.hasDrawn) {
      if (st.mayPass) bar.appendChild(mkBtn('Pass', '', () => send({ t: 'action', action: 'pass' })));
      if (st.mustPlay) {
        bar.appendChild(disabledBtn('Play the pulsing card'));
      } else if (st.mayPlayIds && st.mayPlayIds.length === 0 && !st.anyPlayable) {
        bar.appendChild(disabledBtn('Nothing to play — pass'));
      }
    } else if (st && st.mayDraw === false) {
      // no draw available
    }
    // voluntary draws: tap the draw pile (it pulses when you have no playable card)

  }

  function isHostInGame() {
    return !!(session && session.hostId === session.playerId);
  }

  function mkBtn(label, cls, onclick) {
    const b = document.createElement('button');
    b.className = 'btn ' + (cls || '');
    b.textContent = label;
    b.onclick = onclick;
    return b;
  }

  function disabledBtn(label) {
    const b = document.createElement('button');
    b.className = 'btn ghost';
    b.textContent = label;
    b.disabled = true;
    return b;
  }

  /* ---- auto modals ---- */
  function renderAutoModals() {
    if (!state) return;
    const root = $('#modal-root');
    if (!root.hidden) return;
    if (state.phase === 'roundEnd' && state.results) {
      const key = 'r' + state.roundNo;
      if (seenResultsKey !== key) {
        seenResultsKey = key;
        openResultsModal(true);
      }
    } else if (state.phase === 'gameEnd' && state.gameWinner) {
      const key = 'g' + state.roundNo + ':' + JSON.stringify(state.gameWinner);
      if (seenResultsKey !== key) {
        seenResultsKey = key;
        openResultsModal(false);
      }
    }
  }

  /* ================= modals ================= */
  function openModal(html, setup, kind) {
    const root = $('#modal-root');
    const modal = $('#modal');
    modal.innerHTML = html;
    modal.dataset.kind = kind || '';
    root.hidden = false;
    if (setup) setup(modal);
    return modal;
  }

  function closeModal() {
    $('#modal-root').hidden = true;
    $('#modal').innerHTML = '';
    $('#modal').dataset.kind = '';
  }

  /* Preview of the card being played, shown atop selection modals. */
  function cardPreviewNode(face) {
    if (!face) return null;
    const wrap = document.createElement('div');
    wrap.className = 'card-preview';
    wrap.appendChild(CardArt.el(face));
    const txt = document.createElement('div');
    txt.className = 'cp-text';
    const nm = document.createElement('div');
    nm.className = 'cp-name';
    nm.textContent = CardArt.label(face);
    const ds = document.createElement('div');
    ds.className = 'cp-desc';
    ds.textContent = CardArt.describe(face);
    txt.appendChild(nm);
    txt.appendChild(ds);
    wrap.appendChild(txt);
    return wrap;
  }

  function showCardPreview(modalEl, face) {
    const node = cardPreviewNode(face);
    if (!node) return;
    const h2 = modalEl.querySelector('h2');
    if (h2 && h2.after) h2.after(node);
    else modalEl.prepend(node);
  }

  function openColorModal(title, onPick, flex, face, kind) {
    openModal(`
      <h2>${esc(title)}</h2>
      <p class="sub">You choose — the colour that continues play.</p>
      <div class="color-picks">
        <button class="color-pick red" data-c="red">Red</button>
        <button class="color-pick yellow" data-c="yellow">Yellow</button>
        <button class="color-pick green" data-c="green">Green</button>
        <button class="color-pick blue" data-c="blue">Blue</button>
      </div>
    `, (m) => {
      showCardPreview(m, face);
      m.querySelectorAll('.color-pick').forEach((b) => {
        b.onclick = () => {
          closeModal();
          onPick(b.dataset.c);
        };
      });
    }, kind || 'color');
  }

  function openTargetModal(title, multi2, onPick, face) {
    const me = mySeat();
    const others = state.players.filter((p) => p.seat !== me && !p.mercyOut);
    const picked = [];
    openModal(`
      <h2>${esc(title)}</h2>
      <p class="sub">${multi2 ? 'Pick exactly two players.' : 'Pick one player.'}</p>
      <div class="target-list">
        ${others.map((p) => `
          <button class="target-btn" data-seat="${p.seat}">
            <span class="avatar" style="background:${p.seatColor}">${esc(p.name[0])}</span>
            ${esc(p.name)}
            <span class="tsub">${p.handCount} cards · ${p.score} pts</span>
          </button>`).join('')}
      </div>
      <div class="actions"><button class="btn ghost" data-cancel>Cancel</button></div>
    `, (m) => {
      showCardPreview(m, face);
      m.querySelector('[data-cancel]').onclick = closeModal;
      m.querySelectorAll('.target-btn').forEach((b) => {
        b.onclick = () => {
          const seat = parseInt(b.dataset.seat, 10);
          if (multi2) {
            b.classList.toggle('picked');
            b.style.borderColor = b.classList.contains('picked') ? 'var(--accent2)' : '';
            const idx = picked.indexOf(seat);
            if (idx >= 0) picked.splice(idx, 1);
            else if (picked.length < 2) picked.push(seat);
            if (picked.length === 2) {
              closeModal();
              onPick(picked.slice());
            }
          } else {
            closeModal();
            onPick(seat);
          }
        };
      });
    }, 'target');
  }

  function openCoinModal(cardId, color, flex, face) {
    const others = state.players.filter((p) => !p.mercyOut);
    openModal(`
      <h2>Wild 50/50</h2>
      <p class="sub">Assign Heads &amp; Tails to two players, then toss the gold coin. The loser draws 4.</p>
      <div class="target-list" id="coin-players">
        ${others.map((p) => `
          <button class="target-btn" data-seat="${p.seat}">
            <span class="avatar" style="background:${p.seatColor}">${esc(p.name[0])}</span>
            ${esc(p.name)}
            <span class="tsub" data-side></span>
          </button>`).join('')}
      </div>
      <div class="actions">
        <button class="btn ghost" data-cancel>Cancel</button>
        <button class="btn primary" data-toss disabled>Toss coin</button>
      </div>
    `, (m) => {
      showCardPreview(m, face);
      m.querySelector('[data-cancel]').onclick = closeModal;
      const sides = [];
      m.querySelectorAll('.target-btn').forEach((b) => {
        b.onclick = () => {
          const seat = parseInt(b.dataset.seat, 10);
          if (sides.includes(seat)) {
            sides.splice(sides.indexOf(seat), 1);
            b.querySelector('[data-side]').textContent = '';
          } else if (sides.length < 2) {
            sides.push(seat);
            b.querySelector('[data-side]').textContent = sides.length === 1 ? 'HEADS' : 'TAILS';
          }
          m.querySelector('[data-toss]').disabled = sides.length !== 2;
        };
      });
      m.querySelector('[data-toss]').onclick = () => {
        if (sides.length !== 2) return;
        closeModal();
        send({ t: 'action', action: 'play', cardId, color, targets: sides, flex });
      };
    }, 'coin');
  }

  function openPointModal(face) {
    const others = state.players.filter((p) => p.seat !== mySeat() && !p.mercyOut);
    openModal(`
      <h2>☞ Point Taken!</h2>
      <p class="sub">Everyone points at someone. You'll draw 1 card per finger aimed at you (max 5).</p>
      <div class="target-list">
        ${others.map((p) => `
          <button class="target-btn" data-seat="${p.seat}">
            <span class="avatar" style="background:${p.seatColor}">${esc(p.name[0])}</span>
            Point at ${esc(p.name)}
          </button>`).join('')}
      </div>
    `, (m) => {
      showCardPreview(m, face);
      m.querySelectorAll('.target-btn').forEach((b) => {
        b.onclick = () => {
          closeModal();
          send({ t: 'action', action: 'choose', kind: 'point', target: parseInt(b.dataset.seat, 10) });
        };
      });
    }, 'point');
  }

  function openFlexModal(face, onFlex, onNormal) {
    openModal(`
      <h2>FLEX this card?</h2>
      <p class="sub">Your Power Card is green. ${esc(flexDescription(face))}</p>
      <div class="actions">
        <button class="btn" data-normal>Play normally</button>
        <button class="btn success" data-flex>⚡ FLEX!</button>
      </div>
    `, (m) => {
      showCardPreview(m, face);
      m.querySelector('[data-normal]').onclick = () => { closeModal(); onNormal(); };
      m.querySelector('[data-flex]').onclick = () => { closeModal(); onFlex(); };
    }, 'flex');
  }

  function flexDescription(face) {
    const fv = face.flex && face.flex.value;
    const map = {
      flexNumber: 'Flex Number — colour stays as printed (no colour choice).',
      allDrawOne: 'All Draw One — every other player draws 1.',
      reverseSkip: 'Reverse Skip — reverse and skip the next player.',
      skipEveryone: 'Skip Everyone — all others skipped; you go again.',
      targetedDraw2: 'Targeted Draw Two — pick any player to draw 2.',
      targetedDraw4: 'Targeted Draw Four — pick any player to draw 4.',
    };
    return map[fv] || 'Stronger effect.';
  }

  function statChip(label, val) {
    if (!val) return '';
    return `<span class="stat-chip"><b>${val}</b> ${label}</span>`;
  }

  function statsFor(s) {
    const st = s.stats || {};
    return [
      statChip('wins', st.gamesWon),
      statChip('rounds', st.roundsWon),
      statChip('cards', st.cardsPlayed),
      statChip('specials', st.specialsPlayed),
      statChip('wilds', st.wildsPlayed),
      statChip('drawn', st.cardsDrawn),
      statChip('UNO', st.unoCalls),
      statChip('catches', st.catches),
      statChip('jumps', st.jumpIns),
      statChip('stacks', st.stacks),
      statChip('pens', st.penaltyCards),
      statChip('challs', st.challenges),
      statChip('bluffs', st.challengeWins),
      statChip('pts', st.pointsScored),
      statChip('best', st.bestRound),
    ].filter(Boolean).join('');
  }

  async function openProfileModal(name) {
    const sess = state && state.players ? state.players.find((p) => p.name === name) : null;
    let all = null;
    try {
      const res = await fetch('/api/stats?name=' + encodeURIComponent(name));
      if (res.ok) all = await res.json();
    } catch (_) { /* offline */ }

    let favHtml = '';
    let allChips = '';
    if (all && all.stats) {
      const st = all.stats;
      const cc = st.cardCounts || {};
      let fav = null;
      for (const k of Object.keys(cc)) {
        if (!fav || cc[k] > fav.n) fav = { k, n: cc[k] };
      }
      if (fav) favHtml = statChip('★ favourite: ' + CardArt.valueName(fav.k), fav.n);
      allChips = [
        statChip('games', all.games),
        statChip('wins', st.gamesWon),
        statChip('rounds', st.roundsWon),
        statChip('cards', st.cardsPlayed),
        statChip('specials', st.specialsPlayed),
        statChip('wilds', st.wildsPlayed),
        statChip('drawn', st.cardsDrawn),
        statChip('UNO', st.unoCalls),
        statChip('catches', st.catches),
        statChip('jumps', st.jumpIns),
        statChip('stacks', st.stacks),
        statChip('pen cards', st.penaltyCards),
        statChip('challenges', st.challenges),
        statChip('ch. wins', st.challengeWins),
        statChip('points', st.pointsScored),
        statChip('best round', st.bestRound),
        favHtml,
      ].filter(Boolean).join('');
    }

    const sessChips = sess ? statsFor(sess) : '';
    const aka = all && all.names && all.names.length > 1
      ? `<p class="sub">also known as: ${all.names.filter((n) => n !== name).map(esc).join(', ')}</p>`
      : '';
    const allHtml = allChips
      ? `<div class="stat-chips">${allChips}</div>`
      : '<p class="sub">No all-time record yet — finish a game on this server and it will appear here.</p>';
    const sessHtml = sessChips ? `<h3>This room</h3><div class="stat-chips">${sessChips}</div>` : '';

    openModal(`
      <h2>🃏 ${esc(name)}</h2>
      ${aka}
      ${sessHtml}
      <h3 style="margin-top:.75rem">All-time</h3>
      ${allHtml}
      <div class="actions"><button class="btn ghost" data-close>Close</button></div>
    `, (m) => {
      m.querySelectorAll('[data-close]').forEach((b) => { b.onclick = closeModal; });
    }, 'profile');
  }

  function openResultsModal(isRound) {
    const r = state.results;
    if (!r) return;

    const rows = r.scores.map((s) => {
      const win = (!isRound && state.gameWinner && (
        state.gameWinner.seat === s.seat ||
        (state.gameWinner.names && state.gameWinner.names.includes(s.name))
      )) || (isRound && s.seat === r.winner);
      return `<tr class="${win ? 'win' : ''}">
        <td class="res-name" data-name="${esc(s.name)}" title="${esc(s.name)} — tap for stats">${esc(s.name)}${state.settings.mode === 'teams' ? ` <span class="muted">(${s.team === 0 ? 'A' : 'B'})</span>` : ''}</td>
        <td class="pts">${s.score}</td>
      </tr>`;
    }).join('');

    const winnerLine = isRound
      ? `${esc(r.winnerName)} wins the round (+${r.gained})!`
      : state.gameWinner
        ? (state.gameWinner.names ? `Team wins: ${state.gameWinner.names.map(esc).join(', ')}!` : `${esc(state.gameWinner.name)} wins the game!`)
        : 'Game over';

    const breakdown = isRound && r.breakdown && r.breakdown.length
      ? `<p class="sub" style="margin-top:.6rem">Collected: ${r.breakdown.map((b) => `${esc(b.name)} ${b.points}pts (${b.cards} cards)`).join(' · ')}</p>`
      : '';

    const host = isHostInGame();
    const nextBtn = isRound && state.phase !== 'gameEnd'
      ? (host
        ? '<button class="btn primary" data-next>Next round →</button>'
        : '<button class="btn" disabled>Waiting for host…</button>')
      : '';

    openModal(`
      <div class="big-msg">
        <div class="emoji">${isRound ? '🎉' : '🏆'}</div>
        <h2>${winnerLine}</h2>
      </div>
      <table class="results-table">
        <thead><tr><th>Player</th><th class="pts">Score</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      ${breakdown}
      <p class="sub" style="margin-top:.75rem">First to ${r.target} wins.${isRound && !host ? ' Only the host advances.' : ''} Tap a player’s name for their stats.</p>
      <div class="actions">
        <button class="btn ghost" data-close>Close</button>
        ${nextBtn}
        ${!isRound ? '<button class="btn primary" data-close>Done</button>' : ''}
      </div>
    `, (m) => {
      m.querySelectorAll('[data-close]').forEach((b) => { b.onclick = closeModal; });
      m.querySelectorAll('.res-name').forEach((td) => {
        td.style.cursor = 'pointer';
        td.addEventListener('click', () => openProfileModal(td.dataset.name));
      });
      const next = m.querySelector('[data-next]');
      if (next) next.onclick = () => {
        closeModal();
        seenResultsKey = null;
        send({ t: 'action', action: 'nextRound' });
      };
    }, 'results');
  }

  /* ================= wire up ================= */
  async function loadMeta() {
    try {
      const res = await fetch('/api/meta');
      meta = await res.json();
    } catch (_) {
      meta = {
        houseRules: [],
        packs: {},
        deckPacks: ['classic'],
        additivePacks: [],
        cosmeticPacks: [],
        gods: {},
        version: '?',
      };
    }
  }

  async function boot() {
    await loadMeta();
    initHome();
    initLobby();
    initGame();
    connect();
    show('home');
  }

  boot();
})();
