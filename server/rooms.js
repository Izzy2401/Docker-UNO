'use strict';
/*
 * Room manager — multiple simultaneous game instances.
 *
 * Each room has a short code, a lobby (settings editable by host) and
 * optionally a running Game. Rooms are pruned when empty.
 */

const crypto = require('crypto');
const { Game } = require('./game/engine');
const { validateSettings, applyPackImplies, describeSettings } = require('./game/packs');
const store = require('./store');

const ROOM_TTL_MS = 1000 * 60 * 60 * 6; // empty rooms live 6h
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no confusables

function makeCode() {
  let s = '';
  for (let i = 0; i < 5; i++) s += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  return s;
}

class Room {
  constructor(code, settings) {
    this.code = code;
    // seed pack implies on first set (prev = undefined ≠ deckPack)
    this.settings = validateSettings(applyPackImplies(settings || {}, undefined));
    this.players = []; // {id, name, token, ws, connected, joinedAt}
    this.hostId = null;
    this.game = null;
    this.createdAt = Date.now();
    this.lastActivity = Date.now();
    this.chat = []; // recent chat lines
    this.spectators = []; // {id, name, token, ws, connected} - watch without a seat
    this.public = true; // listed on the public games dashboard unless the host hides it
    this.tickTimer = null;
  }

  touch() {
    this.lastActivity = Date.now();
  }

  addPlayer(name, ws, meta) {
    const id = crypto.randomUUID();
    const token = crypto.randomBytes(16).toString('hex');
    const p = {
      id,
      name: String(name || 'Player').slice(0, 20).trim() || 'Player',
      token,
      ws,
      connected: true,
      joinedAt: Date.now(),
      ip: meta && meta.ip ? meta.ip : null,
      ua: meta && meta.ua ? meta.ua : null,
    };
    this.players.push(p);
    if (!this.hostId) this.hostId = id;
    if (p.ip || p.ua) {
      try { store.flushStats(p.name, null, { ip: p.ip, ua: p.ua }); } catch (_) { /* noop */ }
    }
    this.touch();
    return p;
  }

  addSpectator(name, ws, meta) {
    const id = crypto.randomUUID();
    const token = crypto.randomBytes(16).toString('hex');
    const s = {
      id,
      name: String(name || 'Watcher').slice(0, 20).trim() || 'Watcher',
      token,
      ws,
      connected: true,
      joinedAt: Date.now(),
      ip: meta && meta.ip ? meta.ip : null,
      ua: meta && meta.ua ? meta.ua : null,
    };
    this.spectators.push(s);
    this.touch();
    return s;
  }

  findSpectatorByToken(token) {
    return this.spectators.find((s) => s.token === token) || null;
  }

  findSpectatorById(id) {
    return this.spectators.find((s) => s.id === id) || null;
  }

  removeSpectator(id) {
    const idx = this.spectators.findIndex((s) => s.id === id);
    if (idx >= 0) this.spectators.splice(idx, 1);
    this.touch();
  }

  setVisibility(isPublic) {
    this.public = !!isPublic;
    this.touch();
  }

  findByToken(token) {
    return this.players.find((p) => p.token === token) || null;
  }

  findById(id) {
    return this.players.find((p) => p.id === id) || null;
  }

  removePlayer(id) {
    const idx = this.players.findIndex((p) => p.id === id);
    if (idx < 0) return;
    const wasHost = this.hostId === id;
    this.players.splice(idx, 1);
    if (wasHost) this.hostId = this.players[0] ? this.players[0].id : null;
    // if a game is running, mark them out of the game view (keep seat for reconnect grace)
    if (this.game) {
      const gp = this.game.players.find((g) => g.id === id);
      if (gp) gp.connected = false;
      // remove from game entirely if they left the room
      this.dropFromGame(id);
    }
    this.touch();
  }

  dropFromGame(id) {
    if (!this.game) return;
    const gi = this.game.players.findIndex((p) => p.id === id);
    if (gi < 0) return;
    // If enough players remain, remove the seat mid-game only if game not started scoring…
    // Simpler: keep the seat (spectator-less), game continues with disconnected flag.
    // Only remove when the room itself shrank below 2 players.
    if (this.players.length < 2 && this.game.phase === 'playing') {
      // let tick/end handle collapse
    }
  }

