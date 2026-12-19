// TENVOX Award Engine: the KNPL-7 award rules as one pure calculation.
// Input is everything the engine holds (matches from the relay, CricHeroes MVP, XTAP taps, keepers, Playing XIs,
// fair play marks, player data); output is every award with its full breakdown, so the Podium can show why.
// Weights and settings live in CONFIG and can be changed by the admin without touching this code.

export const CONFIG = {
  minMatches: 3,                          // season awards: at least 3 matches
  honour: { pts: 1, capPerMatch: 2 },     // XHONOUR: every moment is recorded; each adds +1 to the team's Fair Play in that match, at most +2 per match
  refPerf: 16, refTop: 3, refBoost: 1.05, // Skill Rating references: Performance = top 16 average, Win-Impact / Awards / Field = top 3 average, each x1.05
  matchAwardPts: { star: 5, starFinal: 8, gameChanger: 3, salute: 2, risingStar: 2 },   // points each match award adds to the Awards part
  starOfMatch: { mvp: 60, win: 20, field: 20, fallbackMvp: 50, fallbackWin: 50 },
  starOfLeague: { perf: 40, win: 30, awards: 10, cons: 10, field: 10 },
  bestBatBowl: { perf: 40, win: 40, awards: 10, cons: 10, guardTop: 5 },
  fielder: { mvp: 40, events: 60, minKeeperMatches: 3 },
  emerging: { perf: 60, win: 10, awards: 10, cons: 10, field: 10 },   // new to KNPL; no birth-year cutoff; the younger player wins a tie
  unsung: { perf: 40, win: 40, field: 20 },
  captain: { over: 40, results: 25, mvp: 20, discipline: 15 },
  economyMinBalls: 36,                    // Best Economy: at least 6 overs bowled
  rsmRound: '^round ?1$|rsm',             // which round is the RSM match (Rising Star of the Match)
  semiRound: 'semi', finalRound: '^final$',
  kayikaProfession: 'priest|thantri|tantri|pooja',
  russet: { open: 2, middle: 3, keeper: 1, all: 2, bowl: 3 },
};

const num = v => (isFinite(+v) ? +v : 0);
const sum = (a, f) => a.reduce((s, x) => s + (f ? f(x) : x), 0);
const balls = o => { const [a, b] = String(o || '0').split('.'); return num(a) * 6 + num(b); };
const r2 = v => Math.round(v * 100) / 100;
const byDesc = (f, ...tb) => (x, y) => { const d = f(y) - f(x); if (d) return d; for (const t of tb) { const e = t(y) - t(x); if (e) return e; } return String(x.id).localeCompare(String(y.id)); };

export const HONOUR = { XW: 'The Walk', XR: 'Rope Truth', XC: 'Clean Call', XA: 'The Recall' };   // XHONOUR moments (no field points)

