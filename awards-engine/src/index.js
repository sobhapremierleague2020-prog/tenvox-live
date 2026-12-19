// TENVOX Award Engine store: receives data from the TENVOX Relay (CricHeroes) and TENVOX XTAP (umpires),
// keeps every record (append-only log), and copies new records to the Google Sheet every 2 minutes.
import { DurableObject } from 'cloudflare:workers';
import { computeAwards, CONFIG, tapCheck } from './awards.js';

const VERSION = '1.3.0';
// 10-digit Indian mobile (drops +91 / 0 / spaces); '' if not valid
const mob10 = v => { let d = String(v == null ? '' : v).replace(/\D/g, ''); if (d.length === 12 && d.startsWith('91')) d = d.slice(2); if (d.length === 11 && d.startsWith('0')) d = d.slice(1); return /^[6-9]\d{9}$/.test(d) ? d : ''; };
const nameKey = v => String(v == null ? '' : v).toLowerCase().replace(/[^a-z\u0d00-\u0d7f ]/g, ' ').replace(/\s+/g, ' ').trim();
const hash36 = t => { let h = 2166136261; for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36) + t.length.toString(36); };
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
const POINTS = { GC: 3, DH: 3, SB: 2, OF: 1, DC: -2, MF: -1, XW: 0, XR: 0, XC: 0, XA: 0 };   // X* = XHONOUR moments: no field points, they feed Fair Play and the Gentleman award
const OF_CAP = 2;   // Outstanding fielding (+1): at most 2 per player per match
const titleCase = s => String(s || '').toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase());
const safeEq = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && a.length > 0 && [...a].reduce((x, c, i) => x | (c.charCodeAt(0) ^ b.charCodeAt(i)), 0) === 0;

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim());
    const cors = { 'Access-Control-Allow-Origin': allowed.includes(origin) || origin.startsWith('https://cricheroes.com') ? origin : allowed[0] || '*', 'Access-Control-Max-Age': '86400', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin' };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    // every tournament has its own store: ?t=<id> (no t, or t=knpl = KNPL, the original store)
    const url = new URL(req.url), t = tourId(url.searchParams.get('t'));
    let res;
    if (url.pathname === '/admin/tournaments' || url.pathname === '/public/which') res = await registry(env).fetch(req);
    else if (url.pathname === '/admin/tcfg' && req.method === 'POST') {
      const text = await req.text();
      res = await storeOf(env, t).fetch(new Request(req.url, { method: 'POST', body: text, headers: req.headers }));
      if (res.ok && t !== 'knpl') {          // keep the list of tournaments up to date
        let b = {}; try { b = JSON.parse(text); } catch (e) { }
        const c = b.cfg || {};
        const ch = (String(c.chLink || '').match(/tournament\/(\d+)/) || [])[1] || '';
        await registry(env).fetch(new Request('https://x/admin/tournaments', { method: 'POST', body: JSON.stringify({ key: b.key, upsert: { id: t, name: c.name || t, season: c.season || '', org: c.org || '', ch, theme: c.theme || '', updated: Date.now() } }) }));
      }
    } else res = await storeOf(env, t).fetch(req);
    const out = new Response(res.body, res);
    Object.entries(cors).forEach(([k, v]) => out.headers.set(k, v));
    return out;
  },
  async scheduled(_ev, env) {
    const stub = storeOf(env, 'knpl');
    await stub.syncSheet();
    await stub.syncProfiles(false).catch(() => {});      // Player Card data is KNPL only
    const list = await Promise.resolve().then(() => registry(env).list()).catch(() => []);
    for (const x of list) await storeOf(env, x.id).syncSheet().catch(() => {});
  },
};
const tourId = v => { const s = String(v || '').toLowerCase().trim(); return /^[a-z0-9][a-z0-9-]{1,39}$/.test(s) ? s : 'knpl'; };
const storeOf = (env, t) => env.STORE.get(env.STORE.idFromName(t === 'knpl' ? 'tournament' : 't:' + t));
const registry = env => env.STORE.get(env.STORE.idFromName('registry'));
// awards each kind of tournament can run; a Non-KNPL tournament has no Player Card, categories or KNPL history
const ALL_AWARDS = ['Star of the Match', 'Game Changer', 'Salute', 'Rising Star of the Match', 'Star of the League', 'Best Batter', 'Best Bowler', 'Best Fielder', 'Best Keeper', 'Emerging Player', 'Unsung Hero', 'Kayika Sreshta', 'Gouthamam Award', 'Four Square', 'Smashing Sixer', 'Best Economy', 'Fastest Fifty', 'Fair Play', 'Gentleman Award', 'Best Captain', 'Russet Cap XI'];
const NEEDS = { 'Rising Star of the Match': 'categories', 'Unsung Hero': 'categories', 'Emerging Player': 'player', 'Kayika Sreshta': 'player', 'Gouthamam Award': 'knpl', 'Best Captain': 'captain' };
const KNPL_CFG = { type: 'knpl', name: 'KNPL', season: '7', org: 'Kerala Namboodiris Premier League', theme: '#F7B500', sources: { cricheroes: true, xtap: true, player: true, jersey: true, history: true, categories: true, captain: true }, awards: {} };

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
      CREATE TABLE IF NOT EXISTS lineups (match_id TEXT, team_id TEXT, xi TEXT, src TEXT, ts INTEGER, PRIMARY KEY (match_id, team_id));
      CREATE TABLE IF NOT EXISTS subs (sid TEXT PRIMARY KEY, ts INTEGER, match_id TEXT, team_id TEXT, out_id TEXT, in_id TEXT, kind TEXT, by TEXT, undone INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS jerseys (tid TEXT, player_id TEXT, no TEXT, by TEXT, ts INTEGER, PRIMARY KEY (tid, player_id));
      CREATE TABLE IF NOT EXISTS keeper_log (match_id TEXT, team_id TEXT, player_id TEXT, by TEXT, ts INTEGER);
      CREATE TABLE IF NOT EXISTS xtappers (match_id TEXT, who TEXT, ts INTEGER);
      CREATE TABLE IF NOT EXISTS dx_users (mobile TEXT PRIMARY KEY, name TEXT, pin TEXT, ts INTEGER);
      CREATE TABLE IF NOT EXISTS dx_picks (mobile TEXT, match_id TEXT, xi TEXT, c TEXT, ts INTEGER, PRIMARY KEY (mobile, match_id));
      CREATE TABLE IF NOT EXISTS captains (match_id TEXT, team_id TEXT, player_id TEXT, by TEXT, ts INTEGER, PRIMARY KEY (match_id, team_id));
      CREATE TABLE IF NOT EXISTS fairplay (match_id TEXT, team_id TEXT, by TEXT, spirit REAL, clean REAL, ts INTEGER, PRIMARY KEY (match_id, team_id, by));
    `);
    for (const c of ['team_id TEXT', 'over TEXT', 'role TEXT']) { try { this.sql.exec('ALTER TABLE events ADD COLUMN ' + c); } catch (e) { /* already there */ } }
  }
  addLog(kind, ref, by, body) { this.sql.exec('INSERT INTO log (ts, kind, ref, by, body) VALUES (?,?,?,?,?)', Date.now(), kind, String(ref), by || '', typeof body === 'string' ? body : JSON.stringify(body)); }
  get(k) { const r = this.sql.exec('SELECT v FROM kv WHERE k=?', k).toArray()[0]; return r ? r.v : null; }
  set(k, v) { this.sql.exec('INSERT INTO kv (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, String(v)); }

  async fetch(req) {
    const url = new URL(req.url), p = url.pathname;
    try {
      if (req.method === 'GET' && (p === '/' || p === '/health')) return json(this.health());
      // published awards only (for TENVOX FlexCard and public pages)
      if (req.method === 'GET' && p === '/public/which') { const ch = String(url.searchParams.get('ch') || ''); const x = ch && this.list().find(y => y.ch === ch); return json({ ok: true, t: x ? x.id : 'knpl', name: x ? x.name : 'KNPL' }, 200, { 'Cache-Control': 'public, max-age=60' }); }
      if (req.method === 'GET' && p === '/public/tcfg') return json(this.publicCfg(), 200, { 'Cache-Control': 'public, max-age=60' });
      if (req.method === 'GET' && p === '/public/logo') { const l = this.get('logo'); if (!l) return new Response('', { status: 404 }); const [, mime, b64] = l.match(/^data:([^;]+);base64,(.*)$/) || []; return new Response(Uint8Array.from(atob(b64 || ''), c => c.charCodeAt(0)), { headers: { 'Content-Type': mime || 'image/png', 'Cache-Control': 'public, max-age=86400' } }); }
      if (req.method === 'GET' && p === '/public/dreamxi') return json(await this.dxBoard(), 200, { 'Cache-Control': 'public, max-age=30' });
      if (p.startsWith('/dx/') && req.method === 'POST') { const b = await req.json(); return json(await this.dx(p.slice(4), b, req.headers.get('CF-Connecting-IP') || '')); }
      if (req.method === 'GET' && p === '/public/awards') return json(await this.published(url.searchParams.get('match')), 200, { 'Cache-Control': 'public, max-age=30' });
      const body = req.method === 'POST' ? await req.json() : {};
      // ---- TENVOX Relay (CricHeroes) ----
      if (p === '/relay/beat') { this.relayAuth(body); this.beat(body); return json({ ok: true }); }
      if (p === '/relay/lineup') { this.relayAuth(body); return json(this.putLineup(body.matchId, body.teamId, body.xi, 'relay')); }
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
      // ---- Awards Podium ----
      if (p.startsWith('/podium/')) { this.adminAuth(body); return json(await this.podium(p.slice(8), body)); }
      if (p === '/admin/tcfg') { this.adminAuth(body); return json(this.setCfg(body)); }
      if (p === '/admin/tournaments') { this.adminAuth(body); return json(this.registryOp(body)); }
      if (p === '/admin/players') { this.adminAuth(body); return json(this.putPlayers(body.rows)); }
      if (p === '/admin/jerseys') { this.adminAuth(body); return json(this.putJerseys(body.rows, 'admin')); }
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
  // XTAPPERS (authorised umpires): name + mobile number, set by the admin. Sign-in = that name + that mobile number.
  setUmpires(list) {
    const err = m => Object.assign(new Error(m), { user: 1, status: 400 });
    if (!Array.isArray(list)) throw err('XTAPPER list missing');
    const clean = list.map(u => ({ name: String(u.name || '').replace(/\s+/g, ' ').trim().slice(0, 40), mobile: mob10(u.mobile) }));
    const badRow = clean.find(u => !u.name || !u.mobile);
    if (badRow) throw err((badRow.name || 'A row') + ': enter a name and a 10-digit Indian mobile number');
    const mobs = clean.map(u => u.mobile); if (new Set(mobs).size !== mobs.length) throw err('Two XTAPPERS have the same mobile number');
    const names = clean.map(u => nameKey(u.name)); if (new Set(names).size !== names.length) throw err('Two XTAPPERS have the same name. Add an initial to tell them apart');
    this.set('umpires', JSON.stringify(clean)); this.addLog('umpires', 'list', 'admin', clean.map(u => u.name + ' ' + u.mobile.slice(0, 2) + '******' + u.mobile.slice(-2)).join(', '));
    return { ok: true, umpires: clean.map(u => u.name) };
  }
  // the mobile number must match one on the list (the name typed is not checked; the name on the list is used)
  // wrong tries are counted per device address: 8 wrong tries in 10 minutes pauses that address for 10 minutes
  umpire(b, ip) {
    this._bad = this._bad || new Map(); const now = Date.now(), f = this._bad.get(ip) || { n: 0, t: now };
    if (now - f.t > 10 * 60000) { f.n = 0; f.t = now; }
    if (f.n >= 8) throw Object.assign(new Error('Too many wrong tries. Wait 10 minutes and try again'), { user: 1, status: 429 });
    const list = JSON.parse(this.get('umpires') || '[]');
    const mob = mob10(b && b.mobile);
    const u = mob && list.find(x => x.mobile && safeEq(mob, x.mobile));
    if (!u) { f.n++; this._bad.set(ip, f); throw Object.assign(new Error('This mobile number is not on the XTAPPERS list. Ask the admin to add you.'), { user: 1, status: 401 }); }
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
    // ---- one XTAPPER per match: the umpire holding the match is the only one who can tap or change it; another umpire can take over ----
    const holders = mid => this.sql.exec('SELECT who, ts FROM xtappers WHERE match_id=? ORDER BY ts', String(mid)).toArray();
    const holderAt = (mid, ts) => { const h = holders(mid); if (!h.length) return null; let c = h[0]; h.forEach(x => { if (x.ts <= ts) c = x; }); return c; };
    const matchName = mid => { const m = JSON.parse(this.get('fixtures_recent') || '[]').concat(JSON.parse(this.get('fixtures_live') || '[]')).find(x => String(x.id) === String(mid)); return m ? m.a.name + ' v ' + m.b.name : 'the last match'; };
    // fair play still owed: an ended match (marks still open) where this umpire was XTAPPER and has not marked both teams
    const duty = () => this.sql.exec('SELECT DISTINCT match_id FROM xtappers WHERE who=?', who).toArray().map(r => r.match_id)
      .filter(mid => +this.get('end:' + mid) && !JSON.parse(this.get('live') || '[]').includes(mid) && this.window(mid).marks
        && this.sql.exec('SELECT COUNT(DISTINCT team_id) AS n FROM fairplay WHERE match_id=? AND by=?', mid, who).toArray()[0].n < 2);
    const claim = mid => {
      const owed = duty().filter(x => x !== String(mid));
      if (owed.length) bad('Give the fair play marks for ' + matchName(owed[0]) + ' first', 428);
      this.sql.exec('INSERT INTO xtappers VALUES (?,?,?)', String(mid), who, Date.now()); this.addLog('xtapper', mid, who, '');
    };
    const mustHold = (mid, ts) => {       // tap / keeper / captain / XI / sub changes
      if (!mid) return;
      const h = holderAt(mid, Math.min(+ts || Date.now(), Date.now()));
      if (!h) return claim(mid);           // first umpire to act on a match becomes its XTAPPER
      if (h.who !== who) bad(h.who + ' is the XTAPPER for this match now. Tap "Take over" to switch.', 423);
    };
    if (fn === 'claim') {
      if (!b.matchId) bad('Match missing');
      const w = this.window(b.matchId); if (!w.taps) bad('Taps are closed for this match', 409);
      const h = holders(b.matchId).slice(-1)[0];
      if (h && h.who === who) return { ok: true, xtapper: who };
      if (h && !b.takeover) return { ok: true, heldBy: h.who, since: h.ts };
      claim(b.matchId);
      return { ok: true, xtapper: who, from: h ? h.who : null };
    }
    if (['event', 'keeper', 'captain', 'lineup', 'sub', 'unsub'].includes(fn)) mustHold(b.matchId, fn === 'event' || fn === 'sub' ? b.ts : 0);
    if (fn === 'state') {
      const sq = await this.squads();
      const pick = k => JSON.parse(this.get(k) || '[]');
      const live = pick('fixtures_live'), up = pick('fixtures_up').slice(0, 4);
      const recent = pick('fixtures_recent').filter(m => this.window(m.id).marks && !live.find(l => String(l.id) === String(m.id)));
      const matches = [...live.map(m => Object.assign({ state: 'live' }, m)), ...recent.map(m => Object.assign({ state: 'ended' }, m)), ...up.map(m => Object.assign({ state: 'upcoming' }, m))]
        .map(m => Object.assign(m, { open: this.window(m.id), xtapper: (holders(m.id).slice(-1)[0] || {}).who || null }));
      const ids = new Set(); matches.forEach(m => { ids.add(String(m.a.id)); ids.add(String(m.b.id)); });
      const players = {}; Object.entries(sq.squads || {}).forEach(([pid, p]) => { if (ids.has(String(p.t))) players[pid] = p; });
      const mine = {}, keepers = {}, captains = {}, fair = {}, lineups = {}, subs = {};
      matches.forEach(m => {
        this.sql.exec('SELECT team_id, xi, src FROM lineups WHERE match_id=?', String(m.id)).toArray().forEach(l => { lineups[m.id + ':' + l.team_id] = { xi: JSON.parse(l.xi), src: l.src }; });
        subs[m.id] = this.sql.exec('SELECT sid, ts, team_id, out_id, in_id, kind, by FROM subs WHERE match_id=? AND undone=0 ORDER BY ts', String(m.id)).toArray();
        mine[m.id] = this.sql.exec('SELECT cid, ts, player_id, team_id, code, pts, over, undone FROM events WHERE match_id=? AND by=? ORDER BY ts DESC LIMIT 60', String(m.id), who).toArray();
        this.sql.exec('SELECT team_id, player_id, by FROM keepers WHERE match_id=?', String(m.id)).toArray().forEach(k => { keepers[m.id + ':' + k.team_id] = k; });
        this.sql.exec('SELECT team_id, player_id, by FROM captains WHERE match_id=?', String(m.id)).toArray().forEach(k => { captains[m.id + ':' + k.team_id] = k; });
        this.sql.exec('SELECT team_id, spirit, clean FROM fairplay WHERE match_id=? AND by=?', String(m.id), who).toArray().forEach(f => { fair[m.id + ':' + f.team_id] = f; });
      });
      const jerseys = {}; this.sql.exec("SELECT player_id, no FROM jerseys WHERE tid=? OR tid='' ORDER BY tid", this.tid()).toArray().forEach(j => { if (players[j.player_id]) jerseys[j.player_id] = j.no; });
      // small replies for weak networks: the squad list (photos, names, jerseys) is sent only when it changed (rv),
      // and when nothing at all changed since the phone's last copy (sv) the reply is just "same"
      const roster = { players, teams: sq.teams || [], jerseys };
      const rv = hash36(JSON.stringify(roster));
      const cur = { matches, mine, keepers, captains, fair, lineups, subs, duty: duty() };
      const sv = rv + '.' + hash36(JSON.stringify(cur));
      const base = { ok: true, name: who, now: Date.now(), relayAgeSec: this.health().relayAgeSec, sv, rv };
      if (b.sv && b.sv === sv) return Object.assign(base, { same: 1 });
      return Object.assign(base, cur, b.rv === rv ? {} : roster);
    }
    if (fn === 'event') {
      const pts = POINTS[b.ev]; if (pts === undefined) bad('Unknown event');
      if (!b.cid || !b.matchId || !b.playerId) bad('Event details missing');
      if (this.sql.exec('SELECT cid FROM events WHERE cid=?', String(b.cid)).toArray().length) return { ok: true, duplicate: true };   // resent from the offline queue
      if (!this.window(b.matchId, b.ts).taps) bad('Entry is closed for this match', 409);
      if (b.ev === 'OF' && this.sql.exec("SELECT COUNT(*) AS n FROM events WHERE match_id=? AND player_id=? AND code='OF' AND undone=0", String(b.matchId), String(b.playerId)).one().n >= OF_CAP) bad('Outstanding fielding is limited to ' + OF_CAP + ' per player per match', 409);
      b.ts = Math.min(+b.ts || Date.now(), Date.now() + 5000);   // a phone clock running fast cannot stamp a tap in the future
      const role = b.role === 'sub' ? 'sub' : '';
      this.sql.exec('INSERT INTO events (cid, ts, match_id, player_id, code, pts, by, undone, team_id, over, role) VALUES (?,?,?,?,?,?,?,0,?,?,?)', String(b.cid), +b.ts || Date.now(), String(b.matchId), String(b.playerId), b.ev, pts, who, String(b.teamId || ''), String(b.over || ''), role);
      this.addLog('event', b.matchId, who, [b.cid, b.playerId, b.teamId || '', b.ev, pts, b.over || '', +b.ts || Date.now(), role].join(','));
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
      if (b.mode === 'start') {          // CricHeroes / earlier marking was wrong: this player kept from the first ball
        this.sql.exec('DELETE FROM keeper_log WHERE match_id=? AND team_id=?', String(b.matchId), String(b.teamId));
        this.sql.exec('DELETE FROM keepers WHERE match_id=? AND team_id=?', String(b.matchId), String(b.teamId));
        this.setKeeper(b.matchId, b.teamId, b.playerId, who, 0);
      } else this.setKeeper(b.matchId, b.teamId, b.playerId, who, Math.min(+b.ts || Date.now(), Date.now()));   // keeper changed during the match
      this.addLog('keeper', b.matchId, who, [b.teamId, b.playerId, b.mode === 'start' ? 'from start' : +b.ts || Date.now()].join(','));
      return { ok: true };
    }
    if (fn === 'captain') {
      if (!b.matchId || !b.teamId || !b.playerId) bad('Captain details missing');
      if (!this.window(b.matchId).marks) bad('Entry is closed for this match', 409);
      this.sql.exec('INSERT INTO captains VALUES (?,?,?,?,?) ON CONFLICT(match_id,team_id) DO UPDATE SET player_id=excluded.player_id, by=excluded.by, ts=excluded.ts', String(b.matchId), String(b.teamId), String(b.playerId), who, Date.now());
      this.addLog('captain', b.matchId, who, [b.teamId, b.playerId].join(','));
      return { ok: true };
    }
    if (fn === 'lineup') {
      if (!this.window(b.matchId).marks) bad('Entry is closed for this match', 409);
      return this.putLineup(b.matchId, b.teamId, b.xi, who);
    }
    if (fn === 'sub') {
      const kind = ['sub', 'impact', 'back'].includes(b.kind) ? b.kind : bad('Unknown change');
      if (!b.sid || !b.matchId || !b.teamId || !b.outId || !b.inId) bad('Change details missing');
      if (this.sql.exec('SELECT sid FROM subs WHERE sid=?', String(b.sid)).toArray().length) return { ok: true, duplicate: true };
      if (!this.window(b.matchId, b.ts).taps) bad('Entry is closed for this match', 409);
      this.sql.exec('INSERT INTO subs (sid, ts, match_id, team_id, out_id, in_id, kind, by) VALUES (?,?,?,?,?,?,?,?)', String(b.sid), +b.ts || Date.now(), String(b.matchId), String(b.teamId), String(b.outId), String(b.inId), kind, who);
      this.addLog('sub', b.matchId, who, [b.sid, b.teamId, b.outId, b.inId, kind].join(','));
      return { ok: true };
    }
    if (fn === 'unsub') {
      const x = this.sql.exec('SELECT sid, ts, by, match_id FROM subs WHERE sid=?', String(b.sid)).toArray()[0];
      if (!x) return { ok: true, missing: true };
      if (x.by !== who) bad('Only the umpire who made the change can undo it here', 403);
      if (Date.now() - x.ts > 3 * 60000) bad('Too late to undo here; make another change instead', 409);
      this.sql.exec('UPDATE subs SET undone=1 WHERE sid=?', x.sid); this.addLog('unsub', x.match_id, who, x.sid);
      return { ok: true };
    }
    if (fn === 'jersey') return this.putJerseys([{ id: b.playerId, no: b.no }], who);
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

  // ---------- player data for awards (category, year of birth, new to KNPL, profession, role, jersey) ----------
  putPlayers(rows) {
    if (!Array.isArray(rows) || !rows.length) throw Object.assign(new Error('No player rows given'), { user: 1, status: 400 });
    const cur = JSON.parse(this.get('pmaster') || '{}'); let n = 0; const jer = [];
    rows.forEach(r => {
      const id = String(r.id || '').trim(); if (!/^\d+$/.test(id)) return;
      const o = cur[id] || {};
      if (r.cat) o.cat = /rising/i.test(r.cat) ? 'Rising Star' : /conq/i.test(r.cat) ? 'Conqueror' : /dom/i.test(r.cat) ? 'Dominator' : String(r.cat).slice(0, 20);
      if (r.yob && /^\d{4}$/.test(String(r.yob).trim())) o.yob = +r.yob;
      if (r.newKnpl != null && r.newKnpl !== '') o.newKnpl = /^(y|yes|1|true|new)$/i.test(String(r.newKnpl).trim());
      if (r.prof) o.prof = String(r.prof).slice(0, 60);
      if (r.role) o.role = String(r.role).slice(0, 30);
      if (r.name) o.n = String(r.name).slice(0, 50);
      cur[id] = o; n++;
      if (r.jersey != null && String(r.jersey).trim()) jer.push({ id, no: r.jersey });
    });
    if (!n) throw Object.assign(new Error('Rows need a CricHeroes ID'), { user: 1, status: 400 });
    this.set('pmaster', JSON.stringify(cur)); this.addLog('players', 'master', 'admin', JSON.stringify(rows.slice(0, 400)));
    if (jer.length) this.putJerseys(jer, 'admin');
    return { ok: true, saved: n, jerseys: jer.length };
  }

  // KNPL Player Card (registration Sheet): year/month of birth, professions, role, category, new to KNPL, jersey.
  // Pulled every 30 minutes (or on demand from the Podium). Keyed by the CricHeroes ID the player uses in KNPL-7.
  async syncProfiles(force) {
    if (!this.env.PROFILE_URL || !this.env.PROFILE_SECRET) return { ok: false, error: 'Player Card link is not set (PROFILE_URL / PROFILE_SECRET)' };
    if (!force && Date.now() - (+this.get('profile_sync') || 0) < 30 * 60000) return { ok: true, skipped: true };
    this.set('profile_sync', Date.now());
    const r = await fetch(this.env.PROFILE_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ fn: 'awardsExport', args: { secret: String(this.env.PROFILE_SECRET).trim() } }), redirect: 'follow' });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) { this.set('profile_sync_err', j.error || 'HTTP ' + r.status); this.set('profile_sync', Date.now() - 28 * 60000); return { ok: false, error: 'Player Card: ' + (j.error || 'HTTP ' + r.status) }; }
    const cur = JSON.parse(this.get('pmaster') || '{}'); let n = 0, noCh = 0; const jer = [];
    (j.result.players || []).forEach(p => {
      const ids = [p.ch, ...(p.chAll || [])].map(x => String(x || '').trim()).filter(x => /^\d+$/.test(x));
      if (!ids.length) { noCh++; return; }
      ids.forEach((id, k) => {
        const o = cur[id] || {};
        Object.assign(o, { n: o.n || titleCase(p.name), reg: p.reg, src: 'Player Card' });
        if (p.yob) o.yob = +p.yob; if (p.month) o.month = +p.month;
        o.prof = [p.prof, p.sub].filter(Boolean).join(' | ');
        if (p.role) o.role = p.role; if (p.cat) o.cat = /rising/i.test(p.cat) ? 'Rising Star' : /conq/i.test(p.cat) ? 'Conqueror' : /dom/i.test(p.cat) ? 'Dominator' : p.cat;
        o.newKnpl = !!p.newKnpl; o.knplSeasons = p.knplSeasons || '';
        cur[id] = o; if (k === 0) { n++; if (p.jersey) jer.push({ id, no: p.jersey }); }
      });
    });
    this.set('pmaster', JSON.stringify(cur)); this.set('profile_sync_ok', Date.now()); this.sql.exec("DELETE FROM kv WHERE k='profile_sync_err'");
    if (jer.length) { try { this.putJerseys(jer, 'Player Card'); } catch (e) { } }
    this.addLog('players', 'player-card', 'sync', JSON.stringify({ players: n, noCh, jerseys: jer.length, at: j.result.at }));
    return { ok: true, players: n, withoutCricHeroesId: noCh, jerseys: jer.length };
  }

  // everything the award rules need, gathered from the store
  async awardData() {
    const matches = [];
    for (const r of this.sql.exec('SELECT gz FROM matches').toArray()) { try { matches.push(JSON.parse(await gunzip(r.gz))); } catch (e) { } }
    const mvp = {}; this.sql.exec('SELECT * FROM mvp').toArray().forEach(r => { (mvp[r.match_id] = mvp[r.match_id] || {})[r.player_id] = { bat: r.bat, bowl: r.bowl, field: r.field, total: r.total, team: r.team, name: r.name, src: r.src }; });
    const keepers = {}; this.sql.exec('SELECT match_id, team_id, player_id FROM keepers').toArray().forEach(k => { keepers[k.match_id + ':' + k.team_id] = k.player_id; });
    const keeperLog = {}; this.sql.exec('SELECT match_id, team_id, player_id, ts FROM keeper_log ORDER BY ts').toArray().forEach(k => { (keeperLog[k.match_id + ':' + k.team_id] = keeperLog[k.match_id + ':' + k.team_id] || []).push({ id: k.player_id, ts: k.ts }); });
    const captains = {}; this.sql.exec('SELECT match_id, team_id, player_id FROM captains').toArray().forEach(k => { captains[k.match_id + ':' + k.team_id] = k.player_id; });
    const lineups = {}; this.sql.exec('SELECT match_id, team_id, xi FROM lineups').toArray().forEach(l => { lineups[l.match_id + ':' + l.team_id] = JSON.parse(l.xi); });
    const sq = await this.squads(); const src = this.tcfg().sources || {};
    const pm = src.player === false ? {} : JSON.parse(this.get('pmaster') || '{}');
    if (src.categories === false || src.history === false) Object.values(pm).forEach(q => { if (src.categories === false) delete q.cat; if (src.history === false) delete q.newKnpl; });
    const players = {}; Object.entries(sq.squads || {}).forEach(([id, q]) => { players[id] = Object.assign({ n: q.n, t: q.t }, pm[id] || {}); });
    Object.entries(pm).forEach(([id, q]) => { if (!players[id]) players[id] = q; });
    return {
      matches, mvp, keepers, keeperLog, captains, lineups, players, teams: sq.teams || [],
      events: this.sql.exec('SELECT cid, match_id, player_id, team_id, code, pts, role, by, ts, over FROM events WHERE undone=0').toArray(),
      subs: this.sql.exec('SELECT match_id, team_id, out_id, in_id, kind FROM subs WHERE undone=0').toArray(),
      fair: this.sql.exec('SELECT match_id, team_id, by, spirit, clean FROM fairplay').toArray(),
      teamInputs: src.captain === false ? {} : JSON.parse(this.get('teaminputs') || '{}'),
    };
  }

  // ---------- TENVOX Dream XI (live contest): pick 12 from the two squads under a Skill Rating cap, Captain 2x,
  // points = CricHeroes match MVP points. Picks lock when the match starts. Same rules as the practice page.
  dxRules() { return { XI: 12, MIN_SIDE: 3, MAX_SIDE: 9, CAP_PCT: 0.8, C: 2 }; }
  async dxSR() {          // Skill Rating per CricHeroes player: Player Card (CricHeroes id -> Reg ID) + the Dream XI players list (Reg ID -> SR)
    let c = this._dxsr; const kv = c ? null : JSON.parse(this.get('dx_sr') || 'null');
    if (!c && kv) c = this._dxsr = kv;
    if (!c || Date.now() - c.at > 6 * 3600000) {
      try { const r = await fetch('https://knplseason7.github.io/knpl7/paw-picks/data/players.json', { cf: { cacheTtl: 3600 } }); const L = await r.json(); const m = {}; L.forEach(x => { m[String(x.id).padStart(4, '0')] = +x.sr || 30; }); c = this._dxsr = { at: Date.now(), m }; this.set('dx_sr', JSON.stringify(c)); }
      catch (e) { if (!c) c = { at: 0, m: {} }; }
    }
    const pm = JSON.parse(this.get('pmaster') || '{}');
    return id => { const reg = pm[id] && pm[id].reg; return reg && c.m[String(reg).padStart(4, '0')] || 30; };
  }
  dxFixtures() {
    const pick = k => JSON.parse(this.get(k) || '[]'), live = pick('fixtures_live'), now = Date.now(), recent = new Set(pick('fixtures_recent').map(m => String(m.id)));
    const st = m => live.some(l => String(l.id) === String(m.id)) ? 'locked' : (+this.get('end:' + m.id) || recent.has(String(m.id)) ? 'done' : (m.start && Date.parse(m.start) <= now ? 'locked' : 'open'));
    const all = [...live, ...pick('fixtures_up'), ...pick('fixtures_recent')]; const seen = new Set();
    return all.filter(m => !seen.has(String(m.id)) && seen.add(String(m.id))).map(m => ({ id: String(m.id), round: m.round || '', start: m.start || '', a: { id: String(m.a.id), name: m.a.name, logo: m.a.logo || '' }, b: { id: String(m.b.id), name: m.b.name, logo: m.b.logo || '' }, state: st(m) }));
  }
  async dxPool(m, sr) {
    const sq = await this.squads(), R = this.dxRules();
    const players = Object.entries(sq.squads || {}).filter(([, q]) => String(q.t) === m.a.id || String(q.t) === m.b.id).map(([id, q]) => ({ id: String(id), n: q.n, t: String(q.t), p: q.p || '', sr: sr(id) }));
    const srs = players.map(x => x.sr).sort((x, y) => y - x), top = srs.slice(0, R.XI).reduce((a, b) => a + b, 0), low = srs.slice(-R.XI).reduce((a, b) => a + b, 0);
    // 80% of the best possible XI, but never below what the 12 lowest-rated players need (an XI must always be possible)
    return { players, cap: Math.max(Math.round(top * R.CAP_PCT / 5) * 5, Math.ceil((low + 10) / 5) * 5) };
  }
  dxScore(matchId, xi, c) {
    const rows = this.sql.exec('SELECT player_id, total FROM mvp WHERE match_id=?', String(matchId)).toArray(); if (!rows.length) return null;
    const v = {}; rows.forEach(r => { v[String(r.player_id)] = +r.total || 0; }); const R = this.dxRules();
    const out = xi.map(id => { const base = v[id] || 0, mult = id === c ? R.C : 1; return { id, base, mult, pts: Math.round(base * mult * 100) / 100 }; });
    return { rows: out, total: Math.round(out.reduce((a, r) => a + r.pts, 0) * 100) / 100 };
  }
  async dxBoard() {
    if (this._dxb && Date.now() - this._dxb.at < 30000) return this._dxb.out;
    const users = {}; this.sql.exec('SELECT mobile, name FROM dx_users').toArray().forEach(u => { users[u.mobile] = { name: u.name, pts: 0, played: 0 }; });
    const scored = new Set(this.sql.exec('SELECT DISTINCT match_id FROM mvp').toArray().map(r => String(r.match_id)));
    this.sql.exec('SELECT mobile, match_id, xi, c FROM dx_picks').toArray().forEach(p => { const u = users[p.mobile]; if (!u || !scored.has(String(p.match_id))) return; const s = this.dxScore(p.match_id, JSON.parse(p.xi), p.c); if (s) { u.pts += s.total; u.played++; } });
    const list = Object.values(users).filter(u => u.played).sort((x, y) => y.pts - x.pts || x.name.localeCompare(y.name));
    let rank = 0, prev = null; const rows = list.slice(0, 50).map((u, i) => { if (u.pts !== prev) { rank = i + 1; prev = u.pts; } return { rank, name: u.name, pts: Math.round(u.pts * 10) / 10, played: u.played }; });
    const out = { ok: true, updated: Date.now(), players: Object.keys(users).length, rows };
    this._dxb = { at: Date.now(), out }; return out;
  }
  async dx(fn, b, ip) {
    const bad = (m, st) => { throw Object.assign(new Error(m), { user: 1, status: st || 400 }); };
    const mob = mob10(b.mobile); if (!mob) bad('Enter your 10-digit mobile number');
    const pin = String(b.pin || '').trim(); if (!/^\d{4}$/.test(pin)) bad('Enter a 4-digit PIN');
    this._dxbad = this._dxbad || new Map(); const f = this._dxbad.get(ip) || { n: 0, t: Date.now() }; if (Date.now() - f.t > 600000) { f.n = 0; f.t = Date.now(); }
    if (f.n >= 10) bad('Too many wrong PINs. Wait 10 minutes and try again', 429);
    const h = await sha('dx|' + mob + '|' + pin);
    let u = this.sql.exec('SELECT mobile, name, pin FROM dx_users WHERE mobile=?', mob).toArray()[0];
    if (!u) {
      if (fn !== 'join') bad('Sign in first', 401);
      const name = String(b.name || '').replace(/\s+/g, ' ').trim().slice(0, 30); if (name.length < 2) bad('Enter your name');
      this.sql.exec('INSERT INTO dx_users VALUES (?,?,?,?)', mob, name, h, Date.now()); this.addLog('dx-join', mob.slice(-4), name, '');
      u = { mobile: mob, name, pin: h };
    } else if (u.pin !== h) { f.n++; this._dxbad.set(ip, f); bad('Wrong PIN for this mobile number', 401); }
    if (fn === 'join') return { ok: true, name: u.name };
    const R = this.dxRules(), sr = await this.dxSR(), fx = this.dxFixtures();
    if (fn === 'state') {
      const mine = {}; this.sql.exec('SELECT match_id, xi, c FROM dx_picks WHERE mobile=?', mob).toArray().forEach(p => { mine[p.match_id] = { xi: JSON.parse(p.xi), c: p.c }; });
      const matches = [];
      for (const m of fx) {
        const my = mine[m.id], o = Object.assign({}, m, { mine: my || null });
        if (m.state === 'open' || my) Object.assign(o, await this.dxPool(m, sr));
        if (my) o.score = this.dxScore(m.id, my.xi, my.c);
        matches.push(o);
      }
      return { ok: true, name: u.name, rules: R, matches };
    }
    if (fn === 'pick') {
      const m = fx.find(x => x.id === String(b.matchId)) || bad('Match not found');
      if (m.state !== 'open') bad('Picks are locked: this match has started', 409);
      const { players, cap } = await this.dxPool(m, sr), P = {}; players.forEach(x => { P[x.id] = x; });
      const xi = [...new Set((b.xi || []).map(String))], c = String(b.c || '');
      if (xi.length !== R.XI) bad('Pick ' + R.XI + ' players');
      if (xi.some(id => !P[id])) bad('A picked player is not in these two squads');
      const used = xi.reduce((a, id) => a + P[id].sr, 0); if (used > cap) bad('Your XI is over the Skill Rating cap (' + used + ' / ' + cap + ')');
      for (const t of [m.a, m.b]) { const n = xi.filter(id => P[id].t === t.id).length; if (n < R.MIN_SIDE || n > R.MAX_SIDE) bad('Pick ' + R.MIN_SIDE + ' to ' + R.MAX_SIDE + ' players from ' + t.name); }
      if (!xi.includes(c)) bad('Choose your Captain');
      this.sql.exec('INSERT INTO dx_picks VALUES (?,?,?,?,?) ON CONFLICT(mobile,match_id) DO UPDATE SET xi=excluded.xi, c=excluded.c, ts=excluded.ts', mob, m.id, JSON.stringify(xi), c, Date.now());
      this.addLog('dx-pick', m.id, u.name, mob.slice(-4) + ':' + xi.join(',') + '|c=' + c);
      return { ok: true, saved: true };
    }
    bad('Not found', 404);
  }

  // ---------- tournament settings (KNPL keeps its original store and settings) ----------
  tcfg() { const c = this.get('tcfg'); return c ? JSON.parse(c) : KNPL_CFG; }
  isKnpl() { return this.tcfg().type === 'knpl'; }
  awardOn(name) {
    const c = this.tcfg(), a = (c.awards || {})[name], s = c.sources || {};
    if (a && a.on === false) return false;
    const need = NEEDS[name];
    if (need === 'knpl') return c.type === 'knpl';
    return !(need && s[need] === false);
  }
  labels() { const c = this.tcfg(), o = {}; ALL_AWARDS.forEach(n => { const a = (c.awards || {})[n]; o[n] = (a && a.label) || (c.type !== 'knpl' && n === 'Russet Cap XI' ? 'Team of the Tournament' : n === 'Gentleman Award' ? (c.type === 'knpl' ? 'Gentleman of KNPL-' + (c.season || '7') : 'Gentleman of ' + (c.name || 'the Tournament')) : n); }); return o; }
  publicCfg() {
    const c = this.tcfg(), logo = this.get('logo');
    return { ok: true, id: c.id || 'knpl', type: c.type, name: c.name, season: c.season, org: c.org, theme: c.theme || '#18C97A', chLink: c.chLink || '', sources: c.sources || {},
      logo: logo ? '/public/logo?v=' + hash36(logo) : '', awards: ALL_AWARDS.filter(n => this.awardOn(n)), labels: this.labels() };
  }
  setCfg(b) {
    const bad = m => { throw Object.assign(new Error(m), { user: 1, status: 400 }); };
    const c = b.cfg || bad('Settings missing'); const txt = v => String(v == null ? '' : v).trim().slice(0, 80);
    if (!txt(c.name)) bad('Give the tournament a name');
    const src = Object.assign({ cricheroes: true, xtap: true, player: false, jersey: false, history: false, categories: false, captain: false }, c.sources || {}, { cricheroes: true });
    const awards = {}; Object.entries(c.awards || {}).forEach(([n, a]) => { if (ALL_AWARDS.includes(n)) awards[n] = { on: a.on !== false, label: txt(a.label) || '' }; });
    const cfg = { id: txt(c.id), type: c.type === 'knpl' ? 'knpl' : 'other', name: txt(c.name), season: txt(c.season), org: txt(c.org), theme: /^#[0-9a-f]{6}$/i.test(c.theme || '') ? c.theme : '#18C97A', chLink: txt(c.chLink).slice(0, 200) || String(c.chLink || '').trim().slice(0, 200), sources: src, awards, updated: Date.now() };
    if (cfg.type === 'knpl') bad('KNPL keeps its own settings');
    this.set('tcfg', JSON.stringify(cfg));
    if (typeof b.logo === 'string') { if (!b.logo) this.sql.exec("DELETE FROM kv WHERE k='logo'"); else { if (!/^data:image\/(png|jpeg|webp);base64,/.test(b.logo) || b.logo.length > 400000) bad('Logo must be a PNG/JPG under 300 KB'); this.set('logo', b.logo); } }
    this.addLog('tcfg', cfg.id || 'tournament', 'admin', cfg.name + ' ' + cfg.season);
    return Object.assign({ ok: true }, this.publicCfg());
  }
  // list of Non-KNPL tournaments (kept in the 'registry' store)
  registryOp(b) {
    let list = JSON.parse(this.get('list') || '[]');
    if (b.upsert && b.upsert.id) { list = list.filter(x => x.id !== b.upsert.id); list.unshift(b.upsert); this.set('list', JSON.stringify(list)); }
    if (b.remove) { list = list.filter(x => x.id !== b.remove); this.set('list', JSON.stringify(list)); }
    return { ok: true, list };
  }
  list() { return JSON.parse(this.get('list') || '[]'); }
  // only the awards switched on, with this tournament's names for them
  shape(out) {
    const on = n => this.awardOn(n);
    out.matches.forEach(m => { m.awards = m.awards.filter(a => on(a.award)); });
    Object.keys(out.season).forEach(k => { if (!on(k)) delete out.season[k]; });
    if (!on('Russet Cap XI')) out.russet = [];
    const off = ALL_AWARDS.filter(n => !on(n));
    out.notes = (out.notes || []).filter(n => !off.some(a => n.includes(a)) && !(off.includes('Unsung Hero') && /Rising Star|categories/.test(n)) && !(off.includes('Emerging Player') && /Emerging|new to KNPL/.test(n)) && !(off.includes('Kayika Sreshta') && /Kayika|profession/.test(n)) && !(off.includes('Best Captain') && /Captain/.test(n)));
    out.labels = this.labels(); out.tcfg = this.publicCfg();
    out.notes = out.notes.map(n => Object.entries(out.labels).reduce((t, [k, v]) => k !== v ? t.split(k).join(v) : t, n));
    return out;
  }
  calc(D, cfg) { return this.shape(computeAwards(D, this.isKnpl() ? cfg : Object.assign({}, cfg, { rsmRound: '(?!)' }))); }

  // ---------- Awards Podium: compute, two-person check, publish, corrections ----------
  async podium(fn, b) {
    const bad = (m, st) => { throw Object.assign(new Error(m), { user: 1, status: st || 400 }); };
    const who = String(b.by || '').trim().slice(0, 30); if (!who) bad('Enter your name first');
    const cfg = JSON.parse(this.get('awardcfg') || '{}');
    if (fn === 'compute') {
      const D = await this.awardData(); const out = this.calc(D, cfg);
      out.checks = JSON.parse(this.get('checks') || '{}'); out.pub = this.pubIndex(); out.config = Object.assign({}, CONFIG, cfg);
      out.data = { matches: D.matches.length, mvpMatches: Object.keys(D.mvp).length, events: D.events.length, fair: D.fair.length, players: Object.keys(D.players).length, withCategory: Object.values(D.players).filter(p => p.cat).length };
      out.teams = D.teams;
      const sq = await this.squads(); out.photos = {}; out.players.forEach(p => { const q = (sq.squads || {})[p.id]; if (q && q.p) out.photos[p.id] = q.p; });
      out.jerseys = {}; this.sql.exec("SELECT player_id, no FROM jerseys WHERE tid=? OR tid='' ORDER BY tid", this.tid()).toArray().forEach(j => { out.jerseys[j.player_id] = j.no; });
      out.log = this.sql.exec('SELECT seq, ts, kind, ref, by FROM log ORDER BY seq DESC LIMIT 60').toArray();
      out.health = this.health();
      out.profileSync = { ok: +this.get('profile_sync_ok') || null, err: this.get('profile_sync_err') || '', linked: !!(this.env.PROFILE_URL && this.env.PROFILE_SECRET) };
      return Object.assign({ ok: true }, out);
    }
    if (fn === 'check' || fn === 'publish') {
      const key = b.scope === 'season' ? 'season' : 'match:' + String(b.matchId || bad('Match missing'));
      const checks = JSON.parse(this.get('checks') || '{}'); const c = checks[key] || {};
      const D = await this.awardData(); const out = this.calc(D, cfg);
      const snap = b.scope === 'season' ? { season: out.season, russet: out.russet } : out.matches.find(m => m.matchId === String(b.matchId)) || bad('No such match');
      const h = await sha(JSON.stringify(snap));
      if (fn === 'check') {
        checks[key] = { by: who, at: Date.now(), hash: h }; this.set('checks', JSON.stringify(checks)); this.addLog('check', key, who, h);
        return { ok: true, checkedBy: who, hash: h };
      }
      if (!c.by) bad('First check: someone must verify these results before publishing');
      if (c.by.toLowerCase() === who.toLowerCase()) bad('Two-person check: the publisher must be a different person from ' + c.by, 409);
      if (c.hash !== h) bad('The results changed after ' + c.by + ' checked them. Ask for a fresh check', 409);
      const pub = { at: Date.now(), checkedBy: c.by, publishedBy: who, data: snap };
      this.set('pub:' + key, JSON.stringify(pub)); this.addLog('publish', key, who, JSON.stringify({ checkedBy: c.by, h }));
      return { ok: true, published: key };
    }
    if (fn === 'sync-profiles') { if (!this.isKnpl()) bad('Player Card data is for KNPL only'); return await this.syncProfiles(true); }
    if (fn === 'unpublish') { const key = b.scope === 'season' ? 'season' : 'match:' + b.matchId; this.sql.exec('DELETE FROM kv WHERE k=?', 'pub:' + key); this.addLog('unpublish', key, who, String(b.reason || '')); return { ok: true }; }
    if (fn === 'events') {
      const events = this.sql.exec('SELECT cid, ts, match_id, player_id, team_id, code, pts, by, undone, role, over FROM events WHERE match_id=? ORDER BY ts', String(b.matchId)).toArray();
      let checks = {};
      try {
        const g = await this.getMatch(b.matchId);
        if (g.ok && (g.match.scorecard || []).length) {
          const sq = await this.squads(), mv = {}; this.sql.exec('SELECT player_id, name FROM mvp WHERE match_id=?', String(b.matchId)).toArray().forEach(r => { mv[r.player_id] = r.name; });
          checks = tapCheck(g.match, events, id => ((sq.squads || {})[id] || {}).n || mv[id] || id);
        }
      } catch (e) { }
      return { ok: true, events, checks };
    }
    // corrections, always with a reason, always logged
    const reason = String(b.reason || '').trim(); if (!reason) bad('Give a reason for the correction');
    if (fn === 'keeper') { this.setKeeper(b.matchId, b.teamId, b.playerId, 'admin:' + who, +b.ts || Date.now()); this.addLog('fix-keeper', b.matchId, who, [b.teamId, b.playerId, reason].join('|')); return { ok: true }; }
    if (fn === 'event-undo') { this.sql.exec('UPDATE events SET undone=? WHERE cid=?', b.restore ? 0 : 1, String(b.cid)); this.addLog('fix-event', b.cid, who, (b.restore ? 'restore|' : 'remove|') + reason); return { ok: true }; }
    if (fn === 'event-add') { const pts = POINTS[b.ev]; if (pts === undefined) bad('Unknown event'); const cid = 'adm' + Date.now().toString(36); this.sql.exec('INSERT INTO events (cid, ts, match_id, player_id, code, pts, by, undone, team_id, over, role) VALUES (?,?,?,?,?,?,?,0,?,?,?)', cid, Date.now(), String(b.matchId), String(b.playerId), b.ev, pts, 'admin:' + who, String(b.teamId || ''), '', ''); this.addLog('fix-event', b.matchId, who, ['add', cid, b.playerId, b.ev, reason].join('|')); return { ok: true, cid }; }
    if (fn === 'mvp') { const r = this.putMvp(b.matchId, b.rows, 'manual', 'admin:' + who); this.addLog('fix-mvp', b.matchId, who, reason); return r; }
    if (fn === 'config') { this.set('awardcfg', JSON.stringify(b.config || {})); this.addLog('config', 'awards', who, JSON.stringify(b.config || {}) + '|' + reason); return { ok: true }; }
    if (fn === 'teaminputs') { this.set('teaminputs', JSON.stringify(b.inputs || {})); this.addLog('teaminputs', 'captain', who, JSON.stringify(b.inputs || {}) + '|' + reason); return { ok: true }; }
    bad('Not found', 404);
  }
  pubIndex() { const o = {}; this.sql.exec("SELECT k, v FROM kv WHERE k LIKE 'pub:%'").toArray().forEach(r => { const v = JSON.parse(r.v); o[r.k.slice(4)] = { at: v.at, checkedBy: v.checkedBy, publishedBy: v.publishedBy }; }); return o; }
  async published(matchId) {
    const rows = this.sql.exec("SELECT k, v FROM kv WHERE k LIKE 'pub:%'").toArray().map(r => [r.k.slice(4), JSON.parse(r.v)]);
    const out = { ok: true, tournament: JSON.parse(this.get('tournament') || '{}'), cfg: this.publicCfg(), matches: [], season: null };
    rows.forEach(([k, v]) => { if (k === 'season') out.season = Object.assign({ at: v.at }, v.data); else if (!matchId || k === 'match:' + matchId) out.matches.push(Object.assign({ at: v.at }, v.data)); });
    out.matches.sort((a, b) => b.at - a.at);
    // photos of the winners only (small), for the public award cards
    const ids = new Set(); out.matches.forEach(m => (m.awards || []).forEach(a => ids.add(String(a.id))));
    if (out.season) { Object.values(out.season.season || {}).forEach(l => (l || []).slice(0, 3).forEach(x => ids.add(String(x.id)))); (out.season.russet || []).forEach(x => ids.add(String(x.id))); }
    const sq = await this.squads(); out.photos = {}; ids.forEach(id => { const q = (sq.squads || {})[id]; if (q && q.p) out.photos[id] = q.p; });
    out.labels = this.labels();
    return out;
  }

  // every keeper change is kept with its time, so keeping credit and debit go to whoever was keeping at that moment
  setKeeper(matchId, teamId, playerId, by, ts) {
    const m = String(matchId), t = String(teamId), p = String(playerId), at = ts === 0 ? 0 : (+ts || Date.now());
    const cur = this.sql.exec('SELECT player_id, by FROM keepers WHERE match_id=? AND team_id=?', m, t).toArray()[0];
    if (cur && cur.player_id === p) {      // same player: an umpire confirming the CricHeroes keeper locks it (later CricHeroes changes no longer move it)
      if (cur.by === 'CricHeroes' && by !== 'CricHeroes') this.sql.exec('UPDATE keepers SET by=? WHERE match_id=? AND team_id=?', by, m, t);
      return;
    }
    this.sql.exec('INSERT INTO keepers VALUES (?,?,?,?,?) ON CONFLICT(match_id,team_id) DO UPDATE SET player_id=excluded.player_id, by=excluded.by, ts=excluded.ts', m, t, p, by, at);
    this.sql.exec('INSERT INTO keeper_log VALUES (?,?,?,?,?)', m, t, p, by, at);
  }
  tid() { try { return String(JSON.parse(this.get('tournament') || '{}').id || ''); } catch (e) { return ''; } }
  // Playing XI for one team in one match: [{id, role}] (role: c, wk, wkc or ''). An umpire's XI is never replaced by the relay's.
  putLineup(matchId, teamId, xi, by) {
    if (!matchId || !teamId || !Array.isArray(xi) || xi.length < 2 || xi.length > 16) throw Object.assign(new Error('Playing XI needs 2 to 16 players'), { user: 1, status: 400 });
    const list = xi.map(p => ({ id: String(p.id || p), role: ['c', 'wk', 'wkc'].includes(p.role) ? p.role : '' }));
    const cur = this.sql.exec('SELECT xi, src FROM lineups WHERE match_id=? AND team_id=?', String(matchId), String(teamId)).toArray()[0];
    if (by === 'relay' && cur && cur.src !== 'relay') return { ok: true, kept: 'umpire' };
    const text = JSON.stringify(list);
    if (cur && cur.xi === text) return { ok: true, unchanged: true };
    this.sql.exec('INSERT INTO lineups VALUES (?,?,?,?,?) ON CONFLICT(match_id,team_id) DO UPDATE SET xi=excluded.xi, src=excluded.src, ts=excluded.ts', String(matchId), String(teamId), text, by, Date.now());
    this.addLog('lineup', matchId, by, teamId + ':' + list.map(p => p.id + (p.role ? '/' + p.role : '')).join(','));
    // XTAP first, CricHeroes otherwise: the keeper marked on CricHeroes is used (and follows CricHeroes changes)
    // until an umpire marks a keeper in XTAP; from then on the umpire's marking stands
    const wk = list.find(p => p.role === 'wk' || p.role === 'wkc');
    const k = this.sql.exec('SELECT player_id, by FROM keepers WHERE match_id=? AND team_id=?', String(matchId), String(teamId)).toArray()[0];
    if (wk && by === 'relay' && (!k || (k.by === 'CricHeroes' && k.player_id !== wk.id))) this.setKeeper(matchId, teamId, wk.id, 'CricHeroes', k ? Date.now() : 0);
    return { ok: true, stored: true };
  }
  // Jersey numbers are kept per player for the whole tournament
  putJerseys(rows, by) {
    if (!Array.isArray(rows) || !rows.length) throw Object.assign(new Error('No jersey numbers given'), { user: 1, status: 400 });
    const tid = this.tid(); let n = 0;
    rows.forEach(r => {
      const id = String(r.id || '').trim(), no = String(r.no == null ? '' : r.no).trim().slice(0, 4);
      if (!/^\d+$/.test(id) || !/^[0-9A-Za-z]{1,4}$/.test(no)) return;
      this.sql.exec('INSERT INTO jerseys VALUES (?,?,?,?,?) ON CONFLICT(tid,player_id) DO UPDATE SET no=excluded.no, by=excluded.by, ts=excluded.ts', tid, id, no, by, Date.now()); n++;
    });
    if (!n) throw Object.assign(new Error('Jersey numbers must be up to 4 letters or digits'), { user: 1, status: 400 });
    this.addLog('jersey', tid || '-', by, rows.slice(0, 400).map(r => r.id + ':' + r.no).join(','));
    return { ok: true, saved: n };
  }

  health() {
    const n = t => this.sql.exec(`SELECT COUNT(*) c FROM ${t}`).one().c;
    const beat = +this.get('relay_beat') || 0;
    return { ok: true, service: 'TENVOX Award Engine', version: VERSION, matches: n('matches'), mvpRows: n('mvp'), events: n('events'), logRows: n('log'),
      unsynced: this.sql.exec('SELECT COUNT(*) c FROM log WHERE synced=0').one().c, relayAgeSec: beat ? Math.round((Date.now() - beat) / 1000) : null,
      lastSheetSync: +this.get('sheet_sync') || null, bytes: this.ctx.storage.sql.databaseSize,
      playerCard: { lastSync: +this.get('profile_sync_ok') || null, error: this.get('profile_sync_err') || null, players: Object.keys(JSON.parse(this.get('pmaster') || '{}')).length } };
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
