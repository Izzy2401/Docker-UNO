'use strict';

// Persistent player-stats store + session log.
//
// Layout (under DATA_DIR, default ./data — gitignored, bind-mounted by
// docker-compose):
//   stats.json      — one record per player (keyed by normalised name):
//                     { names[], stats{...}, games, firstSeen, lastSeen,
//                       ips[{ ip, asn, first, last }], uas[] }
//   sessions.ndjson — append-only log of create/join/rejoin events
//   admin-token.txt — generated admin token (if ADMIN_TOKEN env is unset)
//
// Everything here is best-effort: any failure is logged and swallowed so
// gameplay never breaks because of persistence.

const fs = require('fs');
const path = require('path');
const dns = require('dns').promises;

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const STATS_FILE = path.join(DATA_DIR, 'stats.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.ndjson');

function ensureDir() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch (e) {
    console.error('[store] cannot create data dir:', e.message);
  }
}

function normKey(name) {
  return String(name || '').trim().toLowerCase();
}

// ------------------------------------------------------------------ stats

let statsCache = null; // null = not loaded yet

function loadStats() {
  if (statsCache) return statsCache;
  ensureDir();
  try {
    const raw = fs.readFileSync(STATS_FILE, 'utf8');
    statsCache = JSON.parse(raw);
    if (!statsCache || typeof statsCache !== 'object') statsCache = {};
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('[store] stats.json unreadable:', e.message);
    statsCache = {};
  }
  return statsCache;
}

let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      ensureDir();
      const tmp = STATS_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(statsCache, null, 2));
      fs.renameSync(tmp, STATS_FILE);
    } catch (e) {
      console.error('[store] save failed:', e.message);
    }
  }, 250);
}

function emptyStats() {
  return {
    gamesWon: 0, roundsWon: 0, cardsPlayed: 0, specialsPlayed: 0, wildsPlayed: 0,
    cardsDrawn: 0, unoCalls: 0, catches: 0, jumpIns: 0, stacks: 0,
    penaltiesTaken: 0, penaltyCards: 0, challenges: 0, challengeWins: 0,
    pointsScored: 0, bestRound: 0, cardCounts: {},
  };
}

function addStats(dst, src) {
  for (const k of Object.keys(src)) {
    if (k === 'cardCounts') continue;
    if (typeof src[k] === 'number') dst[k] = (dst[k] || 0) + src[k];
  }
  if (src.cardCounts) {
    dst.cardCounts = dst.cardCounts || {};
    for (const v of Object.keys(src.cardCounts)) {
      dst.cardCounts[v] = (dst.cardCounts[v] || 0) + src.cardCounts[v];
    }
  }
}

function recordIp(rec, ip, ua) {
  if (!ip) return;
  rec.ips = rec.ips || [];
  let entry = rec.ips.find((e) => e.ip === ip);
  if (!entry) {
    entry = { ip, asn: null, first: Date.now(), last: Date.now() };
    rec.ips.push(entry);
  }
  entry.last = Date.now();
  if (ua) {
    rec.uas = rec.uas || [];
    if (!rec.uas.includes(ua)) rec.uas.push(ua);
  }
  // Lazy ASN enrichment — never blocks the caller.
  if (entry.asn == null) enrichAsn(entry).then(() => scheduleSave());
}

const asnCache = new Map();
async function enrichAsn(entry) {
  const ip = entry.ip;
  if (asnCache.has(ip)) { entry.asn = asnCache.get(ip); return; }
  // Skip private / loopback / link-local ranges.
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  if (v4) {
    const [a, b] = [+v4[1], +v4[2]];
    if (a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) {
      entry.asn = 'private'; asnCache.set(ip, 'private'); return;
    }
  } else if (ip === '::1' || ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd')) {
    entry.asn = 'private'; asnCache.set(ip, 'private'); return;
  }
  try {
    const rev = ip.split('.').reverse().join('.');
    const txt = await Promise.race([
      dns.resolveTxt(`${rev}.origin.asn.cymru.com`),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 2000)),
    ]);
    const m = /AS(\d+)\s+-\s+([^,]+)/.exec(txt[0][0] || '');
    entry.asn = m ? `AS${m[1]} ${m[2].trim()}` : 'unknown';
  } catch (e) {
    entry.asn = 'unknown';
  }
  asnCache.set(ip, entry.asn);
}