  canStart() {
    return this.players.length >= 2 && !this.game;
  }

  startGame() {
    if (!this.canStart()) return false;
    // carry lifetime stats across rematch
    const prevStats = this._lastStats || null;
    this.game = new Game(
      this.settings,
      this.players.map((p) => ({ id: p.id, name: p.name })),
      prevStats
    );
    this._lastStats = null;
    // persistence baseline: stats already flushed for the seeded totals
    this._persisted = {};
    if (prevStats) {
      for (const pid of Object.keys(prevStats)) {
        this._persisted[pid] = JSON.parse(JSON.stringify(prevStats[pid]));
      }
    }
    this._finished = false;
    this.touch();
    this.ensureTick();
    return true;
  }

  /**
   * Flush the delta between current in-game stats and the last persisted
   * snapshot into the persistent store. A finished game counts once.
   */
  flushStats() {
    if (!this.game) return;
    try {
      this._persisted = this._persisted || {};
      const finished = this.game.phase === 'gameEnd';
      for (const gp of this.game.players) {
        const base = this._persisted[gp.id] || null;
        const cur = gp.stats || {};
        const delta = {};
        for (const k of Object.keys(cur)) {
          if (k === 'cardCounts') continue;
          const d = (cur[k] || 0) - (base ? (base[k] || 0) : 0);
          if (d) delta[k] = d;
        }
        if (cur.cardCounts) {
          const cc = {};
          for (const v of Object.keys(cur.cardCounts)) {
            const d = cur.cardCounts[v] - (base && base.cardCounts ? (base.cardCounts[v] || 0) : 0);
            if (d) cc[v] = d;
          }
          if (Object.keys(cc).length) delta.cardCounts = cc;
        }
        const rp = this.players.find((p) => p.id === gp.id);
        const meta = {
          ip: rp ? rp.ip : null,
          ua: rp ? rp.ua : null,
          games: finished && !this._finished ? 1 : 0,
        };
        if (Object.keys(delta).length || meta.games || meta.ip || meta.ua) {
          store.flushStats(gp.name, delta, meta);
        }
        this._persisted[gp.id] = JSON.parse(JSON.stringify(cur));
      }
      if (finished) this._finished = true;
    } catch (e) {
      console.error(`[room ${this.code}] stats flush failed:`, e.message);
    }
  }

  /** Snapshot current game stats so a rematch can continue them. */
  saveStats() {
    if (!this.game) return;
    const map = {};
    for (const p of this.game.players) map[p.id] = Object.assign({}, p.stats);
    this._lastStats = map;
  }

  updateSettings(patch) {
    const prevDeck = this.settings.deckPack;
    const merged = Object.assign({}, this.settings, patch || {});
    // deep-merge rules so a partial rules patch keeps the rest
    if (patch && patch.rules) {
      merged.rules = Object.assign({}, this.settings.rules, patch.rules);
    }
    // Seed pack-implied defaults only when the deck pack changes —
    // afterwards the host can toggle any rule freely.
    this.settings = validateSettings(applyPackImplies(merged, prevDeck));
    this.touch();
    return this.settings;
  }

