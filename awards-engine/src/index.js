// TENVOX Award Engine store: receives data from the TENVOX Relay (CricHeroes) and TENVOX XTAP (umpires),
// keeps every record (append-only log), and copies new records to the Google Sheet every 2 minutes.
import { DurableObject } from 'cloudflare:workers';

const VERSION = '0.3.0';
const json = (o, status = 200, h = {}) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json', ...h } });

// gzip + base64: match data is stored compressed (about a quarter of its size)
async function gz(text) {
  const s = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  const buf = new Uint8Array(await new Response(s).arrayBuffer());
  let bin = ''; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(bin);
}
async function gunzip(b64) {
  const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  return await new Response(new Blob([bin]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
}
async function sha(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');
}
// Field Impact points (KNPL-7 awards deck): great catch, direct-hit run-out, saved boundary, dropped catch, misfield costing a boundary
const POINTS = { GC: 3, DH: 3, SB: 2, DC: -2, MF: -1 };
const safeEq = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && a.length > 0 && [...a].reduce((x, c, i) => x | (c.charCodeAt(0) ^ b.charCodeAt(i)), 0) === 0;

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim());
    const cors = { 'Access-Control-Allow-Origin': allowed.includes(origin) || origin.startsWith('https://cricheroes.com') ? origin : allowed[0] || '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin' };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const stub = env.STORE.get(env.STORE.idFromName('tournament'));
    const res = await stub.fetch(req);
    const out = new Response(res.body, res);
    Object.entries(cors).forEach(([k, v]) => out.headers.set(k, v));
    return out;
  },
  async scheduled(_ev, env) {
    const stub = env.STORE.get(env.STORE.idFromName('tournament'));
    await stub.syncSheet();
  },
};

