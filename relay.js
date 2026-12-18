/* TENVOX Sports · Live Relay
 * Runs inside a cricheroes.com tab (started from the TENVOX Relay bookmark).
 * Reads the tournament's public pages from CricHeroes every 30 s and publishes
 * a compact JSON feed to the "data" branch of the tenvox-live GitHub repo.
 */
(() => {
  if (window.__tenvoxRelay) { window.__tenvoxRelay.show(); return; }

  const OWNER = 'sobhapremierleague2020-prog';
  const REPO = 'tenvox-live';
  const BRANCH = 'data';
  const LIVE_EVERY = 15;          // seconds between live refreshes
  const FULL_EVERY = 10;          // every Nth cycle refresh lists, squads & points (about every 2.5 min)
  const TOKEN_KEY = 'tenvoxRelayToken';
  const DEFAULT_TOURNAMENT = { id: '2236309', slug: 'united-cousins-cricket-fest-season-2' };

  // ---------- helpers ----------
  // Chrome throttles timers in background tabs (to once a minute after ~5 min hidden). Timers inside a
  // Web Worker are not throttled that way, so waits run on a tiny worker clock when the page allows it.
  let tick = null, tickId = 0; const tickWait = {};
  try {
    const src = 'onmessage=e=>setTimeout(()=>postMessage(e.data.id),e.data.ms)';
    tick = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    tick.onmessage = e => { const f = tickWait[e.data]; delete tickWait[e.data]; f && f(); };
  } catch (e) { tick = null; }
  const sleep = ms => new Promise(r => {
    if (!tick) return setTimeout(r, ms);
    const id = ++tickId; tickWait[id] = r; tick.postMessage({ id, ms });
    setTimeout(() => { if (tickWait[id]) { delete tickWait[id]; r(); } }, ms + 120000); // safety net
  });
  // every network call gives up after 25 s instead of hanging the relay
  const tfetch = (url, opt = {}) => {
    const c = new AbortController(); const t = setTimeout(() => c.abort(), 25000);
    sleep(25000).then(() => c.abort());
    return fetch(url, Object.assign({}, opt, { signal: c.signal })).finally(() => clearTimeout(t));
  };
  const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const media = (folder, f) => !f ? '' : /^https?:/.test(f) ? f.split('?')[0] : `https://media.cricheroes.in/${folder}/${f}`;
  const cleanName = n => String(n || '').replace(/\s+/g, ' ').trim();

  function tournamentFromUrl() {
    const m = location.pathname.match(/\/tournament\/(\d+)\/([^/]+)/);
    return m ? { id: m[1], slug: m[2] } : DEFAULT_TOURNAMENT;
  }
  const T = tournamentFromUrl();
  const tPath = p => `/tournament/${T.id}/${T.slug}/${p}`;

  let clearing = null;
  function refreshClearance() {
    if (clearing) return clearing;
    clearing = new Promise(async ok => {
      setStatus && setStatus('Re-verifying with CricHeroes…');
      const f = document.createElement('iframe');
      f.style.cssText = 'position:fixed;width:2px;height:2px;opacity:0;left:-10px;bottom:0;border:0';
      f.src = tPath('matches/live-matches') + '?tvx=' + Date.now();
      document.body.appendChild(f);
      for (let i = 0; i < 30; i++) {
        await sleep(1500);
        try { const r = await tfetch(tPath('about-us'), { cache: 'no-store' }); if (r.ok) break; } catch (e) { }
      }
      f.remove(); clearing = null; ok();
    });
    return clearing;
  }
  async function getPage(path, retried) {
    const r = await tfetch(path, { credentials: 'include', cache: 'no-store' });
    if ((r.status === 403 || r.status === 503) && !retried) { await refreshClearance(); return getPage(path, true); }
    if (!r.ok) { if (r.status === 403) showReverify(); throw new Error(`CricHeroes ${r.status} on ${path}`); }
    const html = await r.text();
    const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
    let m, s = '';
    while ((m = re.exec(html))) { try { s += JSON.parse(m[1]); } catch (e) { /* skip */ } }
    return { html, s };
  }
  // a finished match's scorecard is final when every innings in it shows the team's final score from the results list
  function scorecardFinal(r, m) {
    if (!r || !r.scorecard || !r.scorecard.length) return false;
    const fin = {}; [m.a, m.b].forEach(t => { if (t && t.id && t.score) fin[t.id] = String(t.score).trim(); });
    if (!Object.keys(fin).length) return true;
    const last = {}; r.scorecard.forEach(i => { last[i.teamId] = String(i.score || '').trim(); });
    return Object.keys(fin).every(id => last[id] === undefined || last[id] === fin[id]) && Object.keys(last).length >= Object.keys(fin).length;
  }
  // An out-of-date CricHeroes server can hand back an older copy of a live match.
  // Published scores only ever move forward: an older copy is ignored and the last good one is kept.
  function liveKey(x) {
    let k = 0;
    [x.a, x.b].forEach(t => ((t && t.inns) || []).forEach(i => {
      const [o, b] = String(i.overs || '0').split('.'); const balls = (+o || 0) * 6 + (+b || 0);
      const [r, w] = String(i.score || '0/0').split('/');
      if (!balls && !(+r) && !(+w)) return;   // the chasing side's empty 0/0 placeholder doesn't count
      k = Math.max(k, (+i.inning || 1) * 1e6 + balls * 1e3 + (+r || 0) + (+w || 0) * 300);
    }));
    return k;
  }
  function forwardOnly(x) {
    state.best = state.best || {};
    const prev = state.best[x.id], k = liveKey(x);
    if (prev && k < prev.k) { log('Ignored an older CricHeroes copy of match ' + x.id); return prev.x; }
    state.best[x.id] = { k, x }; return x;
  }
  function progress(str) {
    // rough freshness score: highest overs value and total runs mentioned in the live payload
    let best = 0;
    const re = /"(?:overs|over|summary_overs)":"?(\d+)\.(\d)/g; let m;
    while ((m = re.exec(str))) best = Math.max(best, (+m[1]) * 6 + (+m[2]));
    const r2 = /"(?:total_run|runs|team_score)":"?(\d+)/g; let tot = 0;
    while ((m = r2.exec(str))) tot = Math.max(tot, +m[1]);
    return best * 1000 + tot;
  }
  function grab(s, key) {
    const i = s.indexOf('"' + key + '":');
    if (i < 0) return null;
    let j = s.indexOf(':', i) + 1;
    while (s[j] === ' ') j++;
    const st = j;
    if (s[j] !== '{' && s[j] !== '[') return null;
    let d = 0, inq = false;
    for (; j < s.length; j++) {
      const c = s[j];
      if (inq) { if (c === '\\') { j++; continue; } if (c === '"') inq = false; continue; }
      if (c === '"') inq = true;
      else if (c === '{' || c === '[') d++;
      else if (c === '}' || c === ']') { d--; if (d === 0) { j++; break; } }
    }
    try { return JSON.parse(s.slice(st, j)); } catch (e) { return null; }
  }
  const arr = x => Array.isArray(x) ? x : (x && Array.isArray(x.data) ? x.data : []);
  const dedupe = sc => { const p = String(sc || '').split('&').map(x => x.trim()).filter(Boolean); return p.length > 1 && p.every(x => x === p[0]) ? p[0] : String(sc || '').trim(); };

  // ---------- shaping ----------
  // CricHeroes creates an empty 0/0 innings for the chasing side before it starts; ignore it when deciding who bats
  const started = i => i && (String(i.overs || '0') !== '0' || (i.score && !/^0\/0$/.test(String(i.score).trim())) || (i.batting && i.batting.length));
  function listMatch(m) {
    const ms = m.match_summary || {};
    const inA = innSummary({ innings: arr(m.team_a_innings) }), inB = innSummary({ innings: arr(m.team_b_innings) });
    const maxInn = a => Math.max(0, ...a.filter(started).map(i => i.inning));
    return {
      id: m.match_id, status: m.status, round: m.tournament_round_name || '',
      ground: m.ground_name || '', city: m.city_name || '', overs: m.overs,
      start: m.match_start_time, summary: ms.summary || '',
      target: ms.target && ms.target !== '-' ? String(ms.target) : '', rrr: ms.rrr && ms.rrr !== '0.00' ? ms.rrr : '',
      a: { id: m.team_a_id, name: cleanName(m.team_a), logo: media('team_logo', m.team_a_logo), score: inA.length ? inA.map(i => i.score).join(' & ') : dedupe(m.team_a_summary), inns: inA },
      b: { id: m.team_b_id, name: cleanName(m.team_b), logo: media('team_logo', m.team_b_logo), score: inB.length ? inB.map(i => i.score).join(' & ') : dedupe(m.team_b_summary), inns: inB },
      battingTeamId: (inA.length || inB.length) ? (maxInn(inB) > maxInn(inA) ? m.team_b_id : m.team_a_id) : null,
      pomId: m.pom_player_id || null, winner: m.winning_team || ''
    };
  }
  function innSummary(team) {
    const seen = {}; const out = [];
    (team && team.innings || []).forEach(i => { if (!seen[i.inning]) { seen[i.inning] = 1; out.push({ inning: i.inning, score: (i.summary && i.summary.score) || `${i.total_run}/${i.total_wicket}`, overs: String((i.summary && i.summary.over) || i.overs_played || '').replace(/[()]/g, '').replace(' Ov', ''), rr: (i.summary && i.summary.rr) || '' }); } });
    return out;
  }
  function shapeScorecard(scd) {
    return arr(scd).map(x => ({
      teamId: x.team_id, team: cleanName(x.teamName || ''),
      score: x.inning && x.inning.summary ? x.inning.summary.score : '',
      overs: x.inning && x.inning.summary ? String(x.inning.summary.over || '').replace(/[()]/g, '').replace(' Ov', '') : '',
      rr: x.inning && x.inning.summary ? x.inning.summary.rr : '',
      extras: x.extras ? x.extras.summary : '', extrasTotal: x.extras ? x.extras.total : 0,
      fow: x.fall_of_wicket ? x.fall_of_wicket.summary : '',
      toBat: arr(x.to_be_bat).map(p => cleanName(p.name || p.player_name)).filter(Boolean),
      batting: arr(x.batting).map(b => ({ id: b.player_id, name: cleanName(b.name), r: b.runs, b: b.balls, f: b['4s'], s: b['6s'], sr: b.SR, out: b.how_to_out || '' })),
      bowling: arr(x.bowling).map(b => ({ id: b.player_id, name: cleanName(b.name), o: b.overs + (b.balls ? '.' + b.balls : ''), m: b.maidens, r: b.runs, w: b.wickets, eco: b.economy_rate, wd: b.wide, nb: b.noball, dots: b['0s'] }))
    }));
  }
  function teamFrom(t) { if (!t) return null; const inns = innSummary(t); return { id: t.id, name: cleanName(t.name), logo: media('team_logo', t.logo), score: inns.length ? inns.map(i => i.score).join(' & ') : (/yet to bat/i.test(t.summary || '') ? '' : dedupe(t.summary)), inns }; }
  function person(p) { return p ? { id: p.player_id, name: cleanName(p.name), photo: media('user_profile', p.profile_photo), r: p.runs, b: p.balls, f: p['4s'], s: p['6s'], sr: p.strike_rate } : null; }
  function bowler(p) { return p ? { id: p.player_id, name: cleanName(p.name), o: p.overs + (p.balls ? '.' + p.balls : ''), m: p.maidens, r: p.runs, w: p.wickets, eco: p.economy_rate } : null; }

  function shapeLive(base, page, scPage) {
    const mini = (grab(page.s, 'miniScorecard') || {}).data || {};
    let scd = shapeScorecard(grab(page.s, 'scoreCardData'));
    if (!scd.length && scPage) scd = shapeScorecard(grab(scPage.s, 'scoreCardData'));
    const bats = mini.batsmen || {}; const bowl = mini.bowlers || {};
    const ms = mini.match_summary || {};
    const last = scd[scd.length - 1];
    const tA = teamFrom(mini.team_a), tB = teamFrom(mini.team_b);
    const A = tA && tA.inns.length ? tA : base.a, B = tB && tB.inns.length ? tB : base.b;
    const maxInn = t => Math.max(0, ...((t && t.inns) || []).filter(started).map(i => i.inning));
    const lastStarted = [...scd].reverse().find(started);
    let batId = null;
    if (A && B && (maxInn(A) || maxInn(B))) batId = maxInn(B) > maxInn(A) ? B.id : A.id;   // live mini data first
    if (!batId && lastStarted) batId = lastStarted.teamId;
    if (!batId) batId = base.battingTeamId || null;
    return Object.assign({}, base, {
      status: mini.status || base.status,
      a: A, b: B,
      battingTeamId: batId, inning: mini.current_inning || 1,
      summary: ms.summary || base.summary, target: ms.target && ms.target !== '-' ? ms.target : base.target, rrr: ms.rrr && ms.rrr !== '0.00' ? ms.rrr : base.rrr,
      toss: mini.toss_details ? (mini.toss_details.toss_message || mini.toss_details.message || '') : '',
      striker: person(bats.sb), nonStriker: person(bats.nsb),
      bowler: bowler(bowl.sb), otherBowler: bowler(bowl.nsb),
      recent: String(mini.recent_over || '').trim(), partnership: mini.current_partnership || '', lastWicket: mini.last_wicket && mini.last_wicket !== '-' ? mini.last_wicket : '',
      scorecard: scd
    });
  }
  function shapeResult(base, page) {
    const sd = grab(page.s, 'summaryData'); const D = (sd && (sd.data || sd)) || {};
    const pom = D.player_of_the_match || null;
    const best = D.best_performances || {};
    return Object.assign({}, base, {
      a: teamFrom(D.team_a) || base.a, b: teamFrom(D.team_b) || base.b,
      summary: (D.match_summary && D.match_summary.summary) || base.summary,
      pom: pom ? { id: pom.player_id, name: cleanName(pom.player_name), team: cleanName(pom.team_name), photo: media('user_profile', pom.profile_photo) } : null,
      bestBat: arr(best.batting).slice(0, 3).map(p => ({ id: p.player_id, name: cleanName(p.player_name), team: cleanName(p.team_name), r: p.runs, b: p.balls })),
      bestBowl: arr(best.bowling).slice(0, 3).map(p => ({ id: p.player_id, name: cleanName(p.player_name), team: cleanName(p.team_name), w: p.wickets, r: p.runs, o: p.overs })),
      scorecard: shapeScorecard(grab(page.s, 'scoreCardData'))
    });
  }
  function scorecardPath(html, id, kind, base) {
    const m = html && html.match(new RegExp(`/scorecard/${id}/[^"/]+/[^"/]+`));
    const root = m ? m[0] : `/scorecard/${id}/${slug(state.tName || T.slug)}/${slug(base.a.name)}-vs-${slug(base.b.name)}`;
    return `${root}/${kind}`;
  }

  // ---------- GitHub publishing ----------
  const shaCache = {};
  const lastBody = {};
  async function gh(method, path, body) {
    const token = localStorage.getItem(TOKEN_KEY);
    const r = await tfetch(`https://api.github.com/repos/${OWNER}/${REPO}${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      body: body ? JSON.stringify(body) : undefined
    });
    if (r.status === 404 && method === 'GET') return null;
    if (!r.ok) throw new Error(`GitHub ${r.status}: ${(await r.text()).slice(0, 120)}`);
    return r.status === 204 ? {} : r.json();
  }
  async function ensureBranch() {
    const ref = await gh('GET', `/git/ref/heads/${BRANCH}`);
    if (ref) return;
    const main = await gh('GET', '/git/ref/heads/main');
    await gh('POST', '/git/refs', { ref: `refs/heads/${BRANCH}`, sha: main.object.sha });
  }
  function b64(str) { return btoa(unescape(encodeURIComponent(str))); }
  // The laptop clock can be wrong (one was 80 s fast). Viewers find updates by time slot, so slots are named
  // by true time, learned from GitHub's own commit timestamps.
  let clockOff = 0, clockSet = false;
  const trueNow = () => Date.now() + clockOff;
  function learnClock(res) {
    const d = res && res.commit && res.commit.committer && Date.parse(res.commit.committer.date);
    if (!d) return;
    const off = d - Date.now() + 500;   // commit time has 1-second resolution
    if (!clockSet || Math.abs(off - clockOff) > 3000) { clockOff = off; clockSet = true; if (Math.abs(off) > 5000) log('Laptop clock is ' + Math.round(-off / 1000) + ' s off; using GitHub time'); }
  }
  async function publish(path, obj, always) {
    const text = JSON.stringify(obj);
    const cmp = JSON.stringify(Object.assign({}, obj, { updated: 0 }));
    if (lastBody[path] === cmp && !always) return false;
    if (!(path in shaCache)) {
      const cur = await gh('GET', `/contents/${path}?ref=${BRANCH}`);
      shaCache[path] = cur ? cur.sha : null;
    }
    const put = async () => gh('PUT', `/contents/${path}`, { message: `feed ${path} ${new Date().toISOString()}`, content: b64(text), branch: BRANCH, sha: shaCache[path] || undefined });
    let res;
    try { res = await put(); }
    catch (e) {
      if (/GitHub (409|422)/.test(e.message)) { const cur = await gh('GET', `/contents/${path}?ref=${BRANCH}`); shaCache[path] = cur ? cur.sha : null; res = await put(); }
      else throw e;
    }
    shaCache[path] = res.content.sha; lastBody[path] = cmp; learnClock(res);
    return true;
  }

  // ---------- TENVOX Award Engine ----------
  // Same relay, second job: match data and each finished match's MVP points also go to the Award Engine.
  // Nothing here can stop the live page: every engine step is wrapped and simply retried next cycle.
  const ENGINE = 'https://tenvox-awards.sobhapremierleague2020.workers.dev';
  const ENGINE_KEY = 'tenvoxEngineKey';
  const eng = { have: null, sent: {}, mvp: {}, busy: false, last: '', fails: 0 };
  // which Award Engine tournament this CricHeroes tournament belongs to (set in the KNPL Admin Desk; not found = KNPL)
  async function engineT() {
    if (eng.t && Date.now() - eng.tAt < 10 * 60000) return eng.t;
    try { const j = await (await tfetch(ENGINE + '/public/which?ch=' + encodeURIComponent(T.id))).json(); eng.t = j.t || 'knpl'; eng.tName = j.name || 'KNPL'; }
    catch (e) { eng.t = eng.t || 'knpl'; }
    eng.tAt = Date.now(); if (ui.eng && !eng.badKey) ui.eng.title = 'Award Engine tournament: ' + (eng.tName || eng.t); return eng.t;
  }
  async function engine(path, body) {
    const key = localStorage.getItem(ENGINE_KEY); if (!key) return null;
    const t = await engineT();
    const r = await tfetch(ENGINE + path + (t !== 'knpl' ? (path.includes('?') ? '&' : '?') + 't=' + t : ''), { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(Object.assign({ key }, body || {})) });
    const out = await r.json().catch(() => ({}));
    if (r.status === 401) { eng.badKey = true; throw new Error('Award Engine key is not valid'); }
    if (!r.ok || !out.ok) throw new Error('Award Engine ' + r.status + (out.error ? ': ' + out.error : ''));
    eng.badKey = false; return out;
  }
  async function sha8(text) {   // same short hash the engine keeps, so unchanged matches are not resent
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
    return [...d.slice(0, 8)].map(b => b.toString(16).padStart(2, '0')).join('');
  }
  // The MVP tab is drawn in the browser after the page loads, so it is opened in a small pop-up window,
  // read once its table appears, and closed. Needs "Pop-ups allowed" for cricheroes.com.
  function mvpPath(m) { return scorecardPath(state.lists && state.lists.pastHtml, m.id, 'mvp', m); }
  async function readMvp(m) {
    const w = window.open(mvpPath(m), 'tvxmvp', 'width=420,height=640,left=40,top=40');
    if (!w) { eng.popupBlocked = true; throw new Error('Pop-up blocked: allow pop-ups for cricheroes.com'); }
    eng.popupBlocked = false;
    try {
      for (let i = 0; i < 40; i++) {
        await sleep(1000);
        let rows = null;
        try { rows = parseMvp(w.document); } catch (e) { }
        if (rows && rows.length >= 4) { await sleep(1500); try { const again = parseMvp(w.document); if (again && again.length >= rows.length) rows = again; } catch (e) { } return rows; }
      }
      throw new Error('MVP table did not appear for match ' + m.id);
    } finally { try { w.close(); } catch (e) { } }
  }
  // One row per player: the profile link gives the id; the nearest box around it that holds the
  // "Batting … Bowling … Fielding … Total …" labels gives the four numbers, read by label.
  function parseMvp(doc) {
    const out = {}; const N = '(-?\\d+(?:\\.\\d+)?)';
    const pick = (t, k) => { const m = t.match(new RegExp(k + '\\s*' + N, 'i')); return m ? +m[1] : null; };
    doc.querySelectorAll('a[href*="/player-profile/"]').forEach(a => {
      const id = (a.getAttribute('href').match(/player-profile\/(\d+)/) || [])[1]; if (!id || out[id]) return;
      let box = a, txt = '';
      for (let k = 0; k < 8 && box; k++) {
        txt = (box.innerText || '').replace(/\u00a0/g, ' ');
        if (/Total\s*-?\d/i.test(txt)) break;
        if (box.parentElement && box.parentElement.querySelectorAll('a[href*="/player-profile/"]').length > 1) { txt = ''; break; }
        box = box.parentElement;
      }
      const v = { bat: pick(txt, 'Batting'), bowl: pick(txt, 'Bowling'), field: pick(txt, 'Fielding'), total: pick(txt, 'Total') };
      if (v.total === null) return;
      const head = txt.split(/\n\s*Batting/i)[0].replace(/\s+/g, ' ').trim();
      const nm = head.match(/^(.*?)\s*\(([^)]*)\)/);
      out[id] = { id, name: cleanName(nm ? nm[1] : (a.innerText || head)), team: cleanName(nm ? nm[2] : ''), bat: v.bat || 0, bowl: v.bowl || 0, field: v.field || 0, total: v.total };
    });
    return Object.values(out);
  }
  // Playing XI: the match's Teams tab lists each side's XI (Impact Player included) with captain and keeper
  // badges. It is drawn in the browser, so it is read in the same small pop-up window as the MVP tab.
  async function readLineup(m) {
    const w = window.open(scorecardPath(livePgHtml(), m.id, 'teams', m), 'tvxmvp', 'width=420,height=640,left=40,top=40');
    if (!w) { eng.popupBlocked = true; throw new Error('Pop-up blocked: allow pop-ups for cricheroes.com'); }
    try {
      for (let i = 0; i < 30; i++) {
        await sleep(1000);
        let g = null; try { g = parseLineup(w.document); } catch (e) { }
        if (g && g.length >= 2 && g.every(x => x.length >= 2)) return g;
      }
      throw new Error('Teams tab did not load for match ' + m.id);
    } finally { try { w.close(); } catch (e) { } }
  }
  function livePgHtml() { return (state.lastList && state.lastList.pg && state.lastList.pg.html) || (state.lists && state.lists.pastHtml) || ''; }
  function parseLineup(doc) {
    const groups = new Map();
    doc.querySelectorAll('a[href*="/player-profile/"]').forEach(a => {
      const id = (a.getAttribute('href').match(/player-profile\/(\d+)/) || [])[1]; if (!id) return;
      let e = a.parentElement, box = null;
      while (e && e !== doc.body) { const n = e.querySelectorAll('a[href*="/player-profile/"]').length; if (n > 3 && n < 20) { box = e; break; } e = e.parentElement; }
      if (!box) return;   // e.g. the Player of the Match card
      const alts = [...a.querySelectorAll('img')].map(i => (i.alt || '').toLowerCase());
      const role = alts.includes('wicket-keeper-captain') ? 'wkc' : alts.includes('wicket-keeper') ? 'wk' : alts.includes('captain') ? 'c' : '';
      const g = groups.get(box) || []; if (!g.find(p => p.id === id)) g.push({ id, role }); groups.set(box, g);
    });
    return [...groups.values()];
  }
  // which team each group belongs to: most of its players are in that team's tournament squad
  function lineupTeams(m, groups) {
    const sq = state.squads || {}; const out = {};
    groups.forEach(g => {
      const votes = {}; g.forEach(p => { const t = sq[p.id] && sq[p.id].t; if (t) votes[t] = (votes[t] || 0) + 1; });
      const best = Object.entries(votes).sort((x, y) => y[1] - x[1])[0];
      if (best && [String(m.a.id), String(m.b.id)].includes(String(best[0])) && !out[best[0]]) out[best[0]] = g;
    });
    return out;
  }

  async function engineSync(live, results) {
    if (!localStorage.getItem(ENGINE_KEY) || eng.busy) return;
    eng.busy = true;
    try {
      if (!eng.have) { const h = await engine('/relay/have'); eng.have = { matches: h.matches || {}, mvp: h.mvp || {} }; Object.assign(eng.sent, eng.have.matches); }
      // heartbeat with the schedule: every ~30 s during a match (XTAP shows the over), every minute otherwise
      if (state.cycle % (live.length ? 2 : 4) === 0 || !eng.beatOnce) {
        const fx = m => ({ id: m.id, round: m.round || '', start: m.start || '', status: m.status || '', battingTeamId: m.battingTeamId || null,
          a: { id: m.a.id, name: m.a.name, logo: m.a.logo, score: m.a.score || '' }, b: { id: m.b.id, name: m.b.name, logo: m.b.logo, score: m.b.score || '' },
          overs: (((m.battingTeamId === m.b.id ? m.b : m.a).inns || []).slice(-1)[0] || {}).overs || '',
          inning: m.inning || 1, recent: m.recent || '',
          striker: m.striker ? { id: m.striker.id, name: m.striker.name, r: m.striker.r, b: m.striker.b } : null,
          nonStriker: m.nonStriker ? { id: m.nonStriker.id, name: m.nonStriker.name, r: m.nonStriker.r, b: m.nonStriker.b } : null,
          bowler: m.bowler ? { id: m.bowler.id, name: m.bowler.name, o: m.bowler.o, r: m.bowler.r, w: m.bowler.w } : null });
        await engine('/relay/beat', { tournament: state.tInfo || { id: T.id }, live: live.map(fx), upcoming: (state.lists.upList || []).slice(0, 6).map(fx), recent: results.slice(0, 6).map(fx) });
        eng.beatOnce = true;
      }
      if (state.squads && state.teams) { const h = await sha8(JSON.stringify([state.teams, state.squads])); if (eng.squadsH !== h) { await engine('/relay/squads', { teams: state.teams, squads: state.squads }); eng.squadsH = h; } }
      // match data: only matches whose content changed since the last send
      let n = 0;
      for (const m of [...results, ...live]) {
        const h = await sha8(JSON.stringify(m));
        if (eng.sent[m.id] === h) continue;
        await engine('/relay/match', { match: m }); eng.sent[m.id] = h; n++;
        if (n >= 8) break;   // the rest go next cycle
      }
      // Playing XI: read when a match goes live; again every 3 minutes until both sides are found, then once at the second innings (Impact Player)
      eng.xi = eng.xi || {};
      const xiDue = live.find(m => { const x = eng.xi[m.id] || (eng.xi[m.id] = { done: 0, at: 0, inn: 0 }); const inn = m.inning || 1;
        return (x.done < 2 && Date.now() - x.at > 3 * 60000) || (x.done >= 2 && inn > x.inn && Date.now() - x.at > 60000); });
      if (xiDue) {
        const x = eng.xi[xiDue.id]; x.at = Date.now(); x.inn = xiDue.inning || 1;
        const byTeam = lineupTeams(xiDue, await readLineup(xiDue));
        for (const [tid, xi] of Object.entries(byTeam)) await engine('/relay/lineup', { matchId: xiDue.id, teamId: tid, xi });
        x.done = Object.keys(byTeam).length; if (x.done) log('Playing XI sent: ' + xiDue.a.name + ' v ' + xiDue.b.name + ' (' + x.done + ' teams)');
      }
      // MVP: read once when a finished match's scorecard is final, then once more 20 minutes later for corrections
      const now = Date.now();
      const due = (state.lists.pastList || []).find(m => {
        if (!scorecardFinal(state.results[m.id], m)) return false;
        const s = eng.mvp[m.id] || (eng.have.mvp[m.id] ? { n: 2 } : { n: 0, at: 0 });
        eng.mvp[m.id] = s;
        return s.n === 0 ? now >= (s.retry || 0) : (s.n === 1 && now - s.at > 20 * 60000);
      });
      if (due) {
        const s = eng.mvp[due.id];
        try {
          const rows = await readMvp(due);
          await engine('/relay/mvp', { matchId: due.id, rows });
          s.n++; s.at = now; log('MVP sent for ' + due.a.name + ' v ' + due.b.name + ' (' + rows.length + ' players)');
        } catch (e) { s.retry = now + 3 * 60000; throw e; }
      }
      eng.fails = 0; eng.last = 'Award Engine ✓ ' + new Date().toLocaleTimeString();
    } catch (e) {
      eng.fails++; eng.last = 'Award Engine: ' + e.message; log(eng.last);
    } finally { eng.busy = false; if (ui.eng) ui.eng.textContent = eng.last; }
  }

  // ---------- state & loop ----------
  const state = { cycle: 0, running: false, results: {}, lists: null, squads: null, points: null, teams: null, tName: '', tInfo: null, log: [] };

  async function refreshFull() {
    const [past, up, past2, teams, pts] = await Promise.all([
      getPage(tPath('matches/past-matches')), getPage(tPath('matches/upcoming-matches')),
      getPage(tPath('matches/past-matches')).catch(() => null),
      getPage(tPath('teams')), getPage(tPath('point-table')).catch(() => null)
    ]);
    const td = grab(teams.s, 'tournamentDetails');
    const tdd = td && (td.data || td);
    if (tdd) state.tInfo = { id: T.id, name: cleanName(tdd.name || tdd.tournament_name), city: tdd.city_name || '', from: tdd.from_date || tdd.start_date || '', to: tdd.to_date || tdd.end_date || '', logo: media('tournament_logo', tdd.tournament_logo || tdd.logo), cover: media('tournament_cover', tdd.tournament_cover || ''), organizer: cleanName(tdd.organizer_name || '') };
    // CricHeroes servers are not always in sync: merge two reads so a stale copy cannot hide a finished match
    const pastMap = new Map();
    [past, past2].forEach(pg => pg && arr(grab(pg.s, 'matches')).map(listMatch).forEach(m => pastMap.set(m.id, m)));
    (state.lists && state.lists.pastList || []).forEach(m => { if (!pastMap.has(m.id)) pastMap.set(m.id, m); });
    // CricHeroes lists only 12 completed matches per page. Past that, each team's own list is read too
    // (slowly, at most every 15 minutes) so no match is left out.
    if (pastMap.size >= 12 && (!state.sweepAt || Date.now() - state.sweepAt > 15 * 60000)) {
      state.sweepAt = Date.now(); let extra = '';
      for (const t of arr(grab(teams.s, 'teamResponse'))) {
        try {
          const pg = await getPage(tPath('matches/past-matches') + '?teamId=' + t.team_id); extra += pg.html;
          arr(grab(pg.s, 'matches')).map(listMatch).forEach(m => { if (!pastMap.has(m.id)) { pastMap.set(m.id, m); log('Found older match ' + m.id + ' via team list'); } });
        } catch (e) { log('Team list ' + t.team_id + ': ' + e.message); }
        await sleep(2500);
      }
      if (extra) state.pastHtmlExtra = extra;
    }
    const pastList = [...pastMap.values()];
    const upList = arr(grab(up.s, 'matches')).map(listMatch);
    if (!state.tName) { const any = arr(grab(past.s, 'matches'))[0] || arr(grab(up.s, 'matches'))[0]; if (any) state.tName = any.tournament_name; }
    state.lists = { pastList, upList, pastHtml: past.html + (state.pastHtmlExtra || '') };
    // squads
    const tr = arr(grab(teams.s, 'teamResponse'));
    const squads = {}; const teamList = [];
    tr.forEach(t => {
      teamList.push({ id: t.team_id, name: cleanName(t.team_name), logo: media('team_logo', t.team_logo) });
      arr(t.players).forEach(p => { squads[p.player_id] = { n: cleanName(p.player_name), p: /user_profile\.png$/.test(p.profile_photo || '') ? '' : media('user_profile', p.profile_photo), t: t.team_id }; });
    });
    if (teamList.length) { state.squads = squads; state.teams = teamList; }
    // points
    if (pts) {
      const ts = arr(grab(pts.s, 'teamStandings'));
      state.points = ts.map(g => ({ group: g.group, rows: arr(g.standing).map(r => ({ id: r.team_id, team: cleanName(r.team_name), p: r.matches, w: r.won, l: r.lost, nr: r.no_result, t: r.tied, pts: r.points, nrr: r.net_rr, last5: r.last_5 })) }));
    }
    // completed scorecards (fetch once each)
    for (const m of pastList) {
      const have = state.results[m.id];
      if (scorecardFinal(have, m)) continue;   // keep only scorecards that agree with the final result
      try {
        // up to 3 tries: an out-of-date CricHeroes server can return the page without the scorecard
        for (let t = 0; t < 3; t++) {
          const pg = await getPage(scorecardPath(state.lists.pastHtml, m.id, 'scorecard', m) + (t ? '?r=' + Date.now() : ''));
          const r = shapeResult(m, pg);
          // never replace a fuller copy with an emptier one
          const prev = state.results[m.id];
          if (scorecardFinal(r, m) || (!scorecardFinal(prev, m) && (r.scorecard || []).length >= ((prev || {}).scorecard || []).length)) state.results[m.id] = r;
          if (scorecardFinal(r, m)) break;
          await sleep(600);
        }
      }
      catch (e) { log('Scorecard ' + m.id + ': ' + e.message); }
      await sleep(400);
    }
  }


  async function build() {
    const full = state.cycle % FULL_EVERY === 0 || !state.lists;
    if (full) await refreshFull();
    // read the live list 3 times and keep matches seen in at least 2 reads (stale servers return old lists)
    // one read normally; two more (majority vote) only when the set of live matches seems to change
    const reads = [];
    const readList = async i => { try { reads.push(await getPage(tPath('matches/live-matches') + '?r=' + Date.now() + i)); } catch (e) { log('Live list: ' + e.message); } };
    // during a match the list is re-read every 2nd update; in between, the last list is reused and only the match page is fetched
    if (state.cycle % 2 === 1 && state.lastList && (state.prevLive || []).length && Date.now() - state.lastList.t < 45000) reads.push(state.lastList.pg);
    else { await readList(0); if (reads[0]) state.lastList = { pg: reads[0], t: Date.now() }; }
    const ids0 = reads[0] ? arr(grab(reads[0].s, 'matches')).map(x => x.match_id).sort().join() : null;
    if (ids0 === null || ids0 !== (state.prevLive || []).slice().sort().join()) { await readList(1); await readList(2); }
    if (!reads.length) throw new Error('CricHeroes live list unavailable');
    const seen = new Map(), count = new Map();
    reads.forEach(pg => arr(grab(pg.s, 'matches')).map(listMatch).forEach(m => { count.set(m.id, (count.get(m.id) || 0) + 1); seen.set(m.id, m); }));
    const need = reads.length >= 2 ? 2 : 1;
    const finished = new Set((state.lists.pastList || []).map(m => m.id));
    const liveList = [...seen.values()].filter(m => count.get(m.id) >= need && !finished.has(m.id));
    const livePg = reads.find(pg => liveList.every(m => pg.html.includes(String(m.id)))) || reads[0];
    const live = [];
    for (const m of liveList) {
      try {
        // read the live page twice and keep the more advanced copy
        const path = scorecardPath(livePg.html, m.id, 'live', m);
        const p1 = await getPage(path);
        let pg = p1;
        // second read only if this copy looks older than what we already published
        state.prog = state.prog || {};
        if (progress(p1.s) < (state.prog[m.id] || 0)) { try { const p2 = await getPage(path + (path.includes('?') ? '&' : '?') + 'r=' + Date.now()); if (progress(p2.s) > progress(p1.s)) pg = p2; } catch (e) { } }
        state.prog[m.id] = Math.max(state.prog[m.id] || 0, progress(pg.s));
        let sc = null; if (!grab(pg.s, 'scoreCardData') || !arr(grab(pg.s, 'scoreCardData')).length) { try { sc = await getPage(scorecardPath(livePg.html, m.id, 'scorecard', m)); } catch (e) { } }
        live.push(forwardOnly(shapeLive(m, pg, sc)));
      }
      catch (e) { live.push(forwardOnly(m)); log('Live ' + m.id + ': ' + e.message); }
    }
    // a match that just ended: drop its cached result so it is re-read
    (state.prevLive || []).forEach(id => { if (!liveList.find(m => m.id === id)) { delete state.results[id]; state.cycle = -1; } });
    state.prevLive = liveList.map(m => m.id);

    const results = (state.lists.pastList || []).map(m => state.results[m.id] || m)
      .sort((x, y) => new Date(y.start) - new Date(x.start));
    const tournament = state.tInfo || { id: T.id, name: cleanName(state.tName) };
    if (!tournament.name) tournament.name = cleanName(state.tName);
    const now = new Date(trueNow()).toISOString();
    const resultsObj = { v: 1, tournament, results, points: state.points || [], teams: state.teams || [], squads: state.squads || {} };
    const rev = hash(JSON.stringify(resultsObj));
    const liveObj = { v: 1, updated: now, tournament, live, upcoming: state.lists.upList.filter(u => !liveList.find(l => l.id === u.id)), resultsRev: rev, relay: { every: LIVE_EVERY } };
    return { liveObj, resultsObj, live, results };
  }

  async function cycle() {
    const { liveObj, resultsObj, live, results } = await build();
    const resFull = Object.assign({ updated: liveObj.updated }, resultsObj);
    const pushedR = await publish('data/results.json', resFull);
    // GitHub's raw file server caches a path for 5 min, so fresh copies also go to never-seen-before paths:
    // results by content hash, live data by 30-second time slot. Viewers read those first.
    if (pushedR || !state.resPushed) { await publish(`data/res/${liveObj.resultsRev}.json`, resFull, true); state.resPushed = true; }
    // live.json is re-published at least every 2nd cycle as a heartbeat
    // during a match: one fresh 20-second slot file per update (viewers read these); live.json every 3rd update as a backup.
    // GitHub writes stay near 4 a minute.
    let pushedL = false;
    if (live.length) {
      await publish(`data/slot15/${Math.floor(trueNow() / 15000)}.json`, liveObj, true); pushedL = true;
      if (state.cycle % 4 === 0) await publish('data/live.json', liveObj, true);
    } else {
      pushedL = await publish('data/live.json', liveObj, state.cycle % 3 === 0);
      if (pushedL) await publish(`data/slot15/${Math.floor(trueNow() / 15000)}.json`, liveObj, true);
    }
    engineSync(live, results);   // runs alongside; never holds up the live page
    state.cycle++;
    setStatus(`${live.length ? '● LIVE ' + live.map(l => l.a.name + ' v ' + l.b.name).join(', ') : 'No live match'} · ${results.length} results · ${pushedL || pushedR ? 'published' : 'no change'} ${new Date().toLocaleTimeString()}`);
  }
  function hash(s) { let h = 0; for (let i = 0; i < s.length; i++) { h = (h * 31 + s.charCodeAt(i)) | 0; } return (h >>> 0).toString(36); }

  async function run() {
    if (state.running) return; state.running = true; ui.btn.textContent = 'Stop relay';
    try { await ensureBranch(); } catch (e) { log(e.message); setStatus('Could not reach GitHub – check the token'); stop(); return; }
    while (state.running) {
      const t0 = Date.now();
      // watchdog: a cycle that is still going after 3 minutes is abandoned and the next one starts
      try { await Promise.race([cycle(), sleep(180000).then(() => { throw new Error('update took too long, starting over'); })]); }
      catch (e) { log(e.message); setStatus('Retrying… ' + e.message); }
      const wait = Math.max(5000, LIVE_EVERY * 1000 - (Date.now() - t0));
      await sleep(wait);
    }
  }
  function stop() { state.running = false; ui.btn.textContent = 'Start relay'; }

  // ---------- UI ----------
  function log(msg) { state.log.unshift(new Date().toLocaleTimeString() + ' ' + msg); state.log.length = Math.min(state.log.length, 6); ui.log.textContent = state.log.join('\n'); }
  function setStatus(t) { if (ui.status) ui.status.textContent = t; }
  function showReverify() { if (!ui.rv) return; ui.rv.style.display = ''; }
  const ui = {};
  (function build() {
    const box = document.createElement('div');
    box.id = 'tenvox-relay';
    box.innerHTML = `
      <style>
        #tenvox-relay{position:fixed;z-index:2147483647;right:16px;bottom:16px;width:330px;font:13px/1.4 system-ui,Segoe UI,Roboto,sans-serif;color:#F4F1EA;background:#081428;border:1px solid #18C97A;border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.45);overflow:hidden}
        #tenvox-relay header{display:flex;align-items:center;gap:8px;padding:10px 12px;background:#0F2547;font-weight:700;letter-spacing:.08em}
        #tenvox-relay header b{color:#18C97A}
        #tenvox-relay header span{margin-left:auto;cursor:pointer;opacity:.7}
        #tenvox-relay .bd{padding:12px}
        #tenvox-relay input{width:100%;box-sizing:border-box;padding:8px;border-radius:8px;border:1px solid #2a4570;background:#12284A;color:#fff}
        #tenvox-relay button{margin-top:8px;width:100%;padding:9px;border:0;border-radius:8px;background:#18C97A;color:#081428;font-weight:800;cursor:pointer}
        #tenvox-relay .st{margin-top:8px;color:#B9C6D8}
        #tenvox-relay pre{margin:8px 0 0;white-space:pre-wrap;color:#7f93b3;font-size:11px;max-height:90px;overflow:auto}
        #tenvox-relay a{color:#18C97A}
      </style>
      <header><b>TENVOX</b> LIVE RELAY<span title="Hide">✕</span></header>
      <div class="bd">
        <div class="tok"><input type="password" placeholder="Paste GitHub token (one-time)" autocomplete="off"></div>
        <div class="ek" style="margin-top:6px"><input type="password" placeholder="Award Engine key (one-time, optional)" autocomplete="off"></div>
        <button>Start relay</button>
        <div class="st">Tournament ${T.id}. Keep this tab open during matches.</div>
        <div class="eng" style="margin-top:4px;color:#7f93b3;font-size:11px"></div>
        <button class="rv" style="display:none;background:#FFB020">Re-verify CricHeroes (tap once)</button>
        <pre></pre>
        <div style="margin-top:6px;font-size:11px;color:#7f93b3">Public page: <a href="https://${OWNER}.github.io/${REPO}/" target="_blank">${OWNER}.github.io/${REPO}</a> · <span class="clr" style="cursor:pointer;text-decoration:underline">forget token</span> · <span class="eclr" style="cursor:pointer;text-decoration:underline">forget engine key</span></div>
      </div>`;
    document.body.appendChild(box);
    ui.box = box; ui.btn = box.querySelector('button'); ui.status = box.querySelector('.st'); ui.log = box.querySelector('pre'); ui.rv = box.querySelector('.rv');
    ui.rv.onclick = () => { const w = window.open(tPath('matches/live-matches'), 'tvxverify', 'width=480,height=640'); setTimeout(() => { try { w && w.close(); } catch (e) { } ui.rv.style.display = 'none'; }, 20000); };
    const inp = box.querySelector('.tok input'); const tok = box.querySelector('.tok');
    const ek = box.querySelector('.ek'), ekIn = ek.querySelector('input'); ui.eng = box.querySelector('.eng');
    if (localStorage.getItem(ENGINE_KEY)) { ek.style.display = 'none'; ui.eng.textContent = 'Award Engine: on'; }
    const saveEngineKey = () => { const v = ekIn.value.trim(); if (!v) return; localStorage.setItem(ENGINE_KEY, v); ekIn.value = ''; ek.style.display = 'none'; eng.have = null; ui.eng.textContent = 'Award Engine: key saved'; };
    ekIn.addEventListener('change', saveEngineKey);
    if (localStorage.getItem(TOKEN_KEY)) tok.style.display = 'none';
    ui.btn.onclick = () => {
      if (state.running) return stop();
      saveEngineKey();
      if (!localStorage.getItem(TOKEN_KEY)) { const v = inp.value.trim(); if (!v) { setStatus('Paste the GitHub token first.'); return; } localStorage.setItem(TOKEN_KEY, v); inp.value = ''; tok.style.display = 'none'; }
      run();
    };
    box.querySelector('.eclr').onclick = () => { localStorage.removeItem(ENGINE_KEY); eng.have = null; ek.style.display = ''; ui.eng.textContent = 'Award Engine: off (key removed)'; };
    box.querySelector('header span').onclick = () => { box.style.display = 'none'; };
    box.querySelector('.clr').onclick = () => { localStorage.removeItem(TOKEN_KEY); stop(); tok.style.display = ''; setStatus('Token removed from this browser.'); };
  })();

  window.__tenvoxRelay = { show: () => { ui.box.style.display = ''; }, state, cycle, run, stop, build, eng, engineSync, _test: { parseMvp, readMvp, getPage, grab, shapeLive, shapeResult, listMatch, refreshFull, tPath } };
  if (localStorage.getItem(TOKEN_KEY)) run();
})();
