/**
 * TENVOX Awards Export (read-only Google Apps Script web app, in the account that owns the KNPL-7 registration Sheet).
 * Gives the TENVOX Award Engine, for every KNPL-7 squad player: the CricHeroes ID used in KNPL-7, year and month of birth,
 * main and sub profession, playing role, category, whether new to KNPL (no KNPL season in Player Stats > Check Details)
 * and jersey number. It only reads the Sheet. No phone numbers, emergency contacts or photos are sent.
 * Every call must carry the secret saved in Script properties as AWARDS_SECRET (the Award Engine's PROFILE_SECRET).
 */
var SHEET_ID = '1yLTJPg-2sh2xjuF8jVH6imyHxF99tVRmd8RvdStvZpw';

function doGet() { return ContentService.createTextOutput('TENVOX Awards Export is running.'); }
function doPost(e) {
  var out;
  try {
    var b = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var want = PropertiesService.getScriptProperties().getProperty('AWARDS_SECRET');
    if (!want || String((b.args || {}).secret || '') !== want) throw new Error('Not allowed.');
    out = {ok: true, result: awardsExport_()};
  } catch (err) { out = {ok: false, error: String(err && err.message || err)}; }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function ss_() { return SpreadsheetApp.openById(SHEET_ID); }
function read_(name, raw) { var s = ss_().getSheetByName(name); if (!s) return {head: [], rows: []}; var v = raw ? s.getDataRange().getValues() : s.getDataRange().getDisplayValues(); return {head: v[0].map(function (x) { return String(x).trim(); }), rows: v.slice(1)}; }
function col_(head, name) { var n = name.toLowerCase(); for (var k = 0; k < head.length; k++) if (head[k].toLowerCase() === n) return k; return -1; }
function id4_(v) { var m = String(v == null ? '' : v).match(/(\d+)\s*$/); return m ? ('0000' + m[1]).slice(-4) : ''; }
function ids_(s) { var seen = {}, out = []; String(s || '').split(/[^0-9]+/).forEach(function (x) { if (x.length >= 4 && x.length <= 10 && !seen[x]) { seen[x] = 1; out.push(x); } }); return out; }
function month_(v) {
  if (v instanceof Date) return v.getFullYear() < 1901 ? v.getDate() : v.getMonth() + 1;   // a month typed as 9 but shown as a date (9 Jan 1900)
  var t = String(v == null ? '' : v).trim(), m = t.match(/^(\d{1,2})$/); if (m) return +m[1];
  var names = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'], i = names.indexOf(t.slice(0, 3).toLowerCase());
  return i >= 0 ? i + 1 : '';
}

function awardsExport_() {
  var sq = read_('Team Squads'), qT = col_(sq.head, 'Team'), qI = col_(sq.head, 'Reg ID'), qN = col_(sq.head, 'Player Name');
  var pf = read_('Player Profile', true), h = pf.head, P = {};
  var c = function (n) { return col_(h, n); };
  pf.rows.forEach(function (r) { var id = id4_(r[c('Reg ID')]); if (id) P[id] = r; });
  var st = read_('Player Stats'), sI = col_(st.head, 'KNPL ID'), sC = col_(st.head, 'Check Details'), sU = col_(st.head, 'CricHeroes IDs Used'), S = {};
  st.rows.forEach(function (r) { var id = id4_(r[sI]); if (id) S[id] = {seasons: String(r[sC]).match(/KNPL-\d+/gi) || [], ch: sU >= 0 ? ids_(r[sU]) : []}; });
  var cat = {}, ap = read_('Final Auction Pool (Frozen 22-11-2026)'), aI = col_(ap.head, 'Reg ID'), aC = col_(ap.head, 'Category');
  ap.rows.forEach(function (r) { var id = id4_(r[aI]); if (id) cat[id] = String(r[aC]).trim(); });
  var dr = read_('Final Draft (Frozen 27-11-2026)'), dP = col_(dr.head, 'Drafted Players (name | category | SR | draft point | draft price)');
  if (dP >= 0) dr.rows.forEach(function (r) { String(r[dP]).split('\n').forEach(function (l) { var m = l.match(/KNPL7-(\d{4})[^|]*\|\s*([^|]+)\|/); if (m && !cat[m[1]]) cat[m[1]] = m[2].trim(); }); });
  var jer = {}, jd = read_('Jersey Details'), jI = col_(jd.head, 'Reg ID'), jN = col_(jd.head, 'Number');
  jd.rows.forEach(function (r) { var id = id4_(r[jI]); if (id && String(r[jN]).trim()) jer[id] = String(r[jN]).trim(); });
  var players = [];
  sq.rows.forEach(function (r) {
    var id = id4_(r[qI]); if (!id || !String(r[qT]).trim()) return;
    var p = P[id] || [], s = S[id] || {seasons: [], ch: []}, g = function (n) { var k = c(n); return k >= 0 && p[k] != null ? p[k] : ''; };
    var main = String(g('Main Profession')), sub = String(g('Sub Profession'));
    players.push({reg: id, name: String(r[qN]).trim(), team: String(r[qT]).trim(),
      ch: String(g('CricHeroes ID (KNPL-7)')).trim() || (s.ch[0] || ''), chAll: s.ch,
      yob: +g('Year of Birth') || '', month: month_(g('Birth Month')),
      prof: main === 'Other' ? (String(g('Main Profession (Other)')) || 'Other') : main,
      sub: sub === 'Other' ? (String(g('Sub Profession (Other)')) || 'Other') : sub,
      role: String(g('Playing Role')), cat: cat[id] || '', newKnpl: s.seasons.length === 0, knplSeasons: s.seasons.join(', '), jersey: jer[id] || ''});
  });
  return {players: players, at: Utilities.formatDate(new Date(), 'Asia/Kolkata', 'dd MMM yyyy, h:mm a')};
}

/* Run once from the editor to check: logs how many players and the first one (no secret needed here). */
function testExport() { var r = awardsExport_(); Logger.log(r.players.length + ' players; first: ' + JSON.stringify(r.players[0])); }