// ---------- XTAP +3 taps checked against the CricHeroes scorecard ----------
// A Great catch must match a catch by that fielder, a Direct-hit run-out a run-out naming that fielder,
// and when both overs are known the dismissal must fall within 2 overs of the tap. Anything else is flagged
// for the admin; nothing is removed automatically.
const nmz = s => String(s || '').toLowerCase().replace(/[†*]/g, '').replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
export function sameName(a, b) {
  a = nmz(a); b = nmz(b); if (!a || !b) return false; if (a === b) return true;
  const A = a.replace(/\d+/g, '').trim(), B = b.replace(/\d+/g, '').trim();
  if (A && A === B) return true;
  if (A.length >= 3 && B.length >= 3 && (A.startsWith(B + ' ') || B.startsWith(A + ' '))) return true;
  const fa = A.split(' ')[0], fb = B.split(' ')[0];
  return fa.length >= 3 && fa === fb;
}
export function dismissals(m) {
  const out = [], A = String(m.a && m.a.id), B = String(m.b && m.b.id);
  (m.scorecard || []).forEach(inn => {
    const bt = String(inn.teamId), ft = bt === A ? B : A, fow = [];
    String(inn.fow || '').replace(/\d+-\d+\s*\(([^,()]+?),\s*([\d.]+)\s*ov\)/gi, (_, n, o) => { fow.push({ n, o }); return ''; });
    (inn.batting || []).forEach(x => {
      const t = String(x.out || '').trim(); let kind = '', f = [];
      let r;
      if ((r = t.match(/^c\s*(?:&|and)\s*b\s+(.+)$/i))) { kind = 'c'; f = [r[1]]; }
      else if ((r = t.match(/^c\s+(.+?)\s+b\s+.+$/i))) { kind = 'c'; f = [r[1]]; }
      else if ((r = t.match(/^run\s*out\s*\(?([^)]*)\)?/i))) { kind = 'ro'; f = r[1].split(/[\/,]/).map(z => z.trim()).filter(Boolean); }
      if (!kind) return;
      const w = fow.find(q => sameName(q.n, x.name));
      out.push({ kind, team: ft, fielders: f, batter: x.name, over: w ? w.o : '' });
    });
  });
  return out;
}
export function tapCheck(m, ev, nameOf) {
  const res = {}, ds = dismissals(m), used = new Set();
  const near = (a, b) => !a || !b || Math.abs(balls(a) - balls(b)) <= 12;
  ev.filter(e => (e.code === 'GC' || e.code === 'DH') && !e.undone).sort((x, y) => num(x.ts) - num(y.ts)).forEach(e => {
    const kind = e.code === 'GC' ? 'c' : 'ro', who = nameOf(String(e.player_id));
    const cands = ds.map((d, i) => ({ d, i })).filter(({ d, i }) => !used.has(i) && d.kind === kind && String(d.team) === String(e.team_id) && d.fielders.some(f => sameName(f, who)));
    const fit = cands.filter(({ d }) => near(d.over, e.over)).sort((x, y) => Math.abs(balls(x.d.over) - balls(e.over)) - Math.abs(balls(y.d.over) - balls(e.over)))[0];
    const what = e.code === 'GC' ? 'catch' : 'run-out';
    if (fit) {
      used.add(fit.i);
      const relay = kind === 'ro' && fit.d.fielders.length > 1;
      res[e.cid] = relay ? { ok: false, why: `scorecard shows run out (${fit.d.fielders.join('/')}): more than one fielder, so maybe not a direct hit` } : { ok: true, why: `${what} of ${fit.d.batter}${fit.d.over ? ' at over ' + fit.d.over : ''}` };
    } else if (cands.length) res[e.cid] = { ok: false, why: `${what} by ${who} is at over ${cands[0].d.over}, but the tap was at over ${e.over}` };
    else {
      const all = ds.filter(d => d.kind === kind && String(d.team) === String(e.team_id) && d.fielders.some(f => sameName(f, who))).length;
      res[e.cid] = { ok: false, why: all ? `more ${what} taps than ${what}s by ${who} in the scorecard (${all}): possible double tap` : `no ${what} by ${who} in the scorecard` + (ds.length ? '' : ' (no dismissals found yet)') };
    }
  });
  return res;
}