/**
 * Merge a per-room stats delta into the persistent record for `name`.
 * `delta` is the amount accumulated since the last flush for this player.
 */
function flushStats(name, delta, meta = {}) {
  const key = normKey(name);
  if (!key) return;
  const all = loadStats();
  let rec = all[key];
  if (!rec) {
    rec = all[key] = {
      names: [], stats: emptyStats(), games: 0,
      firstSeen: Date.now(), lastSeen: Date.now(), ips: [], uas: [],
    };
  }
  if (!rec.names.includes(name)) rec.names.push(name);
  if (delta) addStats(rec.stats, delta);
  if (meta.games) rec.games += meta.games;
  rec.lastSeen = Date.now();
  recordIp(rec, meta.ip, meta.ua);
  scheduleSave();
}

function getPlayer(name) {
  const rec = loadStats()[normKey(name)];
  if (!rec) return null;
  return JSON.parse(JSON.stringify(rec));
}

function listPlayers() {
  return Object.values(loadStats()).map((r) => JSON.parse(JSON.stringify(r)));
}

/**
 * Merge player `from` into `to` (e.g. a mis-spelled name into the real one).
 * Returns the merged record, or null if either side is missing.
 */
function mergePlayers(fromName, toName) {
  const all = loadStats();
  const fk = normKey(fromName);
  const tk = normKey(toName);
  if (!fk || !tk || fk === tk) return null;
  const from = all[fk];
  const to = all[tk];
  if (!from || !to) return null;

  addStats(to.stats, from.stats);
  to.games += from.games;
  to.firstSeen = Math.min(to.firstSeen, from.firstSeen);
  to.lastSeen = Math.max(to.lastSeen, from.lastSeen);
  for (const n of from.names) if (!to.names.includes(n)) to.names.push(n);
  to.uas = to.uas || [];
  for (const u of from.uas || []) if (!to.uas.includes(u)) to.uas.push(u);
  to.ips = to.ips || [];
  for (const e of from.ips || []) {
    const ex = to.ips.find((x) => x.ip === e.ip);
    if (ex) {
      ex.first = Math.min(ex.first, e.first);
      ex.last = Math.max(ex.last, e.last);
      if (ex.asn == null && e.asn != null) ex.asn = e.asn;
    } else {
      to.ips.push(e);
    }
  }
  delete all[fk];
  scheduleSave();
  return JSON.parse(JSON.stringify(to));
}

// ---------------------------------------------------------------- sessions

function logSession(ev) {
  try {
    ensureDir();
    const line = JSON.stringify(Object.assign({ ts: Date.now() }, ev));
    fs.appendFileSync(SESSIONS_FILE, line + '\n');
  } catch (e) {
    console.error('[store] session log failed:', e.message);
  }
}

function readSessions(limit = 500) {
  try {
    const raw = fs.readFileSync(SESSIONS_FILE, 'utf8');
    const lines = raw.trim().split('\n').filter(Boolean);
    return lines.slice(-limit).map((l) => {
      try { return JSON.parse(l); } catch (e) { return null; }
    }).filter(Boolean).reverse();
  } catch (e) {
    return [];
  }
}

// ---------------------------------------------------------------- admin token

let adminToken = null;
function getAdminToken() {
  if (adminToken) return adminToken;
  if (process.env.ADMIN_TOKEN) { adminToken = process.env.ADMIN_TOKEN; return adminToken; }
  ensureDir();
  const file = path.join(DATA_DIR, 'admin-token.txt');
  try {
    adminToken = fs.readFileSync(file, 'utf8').trim();
  } catch (e) {
    adminToken = require('crypto').randomBytes(24).toString('hex');
    try { fs.writeFileSync(file, adminToken + '\n', { mode: 0o600 }); } catch (e2) { /* best effort */ }
  }
  if (!adminToken) {
    adminToken = require('crypto').randomBytes(24).toString('hex');
    try { fs.writeFileSync(file, adminToken + '\n', { mode: 0o600 }); } catch (e) { /* best effort */ }
  }
  return adminToken;
}

function checkAdminToken(provided) {
  if (!provided) return false;
  const expected = getAdminToken();
  const a = Buffer.from(String(provided));
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return require('crypto').timingSafeEqual(a, b);
}

module.exports = {
  flushStats, getPlayer, listPlayers, mergePlayers,
  logSession, readSessions, checkAdminToken, getAdminToken, normKey,
};
