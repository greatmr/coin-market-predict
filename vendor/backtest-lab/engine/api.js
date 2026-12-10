/* Live API client and adapter for the Coins Predicts Research API (guide v1.0, 2026-12-04).
   Read-only. Token is kept in memory only and never written to the report. */
(function (root) {
'use strict';
const MIN = 60000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const toMs = v => (v === null || v === undefined || v === '') ? NaN : (typeof v === 'number' ? v : (/^\d{10,}$/.test(String(v)) ? +v : Date.parse(v)));
const num = v => (v === null || v === undefined || v === '') ? NaN : +v;
const LOADABLE_SKIP = new Set(['DATA_UNAVAILABLE', 'MAPPING_AMBIGUOUS', 'ELIGIBILITY_UNKNOWN', 'UNVERIFIABLE']);

function apiError(code, status, message) { const e = new Error(message || code); e.code = code; e.status = status || 0; return e; }

function makeClient(o) {
  const base = String(o.base || '').replace(/\/+$/, ''), token = String(o.token || '').trim();
  const f = o.fetchImpl || ((...a) => root.fetch(...a));
  const minGap = o.minGapMs !== undefined ? o.minGapMs : (o.rpm > 0 ? Math.ceil(60000 / o.rpm) : 550);   // o.rpm = requests per minute we allow ourselves (API limit is a parameter of the server, now 600/min); default 550 ms = old 120/min limit
  const st = { requests: 0, bytes: 0, dead: false, last: 0, retryAfterWaits: 0 };
  async function get(path) {
    if (st.dead) throw apiError('TOKEN_INVALID', 401, 'Stopped after the first 401 (protects the failed-authentication allowance).');
    for (let attempt = 0; attempt < 4; attempt++) {
      const slot = Math.max(Date.now(), (st.nextSlot || 0)); st.nextSlot = slot + minGap; const wait = slot - Date.now(); if (wait > 0) await sleep(wait);   // reserve a time slot so parallel calls stay spaced
      st.last = Date.now(); st.requests++; const t0 = Date.now(); let res;
      try { res = await f(base + path, { method: 'GET', headers: { Authorization: 'Bearer ' + token }, credentials: 'omit', cache: 'no-store' }); }
      catch (e) { throw apiError('NETWORK', 0, 'Request failed before any HTTP answer (network, CORS allow-list, mixed content or file:// origin).'); }
      if (res.status === 429) { const ra = Math.min(120, Math.max(1, +res.headers.get('Retry-After') || 5)); st.retryAfterWaits++; if (o.onWait) o.onWait(ra); await sleep(ra * 1000); continue; }
      const text = await res.text(); st.bytes += text.length; let body = null; try { body = JSON.parse(text); } catch (e) { /* keep null */ }
      if (!res.ok) {
        const code = (body && body.errors && body.errors[0] && body.errors[0].code) || ('HTTP_' + res.status);
        if (res.status === 401) st.dead = true;
        throw apiError(code, res.status, (body && body.errors && body.errors[0] && body.errors[0].message) || code);
      }
      return { data: body && body.data, status: res.status, ms: Date.now() - t0, bytes: text.length };
    }
    throw apiError('RATE_LIMITED', 429);
  }
  return { get, stats: st };
}

/* ---- adapter: API row + path -> lab event (same shape the file loader produces) ---- */
function sortedPoints(tArr, pArr) {
  const n = Math.min(tArr.length, pArr.length), idx = []; for (let i = 0; i < n; i++) { const t = toMs(tArr[i]), p = num(pArr[i]); if (isFinite(t) && p > 0) idx.push([t, p]); }
  idx.sort((a, b) => a[0] - b[0]);
  return idx;
}
function lineOf(spot) { const L = spot && spot.line; if (!L) return null; return { m0: toMs(L.m0 !== undefined ? L.m0 : L.start), prices: L.prices || L.p || [], kinds: L.kinds || L.k || '' }; }
function refOf(r) { if (!r) return null; const p = num(r.price !== undefined ? r.price : r.p), t = toMs(r.at !== undefined ? r.at : r.t); return (p > 0 && isFinite(t)) ? { t, p } : null; }

/* Values that existed when the signal was published. ONLY these may drive signal selection: list rows also carry later results (highest, status, coinEvents, overlapping) which must never be used for entry decisions. */
function atSignalOf(row) { return { points: num(row.points), cmcPrice: num(row.cmcPriceUsd), cmcQuoteAt: toMs(row.cmcQuoteAt) }; }

function toEvent(row, path) {
  const w = row.window || {};
  const e = { id: row.id, sym: row.symbol || '', cmc: String(row.cmcId === undefined ? '' : row.cmcId), name: row.name || '', stars: num(row.stars), start: toMs(w.start), end: toMs(w.end), detected: toMs(row.crawlAt),
    pair: row.pair || row.lbankPair || '', contract: (row.futuresSampled && (row.futuresSampled.contract || row.futuresSampled.symbol)) || '', spot: null, fut: null,
    spotStatus: row.status || '', futStatus: (row.futuresSampled && row.futuresSampled.status) || '', provisional: !!row.provisional || row.status !== 'FINAL', atSignal: atSignalOf(row), sig: path && path.sig, av: 2 /* adapter version: 2 = uses highs/lows and futures candles */ };
  const sp = path && path.spot, ln = lineOf(sp);
  if (ln && isFinite(ln.m0)) {
    const n0 = Math.min(ln.prices.length, ln.kinds.length), t = [], c = [], v = [];
    for (let i = 0; i < n0; i++) { const k = ln.kinds[i], p = num(ln.prices[i]); if (k === 'B' || k === 'M' || !(p > 0)) continue; t.push(ln.m0 + i * MIN); c.push(p); v.push(k === 'V' ? 1 : 0); }
    const n = t.length, T = Float64Array.from(t), C = Float64Array.from(c);
    /* real API: per-minute highs/lows exist (spot.line.highs/lows). Open = previous close (rule of the Spot observation). */
    const L0 = sp.line, hasHL = Array.isArray(L0.highs) && Array.isArray(L0.lows) && L0.highs.length >= n0 && L0.lows.length >= n0;
    let Hh = C, Ll = C, Oo = C;
    if (hasHL && n) { Hh = new Float64Array(n); Ll = new Float64Array(n); Oo = new Float64Array(n); let j = 0;
      for (let i = 0; i < n0; i++) { const k = ln.kinds[i], p = num(ln.prices[i]); if (k === 'B' || k === 'M' || !(p > 0)) continue; const hi = num(L0.highs[i]), lo = num(L0.lows[i]); Oo[j] = j ? C[j - 1] : C[j]; Hh[j] = hi > 0 ? Math.max(hi, C[j], Oo[j]) : Math.max(C[j], Oo[j]); Ll[j] = lo > 0 ? Math.min(lo, C[j], Oo[j]) : Math.min(C[j], Oo[j]); j++; } }
    e.spot = { path: n ? { n, dur: MIN, t: T, o: Oo, h: Hh, l: Ll, c: C, v: Uint8Array.from(v) } : null, trades: null, ref: refOf(sp.reference) || refOf(row.reference), status: row.status || '' };
  } else if (refOf(row.reference)) e.spot = { path: null, trades: null, ref: refOf(row.reference), status: row.status || '' };
  const fu = path && path.futures;
  if (fu) {
    const off = e.start, pts = fu.points ? sortedPoints((fu.points.t || []).map(x => { const v = Number(x); return (isFinite(v) && v < 1e11 && isFinite(off)) ? off + v : x; }), fu.points.p || []) : [], n = pts.length; /* real API: points.t = ms offset from window.start */
    const T = Float64Array.from(pts, x => x[0]), P = Float64Array.from(pts, x => x[1]);
    let cand = null; const fc = fu.candles;
    if (fc && Array.isArray(fc.closes) && Array.isArray(fc.highs) && Array.isArray(fc.lows) && isFinite(toMs(fc.m0))) {
      const m0 = toMs(fc.m0), kk = fc.kinds || '', ct = [], co = [], ch = [], cl = [], cc = []; let prev = NaN;
      for (let i = 0; i < fc.closes.length; i++) { const c1 = num(fc.closes[i]), h1 = num(fc.highs[i]), l1 = num(fc.lows[i]); if (!(c1 > 0 && h1 > 0 && l1 > 0) || (kk[i] && kk[i] !== 'T')) continue; const o1 = isFinite(prev) ? prev : c1; ct.push(m0 + i * MIN); co.push(o1); ch.push(Math.max(h1, c1, o1)); cl.push(Math.min(l1, c1, o1)); cc.push(c1); prev = c1; }
      if (ct.length) cand = { n: ct.length, dur: MIN, t: Float64Array.from(ct), o: Float64Array.from(co), h: Float64Array.from(ch), l: Float64Array.from(cl), c: Float64Array.from(cc) };
    }
    e.fut = { candles: cand, quotes: n ? { n, dur: 0, t: T, o: P, h: P, l: P, c: P } : null, ref: refOf(fu.reference), status: fu.status || e.futStatus };
    if (!e.fut.quotes && !e.fut.ref) e.fut = null;
  }
  return e;
}

/* ---- connection self-test: the checks a developer needs to see pass ---- */
async function selfTest(client, step) {
  const out = []; const add = (name, ok, detail, extra) => { const r = Object.assign({ name, ok, detail }, extra || {}); out.push(r); if (step) step(r); return r; };
  let rows = [], first = null, pathRes = null;
  try {
    const r = await client.get('/api/observations/version'); const d = r.data || {};
    const miss = ['spotToken', 'futuresToken', 'observations'].filter(k => d[k] === undefined || d[k] === null);
    add('GET /api/observations/version', !miss.length, miss.length ? 'Missing fields: ' + miss.join(', ') : `observations ${d.observations}, lastChangeAt ${d.lastChangeAt || 'n/a'}`, { status: r.status, ms: r.ms });
  } catch (e) { add('GET /api/observations/version', false, explain(e), { status: e.status }); return out; }
  try {
    const r = await client.get('/api/observations?limit=5&sort=start&dir=desc'); const d = r.data || {}; rows = d.rows || [];
    const need = ['id', 'symbol', 'cmcId', 'stars', 'status', 'window']; const miss = rows.length ? need.filter(k => rows[0][k] === undefined) : [];
    const wOk = rows.length ? !!(rows[0].window && rows[0].window.start && rows[0].window.end) : true;
    add('GET /api/observations (list)', Array.isArray(d.rows) && typeof d.total === 'number' && !miss.length && wOk, !Array.isArray(d.rows) ? 'rows is not an array' : (miss.length ? 'Row fields missing: ' + miss.join(', ') : (wOk ? `total ${d.total}, rows ${rows.length}` : 'window.start/end missing')), { status: r.status, ms: r.ms });
  } catch (e) { add('GET /api/observations (list)', false, explain(e), { status: e.status }); return out; }
  first = rows.find(x => x.futuresSampled && !LOADABLE_SKIP.has(x.status)) || rows.find(x => !LOADABLE_SKIP.has(x.status)) || rows[0];
  if (!first) { add('GET /api/observations/{id}/path', false, 'No rows to test with.'); return out; }
  try {
    const r = await client.get('/api/observations/' + encodeURIComponent(first.id) + '/path'); pathRes = r.data || {};
    const ln = lineOf(pathRes.spot), problems = [];
    if (!pathRes.sig) problems.push('sig missing');
    if (!ln) problems.push('spot.line missing'); else { if (!isFinite(ln.m0)) problems.push('spot.line.m0 not a time'); if (!ln.prices.length) problems.push('spot.line.prices empty'); if (ln.prices.length !== ln.kinds.length) problems.push(`prices ${ln.prices.length} vs kinds ${ln.kinds.length} differ`); }
    const fp = pathRes.futures && pathRes.futures.points; if (pathRes.futures && fp && (!Array.isArray(fp.t) || !Array.isArray(fp.p) || fp.t.length !== fp.p.length)) problems.push('futures.points.t/p invalid');
    add('GET /api/observations/{id}/path', !problems.length, problems.length ? problems.join('; ') : `${first.symbol} ${first.status}: ${ln ? ln.kinds.length : 0} Spot minutes, ${fp && fp.t ? fp.t.length : 0} Futures quotes, ${(r.bytes / 1024).toFixed(0)} KB`, { status: r.status, ms: r.ms, bytes: r.bytes });
  } catch (e) { add('GET /api/observations/{id}/path', false, explain(e), { status: e.status }); return out; }
  try {
    const r = await client.get('/api/observations/' + encodeURIComponent(first.id) + '/path?unless=' + encodeURIComponent(pathRes.sig)); const d = r.data || {};
    add('Path with unless=sig answers "unchanged"', d.unchanged === true, d.unchanged === true ? 'unchanged: true (no re-download)' : 'The path changed between the two calls or unchanged is missing (expected only if data moved in between).', { status: r.status, ms: r.ms });
  } catch (e) { add('Path with unless=sig answers "unchanged"', false, explain(e), { status: e.status }); }
  try {
    const ev = toEvent(first, pathRes), sp = ev.spot && ev.spot.path, issues = [];
    if (!(ev.start > 0 && ev.end > ev.start)) issues.push('window times not parsed');
    if (!sp || !sp.n) issues.push('no Spot minutes after conversion');
    else { for (let i = 1; i < sp.n; i++) if (!(sp.t[i] > sp.t[i - 1])) { issues.push('Spot minutes not increasing'); break; } if (sp.t[0] + MIN <= ev.start - MIN) issues.push('Spot path starts before the window'); }
    if (!(ev.spot && ev.spot.ref)) issues.push('Spot reference missing');
    if (ev.fut && !ev.fut.ref) issues.push('Futures reference missing (futures.reference needs price and at)');
    add('Adapter: API data becomes a lab event', !issues.length, issues.length ? issues.join('; ') : `Spot ${sp.n} minutes, Futures ${ev.fut && ev.fut.quotes ? ev.fut.quotes.n : 0} quotes, reference ${ev.spot.ref.p}`);
  } catch (e) { add('Adapter: API data becomes a lab event', false, 'Exception: ' + e.message); }
  return out;
}
function explain(e) {
  if (e.code === 'NETWORK') return e.message + (typeof location !== 'undefined' && location.protocol === 'file:' ? ' This page is opened as file://; serve it over http (python3 -m http.server 8765).' : ' Ask the API owner to allow this page origin: ' + (typeof location !== 'undefined' ? location.origin : '?'));
  if (e.code === 'TOKEN_INVALID') return 'Token wrong, expired or revoked. Not retried.';
  if (e.code === 'BEARER_NOT_ALLOWED') return 'Endpoint, method or protocol not accepted for tokens (HTTPS required).';
  return e.code + (e.message && e.message !== e.code ? ': ' + e.message : '');
}

/* ---- delta merge: GET /api/observations/changes returns only the NEW points since a cursor; merge them into the saved event by time ---- */
function lowerB(a, x) { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < x) lo = m + 1; else hi = m; } return lo; }
function mergePath(old, nw) {
  if (!nw || !nw.n) return old; if (!old || !old.n) return nw;
  const cut = lowerB(old.t, nw.t[0]), n = cut + nw.n, T = new Float64Array(n), O = new Float64Array(n), H = new Float64Array(n), L = new Float64Array(n), C = new Float64Array(n), V = old.v || nw.v ? new Uint8Array(n) : null;
  for (let i = 0; i < cut; i++) { T[i] = old.t[i]; O[i] = old.o[i]; H[i] = old.h[i]; L[i] = old.l[i]; C[i] = old.c[i]; if (V && old.v) V[i] = old.v[i]; }
  for (let i = 0; i < nw.n; i++) { const k = cut + i; T[k] = nw.t[i]; O[k] = nw.o[i]; H[k] = nw.h[i]; L[k] = nw.l[i]; C[k] = nw.c[i]; if (V && nw.v) V[k] = nw.v[i]; }
  if (old.dur > 0 && cut > 0) { O[cut] = C[cut - 1]; H[cut] = Math.max(H[cut], O[cut]); L[cut] = Math.min(L[cut], O[cut]); }   // candle open = previous close
  return { n, dur: old.dur, t: T, o: O, h: H, l: L, c: C, v: V };
}
function mergeDelta(ev, row, item) {
  /* in a delta item, spot.line.m0 and futures.candles.m0 stay at the START of the whole series; item.from.spot / item.from.candles give the index where the sent values begin (checked against full /path answers) */
  const fr = item.from || {}, sh = Object.assign({}, item);
  if (item.spot && item.spot.line && typeof fr.spot === 'number') sh.spot = Object.assign({}, item.spot, { line: Object.assign({}, item.spot.line, { m0: toMs(item.spot.line.m0) + fr.spot * MIN }) });
  if (item.futures && item.futures.candles && typeof fr.candles === 'number') sh.futures = Object.assign({}, item.futures, { candles: Object.assign({}, item.futures.candles, { m0: toMs(item.futures.candles.m0) + fr.candles * MIN }) });
  const part = toEvent(row, sh);
  ev.spotStatus = part.spotStatus; ev.futStatus = part.futStatus || ev.futStatus; ev.provisional = part.provisional; ev.sig = item.sig; ev.av = 2;
  if (part.spot) { if (!ev.spot) ev.spot = part.spot; else { ev.spot.path = mergePath(ev.spot.path, part.spot.path); if (!ev.spot.ref && part.spot.ref) ev.spot.ref = part.spot.ref; ev.spot.status = part.spot.status; } }
  if (part.fut) { if (!ev.fut) ev.fut = part.fut; else { ev.fut.quotes = mergePath(ev.fut.quotes, part.fut.quotes); ev.fut.candles = mergePath(ev.fut.candles, part.fut.candles); if (!ev.fut.ref && part.fut.ref) ev.fut.ref = part.fut.ref; ev.fut.status = part.fut.status || ev.fut.status; } }
  return ev;
}
async function readChanges(client, since, onProgress) {
  const items = []; let cur = since, full = false, guard = 0;
  while (guard++ < 200) {
    const r = await client.get('/api/observations/changes' + (cur ? '?since=' + encodeURIComponent(cur) : '')); const d = r.data || {};
    if (d.full) { full = true; cur = d.nextCursor || cur; break; }
    (d.items || []).forEach(x => items.push(x)); cur = d.nextCursor || cur; if (onProgress) onProgress('delta', items.length, items.length);
    if (!d.hasMore) break;
  }
  return { items, cursor: cur, full };
}