export function computeAwards(D, cfgIn) {
  const C = deepMerge(CONFIG, cfgIn || {});
  const notes = [];
  const P = new Map();                                  // player id -> season record
  const info = D.players || {};
  const pl = (id, team, nm) => {
    id = String(id); let p = P.get(id);
    if (!p) { const q = info[id] || {}; p = { id, name: q.n || q.name || 'Player ' + id, team: String(q.t || team || ''), cat: q.cat || '', yob: num(q.yob), month: num(q.month), newKnpl: !!q.newKnpl, prof: q.prof || '', role: q.role || '', ms: [], r: 0, b: 0, f4: 0, s6: 0, w: 0, rc: 0, bb: 0, inns: [], batPos: [], kept: 0, awards: [], awPts: 0, capt: 0 }; P.set(id, p); }
    if (team && !p.team) p.team = String(team);
    if (nm && /^Player \d+$/.test(p.name)) p.name = String(nm).replace(/\s+/g, ' ').trim();
    return p;
  };
  const rx = s => new RegExp(s, 'i');
  const matches = (D.matches || []).filter(m => m && m.a && m.b && (m.scorecard || []).length).sort((x, y) => new Date(x.start) - new Date(y.start));
  const matchAwards = [];

  matches.forEach(m => {
    const mid = String(m.id), A = String(m.a.id), B = String(m.b.id);
    const tName = t => (String(t) === A ? m.a.name : m.b.name);
    const win = String(m.winner || '').trim().toLowerCase();
    const wonT = win === String(m.a.name).toLowerCase() ? A : win === String(m.b.name).toLowerCase() ? B : null;
    const lostT = wonT ? (wonT === A ? B : A) : null;
    const mvp = (D.mvp || {})[mid] || {};
    const played = new Map();                          // pid -> team id
    // who played: Playing XI (with changes), scorecard batters/bowlers, MVP list
    [A, B].forEach(t => ((D.lineups || {})[mid + ':' + t] || []).forEach(x => played.set(String(x.id), t)));
    (D.subs || []).filter(s => String(s.match_id) === mid && s.kind === 'impact').forEach(s => played.set(String(s.in_id), String(s.team_id)));
    m.scorecard.forEach(i => {
      const bt = String(i.teamId), ft = bt === A ? B : A;
      (i.batting || []).forEach((x, k) => { played.set(String(x.id), bt); const p = pl(x.id, bt, x.name); p.r += num(x.r); p.b += num(x.b); p.f4 += num(x.f); p.s6 += num(x.s); p.inns.push({ mid, r: num(x.r), b: num(x.b) }); p.batPos.push(k + 1); });
      (i.bowling || []).forEach(x => { played.set(String(x.id), ft); const p = pl(x.id, ft, x.name); p.w += num(x.w); p.rc += num(x.r); p.bb += balls(x.o); });
    });
    Object.entries(mvp).forEach(([id, v]) => { if (!played.has(id) && v.team) { const t = [A, B].find(t => tName(t).toLowerCase() === String(v.team).toLowerCase()); if (t) played.set(id, t); } if (v.name) pl(id, null, v.name); });
    if (!Object.keys(mvp).length) notes.push(`${tName(A)} v ${tName(B)}: no CricHeroes MVP yet — MVP counted as 0`);
    // field impact taps (undone ones already removed); keeper taps counted apart
    const keeperOf = t => String(((D.keepers || {})[mid + ':' + t]) || '');
    // the keeper at a given moment (keepers can change during a match); falls back to the last confirmed keeper
    const keeperAt = (t, ts) => { const h = (D.keeperLog || {})[mid + ':' + t]; if (!h || !h.length) return keeperOf(t); let k = h[0].id; h.forEach(x => { if (x.ts <= (ts || Infinity)) k = x.id; }); return String(k); };
    const ev = (D.events || []).filter(e => String(e.match_id) === mid && !e.undone);
    const tappers = new Set(ev.map(e => e.by));
    if (tappers.size > 1) notes.push(`${tName(A)} v ${tName(B)}: field events tapped by ${[...tappers].join(' and ')} — check for double entries`);
    { const nameOf = id => (info[id] && (info[id].n || info[id].name)) || ((mvp[id] || {}).name) || id;
      const tc = tapCheck(m, ev, nameOf);
      ev.forEach(e => { const c = tc[e.cid]; if (c && !c.ok) notes.push(`${tName(A)} v ${tName(B)}: ${e.code === 'GC' ? 'Great catch' : 'Direct-hit run-out'} for ${nameOf(String(e.player_id))}${e.over ? ' (over ' + e.over + ')' : ''} — ${c.why}. Check before approving`); }); }
    const marked = ev.length > 0 || (D.fair || []).some(f => String(f.match_id) === mid);
    const FI = new Map(), KI = new Map();
    ev.forEach(e => { const id = String(e.player_id); FI.set(id, (FI.get(id) || 0) + num(e.pts)); if (id === keeperAt(String(e.team_id), num(e.ts))) KI.set(id, (KI.get(id) || 0) + num(e.pts)); });
    [A, B].forEach(t => { const h = (D.keeperLog || {})[mid + ':' + t]; const ks = new Set(h && h.length ? h.map(x => String(x.id)) : [keeperOf(t)].filter(Boolean)); ks.forEach(k => { pl(k, t).kept++; }); });
    [A, B].forEach(t => { const over = (D.captains || {})[mid + ':' + t]; const cap = over ? { id: over } : ((D.lineups || {})[mid + ':' + t] || []).find(x => /c/.test(x.role || '')); if (cap) pl(cap.id, t).capt++; });
    // per player match line
    const rows = [...played.entries()].map(([id, t]) => {
      const v = mvp[id] || {}; const p = pl(id, t);
      return { id, t, p, mvp: num(v.total), bat: num(v.bat), bowl: num(v.bowl), fmvp: num(v.field), fi: FI.get(id) || 0, ki: KI.get(id) || 0, won: t === wonT };
    });
    // Win-Impact for the match: share of the winning team's positive MVP; top 2 of the winning team count for the season rate
    const teamPos = t => sum(rows.filter(r => r.t === t), r => Math.max(0, r.mvp));
    rows.forEach(r => { r.wi = r.won ? Math.max(0, r.mvp) / Math.max(1e-9, teamPos(r.t)) : 0; });
    [A, B].forEach(t => { const tr = rows.filter(r => r.t === t).sort(byDesc(r => r.mvp)); tr.forEach((r, i) => { r.rankInTeam = i + 1; r.top2 = i < 2 && r.mvp > 0; }); });
    rows.forEach(r => r.p.ms.push({ mid, round: m.round || '', won: r.won, top2: r.top2, top4: r.rankInTeam <= 4, mvp: r.mvp, bat: r.bat, bowl: r.bowl, fmvp: r.fmvp, fi: r.fi, ki: r.ki, marked }));

    // ---- match awards ----
    const out = { matchId: mid, round: m.round || '', a: m.a.name, b: m.b.name, winner: m.winner || '', marked, awards: [] };
    if (wonT) {
      const W = rows.filter(r => r.t === wonT);
      const mx = f => Math.max(1e-9, ...W.map(f));
      const S = C.starOfMatch;
      W.forEach(r => {
        const mv = Math.max(0, r.mvp) / mx(x => Math.max(0, x.mvp)), wi = r.wi / mx(x => x.wi), fi = Math.max(0, r.fi) / mx(x => Math.max(0, x.fi));
        r.som = marked ? S.mvp * mv + S.win * wi + S.field * fi : S.fallbackMvp * mv + S.fallbackWin * wi;
        r.somParts = marked ? { MVP: r2(S.mvp * mv), 'Win-Impact': r2(S.win * wi), 'Field Impact': r2(S.field * fi) } : { MVP: r2(S.fallbackMvp * mv), 'Win-Impact': r2(S.fallbackWin * wi) };
        r.somW = marked ? { MVP: S.mvp, 'Win-Impact': S.win, 'Field Impact': S.field } : { MVP: S.fallbackMvp, 'Win-Impact': S.fallbackWin };
      });
      W.sort(byDesc(r => r.som, r => r.mvp));
      const star = W[0];
      if (star) out.awards.push(Object.assign(award('Star of the Match', star, r2(star.som), star.somParts, rx(C.finalRound).test(m.round || '') ? C.matchAwardPts.starFinal : C.matchAwardPts.star), { w: star.somW }));
      const gc = W.filter(r => r !== star).sort(byDesc(r => r.mvp))[0];
      if (gc) out.awards.push(award('Game Changer', gc, r2(gc.mvp), { 'MVP points': r2(gc.mvp) }, C.matchAwardPts.gameChanger));
      const L = rows.filter(r => r.t === lostT).sort(byDesc(r => r.mvp))[0];
      if (L) out.awards.push(award('Salute', L, r2(L.mvp), { 'MVP points': r2(L.mvp) }, C.matchAwardPts.salute));
      if (rx(C.rsmRound).test(m.round || '')) {
        const rs = rows.filter(r => /rising/i.test(r.p.cat) && r !== star).sort(byDesc(r => r.mvp))[0];
        if (rs) out.awards.push(award('Rising Star of the Match', rs, r2(rs.mvp), { 'MVP points': r2(rs.mvp) }, C.matchAwardPts.risingStar));
        else notes.push(`${tName(A)} v ${tName(B)} (RSM): no Rising Star found — upload player categories`);
      }
    } else notes.push(`${tName(A)} v ${tName(B)}: no winner recorded — match awards skipped`);
    out.awards.forEach(a => { const p = P.get(a.id); p.awPts += a.pts; p.awards.push(a.award + ' (' + (out.round || 'match') + ')'); });
    matchAwards.push(out);
  });

  // ---- season parts (per-match averages; references as in the Skill Rating) ----
  const L = [...P.values()].filter(p => p.ms.length);
  L.forEach(p => {
    const n = p.ms.length; p.m = n;
    p.perf = sum(p.ms, x => x.mvp) / n; p.batAvg = sum(p.ms, x => x.bat) / n; p.bowlAvg = sum(p.ms, x => x.bowl) / n; p.fmvpAvg = sum(p.ms, x => x.fmvp) / n;
    p.winRate = p.ms.filter(x => x.won && x.top2).length / n; p.winN = p.ms.filter(x => x.won && x.top2).length;
    p.cons = p.ms.filter(x => x.top4).length / n;
    const mk = p.ms.filter(x => x.marked); p.fiAvg = mk.length ? sum(mk, x => x.fi) / mk.length : 0; p.kiAvg = p.kept ? sum(p.ms, x => x.ki) / p.kept : 0;
  });
  const ref = (f, n, pool) => { const v = (pool || L).map(f).filter(x => x > 0).sort((a, b) => b - a).slice(0, n); return v.length ? sum(v) / v.length * C.refBoost : 1; };
  const R = { perf: ref(p => p.perf, C.refPerf), win: ref(p => p.winRate, C.refTop), aw: ref(p => p.awPts, C.refTop), cons: ref(p => p.cons, C.refTop), fi: ref(p => p.fiAvg, C.refTop),
    bat: ref(p => p.batAvg, C.refPerf), bowl: ref(p => p.bowlAvg, C.refPerf), fmvp: ref(p => p.fmvpAvg, C.refTop), ki: ref(p => p.kiAvg, C.refTop) };
  const sc = (v, r) => Math.max(0, Math.min(100, v / r * 100));
  L.forEach(p => { p.S = { perf: sc(p.perf, R.perf), win: sc(p.winRate, R.win), aw: sc(p.awPts, R.aw), cons: sc(p.cons, R.cons), fi: sc(p.fiAvg, R.fi), bat: sc(p.batAvg, R.bat), bowl: sc(p.bowlAvg, R.bowl), fmvp: sc(p.fmvpAvg, R.fmvp), ki: sc(p.kiAvg, R.ki) }; });
  const elig = L.filter(p => p.m >= C.minMatches);
  const weigh = (p, w) => { const parts = {}, wts = {}; let t = 0; Object.entries(w).forEach(([k, wt]) => { if (typeof wt !== 'number' || !(k in KEYMAP)) return; const v = p.S[KEYMAP[k]] * wt / 100; parts[LABEL[k]] = r2(v); wts[LABEL[k]] = wt; t += v; }); return { total: r2(t), parts, w: wts }; };
  const rank = (pool, w, title, extra) => pool.map(p => Object.assign({ p }, weigh(p, w))).sort(byDesc(x => x.total, x => x.p.S.perf, x => x.p.m)).slice(0, 5).map((x, i) => ({ rank: i + 1, id: x.p.id, name: x.p.name, team: x.p.team, score: x.total, parts: x.parts, w: x.w, matches: x.p.m, ...(extra ? extra(x.p) : {}) }));
  const season = {};
  // Season Rating (everyone, used by Russet Cap and Gouthamam tie-break)
  L.forEach(p => { p.rating = weigh(p, C.starOfLeague).total; });

  const semiTeams = new Set(); matches.filter(m => rx(C.semiRound).test(m.round || '')).forEach(m => { semiTeams.add(String(m.a.id)); semiTeams.add(String(m.b.id)); });
  if (L.length && !semiTeams.size) notes.push('Semi-finals not played yet: Star of the League shows all teams for now');
  season['Star of the League'] = rank(elig.filter(p => !semiTeams.size || semiTeams.has(p.team)), C.starOfLeague);

  const top5 = (f, tb) => new Set(L.slice().sort(byDesc(f, tb)).slice(0, C.bestBatBowl.guardTop).map(p => p.id));
  const runs5 = top5(p => p.r, p => -p.b), wk5 = top5(p => p.w, p => -p.rc);
  const BB = C.bestBatBowl;
  season['Best Batter'] = rank(elig.filter(p => runs5.has(p.id)), { bat: BB.perf, win: BB.win, awards: BB.awards, cons: BB.cons }, 0, p => ({ runs: p.r }));
  season['Best Bowler'] = rank(elig.filter(p => wk5.has(p.id)), { bowl: BB.perf, win: BB.win, awards: BB.awards, cons: BB.cons }, 0, p => ({ wickets: p.w }));
  season['Best Fielder'] = rank(elig.filter(p => !p.kept || p.kept < p.m / 2), { fmvp: C.fielder.mvp, field: C.fielder.events });
  season['Best Keeper'] = rank(L.filter(p => p.kept >= C.fielder.minKeeperMatches), { fmvp: C.fielder.mvp, keep: C.fielder.events }, 0, p => ({ kept: p.kept }));
  const E = C.emerging;
  const emPool = elig.filter(p => p.newKnpl);
  if (L.length && !L.some(p => p.newKnpl)) notes.push('Emerging Player: no player marked new to KNPL yet (synced from the Player Card / Player Stats)');
  season['Emerging Player'] = emPool.map(p => Object.assign({ p }, weigh(p, { perf: E.perf, win: E.win, awards: E.awards, cons: E.cons, field: E.field })))
    .sort(byDesc(x => x.total, x => (x.p.yob || 0) * 12 + (x.p.month || 0), x => x.p.S.perf)).slice(0, 5)
    .map((x, i) => ({ rank: i + 1, id: x.p.id, name: x.p.name, team: x.p.team, score: x.total, parts: x.parts, w: x.w, matches: x.p.m, born: x.p.yob ? (x.p.month ? x.p.month + '/' : '') + x.p.yob : '' }));
  season['Unsung Hero'] = rank(elig.filter(p => /rising/i.test(p.cat)), C.unsung);
  if (L.length && !L.some(p => p.cat)) notes.push('Unsung Hero / Rising Star of the Match: upload player categories (Conqueror, Dominator, Rising Star)');
  season['Kayika Sreshta'] = rank(elig.filter(p => rx(C.kayikaProfession).test(p.prof)), C.unsung, 0, p => ({ profession: p.prof }));
  if (L.length && !L.some(p => p.prof)) notes.push('Kayika Sreshta: no professions yet (synced from the Player Card)');
  season['Gouthamam Award'] = L.filter(p => p.m >= C.minMatches).sort(byDesc(p => p.winRate, p => p.perf)).slice(0, 5).map((p, i) => ({ rank: i + 1, id: p.id, name: p.name, team: p.team, score: r2(p.S.win), parts: { 'Win-Impact rate': r2(p.winRate * 100) + '%', 'Matches won as top 2': p.winN + ' of ' + p.m }, matches: p.m }));

  // ---- stat awards straight from the scorecards ----
  const stat = (title, pool, f, tb, label) => { season[title] = pool.slice().sort(byDesc(f, tb)).slice(0, 5).map((p, i) => ({ rank: i + 1, id: p.id, name: p.name, team: p.team, score: r2(f(p)), parts: label(p), matches: p.m })); };
  stat('Four Square', L.filter(p => p.f4 > 0), p => p.f4, p => -p.b, p => ({ Fours: p.f4 }));
  stat('Smashing Sixer', L.filter(p => p.s6 > 0), p => p.s6, p => -p.b, p => ({ Sixes: p.s6 }));
  stat('Best Economy', L.filter(p => p.bb >= C.economyMinBalls), p => -(p.rc / p.bb * 6), p => p.w, p => ({ Economy: r2(p.rc / p.bb * 6), Overs: Math.floor(p.bb / 6) + '.' + (p.bb % 6), Wickets: p.w }));
  season['Best Economy'].forEach(x => { x.score = -x.score; });
  const fifties = []; L.forEach(p => p.inns.filter(i => i.r >= 50).forEach(i => fifties.push({ p, i })));
  season['Fastest Fifty'] = fifties.sort((x, y) => x.i.b - y.i.b || y.i.r - x.i.r).slice(0, 5).map((x, i) => ({ rank: i + 1, id: x.p.id, name: x.p.name, team: x.p.team, score: x.i.b, parts: { Innings: x.i.r + ' off ' + x.i.b, check: 'balls for the whole innings; confirm balls-to-50 on CricHeroes' }, matches: x.p.m }));

  // ---- Fair Play: per match, the average of the umpires' marks out of 10, plus the XHONOUR bonus (+1 a moment, at most +2 a match) ----
  const teamName = t => ((D.teams || []).find(x => String(x.id) === t) || {}).name || (matches.find(m => String(m.a.id) === t) || {}).a?.name || (matches.find(m => String(m.b.id) === t) || {}).b?.name || 'Team ' + t;
  const hon = (D.events || []).filter(e => HONOUR[e.code] && !e.undone), HN = C.honour || { pts: 1, capPerMatch: 2 };
  const fpM = {}; (D.fair || []).forEach(f => { const k = f.match_id + '|' + f.team_id; (fpM[k] = fpM[k] || []).push(num(f.spirit) + num(f.clean)); });
  const FP = {}; Object.entries(fpM).forEach(([k, v]) => { const [mid, t] = k.split('|'); const n = hon.filter(e => String(e.match_id) === mid && String(e.team_id) === t).length; (FP[t] = FP[t] || []).push({ base: sum(v) / v.length, bonus: Math.min(HN.capPerMatch, n * HN.pts), n }); });
  season['Fair Play'] = Object.entries(FP).map(([t, v]) => { const base = sum(v.map(x => x.base)) / v.length, bonus = sum(v.map(x => x.bonus)) / v.length, n = sum(v.map(x => x.n));
    return { id: t, name: teamName(t), team: t, score: r2(base + bonus), parts: { 'Matches marked': v.length, "Umpires' marks": r2(base) + ' / 10', 'XHONOUR bonus': '+' + r2(bonus) + ' a match', 'XHONOUR moments': n } }; })
    .sort(byDesc(x => x.score)).slice(0, 5).map((x, i) => Object.assign(x, { rank: i + 1, kind: 'team' }));

  // ---- Gentleman award: the most XHONOUR moments (true sportsmanship) in the season; ties go to the earlier moment ----
  const HP = {}; hon.forEach(e => { const id = String(e.player_id); (HP[id] = HP[id] || []).push(e); });
  season['Gentleman Award'] = Object.entries(HP).map(([id, v]) => { const p = P.get(id) || {}, kinds = {}; v.forEach(e => { kinds[HONOUR[e.code]] = (kinds[HONOUR[e.code]] || 0) + 1; });
    return { id, name: p.name || (info[id] && (info[id].n || info[id].name)) || 'Player ' + id, team: p.team || String(v[0].team_id), score: v.length, first: Math.min(...v.map(e => num(e.ts))), parts: Object.assign({ 'XHONOUR moments': v.length }, kinds), matches: p.m }; })
    .sort((a, b) => b.score - a.score || a.first - b.first).slice(0, 5).map((x, i) => { delete x.first; return Object.assign(x, { rank: i + 1 }); });
  const spread = []; matches.forEach(m => [m.a.id, m.b.id].forEach(t => { const v = (D.fair || []).filter(f => String(f.match_id) === String(m.id) && String(f.team_id) === String(t)); if (v.length >= 2) { const s = v.map(f => num(f.spirit) + num(f.clean)); if (Math.max(...s) - Math.min(...s) >= 3) spread.push(`${teamName(String(t))} in ${m.a.name} v ${m.b.name}: umpires' marks differ (${s.join(' v ')})`); } }));
  spread.forEach(s => notes.push('Fair Play spread: ' + s));

  // ---- Best Captain ----
  const CP = C.captain, TR = D.teamInputs || {};
  const teamsPlayed = [...new Set(matches.flatMap(m => [String(m.a.id), String(m.b.id)]))];
  const capOf = t => L.filter(p => p.team === t && p.capt > 0).sort(byDesc(p => p.capt))[0];
  const res = t => { const ms = matches.filter(m => [String(m.a.id), String(m.b.id)].includes(t)); const w = ms.filter(m => String(m.winner || '').toLowerCase() === teamName(t).toLowerCase()).length; const stage = ms.some(m => rx(C.finalRound).test(m.round || '')) ? 3 : ms.some(m => rx(C.semiRound).test(m.round || '')) ? 2 : ms.some(m => /quarter/i.test(m.round || '')) ? 1 : 0; return { played: ms.length, won: w, stage }; };
  const capRows = teamsPlayed.map(t => { const c = capOf(t); if (!c) return null; const r = res(t); const ti = TR[t] || {};
    const expRate = num(ti.expectedWinRate) || null;      // from the squad's Skill Rating, set by the admin
    const over = expRate == null ? null : Math.max(0, Math.min(100, 50 + (r.won / Math.max(1, r.played) - expRate) * 100));
    const results = Math.min(100, (r.won / Math.max(1, r.played)) * 70 + r.stage * 10);
    const disc = Math.max(0, 100 - num(ti.disciplinePenalty));
    return { t, c, r, over, results, disc }; }).filter(Boolean);
  if (capRows.length && capRows.some(x => x.over == null)) notes.push('Best Captain: set each team\'s expected win rate (from squad Skill Rating) for over-achievement; until then that part is left out');
  season['Best Captain'] = capRows.map(x => { const o = x.over == null ? null : x.over; const wSum = (o == null ? 0 : CP.over) + CP.results + CP.mvp + CP.discipline;
    const parts = { 'Over-achievement': o == null ? 'not set' : r2(o * CP.over / 100), Results: r2(x.results * CP.results / 100), 'Own MVP': r2(x.c.S.perf * CP.mvp / 100), Discipline: r2(x.disc * CP.discipline / 100) };
    const total = ((o == null ? 0 : o * CP.over) + x.results * CP.results + x.c.S.perf * CP.mvp + x.disc * CP.discipline) / wSum;
    return { id: x.c.id, name: x.c.name, team: x.t, score: r2(total), parts, matches: x.r.played, captained: x.c.capt }; }).sort(byDesc(x => x.score)).slice(0, 5).map((x, i) => Object.assign(x, { rank: i + 1 }));

  // ---- Russet Cap XI: the best in each role by Season Rating ----
  const roleOf = p => { if (/keep|wk/i.test(p.role) || p.kept >= Math.max(2, p.m / 2)) return 'keeper'; if (p.role) { if (/open/i.test(p.role)) return 'open'; if (/all/i.test(p.role)) return 'all'; if (/bowl/i.test(p.role)) return 'bowl'; if (/bat|middle/i.test(p.role)) return 'middle'; }
    const ab = p.batAvg, bw = p.bowlAvg; const pos = p.batPos.length ? sum(p.batPos) / p.batPos.length : 9;
    if (bw > 0.6 && ab > 0.6) return 'all'; if (bw >= ab && p.bb >= 12) return 'bowl'; return pos <= 2.5 ? 'open' : 'middle'; };
  const used = new Set(); const russet = [];
  const order = Object.entries(C.russet);
  const pool = elig.slice().sort(byDesc(p => p.rating, p => p.perf));
  order.forEach(([role, n]) => { pool.filter(p => !used.has(p.id) && roleOf(p) === role).slice(0, n).forEach(p => { used.add(p.id); russet.push({ role: ROLE[role], id: p.id, name: p.name, team: p.team, score: p.rating }); }); });
  if (L.length && russet.length < 11) notes.push(`Russet Cap XI: only ${russet.length} slots filled by role; add player roles to fill all 11`);

  // team names alongside team ids, for the Podium and FlexCard
  const tn = id => { const t = String(id || ''); return t ? teamName(t) : ''; };
  matchAwards.forEach(m => m.awards.forEach(a => { a.teamName = tn(a.team); }));
  Object.values(season).forEach(list => list.forEach(x => { x.teamName = x.kind === 'team' ? x.name : tn(x.team); }));
  russet.forEach(x => { x.teamName = tn(x.team); });
  return {
    computedAt: Date.now(), matches: matchAwards, season, russet, notes,
    refs: Object.fromEntries(Object.entries(R).map(([k, v]) => [k, r2(v)])),
    players: L.map(p => ({ id: p.id, name: p.name, team: p.team, teamName: tn(p.team), m: p.m, rating: p.rating, perf: r2(p.perf), parts: Object.fromEntries(Object.entries(p.S).map(([k, v]) => [k, r2(v)])), awards: p.awards, runs: p.r, wkts: p.w })).sort(byDesc(p => p.rating)),
  };
  function award(title, r, score, parts, pts) { return { award: title, id: r.id, name: r.p.name, team: r.t, score, parts, pts }; }
}

const KEYMAP = { perf: 'perf', win: 'win', awards: 'aw', cons: 'cons', field: 'fi', bat: 'bat', bowl: 'bowl', fmvp: 'fmvp', keep: 'ki' };
const LABEL = { perf: 'Performance', win: 'Win-Impact', awards: 'Awards', cons: 'Consistency', field: 'Field Impact', bat: 'Batting MVP', bowl: 'Bowling MVP', fmvp: 'Fielding MVP', keep: 'Keeping events' };
const ROLE = { open: 'Opener', middle: 'Middle order', keeper: 'Keeper', all: 'All-rounder', bowl: 'Bowler' };
function deepMerge(a, b) { const o = Array.isArray(a) ? a.slice() : Object.assign({}, a); Object.entries(b || {}).forEach(([k, v]) => { o[k] = v && typeof v === 'object' && !Array.isArray(v) && a[k] && typeof a[k] === 'object' ? deepMerge(a[k], v) : v; }); return o; }
