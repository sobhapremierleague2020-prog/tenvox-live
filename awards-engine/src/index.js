// TENVOX Award Engine store: receives data from the TENVOX Relay (CricHeroes) and TENVOX XTAP (umpires),
// keeps every record (append-only log), and copies new records to the Google Sheet every 2 minutes.
import { DurableObject } from 'cloudflare:workers';

const VERSION = '0.2.0';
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
    `);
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
      if (p === '/relay/beat') { this.relayAuth(body); this.set('relay_beat', Date.now()); if (body.tournament) this.set('tournament', JSON.stringify(body.tournament)); return json({ ok: true }); }
      // what the engine already holds, so a restarted relay doesn't resend everything
      if (p === '/relay/have') {
        this.relayAuth(body);
        const matches = {}; this.sql.exec('SELECT id, hash FROM matches').toArray().forEach(r => { matches[r.id] = r.hash; });
        const mvp = {}; this.sql.exec("SELECT match_id, COUNT(*) c FROM mvp WHERE src='cricheroes' GROUP BY match_id").toArray().forEach(r => { mvp[r.match_id] = r.c; });
        return json({ ok: true, matches, mvp });
      }
      if (p === '/relay/match') { this.relayAuth(body); return json(await this.putMatch(body.match)); }
      if (p === '/relay/mvp') { this.relayAuth(body); return json(this.putMvp(body.matchId, body.rows, 'cricheroes', 'relay')); }
      // ---- admin ----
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
