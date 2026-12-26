'use strict';
/*
 * HTTP + WebSocket server — serves the web client and routes room actions.
 */

const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');
const { RoomManager } = require('./rooms');
const store = require('./store');
const { validateSettings, HOUSE_RULES, PACKS, DECK_PACKS, ADDITIVE_PACKS, COSMETIC_PACKS } = require('./game/packs');
const { GOD_NAMES } = require('./game/engine');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '16kb' }));
app.use(express.static(path.join(__dirname, '..', 'public'), { maxAge: 0, index: 'index.html' })); // revalidate every load so deploys appear instantly (ETag keeps it cheap)

// metadata endpoint for the client (packs & rules catalogue)
app.get('/api/meta', (_req, res) => {
  res.json({
    houseRules: HOUSE_RULES,
    packs: PACKS,
    deckPacks: DECK_PACKS,
    additivePacks: ADDITIVE_PACKS,
    cosmeticPacks: COSMETIC_PACKS,
    gods: GOD_NAMES,
    version: require('../package.json').version,
  });
});

app.get('/api/rooms', (_req, res) => { res.json(manager.dashboard()); });

app.get('/healthz', (_req, res) => res.json({ ok: true }));

// public all-time stats for one player (no IPs / UAs ever leave the server)
app.get('/api/stats', (req, res) => {
  const name = String(req.query.name || '');
  const rec = store.getPlayer(name);
  if (!rec) return res.status(404).json({ error: 'No record for that name yet.' });
  const { ips, uas, ...pub } = rec;
  res.json(pub);
});

// ---- admin (token via x-admin-token header; env ADMIN_TOKEN or data/admin-token.txt) ----
function requireAdmin(req, res, next) {
  if (store.checkAdminToken(req.get('x-admin-token'))) return next();
  res.status(401).json({ error: 'Admin token required.' });
}

app.get('/admin', requireAdmin, (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'admin.html'));
});

app.get('/api/admin/players', requireAdmin, (_req, res) => {
  res.json(store.listPlayers());
});

app.get('/api/admin/sessions', requireAdmin, (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 5000);
  res.json(store.readSessions(limit));
});

app.post('/api/admin/merge', requireAdmin, (req, res) => {
  const { from, to } = req.body || {};
  const merged = store.mergePlayers(from, to);
  if (!merged) return res.status(400).json({ error: 'Could not merge — both players must exist and differ.' });
  res.json(merged);
});

/** Client IP/UA from the upgrade request (proxy header only if TRUST_PROXY=1). */
function clientInfo(req) {
  let ip = (req.socket && req.socket.remoteAddress) || '';
  if (process.env.TRUST_PROXY === '1') {
    const xff = req.headers['x-forwarded-for'];
    if (xff) ip = String(xff).split(',')[0].trim();
  }
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return { ip, ua: String(req.headers['user-agent'] || '').slice(0, 200) };
}

const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
const manager = new RoomManager();

