/* Docker-UNO client — WebSocket SPA */
'use strict';

(() => {
  /* ================= state ================= */
  let ws = null;
  let reconnectDelay = 500;
  let session = null;          // {code, token, playerId, name, hostId}
  let lobby = null;            // lobby payload
  let state = null;            // game snapshot
  let meta = null;             // /api/meta
  let selectedCard = null;     // cardId selected in hand
  let pendingColorFor = null;  // cardId awaiting colour
  let pendingTargetFor = null; // {cardId, kind:'target'|'targets2'|'coin'}
  let lastLogLen = 0;
  let toastId = 0;
  let seenResultsKey = null; // roundNo/gameWinner — survives snapshot replacement

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => [...document.querySelectorAll(sel)];

  function show(screen) {
    for (const id of ['home', 'lobby', 'game']) {
      $('#screen-' + id).hidden = id !== screen;
    }
  }

  function toast(msg, kind = '') {
    const stack = $('#toast-stack');
    if (!stack) return;
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.textContent = msg;
    const id = ++toastId;
    el.dataset.id = id;
    stack.appendChild(el);
    setTimeout(() => el.remove(), 3800);
    while (stack.children.length > 4) stack.firstChild.remove();
  }

  function err(msg) {
    toast(msg, 'err');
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
  function connect() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${location.host}`);

    ws.onopen = () => {
      reconnectDelay = 500;
      // restore session after (re)connect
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
      if (session && !$('#screen-home').hidden === false) {
        // silently reconnect
      }
      if (session && $('#screen-game').hidden === false) {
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
        };
        saveSession();
        $$('#lobby-code, #game-code').forEach((el) => { el.textContent = msg.code; });
        break;

      case 'lobby':
        lobby = msg;
        if (session) session.hostId = msg.hostId;
        if (state && msg.hasGame && msg.gamePhase && msg.gamePhase !== 'playing') {
          // stay on game screen for results
        } else if (!msg.hasGame) {
          state = null;
          show('lobby');
          renderLobby();
        } else if ($('#screen-game').hidden) {
          show('lobby');
          renderLobby();
        } else {
          renderLobby(); // keep in sync
        }
        break;

      case 'state':
        state = msg.state;
        if (state.phase === 'playing' || state.phase === 'roundEnd' || state.phase === 'gameEnd') {
          show('game');
          renderGame();
        }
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
      // default settings — host can edit in lobby
      send({ t: 'create', name, settings: {} });
      setTimeout(() => { $('#btn-create').disabled = false; }, 800);
      // lobby arrives via 'lobby' message after joined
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

    // auto-uppercase code box
    $('#code-input').addEventListener('input', (e) => {
      e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
    });

    // resume session if present — actual rejoin is sent once the socket opens
    const saved = sessionStorage.getItem('uno-session');
    if (saved) {
      try {
        session = JSON.parse(saved);
        // if socket already open, rejoin now; otherwise onopen handles it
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
      } else if (!session && $('#screen-home').hidden === false) {
        // join failed silently — stop after delay
      }
    }, 120);
    setTimeout(() => clearInterval(iv), 6000);
  }

  /* ================= LOBBY ================= */
  function isHost() {
    return !!(session && lobby && session.hostId === session.playerId);
  }

  function renderLobby() {
    if (!lobby) return;
    $$('#lobby-code, #game-code').forEach((el) => { el.textContent = lobby.code; });

    // players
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
      ul.appendChild(li);
    }

    renderChat();
    renderSettings();
    renderFooter();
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
    // disable inputs for non-host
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
    // collect settings from UI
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
    const s = currentDraft();
    send({ t: 'settings', settings: s });
  }

  function renderSettings() {
    const s = (lobby && lobby.settings) || {};
    // mode
    $$('#mode-seg .seg-btn').forEach((b) => {
      b.classList.toggle('on', b.dataset.val === (s.mode || 'standard'));
      b.disabled = !isHost();
    });
    if (s.targetScore) $('#target-score').value = String(s.targetScore);
    $('#turn-timer').value = String(s.turnTimer || 0);

    buildPackGrid('#deck-packs', meta.deckPacks, [s.deckPack || 'classic'], true);
    buildPackGrid('#additive-packs', meta.additivePacks, s.packs || [], false);
    buildPackGrid('#cosmetic-packs', meta.cosmeticPacks, s.packs || [], false);
    buildRules(s.rules || {});
  }

  function buildPackGrid(sel, ids, active, exclusive) {
    const root = $(sel);
    if (!root) return;
    root.innerHTML = '';
    const host = isHost();
    for (const id of ids) {
      const p = meta.packs[id];
      if (!p) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pack-card';
      btn.dataset.pack = id;
      const on = exclusive
        ? (active.includes(id))
        : active.includes(id);
      btn.classList.toggle('on', on);
      if (p.locked) btn.classList.add('locked');
      btn.innerHTML = `<span class="pn">${esc(p.name)}</span><span class="pt">${esc(p.tagline || '')}</span>`;
      btn.title = p.desc || '';
      btn.disabled = !host;
      btn.onclick = () => {
        if (!host) return;
        if (exclusive) {
          $$(sel + ' .pack-card').forEach((c) => c.classList.remove('on'));
          btn.classList.add('on');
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

    $('#draw-pile').onclick = () => {
      if (!state) return;
      if (state.pending && state.pending.you) return; // use response buttons
      if (state.turnState && state.turnState.mayDraw) {
        send({ t: 'action', action: 'draw' });
      } else if (state.canJump) {
        err('Jump-in ready — play an identical card from your hand!');
      } else {
        err('You can only draw on your turn.');
      }
    };
  }

  function mySeat() {
    return state && state.you ? state.you.seat : -1;
  }

  function isMyTurnNow() {
    return state && state.you && state.current === state.you.seat && state.phase === 'playing';
  }

  function renderGame() {
    if (!state) return;
    applyTheme();
    renderTop();
    renderOpponents();
    renderCenter();
    renderLogTicker();
    renderHand();
    renderActionBar();
    renderAutoModals();
  }

  function applyTheme() {
    const table = $('#game-table');
    table.className = 'game-table';
    const packs = (state.settings && state.settings.packs) || [];
    for (const t of ['winter', 'brawlhalla', 'shovelknight', 'entity']) {
      if (packs.includes(t)) table.classList.add('theme-' + t);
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

  function renderOpponents() {
    const root = $('#opponents');
    root.innerHTML = '';
    const me = mySeat();
    for (const p of state.players) {
      if (p.seat === me) continue;
      const div = document.createElement('div');
      div.className = 'opp' + (p.isCurrent ? ' current' : '') + (p.mercyOut ? ' eliminated' : '');
      const av = document.createElement('div');
      av.className = 'avatar';
      av.style.background = p.seatColor;
      av.textContent = p.name.charAt(0).toUpperCase();
      div.appendChild(av);

      const col = document.createElement('div');
      col.style.minWidth = '0';
      const nm = document.createElement('div');
      nm.className = 'oname';
      nm.textContent = p.name;
      col.appendChild(nm);

      const sub = document.createElement('div');
      sub.className = 'osub';
      const handInfo = document.createElement('span');
      handInfo.textContent = p.mercyOut ? 'out' : `${p.handCount}🃏`;
      sub.appendChild(handInfo);
      const sc = document.createElement('span');
      sc.textContent = `${p.score}pts`;
      sub.appendChild(sc);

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

      // mini hand fan
      const fan = document.createElement('div');
      fan.className = 'mini-hand';
      const n = Math.min(p.handCount, 7);
      for (let i = 0; i < n; i++) {
        const mc = document.createElement('div');
        mc.className = 'mini-card';
        fan.appendChild(mc);
      }
      div.appendChild(fan);

      if (state.link && (state.link[0] === p.seat || state.link[1] === p.seat)) {
        const lk = document.createElement('span');
        lk.className = 'link-chip';
        lk.textContent = '🔗 link';
        lk.title = 'Drawn Together link';
        div.appendChild(lk);
      }

      root.appendChild(div);
    }
  }

  function renderCenter() {
    // turn banner
    const banner = $('#turn-banner');
    const mine = isMyTurnNow() && !state.pending;
    if (state.phase !== 'playing') {
      banner.textContent = state.phase === 'gameEnd' ? 'Game over' : 'Round over';
      banner.className = 'turn-banner';
    } else if (state.pending && state.pending.you) {
      banner.textContent = pendingTitle(state.pending);
      banner.className = 'turn-banner mine';
    } else if (state.jump && state.jump.forYou) {
      banner.textContent = 'JUMP-IN! Play your identical card now!';
      banner.className = 'turn-banner mine';
    } else if (mine) {
      banner.textContent = 'Your turn' + (state.turnState && state.turnState.hasDrawn ? ' — play or pass' : '');
      banner.className = 'turn-banner mine';
    } else if (state.pending) {
      banner.textContent = `Waiting for ${state.players[state.pending.seat] ? state.players[state.pending.seat].name : 'player'}…`;
      banner.className = 'turn-banner';
    } else {
      banner.textContent = `${state.currentName}'s turn`;
      banner.className = 'turn-banner';
    }

    // deck count
    $('#deck-count').textContent = state.deckCount;

    // top card
    const slot = $('#top-card');
    slot.innerHTML = '';
    if (state.top) {
      slot.appendChild(CardArt.el(state.top));
      slot.title = CardArt.label(state.top);
    }

    // active colour orb
    const orb = $('#active-color');
    orb.style.background = CardArt.COLORS[state.color] || '#888';

    // status line
    const bits = [];
    if (state.side === 'dark') bits.push('🌙 DARK SIDE');
    if (state.hotNumber) bits.push('🔥 Hot Number');
    if (state.hurryTurns > 0) bits.push(`⏰ Hurry Up! ×${state.hurryTurns}`);
    if (state.nextDrawBoost) bits.push(`💥 next draw ≥${state.nextDrawBoost}`);
    if (state.miniPile) bits.push(`🃏 mini-pile: ${state.miniPile.count} cards (${state.miniPile.color})`);
    if (state.dir === -1) bits.push('↺ reverse');
    $('#table-status').textContent = bits.join('  ·  ');
  }

  function pendingTitle(p) {
    switch (p.type) {
      case 'draw':
        return p.untilColor
          ? `Draw until ${p.untilColor}!`
          : `Face +${p.amount} — respond!`;
      case 'point': return 'POINT TAKEN — pick someone!';
      case 'curse': return "Typhon's Curse — discard or draw!";
      case 'roulette': return 'Color Roulette — pick your colour!';
      case 'swap7': return '7-0 — swap hands with someone!';
      case 'catch': return p.you ? 'Call UNO!' : 'Catch them!';
      default: return '…';
    }
  }

  function renderLogTicker() {
    const box = $('#game-log');
    if (!state.log) return;
    if (state.log.length === lastLogLen) return;
    lastLogLen = state.log.length;
    box.innerHTML = '';
    for (const line of state.log.slice(-20)) {
      const div = document.createElement('div');
      div.textContent = line.text;
      box.appendChild(div);
    }
    box.scrollTop = box.scrollHeight;
  }

  function canPlayCard(face, cardId) {
    if (!state || !state.you) return false;
    if (state.phase !== 'playing') return false;

    // response windows use exact server ID lists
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
      return false; // point/roulette/swap7 use buttons/modals
    }
    if (state.pending) return false;

    if (state.jump && state.jump.forYou) {
      return isIdentical(face);
    }
    if (state.miniPile) {
      return !!(state.miniPileMust && state.miniPileMust.includes(cardId));
    }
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
    if (face.kind === 'wild') {
      // restricted wilds: server rejects if colour match exists — dim slightly but allow tap
      return true;
    }
    if (face.color === state.color) return true;
    if (face.kind === 'number' && top.kind === 'number' && face.value === top.value) return true;
    if (face.value === top.value && face.kind !== 'number') return true;
    return false;
  }

  function renderHand() {
    const root = $('#my-hand');
    root.innerHTML = '';
    if (!state.you) return;
    const hand = state.you.hand;
    const st = state.turnState;
    const canAct = isMyTurnNow() && !state.pending && !state.jump;

    // info chips
    const info = $('#my-info');
    info.innerHTML = '';
    const chips = [];
    chips.push(`<span class="chip">${esc(state.you.name)}</span>`);
    chips.push(`<span class="chip">${state.you.score} pts</span>`);
    chips.push(`<span class="chip">${hand.length} cards</span>`);
    if (state.settings.mode === 'teams') chips.push(`<span class="chip">Team ${state.you.team === 0 ? 'A' : 'B'}</span>`);
    if (state.you.god) chips.push(`<span class="chip hi">⚜ ${esc(meta.gods[state.you.god] || state.you.god)}</span>`);
    if (state.you.cargo) chips.push(`<span class="chip">📦 ${state.you.cargo}</span>`);
    if (state.settings.packs.includes('yara')) chips.push(`<span class="chip hi">💰 ${state.you.pesos}</span>`);
    if (state.settings.deckPack === 'flex') chips.push(`<span class="chip ${state.you.flexPower === 'green' ? 'hi' : ''}">${state.you.flexPower === 'green' ? 'FLEX ready ✓' : 'FLEX spent'}</span>`);
    if (state.you.unoCalled) chips.push(`<span class="chip hi">UNO!</span>`);
    if (state.you.curse) chips.push(`<span class="chip" style="border-color:#e74c3c">CURSED</span>`);
    if (state.you.peeking) chips.push(`<span class="chip hi">👁 peeking…</span>`);
    info.innerHTML = chips.join('');

    hand.forEach((face, idx) => {
      const cardId = face.rawId;
      const el = CardArt.el(face);
      el.dataset.id = cardId;
      el.style.zIndex = idx;
      const playable = canPlayCard(face, cardId);
      if (playable) el.classList.add('playable');
      else el.classList.add('dim');
      if (st && st.mustPlay === cardId) el.classList.add('must');
      if (selectedCard === cardId) el.classList.add('selected');
      if (state.miniPileMust && state.miniPileMust.includes(cardId)) el.classList.add('playable');

      el.onclick = () => onCardClick(face, cardId, playable);
      root.appendChild(el);
    });
  }

  function onCardClick(face, cardId, playable) {
    if (state.phase !== 'playing') return;

    // responding to curse: any listed card = discard to break curse
    if (state.pending && state.pending.type === 'curse' && state.pending.you) {
      send({ t: 'action', action: 'choose', kind: 'curse', mode: 'discard', cardId });
      return;
    }

    // stacking / skipflip / deflect — use server-provided ID lists
    if (state.pending && state.pending.you && state.pending.type === 'draw') {
      if (state.stackableIds && state.stackableIds.includes(cardId)) {
        if (face.kind === 'wild' && needsColorFor(face)) {
          pendingColorFor = cardId;
          openColorModal('Choose colour for your stack', (color) => {
            send({ t: 'action', action: 'respond', kind: 'stack', cardId, color });
          });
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
      err('That card cannot respond to this penalty — use the buttons below.');
      return;
    }

    if (state.jump && state.jump.forYou) {
      if (isIdentical(face)) {
        send({ t: 'action', action: 'play', cardId });
      } else {
        err('Jump-in needs a card identical to the top discard.');
      }
      return;
    }

    if (!playable && !(state.miniPileMust && state.miniPileMust.includes(cardId))) {
      err('That card does not match.');
      return;
    }

    // mini-pile play
    if (state.miniPile) {
      send({ t: 'action', action: 'play', cardId });
      return;
    }

    if (!isMyTurnNow() || state.pending) return;

    // FLEX toggle: if card has flex and power green, ask
    const wantsFlex = !!face.flex && state.settings.deckPack === 'flex';

    const doPlay = (flex) => {
      const colorNeeded = flex ? flexColorNeeded(face) : needsColorFor(face);
      if (colorNeeded) {
        pendingColorFor = cardId;
        openColorModal(flex ? 'FLEX! Choose colour' : 'Choose colour to continue', (color) => {
          askTargetIfNeeded(face, cardId, color, flex);
        }, flex);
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
    // mirrors engine.needsColorFlex(card.flex.value)
    const noColor = ['allDrawOne', 'reverseSkip', 'skipEveryone', 'flexNumber'];
    const fv = face.flex && face.flex.value;
    return !noColor.includes(fv);
  }

  function needsColorFor(face) {
    if (!state) return false;
    if (face.kind !== 'wild') return false;
    if (state.settings.deckPack === 'allWild') return false;
    const keepColor = ['cominThrough', 'explosiveResults', 'hurryUp', 'crossFade', 'getDown',
      'hotNumber', 'danceMachine', 'dragon', 'escape', 'pointTaken', 'flip'];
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

  function isDrawCard(face) {
    const vals = ['draw1', 'draw2', 'draw4', 'draw5', 'wildDraw2', 'wildDraw4', 'wildDraw6', 'wildDraw10', 'experiment', 'targetedDraw2', 'targetedDraw4'];
    return vals.includes(face.value);
  }

  function askTargetIfNeeded(face, cardId, color, flex) {
    const v = flex && face.flex ? face.flex.value : face.value;
    const needTarget = ['wildForcedSwap', 'typhonsTrick', 'targetedDraw2', 'targetedDraw4', 'wildRaid'].includes(v);
    const needTargets2 = v === 'wildDrawnTogether';
    const needCoin = v === 'wild5050';

    if (needTarget) {
      openTargetModal('Choose a target', false, (target) => {
        send({ t: 'action', action: 'play', cardId, color, target, flex });
      });
      return;
    }
    if (needTargets2) {
      openTargetModal('Link two players', true, (targets) => {
        send({ t: 'action', action: 'play', cardId, color, targets, flex });
      });
      return;
    }
    if (needCoin) {
      openCoinModal(cardId, color, flex);
      return;
    }
    send({ t: 'action', action: 'play', cardId, color, flex });
  }

  function renderActionBar() {
    const bar = $('#action-bar');
    bar.innerHTML = '';
    if (!state || state.phase !== 'playing') {
      if (state && state.phase === 'roundEnd') {
        bar.appendChild(mkBtn('Next round', 'primary', () => openResultsModal(true)));
        if (isHostInGame()) bar.appendChild(mkBtn('Rematch (reset scores)', '', () => send({ t: 'rematch' })));
      }
      if (state && state.phase === 'gameEnd') {
        bar.appendChild(mkBtn('Final standings', 'primary', () => openResultsModal(false)));
        if (isHostInGame()) bar.appendChild(mkBtn('New game', '', () => send({ t: 'rematch' })));
      }
      return;
    }

    // response pending
    if (state.pending) {
      const p = state.pending;
      if (p.you && p.type === 'draw') {
        if (p.canStack) bar.appendChild(mkBtn(`Stack${p.stackTop != null ? ` (≥${p.stackTop})` : ''}`, 'success', () => toast('Tap a draw card in your hand to stack.')));
        if (p.canChallenge) bar.appendChild(mkBtn('Challenge!', 'danger', () => send({ t: 'action', action: 'respond', kind: 'challenge' })));
        if (p.canSkipFlip) bar.appendChild(mkBtn("Skip n' Flip", '', () => toast('Tap a matching Skip or Reverse in your hand.')));
        if (p.canDeflect) bar.appendChild(mkBtn('Deflect!', 'success', () => toast('Tap Punching Things or Wild Blue Yonder.')));
        if (p.canPay) bar.appendChild(mkBtn(`Pay ${p.amount * 3} 💰`, '', () => send({ t: 'action', action: 'respond', kind: 'pay' })));
        bar.appendChild(mkBtn(`Take +${p.amount != null ? p.amount : '?'}`, 'primary', () => send({ t: 'action', action: 'respond', kind: 'accept' })));
      } else if (p.you && p.type === 'catch') {
        bar.appendChild(mkBtn('UNO!', 'uno', () => send({ t: 'action', action: 'uno' })));
      } else if (!p.you && p.type === 'catch' && p.canCatch) {
        bar.appendChild(mkBtn('CATCH!', 'catch', () => send({ t: 'action', action: 'catch' })));
      } else if (p.type === 'point') {
        bar.appendChild(mkBtn('Point at someone →', 'primary', () => openPointModal()));
      } else if (p.you && p.type === 'curse') {
        bar.appendChild(mkBtn('Draw 1 (curse)', '', () => send({ t: 'action', action: 'choose', kind: 'curse', mode: 'draw' })));
        bar.appendChild(mkBtn('Discard a card ↗', 'success', () => toast('Tap a card in your hand to discard it.')));
      } else if (p.you && p.type === 'roulette') {
        bar.appendChild(mkBtn('Pick colour…', 'primary', () => openColorModal('Color Roulette — which colour?', (color) => send({ t: 'action', action: 'choose', kind: 'roulette', color }))));
      } else if (p.you && p.type === 'swap7') {
        bar.appendChild(mkBtn('Swap hands with…', 'primary', () => openTargetModal('Choose a player to swap hands with', false, (target) => send({ t: 'action', action: 'choose', kind: 'swap7', target }))));
      }
      // countdown handled in renderAutoModals tick
      return;
    }

    // jump window
    if (state.jump) {
      if (state.jump.forYou) {
        bar.appendChild(mkBtn('⚡ JUMP-IN — tap identical card', 'primary', () => toast('Tap the highlighted card in your hand!')));
      } else {
        bar.appendChild(mkBtn('Waiting for jump-in…', '', () => {}));
        bar.lastChild.disabled = true;
      }
      return;
    }

    if (!isMyTurnNow()) {
      const waiting = mkBtn(state.currentName ? `Waiting for ${state.currentName}…` : 'Waiting…', '', () => {});
      waiting.disabled = true;
      bar.appendChild(waiting);
      return;
    }

    // UNO button
    if (state.you.hand.length <= 2 && !state.you.unoCalled) {
      bar.appendChild(mkBtn('UNO!', 'uno', () => send({ t: 'action', action: 'uno' })));
    }

    const st = state.turnState;
    if (st && st.hasDrawn) {
      if (st.mayPass) bar.appendChild(mkBtn('Pass', '', () => send({ t: 'action', action: 'pass' })));
      if (st.mustPlay) {
        const b = mkBtn('Play drawn card', 'primary', () => toast('Tap the pulsing card.'));
        b.disabled = true;
        bar.insertBefore(b, bar.firstChild);
      }
    } else {
      bar.appendChild(mkBtn('Draw', 'primary', () => send({ t: 'action', action: 'draw' })));
    }

    // catch window for others
    if (state.catchWin && state.catchWin.canCatch) {
      bar.appendChild(mkBtn('CATCH!', 'catch', () => send({ t: 'action', action: 'catch' })));
    }
    if (state.catchWin && state.catchWin.you) {
      bar.appendChild(mkBtn('UNO!', 'uno', () => send({ t: 'action', action: 'uno' })));
    }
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

  /* ---- auto modals: results & round transitions ---- */
  function renderAutoModals() {
    if (!state) return;
    const root = $('#modal-root');
    if (!root.hidden) {
      updateModalCountdown();
      return;
    }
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
  function openModal(html, setup) {
    const root = $('#modal-root');
    const modal = $('#modal');
    modal.innerHTML = html;
    root.hidden = false;
    if (setup) setup(modal);
    return modal;
  }

  function closeModal() {
    $('#modal-root').hidden = true;
    $('#modal').innerHTML = '';
    modalTimer = null;
  }

  let modalTimer = null;
  function updateModalCountdown() {
    if (!modalTimer) return;
    const { deadline, el } = modalTimer;
    const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    const target = document.querySelector('[data-countdown]');
    if (target) target.textContent = left + 's';
    if (left <= 0 && el && el.autoClose) {
      // let server timeout handle it
    }
  }

  function openColorModal(title, onPick, flex) {
    openModal(`
      <h2>${esc(title)}</h2>
      <p class="sub">The colour that continues play.</p>
      <div class="color-picks">
        <button class="color-pick red" data-c="red">Red</button>
        <button class="color-pick yellow" data-c="yellow">Yellow</button>
        <button class="color-pick green" data-c="green">Green</button>
        <button class="color-pick blue" data-c="blue">Blue</button>
      </div>
    `, (m) => {
      m.querySelectorAll('.color-pick').forEach((b) => {
        b.onclick = () => {
          closeModal();
          onPick(b.dataset.c);
        };
      });
    });
  }

  function openTargetModal(title, multi2, onPick) {
    const others = state.players.filter((p) => p.seat !== mySeat() && !p.mercyOut);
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
    });
  }

  function openCoinModal(cardId, color, flex) {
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
    });
  }

  function openPointModal() {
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
      m.querySelectorAll('.target-btn').forEach((b) => {
        b.onclick = () => {
          closeModal();
          send({ t: 'action', action: 'choose', kind: 'point', target: parseInt(b.dataset.seat, 10) });
        };
      });
    });
  }

  function openFlexModal(face, onFlex, onNormal) {
    const flexDesc = flexDescription(face);
    openModal(`
      <h2>FLEX this card?</h2>
      <p class="sub">Your Power Card is green. ${esc(flexDesc)}</p>
      <div class="actions">
        <button class="btn" data-normal>Play normally</button>
        <button class="btn success" data-flex>⚡ FLEX!</button>
      </div>
    `, (m) => {
      m.querySelector('[data-normal]').onclick = () => { closeModal(); onNormal(); };
      m.querySelector('[data-flex]').onclick = () => { closeModal(); onFlex(); };
    });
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

  function openResultsModal(isRound) {
    const r = state.results;
    if (!r) return;
    // seenResultsKey already set by renderAutoModals before open

    const rows = r.scores.map((s) => {
      const win = !isRound && state.gameWinner && (
        state.gameWinner.seat === s.seat ||
        (state.gameWinner.names && state.gameWinner.names.includes(s.name))
      ) || (isRound && s.seat === r.winner);
      return `<tr class="${win ? 'win' : ''}">
        <td>${esc(s.name)}${state.settings.mode === 'teams' ? ` <span class="muted">(${s.team === 0 ? 'A' : 'B'})</span>` : ''}</td>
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
      <p class="sub" style="margin-top:.75rem">First to ${r.target} wins.</p>
      <div class="actions">
        <button class="btn ghost" data-close>Close</button>
        ${isRound && state.phase !== 'gameEnd' ? '<button class="btn primary" data-next>Next round →</button>' : ''}
        ${!isRound ? '<button class="btn primary" data-close>Done</button>' : ''}
      </div>
    `, (m) => {
      m.querySelectorAll('[data-close]').forEach((b) => { b.onclick = closeModal; });
      const next = m.querySelector('[data-next]');
      if (next) next.onclick = () => {
        closeModal();
        seenResultsKey = null; // allow next round's auto-show
        send({ t: 'action', action: 'nextRound' });
      };
    });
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