/* ---- holes: a jump longer than HOLE_MS between two stored points. Delta updates can leave one when the saved copy is older than the cursor, so every NEW hole is checked with one full download (without unless). A hole that survives that download is in the server's data and is remembered, not downloaded again. ---- */
const HOLE_MS = 30 * MIN;
function holesOf(ev) {
  const out = [], f = (tag, p) => { if (!p || !p.t) return; for (let i = 1; i < p.n; i++) if (p.t[i] - p.t[i - 1] > HOLE_MS) out.push(tag + ':' + p.t[i - 1]); };
  if (ev) { f('s', ev.spot && ev.spot.path); f('c', ev.fut && ev.fut.candles); f('q', ev.fut && ev.fut.quotes); }
  return out;
}

/* ---- full load: list pages, then one path per event, cached by sig ---- */
async function loadAll(client, o, onProgress, cache) {
  o = o || {}; cache = cache || new Map(); const rows = []; let total = Infinity;
  for (let off = 0; rows.length < total; off += 500) {
    if (o.cancelled && o.cancelled()) break;
    const q = `/api/observations?limit=500&offset=${off}&sort=start&dir=asc` + (o.finalOnly ? '&status=FINAL' : '');
    const r = await client.get(q); const d = r.data || {}; total = d.total || 0; const page = d.rows || []; rows.push(...page); if (onProgress) onProgress('list', rows.length, total); if (!page.length) break;
  }
  let todo = rows.filter(x => !LOADABLE_SKIP.has(x.status)); const skipped = rows.length - todo.length;
  if (o.maxEvents > 0) todo = todo.slice(-o.maxEvents);          // newest N events
  const events = [], fails = []; let reused = 0, fetched = 0, i = 0;
  /* delta refresh (o.delta = {cursor}): apply only what changed since the saved cursor; anything not saved yet is downloaded; falls back to normal refresh on any problem */
  let deltaPick = null, deltaMerged = 0, newCursor = null;
  if (o.delta) {
    try {
      const byId = new Map(rows.map(x => [x.id, x])), baseline = !o.delta.cursor;
      if (baseline) { const r0 = await readChanges(client, null); newCursor = r0.cursor; }
      else {
        const ch = await readChanges(client, o.delta.cursor, onProgress);
        if (ch.full) { newCursor = ch.cursor; }
        else {
          newCursor = ch.cursor; deltaPick = new Set();
          for (const it of ch.items) { const row = byId.get(it.observationId), c0 = cache.get(it.observationId); if (!row) continue; if (!c0 || !c0.ev || c0.ev.av !== 2) { deltaPick.add(row.id); continue; }
            try { mergeDelta(c0.ev, row, it); c0.rev = Date.now(); c0.sig = it.sig; c0.final = row.status === 'FINAL' && !row.provisional; deltaMerged++; } catch (e) { deltaPick.add(row.id); } }
          for (const row of todo) { const c0 = cache.get(row.id); if (!c0 || !c0.ev || c0.ev.av !== 2) deltaPick.add(row.id); else { c0.ev.spotStatus = row.status; c0.ev.provisional = !!row.provisional || row.status !== 'FINAL'; } }
        }
      }
    } catch (e) { if (e.code === 'TOKEN_INVALID' || e.code === 'NETWORK') throw e; deltaPick = null; newCursor = null; }
  }
  /* quick refresh (o.fresh): download only new / recent / status-changed events, plus a rotating slice of older open ones; the rest come from the saved copy */
  let pick = null;
  if (o.fresh) {
    pick = new Set(); const now = Date.now(), lim = now - (o.fresh.hours || 24) * 3600000, older = [];
    for (const row of todo) {
      const c0 = cache.get(row.id), ok = c0 && c0.ev && c0.ev.av === 2; if (!ok) { pick.add(row.id); continue; }
      const st = row.status || '', fs = (row.futuresSampled && row.futuresSampled.status) || '';
      if (!c0.final && (toMs((row.window || {}).start) >= lim || c0.ev.spotStatus !== st || c0.ev.futStatus !== fs)) pick.add(row.id);
      else if (!c0.final) older.push(row.id);
    }
    const rr = o.fresh.rr || { i: 0 }, B = o.fresh.olderBudget || 0;
    for (let k = 0; k < Math.min(B, older.length); k++) pick.add(older[(rr.i + k) % older.length]);
    rr.i = older.length ? (rr.i + B) % older.length : 0; o.fresh.rr = rr; o.fresh.picked = pick.size;
  }
  if (deltaPick) pick = deltaPick;
  let repaired = 0, serverHoles = 0;
  async function one(row) {
    const h0 = cache.get(row.id), suspect = !!(h0 && h0.ev && h0.ev.av === 2 && holesOf(h0.ev).some(k => !(h0.holesOk || []).includes(k)));
    if (!suspect && pick && !pick.has(row.id)) { const cc = cache.get(row.id); if (cc && cc.ev) { events.push(cc.ev); reused++; if (onProgress && i % 25 === 0) onProgress('path', i, todo.length); return; } }
    const c0 = cache.get(row.id), c = (c0 && c0.ev && c0.ev.av === 2) ? c0 : null;   // older saved copies (close-only) are downloaded again; the old copy stays saved until replaced
    if (!suspect && c && c.final) { events.push(c.ev); reused++; if (onProgress) onProgress('path', i, todo.length); return; }
    try {
      const r = await client.get('/api/observations/' + encodeURIComponent(row.id) + '/path' + (!suspect && c && c.sig ? '?unless=' + encodeURIComponent(c.sig) : ''));
      if (r.data && r.data.unchanged && c) { c.ev.spotStatus = row.status; events.push(c.ev); reused++; }
      else { const ev = toEvent(row, r.data), left = holesOf(ev); events.push(ev); cache.set(row.id, { sig: r.data && r.data.sig, ev, final: row.status === 'FINAL' && !row.provisional, holesOk: left, rev: Date.now() }); fetched++; if (suspect && !left.length) repaired++; }
    } catch (e) { if (e.code === 'TOKEN_INVALID' || e.code === 'NETWORK') throw e; fails.push({ id: row.id, symbol: row.symbol, error: e.code }); }
    if (onProgress) onProgress('path', i, todo.length);
  }
  /* a few requests in flight at once (o.parallel): one slow answer no longer holds everything up; the client still spaces requests by the requests-per-minute setting */
  let nextIdx = 0, fatal = null; const K = Math.max(1, Math.min(12, +o.parallel || 1));
  async function worker() { while (!fatal && nextIdx < todo.length) { if (o.cancelled && o.cancelled()) return; const row = todo[nextIdx++]; i++; try { await one(row); } catch (e) { fatal = e; return; } } }
  await Promise.all(Array.from({ length: K }, worker)); if (fatal) throw fatal;
  serverHoles = events.filter(e => holesOf(e).length).length;
  const rowById = new Map(rows.map(x => [x.id, x]));
  for (const e of events) { const row = rowById.get(e.id); if (row) e.atSignal = atSignalOf(row); }
  events.sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1));
  const done = !(o.cancelled && o.cancelled()) && !fails.length && !(o.maxEvents > 0);
  if (o.delta && done && newCursor) o.delta.next = newCursor;   // caller stores it only after the data is saved
  return { events, rows: rows.length, skipped, fetched, reused, fails, cancelled: !!(o.cancelled && o.cancelled()), deltaMerged, usedDelta: !!deltaPick, repaired, serverHoles };
}

const api = { makeClient, atSignalOf, toEvent, selfTest, loadAll, explain, toMs, mergePath, mergeDelta, readChanges, holesOf };
if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Api = api;
})(typeof self !== 'undefined' ? self : this);