export class AwardStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS log (seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, kind TEXT, ref TEXT, by TEXT, body TEXT, synced INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS matches (id TEXT PRIMARY KEY, hash TEXT, status TEXT, updated INTEGER, gz TEXT);
      CREATE TABLE IF NOT EXISTS mvp (match_id TEXT, player_id TEXT, team TEXT, name TEXT, bat REAL, bowl REAL, field REAL, total REAL, src TEXT, PRIMARY KEY (match_id, player_id));
      CREATE TABLE IF NOT EXISTS events (cid TEXT PRIMARY KEY, ts INTEGER, match_id TEXT, player_id TEXT, code TEXT, pts REAL, by TEXT, undone INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS keepers (match_id TEXT, team_id TEXT, player_id TEXT, by TEXT, ts INTEGER, PRIMARY KEY (match_id, team_id));
      CREATE TABLE IF NOT EXISTS fairplay (match_id TEXT, team_id TEXT, by TEXT, spirit REAL, clean REAL, ts INTEGER, PRIMARY KEY (match_id, team_id, by));
    `);
    for (const c of ['team_id TEXT', 'over TEXT']) { try { this.sql.exec('ALTER TABLE events ADD COLUMN ' + c); } catch (e) { /* already there */ } }
  }
  addLog(kind, ref, by, body) { this.sql.exec('INSERT INTO log (ts, kind, ref, by, body) VALUES (?,?,?,?,?)', Date.now(), kind, String(ref), by || '', typeof body === 'string' ? body : JSON.stringify(body)); }
  get(k) { const r = this.sql.exec('SELECT v FROM kv WHERE k=?', k).toArray()[0]; return r ? r.v : null; }
  set(k, v) { this.sql.exec('INSERT INTO kv (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, String(v)); }

  async fetch(req) {
    const url = new URL(req.url), p = url.pathname;
    try {
      if (req.method === 'GET' && (p === '/' || p === '/health')) return json(this.health());
      const body = req.method === 'POST' ? await req.json() : {};
      // ---- TENVOX Relay (CricHeroes) ----
      if (p === '/relay/beat') { this.relayAuth(body); this.beat(body); return json({ ok: true }); }
      if (p === '/relay/squads') { this.relayAuth(body); return json(await this.putSquads(body)); }
      // what the engine already holds, so a restarted relay doesn't resend everything
      if (p === '/relay/have') {
        this.relayAuth(body);
        const matches = {}; this.sql.exec('SELECT id, hash FROM matches').toArray().forEach(r => { matches[r.id] = r.hash; });
        const mvp = {}; this.sql.exec("SELECT match_id, COUNT(*) c FROM mvp WHERE src='cricheroes' GROUP BY match_id").toArray().forEach(r => { mvp[r.match_id] = r.c; });
        return json({ ok: true, matches, mvp });
      }
      if (p === '/relay/match') { this.relayAuth(body); return json(await this.putMatch(body.match)); }
      if (p === '/relay/mvp') { this.relayAuth(body); return json(this.putMvp(body.matchId, body.rows, 'cricheroes', 'relay')); }
      // ---- TENVOX XTAP (on-field taps by umpires) ----
      if (p.startsWith('/xtap/')) { const who = this.umpire(body, req.headers.get('CF-Connecting-IP') || ''); return json(await this.xtap(p.slice(6), body, who)); }
      // ---- admin ----
      if (p === '/admin/umpires') { this.adminAuth(body); return json(body.list ? this.setUmpires(body.list) : { ok: true, list: JSON.parse(this.get('umpires') || '[]') }); }
      if (p === '/admin/match' && req.method === 'POST') { this.adminAuth(body); return json(await this.getMatch(body.id)); }
      if (p === '/admin/mvp') { this.adminAuth(body); return json(this.putMvp(body.matchId, body.rows, 'manual', body.by || 'admin')); }
      if (p === '/admin/log') { this.adminAuth(body); return json(this.sql.exec('SELECT seq, ts, kind, ref, by, synced FROM log ORDER BY seq DESC LIMIT ?', Math.min(+body.limit || 100, 1000)).toArray()); }
      return json({ ok: false, error: 'Not found' }, 404);
    } catch (e) {
      return json({ ok: false, error: e.user ? e.message : 'Server error' }, e.status || 500);
    }
  }
  relayAuth(b) { if (!safeEq(b && b.key, this.env.RELAY_KEY)) throw Object.assign(new Error('Relay key is not valid'), { user: 1, status: 401 }); }
  adminAuth(b) { if (!safeEq(b && b.key, this.env.ADMIN_KEY)) throw Object.assign(new Error('Admin key is not valid'), { user: 1, status: 401 }); }

  // ---------- schedule (from the relay) ----------
  // live ids and upcoming fixtures come with the relay's heartbeat; a match leaving the live list is stamped as ended
  beat(b) {
    const now = Date.now(); this.set('relay_beat', now);
    if (b.tournament) this.set('tournament', JSON.stringify(b.tournament));
    if (Array.isArray(b.live)) {
      const prev = JSON.parse(this.get('live') || '[]'), ids = b.live.map(m => String(m.id));
      prev.forEach(id => { if (!ids.includes(id)) this.set('end:' + id, now); });
      ids.forEach(id => { this.set('seen:' + id, now); this.sql.exec('DELETE FROM kv WHERE k=?', 'end:' + id); });
      this.set('live', JSON.stringify(ids)); this.set('fixtures_live', JSON.stringify(b.live));
    }
    if (Array.isArray(b.upcoming)) this.set('fixtures_up', JSON.stringify(b.upcoming));
    if (Array.isArray(b.recent)) this.set('fixtures_recent', JSON.stringify(b.recent));
  }
  async putSquads(b) {
    const text = JSON.stringify({ teams: b.teams || [], squads: b.squads || {} }), h = await sha(text);
    if (this.get('squads_hash') === h) return { ok: true, unchanged: true };
    const z = await gz(text); this.set('squads', z); this.set('squads_hash', h);
    this.addLog('squads', 'all', 'relay', JSON.stringify({ h, gz: z }));
    return { ok: true, stored: true };
  }
  async squads() { const z = this.get('squads'); if (!z) return { teams: [], squads: {} }; if (this._sqH !== this.get('squads_hash')) { this._sq = JSON.parse(await gunzip(z)); this._sqH = this.get('squads_hash'); } return this._sq; }

  // ---------- umpires ----------
  setUmpires(list) {
    if (!Array.isArray(list)) throw Object.assign(new Error('Umpire list missing'), { user: 1, status: 400 });
    const clean = list.map(u => ({ name: String(u.name || '').trim().slice(0, 40), code: String(u.code || '').trim() })).filter(u => u.name && /^\d{6}$/.test(u.code));
    if (clean.length !== list.length) throw Object.assign(new Error('Each umpire needs a name and a 6-digit code'), { user: 1, status: 400 });
    const codes = clean.map(u => u.code); if (new Set(codes).size !== codes.length) throw Object.assign(new Error('Two umpires have the same code'), { user: 1, status: 400 });
    this.set('umpires', JSON.stringify(clean)); this.addLog('umpires', 'list', 'admin', clean.map(u => u.name).join(', '));
    return { ok: true, umpires: clean.map(u => u.name) };
  }
  // wrong codes are counted per device address: 8 wrong tries in 10 minutes pauses that address for 10 minutes
  umpire(b, ip) {
    this._bad = this._bad || new Map(); const now = Date.now(), f = this._bad.get(ip) || { n: 0, t: now };
    if (now - f.t > 10 * 60000) { f.n = 0; f.t = now; }
    if (f.n >= 8) throw Object.assign(new Error('Too many wrong codes. Wait 10 minutes and try again'), { user: 1, status: 429 });
    const list = JSON.parse(this.get('umpires') || '[]');
    const u = list.find(x => safeEq(String(b && b.code || ''), x.code));
    if (!u) { f.n++; this._bad.set(ip, f); throw Object.assign(new Error('Umpire code is not valid'), { user: 1, status: 401 }); }
    return u.name;
  }
  // a match is open for taps while live, and for 30 minutes after it ends (fair play marks: 3 hours)
  // "at" lets a tap queued offline count if it was made while the match was still open
  window(matchId, at) {
    const id = String(matchId), now = Date.now(), t = Math.min(+at || now, now);
    if (JSON.parse(this.get('live') || '[]').includes(id)) return { taps: true, marks: true };
    const end = +this.get('end:' + id) || 0;
    if (end) return { taps: t - end < 30 * 60000 && now - end < 12 * 3600000, marks: now - end < 3 * 3600000 };
    const up = JSON.parse(this.get('fixtures_up') || '[]').some(m => String(m.id) === id);
    return { taps: up, marks: up };   // not started per CricHeroes yet (or the relay is behind): allowed
  }

  async xtap(fn, b, who) {
    const bad = (m, st) => { throw Object.assign(new Error(m), { user: 1, status: st || 400 }); };
    if (fn === 'login') return { ok: true, name: who };
    if (fn === 'state') {
      const sq = await this.squads();
      const pick = k => JSON.parse(this.get(k) || '[]');
      const live = pick('fixtures_live'), up = pick('fixtures_up').slice(0, 4);
      const recent = pick('fixtures_recent').filter(m => this.window(m.id).marks && !live.find(l => String(l.id) === String(m.id)));
      const matches = [...live.map(m => Object.assign({ state: 'live' }, m)), ...recent.map(m => Object.assign({ state: 'ended' }, m)), ...up.map(m => Object.assign({ state: 'upcoming' }, m))]
        .map(m => Object.assign(m, { open: this.window(m.id) }));
      const ids = new Set(); matches.forEach(m => { ids.add(String(m.a.id)); ids.add(String(m.b.id)); });
      const players = {}; Object.entries(sq.squads || {}).forEach(([pid, p]) => { if (ids.has(String(p.t))) players[pid] = p; });
      const mine = {}, keepers = {}, fair = {};
      matches.forEach(m => {
        mine[m.id] = this.sql.exec('SELECT cid, ts, player_id, team_id, code, pts, over, undone FROM events WHERE match_id=? AND by=? ORDER BY ts DESC LIMIT 60', String(m.id), who).toArray();
        this.sql.exec('SELECT team_id, player_id, by FROM keepers WHERE match_id=?', String(m.id)).toArray().forEach(k => { keepers[m.id + ':' + k.team_id] = k; });
        this.sql.exec('SELECT team_id, spirit, clean FROM fairplay WHERE match_id=? AND by=?', String(m.id), who).toArray().forEach(f => { fair[m.id + ':' + f.team_id] = f; });
      });
      return { ok: true, name: who, now: Date.now(), relayAgeSec: this.health().relayAgeSec, matches, players, teams: sq.teams || [], mine, keepers, fair };
    }
    if (fn === 'event') {
      const pts = POINTS[b.ev]; if (pts === undefined) bad('Unknown event');
      if (!b.cid || !b.matchId || !b.playerId) bad('Event details missing');
      if (this.sql.exec('SELECT cid FROM events WHERE cid=?', String(b.cid)).toArray().length) return { ok: true, duplicate: true };   // resent from the offline queue
      if (!this.window(b.matchId, b.ts).taps) bad('Entry is closed for this match', 409);
      this.sql.exec('INSERT INTO events (cid, ts, match_id, player_id, code, pts, by, undone, team_id, over) VALUES (?,?,?,?,?,?,?,0,?,?)', String(b.cid), +b.ts || Date.now(), String(b.matchId), String(b.playerId), b.ev, pts, who, String(b.teamId || ''), String(b.over || ''));
      this.addLog('event', b.matchId, who, [b.cid, b.playerId, b.teamId || '', b.ev, pts, b.over || '', +b.ts || Date.now()].join(','));
      return { ok: true, pts };
    }
    if (fn === 'undo') {
      const e = this.sql.exec('SELECT cid, ts, by, undone, match_id FROM events WHERE cid=?', String(b.cid)).toArray()[0];
      if (!e) return { ok: true, missing: true };
      if (e.by !== who) bad('Only the umpire who tapped it can undo it here', 403);
      if (Date.now() - e.ts > 3 * 60000) bad('Too late to undo here; ask the admin on the Awards Podium', 409);
      if (!e.undone) { this.sql.exec('UPDATE events SET undone=1 WHERE cid=?', e.cid); this.addLog('undo', e.match_id, who, e.cid); }
      return { ok: true };
    }
    if (fn === 'keeper') {
      if (!b.matchId || !b.teamId || !b.playerId) bad('Keeper details missing');
      if (!this.window(b.matchId).marks) bad('Entry is closed for this match', 409);
      this.sql.exec('INSERT INTO keepers VALUES (?,?,?,?,?) ON CONFLICT(match_id,team_id) DO UPDATE SET player_id=excluded.player_id, by=excluded.by, ts=excluded.ts', String(b.matchId), String(b.teamId), String(b.playerId), who, Date.now());
      this.addLog('keeper', b.matchId, who, [b.teamId, b.playerId].join(','));
      return { ok: true };
    }
    if (fn === 'fairplay') {
      const sp = +b.spirit, cl = +b.clean;
      if (!b.matchId || !b.teamId || !(sp >= 0 && sp <= 6) || !(cl >= 0 && cl <= 4)) bad('Marks must be Spirit 0-6 and No unfair play 0-4');
      if (!this.window(b.matchId).marks) bad('Entry is closed for this match', 409);
      this.sql.exec('INSERT INTO fairplay VALUES (?,?,?,?,?,?) ON CONFLICT(match_id,team_id,by) DO UPDATE SET spirit=excluded.spirit, clean=excluded.clean, ts=excluded.ts', String(b.matchId), String(b.teamId), who, sp, cl, Date.now());
      this.addLog('fairplay', b.matchId, who, [b.teamId, sp, cl].join(','));
      return { ok: true };
    }
    bad('Not found', 404);
  }

  health() {
    const n = t => this.sql.exec(`SELECT COUNT(*) c FROM ${t}`).one().c;
    const beat = +this.get('relay_beat') || 0;
    return { ok: true, service: 'TENVOX Award Engine', version: VERSION, matches: n('matches'), mvpRows: n('mvp'), events: n('events'), logRows: n('log'),
      unsynced: this.sql.exec('SELECT COUNT(*) c FROM log WHERE synced=0').one().c, relayAgeSec: beat ? Math.round((Date.now() - beat) / 1000) : null,
      lastSheetSync: +this.get('sheet_sync') || null, bytes: this.ctx.storage.sql.databaseSize };
  }

  // A match's full data, compressed. Unchanged data is skipped, so the relay can send as often as it likes.
  async putMatch(m) {
    if (!m || !m.id) throw Object.assign(new Error('Match id missing'), { user: 1, status: 400 });
    const text = JSON.stringify(m), h = await sha(text);
    const cur = this.sql.exec('SELECT hash FROM matches WHERE id=?', String(m.id)).toArray()[0];
    if (cur && cur.hash === h) return { ok: true, unchanged: true };
    const z = await gz(text);
    this.sql.exec('INSERT INTO matches (id,hash,status,updated,gz) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET hash=excluded.hash,status=excluded.status,updated=excluded.updated,gz=excluded.gz', String(m.id), h, m.status || '', Date.now(), z);
    this.addLog('match', m.id, 'relay', JSON.stringify({ h, status: m.status || '', gz: z }));
    return { ok: true, stored: true, hash: h, bytes: z.length };
  }
  async getMatch(id) { const r = this.sql.exec('SELECT gz, hash, status, updated FROM matches WHERE id=?', String(id)).toArray()[0]; return r ? { ok: true, hash: r.hash, status: r.status, updated: r.updated, match: JSON.parse(await gunzip(r.gz)) } : { ok: false, error: 'No such match' }; }

  // MVP points for one match: [{id, team, name, bat, bowl, field, total}]. A manual entry replaces the relay's only when made by an admin.
  putMvp(matchId, rows, src, by) {
    if (!matchId || !Array.isArray(rows) || !rows.length) throw Object.assign(new Error('MVP rows missing'), { user: 1, status: 400 });
    rows.forEach(r => this.sql.exec('INSERT INTO mvp VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(match_id,player_id) DO UPDATE SET team=excluded.team,name=excluded.name,bat=excluded.bat,bowl=excluded.bowl,field=excluded.field,total=excluded.total,src=excluded.src WHERE mvp.src<>\'manual\' OR excluded.src=\'manual\'',
      String(matchId), String(r.id), r.team || '', r.name || '', +r.bat || 0, +r.bowl || 0, +r.field || 0, +r.total || 0, src));
    this.addLog('mvp', matchId, by, rows.map(r => [r.id, r.bat, r.bowl, r.field, r.total].join(',')).join(';'));
    return { ok: true, rows: rows.length };
  }

  // Copy unsynced log rows to the Google Sheet in batches (the Sheet keeps the permanent, readable record).
  async syncSheet() {
    if (!this.env.BRIDGE_URL || !this.env.BRIDGE_SECRET) return;
    const rows = this.sql.exec('SELECT seq, ts, kind, ref, by, body FROM log WHERE synced=0 ORDER BY seq LIMIT 300').toArray();
    if (!rows.length) return;
    const r = await fetch(this.env.BRIDGE_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ fn: 'append', secret: this.env.BRIDGE_SECRET, rows: rows.map(x => [x.seq, new Date(x.ts).toISOString(), x.kind, x.ref, x.by, x.body]) }), redirect: 'follow' });
    const out = await r.json().catch(() => ({}));
    if (out.ok) { this.sql.exec('UPDATE log SET synced=1 WHERE seq<=?', rows[rows.length - 1].seq); this.set('sheet_sync', Date.now()); }
  }
}