  ensureTick() {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      try {
        if (this.game) {
          const changed = this.game.tick();
          if (changed) this.broadcastState();
          // stop ticking when game over & idle
          if (this.game.phase === 'gameEnd') {
            this.flushStats();
            clearInterval(this.tickTimer);
            this.tickTimer = null;
          }
        }
      } catch (e) {
        console.error(`[room ${this.code}] tick error:`, e);
      }
    }, 250);
    if (this.tickTimer.unref) this.tickTimer.unref();
  }

  stopTick() {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  broadcastState() {
    if (!this.game) return;
    for (const p of this.players) {
      if (!p.ws || p.ws.readyState !== 1) continue;
      try {
        p.ws.send(JSON.stringify({ t: 'state', state: this.game.snapshotFor(p.id) }));
      } catch (e) { /* ignore */ }
    }
    for (const s of this.spectators) {
      if (!s.ws || s.ws.readyState !== 1) continue;
      try {
        s.ws.send(JSON.stringify({ t: 'state', state: this.game.snapshotFor(s.id) }));
      } catch (e) { /* ignore */ }
    }
  }

  lobbyState() {
    return {
      t: 'lobby',
      code: this.code,
      hostId: this.hostId,
      settings: this.settings,
      settingsLabel: describeSettings(this.settings),
      players: this.players.map((p, i) => ({
        id: p.id,
        name: p.name,
        connected: p.connected,
        seatColor: (require('./game/engine').SEAT_COLORS[i % 10]),
        isHost: p.id === this.hostId,
      })),
      chat: this.chat.slice(-30),
      public: this.public !== false,
      spectators: this.spectators.map((s) => ({ id: s.id, name: s.name, connected: s.connected })),
      hasGame: !!this.game,
      gamePhase: this.game ? this.game.phase : null,
    };
  }

  pushChat(from, text) {
    const line = { from, text: String(text).slice(0, 200), ts: Date.now() };
    this.chat.push(line);
    if (this.chat.length > 60) this.chat.splice(0, this.chat.length - 60);
    return line;
  }

  /** Privacy-safe one-liner for the public games dashboard. */
  summary() {
    const host = this.players.find((p) => p.id === this.hostId) || this.players[0] || null;
    return {
      code: this.code,
      host: host ? host.name : '—',
      players: this.players.length,
      maxPlayers: 10,
      spectators: this.spectators.length,
      phase: this.game ? this.game.phase : 'waiting',
      roundNo: this.game ? this.game.roundNo : 0,
      settingsLabel: describeSettings(this.settings),
      deckPack: this.settings.deckPack,
      createdAt: this.createdAt,
    };
  }

  isEmpty() {
    return this.players.every((p) => !p.connected) && this.spectators.every((s) => !s.connected);
  }

  destroy() {
    this.flushStats();
    this.stopTick();
    for (const p of this.players) {
      try { if (p.ws) p.ws.close(); } catch (_) { /* noop */ }
    }
    for (const s of this.spectators) {
      try { if (s.ws) s.ws.close(); } catch (_) { /* noop */ }
    }
    this.players = [];
    this.spectators = [];
    this.game = null;
  }
}

class RoomManager {
  constructor() {
    this.rooms = new Map();
    this.maxRooms = parseInt(process.env.MAX_ROOMS, 10) || 200;
    setInterval(() => this.prune(), 60 * 1000).unref();
  }

  create(settings) {
    if (this.rooms.size >= this.maxRooms) {
      // prune first, then fail if still full
      this.prune();
      if (this.rooms.size >= this.maxRooms) throw new Error('Server is full — try again later.');
    }
    let code = makeCode();
    while (this.rooms.has(code)) code = makeCode();
    const room = new Room(code, settings);
    this.rooms.set(code, room);
    return room;
  }

  get(code) {
    if (!code) return null;
    return this.rooms.get(String(code).toUpperCase().trim()) || null;
  }

  delete(code) {
    const room = this.get(code);
    if (!room) return;
    room.destroy();
    this.rooms.delete(room.code);
  }

  prune() {
    const now = Date.now();
    for (const [code, room] of this.rooms) {
      if (room.isEmpty() && now - room.lastActivity > ROOM_TTL_MS) {
        this.delete(code);
      }
      // destroy finished empty rooms faster
      if (room.players.length === 0 && now - room.lastActivity > 5 * 60 * 1000) {
        this.delete(code);
      }
    }
  }

  /** Public dashboard payload: listed (public) rooms + headline counts. */
  dashboard() {
    const all = [...this.rooms.values()];
    const listed = all
      .filter((r) => r.public !== false && r.players.length > 0)
      .map((r) => r.summary())
      .sort((a, b) => {
        const rank = (x) => (x.phase === 'waiting' ? 0 : 1);
        return rank(a) - rank(b) || b.players - a.players || a.createdAt - b.createdAt;
      });
    return {
      rooms: listed,
      stats: {
        publicGames: listed.length,
        waiting: listed.filter((r) => r.phase === 'waiting').length,
        playing: listed.filter((r) => r.phase === 'playing').length,
        playersOnline: all.reduce((n, r) => n + r.players.length, 0),
        spectatorsOnline: all.reduce((n, r) => n + r.spectators.length, 0),
      },
    };
  }

  stats() {
    return {
      rooms: this.rooms.size,
      playing: [...this.rooms.values()].filter((r) => r.game && r.game.phase === 'playing').length,
    };
  }
}

module.exports = { RoomManager, Room };
