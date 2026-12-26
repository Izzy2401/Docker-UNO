/* End-to-end smoke test: 2 WS clients create/join/start/play. */
'use strict';
const WebSocket = require('ws');
const { spawn } = require('child_process');
const http = require('http');

const PORT = 3999;
const URL = `ws://127.0.0.1:${PORT}`;

function httpGet(path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    }).on('error', reject);
  });
}

function client(name) {
  const c = { name, ws: null, msgs: [], waiters: [] };
  c.connect = () => new Promise((resolve, reject) => {
    c.ws = new WebSocket(URL);
    c.ws.on('open', resolve);
    c.ws.on('error', reject);
    c.ws.on('message', (data) => {
      let m;
      try { m = JSON.parse(data); } catch { return; }
      c.msgs.push(m);
      for (let i = c.waiters.length - 1; i >= 0; i--) {
        const w = c.waiters[i];
        if (w.pred(m)) {
          c.waiters.splice(i, 1);
          w.resolve(m);
        }
      }
    });
  });
  c.send = (o) => c.ws.send(JSON.stringify(o));
  c.expect = (pred, ms = 5000, label = 'msg') => new Promise((resolve, reject) => {
    const found = c.msgs.find(pred);
    if (found) return resolve(found);
    const timer = setTimeout(() => reject(new Error(`${name}: timeout waiting for ${label}`)), ms);
    c.waiters.push({
      pred,
      resolve: (m) => { clearTimeout(timer); resolve(m); },
    });
  });
  c.close = () => { try { c.ws.close(); } catch {} };
  return c;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const srv = spawn('node', ['server/index.js'], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  srv.stdout.on('data', (d) => (log += d));
  srv.stderr.on('data', (d) => (log += d));

  try {
    // wait for health
    for (let i = 0; i < 30; i++) {
      try {
        const h = await httpGet('/healthz');
        if (h.status === 200) break;
      } catch {}
      await sleep(200);
    }
    const h = await httpGet('/healthz');
    console.log('health:', h.status, h.body);
    const m = await httpGet('/api/meta');
    const meta = JSON.parse(m.body);
    console.log('meta: rules', meta.houseRules.length, 'packs', Object.keys(meta.packs).length, 'deckPacks', meta.deckPacks.length);

    const a = client('Alice');
    const b = client('Bob');
    await a.connect();
    await b.connect();

    a.send({ t: 'create', name: 'Alice', settings: {} });
    const lobbyA = await a.expect((m) => m.t === 'lobby', 5000, 'lobby');
    const code = lobbyA.code;
    console.log('room created:', code);

    b.send({ t: 'join', code, name: 'Bob' });
    await b.expect((m) => m.t === 'lobby', 5000, 'lobby bob');
    await a.expect((m) => m.t === 'lobby' && m.players.length === 2, 5000, 'lobby 2p');
    console.log('bob joined');

    // customize rules: stacking on, classic deck + all-wild? keep classic + stacking + 7-0
    a.send({ t: 'settings', settings: { rules: { stacking: true, sevenZero: true }, turnTimer: 30 } });
    const lobby2 = await a.expect((m) => m.t === 'lobby' && m.settings && m.settings.rules && m.settings.rules.stacking === true, 5000, 'settings');
    console.log('settings applied:', lobby2.settingsLabel);

    // public dashboard: listed by default; non-host cannot hide; host can toggle
    let dash = JSON.parse((await httpGet('/api/rooms')).body);
    const listed1 = dash.rooms.find((r) => r.code === code);
    console.log('dashboard lists room:', !!listed1, listed1 && `${listed1.players} players phase=${listed1.phase}`);
    b.send({ t: 'visibility', public: false });
    await b.expect((m) => m.t === 'error', 3000, 'non-host visibility rejected');
    console.log('non-host visibility rejected ok');
    a.send({ t: 'visibility', public: false });
    await a.expect((m) => m.t === 'lobby' && m.public === false, 3000, 'visibility off');
    dash = JSON.parse((await httpGet('/api/rooms')).body);
    console.log('dashboard hides private room:', !dash.rooms.some((r) => r.code === code));
    a.send({ t: 'visibility', public: true });
    await sleep(200);
    dash = JSON.parse((await httpGet('/api/rooms')).body);
    console.log('dashboard relists public room:', dash.rooms.some((r) => r.code === code));

    a.send({ t: 'start' });
    const stA = await a.expect((m) => m.t === 'state', 5000, 'state A');
    const stB = await b.expect((m) => m.t === 'state', 5000, 'state B');
    console.log('game started. players:', stA.state.players.length, 'hands:', stA.state.players.map((p) => p.handCount).join(','));

    // spectator: watch a public in-progress game without a seat
    const c = client('Carol');
    await c.connect();
    c.send({ t: 'join', code, name: 'Carol', spectate: true });
    const joinedC = await c.expect((m) => m.t === 'joined', 5000, 'spectator joined');
    const stC = await c.expect((m) => m.t === 'state', 5000, 'spectator state');
    console.log('spectator ok:', joinedC.spectating === true && stC.state.you === null && stC.state.players.length === 2);
    c.send({ t: 'action', action: 'draw' });
    await c.expect((m) => m.t === 'error', 3000, 'spectator action rejected');
    console.log('spectator action rejected ok');
    c.close();
    await sleep(150);

    // play a few rounds of actions driven by server state
    let actions = 0;
    for (let i = 0; i < 60 && actions < 25; i++) {
      const s = stA.state;
      if (s.phase !== 'playing') break;
      const me = s.you;
      if (!me) break;

      if (s.pending && s.pending.you) {
        const p = s.pending;
        if (p.type === 'draw') {
          a.send({ t: 'action', action: 'respond', kind: 'accept' });
          actions++;
        } else if (p.type === 'point' || p.type === 'swap7') {
          const other = s.players.find((pl) => pl.seat !== me.seat);
          a.send({ t: 'action', action: p.type === 'point' ? 'choose' : 'choose', kind: p.type, target: other.seat });
          actions++;
        } else if (p.type === 'curse') {
          const playable = me.hand[0];
          a.send({ t: 'action', action: 'choose', kind: 'curse', mode: 'discard', cardId: playable.rawId });
          actions++;
        } else if (p.type === 'catch') {
          a.send({ t: 'action', action: p.you ? 'uno' : 'catch' });
          actions++;
        }
      } else if (s.jump && s.jump.forYou) {
        const top = s.top;
        const match = me.hand.find((f) => f.color === top.color && f.value === top.value && f.kind === top.kind);
        if (match) { a.send({ t: 'action', action: 'play', cardId: match.rawId }); actions++; }
        else { a.send({ t: 'action', action: 'pass' }); actions++; }
      } else if (s.current === me.seat) {
        const ids = s.turnState && s.turnState.mayPlayIds ? s.turnState.mayPlayIds : null;
        const pool = ids ? me.hand.filter((f) => ids.includes(f.rawId)) : me.hand;
        // prefer non-wild
        const pick = pool.find((f) => f.kind !== 'wild') || pool[0];
        if (pick) {
          let color;
          if (pick.kind === 'wild') color = 'blue';
          a.send({ t: 'action', action: 'play', cardId: pick.rawId, color });
          actions++;
        } else if (s.turnState && s.turnState.mayDraw) {
          a.send({ t: 'action', action: 'draw' });
          actions++;
        } else if (s.turnState && s.turnState.mayPass) {
          a.send({ t: 'action', action: 'pass' });
          actions++;
        } else {
          break;
        }
      } else {
        // bob's turn
        const bS = stB.state;
        const meB = bS.you;
        if (bS.pending && bS.pending.you) {
          b.send({ t: 'action', action: 'respond', kind: 'accept' });
          actions++;
        } else if (bS.current === meB.seat) {
          const ids = bS.turnState && bS.turnState.mayPlayIds ? bS.turnState.mayPlayIds : null;
          const pool = ids ? meB.hand.filter((f) => ids.includes(f.rawId)) : meB.hand;
          const pick = pool.find((f) => f.kind !== 'wild') || pool[0];
          if (pick) {
            let color;
            if (pick.kind === 'wild') color = 'red';
            b.send({ t: 'action', action: 'play', cardId: pick.rawId, color });
            actions++;
          } else if (bS.turnState && bS.turnState.mayDraw) {
            b.send({ t: 'action', action: 'draw' });
            actions++;
          } else {
            b.send({ t: 'action', action: 'pass' });
            actions++;
          }
        }
      }

      // wait for a new state on A
      const before = a.msgs.length;
      try {
        const ns = await a.expect((m) => m.t === 'state' && a.msgs.indexOf(m) >= before, 4000, 'next state');
        stA.state = ns.state;
      } catch (e) {
        const bs = await b.expect((m) => m.t === 'state', 2000, 'state B next').catch(() => null);
        if (bs) { stA.state = bs.state; stB.state = bs.state; }
        else { console.log('no state update; log:', JSON.stringify(s.log && s.log.slice(-3))); break; }
      }
      // refresh B
      const lastB = b.msgs.filter((m) => m.t === 'state').pop();
      if (lastB) stB.state = lastB.state;
      await sleep(30);
    }
    console.log('actions executed:', actions, 'phase:', stA.state.phase);

    // chat
    a.send({ t: 'chat', text: 'hello!' });
    await b.expect((m) => m.t === 'chat' && m.line.text === 'hello!', 3000, 'chat');
    console.log('chat ok');

    // rejoin while still in room, then leave
    const token = a.msgs.find((m) => m.t === 'joined').token;
    a.send({ t: 'rejoin', code, token });
    const back = await a.expect((m) => m.t === 'joined', 4000, 'rejoin');
    console.log('rejoin ok:', back.t);
    a.send({ t: 'leave' });
    await a.expect((m) => m.t === 'left', 3000, 'left');
    console.log('leave ok');

    console.log('SMOKE TEST PASSED');
  } catch (e) {
    console.error('SMOKE TEST FAILED:', e.stack || e.message);
    console.error('server log tail:\n' + log.slice(-2000));
    process.exitCode = 1;
  } finally {
    srv.kill('SIGTERM');
    await sleep(300);
    try { srv.kill('SIGKILL'); } catch {}
  }
})();