function send(ws, obj) {
  if (!ws) return; // socket already gone (e.g. lobby broadcast after a hard disconnect)
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function sendErr(ws, message) {
  send(ws, { t: 'error', message });
}

/** Resolve {code, token} → {room, player} */
function joinContext(msg) {
  const room = manager.get(msg.code);
  if (!room) return { error: 'Room not found. Check the code.' };
  const player = msg.token ? room.findByToken(msg.token) : null;
  if (!player) return { error: 'Session expired for this room — join again.' };
  return { room, player };
}

function broadcastLobby(room) {
  const state = room.lobbyState();
  for (const p of room.players) send(p.ws, state);
  for (const s of room.spectators) send(s.ws, state);
}

function broadcastGameState(room) {
  room.broadcastState();
}

function handleGameAction(room, player, msg) {
  const game = room.game;
  if (!game) throw new errG('No game running in this room.');
  const seat = game.players.findIndex((p) => p.id === player.id);
  if (seat < 0) throw new errG('You are not in this game.');
  room.touch();

  switch (msg.action) {
    case 'play':
      game.play(seat, msg.cardId, {
        color: msg.color,
        target: msg.target,
        targets: msg.targets,
        flex: !!msg.flex,
      });
      break;
    case 'draw':
      game.drawAction(seat);
      break;
    case 'pass':
      game.passAction(seat);
      break;
    case 'uno':
      game.unoAction(seat);
      break;
    case 'catch':
      game.respond(seat, 'catch');
      break;
    case 'respond':
      game.respond(seat, msg.kind, { cardId: msg.cardId, color: msg.color, target: msg.target });
      break;
    case 'choose': // generic target chooser (7-swap / point / curse / roulette)
      if (msg.kind === 'point') game.respond(seat, 'point', { target: msg.target });
      else if (msg.kind === 'curse') game.respond(seat, msg.mode === 'discard' ? 'discard' : 'draw', { cardId: msg.cardId });
      else if (msg.kind === 'roulette') game.respond(seat, 'roulette', { color: msg.color });
      else if (msg.kind === 'swap7') game.respond(seat, 'swap7', { target: msg.target });
      else throw new errG('Unknown chooser.');
      break;
    case 'nextRound':
      if (player.id !== room.hostId) throw new errG('Only the host can start the next round.');
      game.nextRound();
      break;
    default:
      throw new errG('Unknown action.');
  }
}

function errG(msg) {
  const e = new Error(msg);
  e.game = true;
  return e;
}

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.ctx = null; // {code, playerId, token}
  ws.clientInfo = clientInfo(req);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (_) {
      return sendErr(ws, 'Bad message.');
    }
    try {
      switch (msg.t) {
        case 'create': {
          const settings = validateSettings(msg.settings);
          const room = manager.create(settings);
          room.public = msg.public !== false; // dashboard-listed by default
          const player = room.addPlayer(msg.name, ws, ws.clientInfo);
          store.logSession({ ev: 'create', name: player.name, room: room.code, pid: player.id, ip: ws.clientInfo.ip, ua: ws.clientInfo.ua });
          ws.ctx = { code: room.code, playerId: player.id, token: player.token };
          send(ws, {
            t: 'joined',
            code: room.code,
            token: player.token,
            playerId: player.id,
            name: player.name,
            hostId: room.hostId,
          });
          broadcastLobby(room);
          break;
        }

        case 'join': {
          const room = manager.get(msg.code);
          if (!room) return sendErr(ws, 'Room not found. Check the code.');
          if (msg.spectate) {
            // watch-only join: no seat, receives lobby + game state
            let spec = msg.token ? room.findSpectatorByToken(msg.token) : null;
            if (!spec) {
              if (room.spectators.length >= 20) return sendErr(ws, 'Too many spectators (20 max).');
              spec = room.addSpectator(msg.name, ws, ws.clientInfo);
              store.logSession({ ev: 'spectate', name: spec.name, room: room.code, pid: spec.id, ip: ws.clientInfo.ip, ua: ws.clientInfo.ua });
            } else {
              spec.ws = ws;
              spec.connected = true;
            }
            ws.ctx = { code: room.code, playerId: spec.id, token: spec.token, spectating: true };
            room.touch();
            send(ws, {
              t: 'joined',
              code: room.code,
              token: spec.token,
              playerId: spec.id,
              name: spec.name,
              hostId: room.hostId,
              spectating: true,
            });
            send(ws, room.lobbyState());
            if (room.game) send(ws, { t: 'state', state: room.game.snapshotFor(spec.id) });
            broadcastLobby(room);
            break;
          }
          if (room.game && room.game.phase === 'playing') {
            // allow rejoin with token only
            const existing = msg.token ? room.findByToken(msg.token) : null;
            if (!existing) return sendErr(ws, 'That game has already started.');
          }
          let player = msg.token ? room.findByToken(msg.token) : null;
          if (!player) {
            if (room.players.length >= 10) return sendErr(ws, 'Room is full (10 players max).');
            player = room.addPlayer(msg.name, ws, ws.clientInfo);
            store.logSession({ ev: 'join', name: player.name, room: room.code, pid: player.id, ip: ws.clientInfo.ip, ua: ws.clientInfo.ua });
          } else {
            player.ws = ws;
            player.connected = true;
            player.ip = ws.clientInfo.ip;
            player.ua = ws.clientInfo.ua;
            store.flushStats(player.name, null, { ip: player.ip, ua: player.ua });
            store.logSession({ ev: 'rejoin', name: player.name, room: room.code, pid: player.id, ip: ws.clientInfo.ip, ua: ws.clientInfo.ua });
            if (room.game) {
              const gp = room.game.players.find((g) => g.id === player.id);
              if (gp) gp.connected = true;
            }
          }
          ws.ctx = { code: room.code, playerId: player.id, token: player.token };
          room.touch();
          send(ws, {
            t: 'joined',
            code: room.code,
            token: player.token,
            playerId: player.id,
            name: player.name,
            hostId: room.hostId,
          });
          broadcastLobby(room);
          if (room.game) broadcastGameState(room);
          break;
        }

        case 'rejoin': {
          const { room, player, error } = joinContext(msg);
          if (error) {
            // spectator reconnect (token belongs to a watcher, not a seat)
            const sroom = manager.get(msg.code);
            const spec = sroom && msg.token ? sroom.findSpectatorByToken(msg.token) : null;
            if (!spec) return sendErr(ws, error);
            spec.ws = ws;
            spec.connected = true;
            ws.ctx = { code: sroom.code, playerId: spec.id, token: spec.token, spectating: true };
            sroom.touch();
            send(ws, { t: 'joined', code: sroom.code, token: spec.token, playerId: spec.id, name: spec.name, hostId: sroom.hostId, spectating: true });
            send(ws, sroom.lobbyState());
            if (sroom.game) send(ws, { t: 'state', state: sroom.game.snapshotFor(spec.id) });
            broadcastLobby(sroom);
            break;
          }
          player.ws = ws;
          player.connected = true;
          player.ip = ws.clientInfo.ip;
          player.ua = ws.clientInfo.ua;
          store.flushStats(player.name, null, { ip: player.ip, ua: player.ua });
          store.logSession({ ev: 'rejoin', name: player.name, room: room.code, pid: player.id, ip: ws.clientInfo.ip, ua: ws.clientInfo.ua });
          if (room.game) {
            const gp = room.game.players.find((g) => g.id === player.id);
            if (gp) gp.connected = true;
          }
          ws.ctx = { code: room.code, playerId: player.id, token: player.token };
          room.touch();
          send(ws, {
            t: 'joined',
            code: room.code,
            token: player.token,
            playerId: player.id,
            name: player.name,
            hostId: room.hostId,
          });
          // always refresh lobby (settings/host) then game state if running
          broadcastLobby(room);
          if (room.game) send(ws, { t: 'state', state: room.game.snapshotFor(player.id) });
          break;
        }

        case 'settings': {
          const { room, player, error } = joinContext(ws.ctx || msg);
          if (error) return sendErr(ws, error);
          if (player.id !== room.hostId) return sendErr(ws, 'Only the host can change settings.');
          if (room.game) return sendErr(ws, 'Finish or reset the game first.');
          room.updateSettings(msg.settings);
          broadcastLobby(room);
          break;
        }

        case 'visibility': {
          const { room, player, error } = joinContext(ws.ctx || msg);
          if (error) return sendErr(ws, error);
          if (player.id !== room.hostId) return sendErr(ws, 'Only the host can change room visibility.');
          room.setVisibility(msg.public !== false);
          broadcastLobby(room);
          break;
        }

        case 'start': {
          const { room, player, error } = joinContext(ws.ctx || msg);
          if (error) return sendErr(ws, error);
          if (player.id !== room.hostId) return sendErr(ws, 'Only the host can start the game.');
          if (room.game) return sendErr(ws, 'A game is already running.');
          if (room.players.length < 2) return sendErr(ws, 'Need at least 2 players.');
          if (room.settings.mode === 'teams' && room.players.length % 2 !== 0) {
            return sendErr(ws, 'Teams mode needs an even number of players (2v2, 3v3…).');
          }
          if (!room.startGame()) return sendErr(ws, 'Could not start the game.');
          broadcastLobby(room);
          broadcastGameState(room);
          break;
        }

        case 'action': {
          const { room, player, error } = joinContext(ws.ctx || msg);
          if (error) return sendErr(ws, error);
          handleGameAction(room, player, msg);
          broadcastGameState(room);
          // lobby may have changed (nextRound from roundEnd stays in game)
          if (!room.game || room.game.phase === 'roundEnd' || room.game.phase === 'gameEnd') {
            // game still exists; state carries results
          }
          break;
        }

        case 'rematch': {
          const { room, player, error } = joinContext(ws.ctx || msg);
          if (error) return sendErr(ws, error);
          if (player.id !== room.hostId) return sendErr(ws, 'Only the host can start a rematch.');
          if (!room.game) return sendErr(ws, 'No game to rematch.');
          room.flushStats();
          room.saveStats();
          room.game = null;
          room.stopTick();
          broadcastLobby(room);
          break;
        }

        case 'chat': {
          const { room, player, error } = joinContext(ws.ctx || msg);
          if (!room) return sendErr(ws, error);
          // spectators may chat too (watching with friends)
          const spec = player ? null : room.findSpectatorByToken((ws.ctx || msg).token);
          const from = player ? player.name : spec && spec.name;
          if (!from) return sendErr(ws, error || 'Session expired.');
          const text = String(msg.text || '').slice(0, 200).trim();
          if (!text) return;
          room.pushChat(from, text);
          const line = { t: 'chat', room: room.code, line: room.chat[room.chat.length - 1] };
          for (const p of room.players) send(p.ws, line);
          for (const sp of room.spectators) send(sp.ws, line);
          break;
        }

        case 'leave': {
          const { room, player } = joinContext(ws.ctx || msg);
          if (room && player) {
            room.removePlayer(player.id);
            ws.ctx = null;
            send(ws, { t: 'left' });
            if (room.players.length === 0 && room.spectators.length === 0) manager.delete(room.code);
            else broadcastLobby(room);
            break;
          }
          const sroom = manager.get((ws.ctx || msg).code);
          const spec = sroom && ws.ctx ? sroom.findSpectatorById(ws.ctx.playerId) : null;
          if (spec) {
            sroom.removeSpectator(spec.id);
            ws.ctx = null;
            send(ws, { t: 'left' });
            if (sroom.players.length === 0 && sroom.spectators.length === 0) manager.delete(sroom.code);
            else broadcastLobby(sroom);
          }
          break;
        }

        case 'ping':
          send(ws, { t: 'pong', now: Date.now() });
          break;

        default:
          sendErr(ws, 'Unknown message type.');
      }
    } catch (e) {
      if (e.game) sendErr(ws, e.message);
      else {
        console.error('handler error:', e);
        sendErr(ws, 'Server error.');
      }
      // state may have partially changed — resync
      try {
        if (ws.ctx && ws.ctx.code) {
          const room = manager.get(ws.ctx.code);
          if (room && room.game) broadcastGameState(room);
        }
      } catch (_) { /* noop */ }
    }
  });

  ws.on('close', () => {
    const ctx = ws.ctx;
    if (!ctx) return;
    const room = manager.get(ctx.code);
    if (!room) return;
    const player = room.findById(ctx.playerId);
    if (player && player.ws === ws) {
      player.connected = false;
      player.ws = null;
      if (room.game) {
        const gp = room.game.players.find((g) => g.id === player.id);
        if (gp) gp.connected = false;
      }
      room.touch();
      broadcastLobby(room);
    }
    const spec = room.findSpectatorById(ctx.playerId);
    if (spec && spec.ws === ws) {
      spec.connected = false;
      spec.ws = null;
      room.touch();
      broadcastLobby(room);
    }
  });
});

// heartbeat: drop dead sockets
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) { /* noop */ }
  }
}, 30000);
if (heartbeat.unref) heartbeat.unref();

server.listen(PORT, HOST, () => {
  console.log(`Docker-UNO listening on http://${HOST}:${PORT}`);
});

// generate/persist the admin token up front so /admin can be bootstrapped
store.getAdminToken();

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
});
