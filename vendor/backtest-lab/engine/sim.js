/* Coins Predicts Backtest Lab: core (loader, simulator, statistics). Pure JS, no DOM. */
(function (root) {
'use strict';
const MIN = 60000;
const RULES_LABEL = 'bt-rules-1';

/* ---------------- time / csv helpers ---------------- */
function ts(s) {
  if (!s) return NaN;
  const y = +s.substr(0, 4), mo = +s.substr(5, 2) - 1, d = +s.substr(8, 2);
  const h = +s.substr(11, 2), mi = +s.substr(14, 2), se = +s.substr(17, 2);
  let ms = 0;
  if (s.charCodeAt(19) === 46) {
    let j = 20, f = '';
    while (j < s.length && f.length < 3) { const c = s.charCodeAt(j); if (c < 48 || c > 57) break; f += s[j]; j++; }
    ms = +(f.padEnd(3, '0'));
  }
  return Date.UTC(y, mo, d, h, mi, se) + ms;
}
function splitLine(line) {
  if (line.indexOf('"') < 0) return line.split(',');
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur); return out;
}
const tick = () => new Promise(r => setTimeout(r, 0));

/* Streams a CSV; onHeader(header) returns false to stop; onRow(cols). */
async function eachCsvRow(stream, onHeader, onRow, onProgress) {
  const reader = stream.getReader(); const dec = new TextDecoder();
  let buf = '', header = null, pend = null, bytes = 0, lastYield = Date.now(), stop = false;
  const handle = (line) => {
    if (pend !== null) { line = pend + '\n' + line; pend = null; }
    if (line.indexOf('"') >= 0 && (line.split('"').length - 1) % 2 === 1) { pend = line; return; }
    if (!line) return;
    const cols = splitLine(line);
    if (!header) { header = cols; if (onHeader(header) === false) stop = true; }
    else onRow(cols);
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (value) { bytes += value.length; buf += dec.decode(value, { stream: true }); }
    let start = 0, nl;
    while ((nl = buf.indexOf('\n', start)) >= 0) {
      let line = buf.substring(start, nl); start = nl + 1;
      if (line.charCodeAt(line.length - 1) === 13) line = line.slice(0, -1);
      handle(line);
      if (stop) break;
    }
    buf = buf.substring(start);
    if (stop) { try { await reader.cancel(); } catch (e) {} break; }
    if (onProgress) onProgress(bytes);
    if (Date.now() - lastYield > 40) { await tick(); lastYield = Date.now(); }
    if (done) { if (buf) { let l = buf; if (l.charCodeAt(l.length - 1) === 13) l = l.slice(0, -1); handle(l); } break; }
  }
}

/* ---------------- ingest store ---------------- */
function newStore() {
  return { ev: new Map(), sp: new Map(), tr: new Map(), fc: new Map(), fq: new Map(), log: [], warn: [] };
}
function getEv(S, id) {
  let e = S.ev.get(id);
  if (!e) { e = { id, sym: '', cmc: '', stars: NaN, start: NaN, end: NaN, detected: NaN, pair: '', contract: '', spot: null, fut: null, spotStatus: '', futStatus: '' }; S.ev.set(id, e); }
  return e;
}
function detectKind(header) {
  const H = new Set(header); const has = k => H.has(k);
  if (has('minute_trades_verified') && has('candle_open')) return 'spot_path';
  if (has('trade_id') && has('is_buyer_maker')) return 'spot_trades';
  if (has('whole_minute_in_window') && has('open') && has('high')) return 'fut_candles';
  if (has('poll_id') && has('last_price')) return 'fut_quotes';
  if (has('reference_poll_id')) return 'fut_quote_summary';
  if (has('first_whole_minute')) return 'fut_candle_summary';
  if (has('reference_trade_id') && has('high_trade_id')) return 'spot_ref';
  if (has('event_id') && has('tier1_ruleset_version')) return 'events';
  return null;
}
const KIND_LABEL = {
  events: 'Signal events', spot_ref: 'Spot: reference and extremes', spot_path: 'Spot: minute path', spot_trades: 'Spot: verified trades',
  fut_candle_summary: 'Futures: candle summary', fut_candles: 'Futures: 1-minute candles', fut_quote_summary: 'Futures: quote summary', fut_quotes: 'Futures: observed quotes'
};
function ensureSpot(e) { return e.spot || (e.spot = { path: null, trades: null, ref: null, status: '' }); }
function ensureFut(e) { return e.fut || (e.fut = { candles: null, quotes: null, ref: null, status: '' }); }
function ix(header) { const m = {}; header.forEach((h, i) => { m[h] = i; }); return m; }
function growB() { return { t: [], o: [], h: [], l: [], c: [], v: [] }; }

function makeRowHandler(kind, header, S, counters) {
  const I = ix(header);
  const g = (cols, k) => { const i = I[k]; return i === undefined ? '' : cols[i]; };
  if (kind === 'events') return (c) => {
    const e = getEv(S, c[I.event_id]);
    e.sym = g(c, 'symbol') || e.sym; e.cmc = g(c, 'cmc_id') || e.cmc; e.name = g(c, 'name');
    e.stars = +g(c, 'stars'); e.start = ts(g(c, 'actionable_start')); e.end = ts(g(c, 'window_end'));
    e.detected = ts(g(c, 'detected_at')); e.pair = g(c, 'lbank_spot_pair'); e.contract = g(c, 'lbank_futures_contract');
    e.ws = +g(c, 'weighted_strength'); counters.n++;
  };
  if (kind === 'spot_ref') return (c) => {
    const e = getEv(S, c[I.event_id]); const s = ensureSpot(e);
    e.sym = e.sym || g(c, 'symbol'); e.cmc = e.cmc || g(c, 'cmc_id');
    if (isNaN(e.stars)) e.stars = +g(c, 'stars');
    if (isNaN(e.start)) e.start = ts(g(c, 'actionable_start'));
    if (isNaN(e.end)) e.end = ts(g(c, 'window_end'));
    s.status = g(c, 'status'); e.spotStatus = s.status; s.through = ts(g(c, 'data_through'));
    const rp = g(c, 'reference_price');
    if (rp && g(c, 'reference_at')) s.ref = { t: ts(g(c, 'reference_at')), p: +rp };
    counters.n++;
  };
  if (kind === 'spot_path') {
    let lastId = null, b = null;
    return (c) => {
      const id = c[I.event_id];
      if (id !== lastId) { lastId = id; b = S.sp.get(id); if (!b) { b = growB(); S.sp.set(id, b); } }
      if (c[I.candle_present] !== 't') return;
      const o = c[I.candle_open]; if (o === '') return;
      b.t.push(ts(c[I.minute_start])); b.o.push(+o); b.h.push(+c[I.candle_high]); b.l.push(+c[I.candle_low]); b.c.push(+c[I.candle_close]);
      b.v.push(c[I.minute_trades_verified] === 't' ? 1 : 0); counters.n++;
    };
  }
  if (kind === 'spot_trades') {
    let lastId = null, b = null;
    return (c) => {
      const id = c[I.event_id];
      if (id !== lastId) { lastId = id; b = S.tr.get(id); if (!b) { b = { t: [], p: [], o: [], r: [] }; S.tr.set(id, b); } }
      b.t.push(ts(c[I.traded_at])); b.p.push(+c[I.price]); b.o.push(+c[I.same_ms_order] || 0); b.r.push(c[I.is_reference] === 't' ? 1 : 0); counters.n++;
    };
  }
  if (kind === 'fut_candle_summary') return (c) => {
    const e = getEv(S, c[I.event_id]); const f = ensureFut(e);
    e.sym = e.sym || g(c, 'symbol'); f.candleStatus = g(c, 'candle_status'); f.candleReason = g(c, 'candle_reason');
    const rp = g(c, 'reference_price'); if (rp) f.refPriceFromCandleSummary = +rp; counters.n++;
  };
  if (kind === 'fut_quote_summary') return (c) => {
    const e = getEv(S, c[I.event_id]); const f = ensureFut(e);
    f.status = g(c, 'status'); e.futStatus = f.status; e.contract = e.contract || g(c, 'contract');
    const rp = g(c, 'reference_price'), rt = g(c, 'reference_response_received_at');
    if (rp && rt) f.ref = { t: ts(rt), p: +rp };
    counters.n++;
  };
  if (kind === 'fut_candles') {
    let lastId = null, b = null;
    return (c) => {
      const id = c[I.event_id];
      if (id !== lastId) { lastId = id; b = S.fc.get(id); if (!b) { b = growB(); S.fc.set(id, b); } }
      const o = c[I.open]; if (o === '') return;
      b.t.push(ts(c[I.minute_start])); b.o.push(+o); b.h.push(+c[I.high]); b.l.push(+c[I.low]); b.c.push(+c[I.close]); counters.n++;
    };
  }
  if (kind === 'fut_quotes') {
    let lastId = null, b = null;
    return (c) => {
      const id = c[I.event_id];
      if (id !== lastId) { lastId = id; b = S.fq.get(id); if (!b) { b = { t: [], p: [], r: [] }; S.fq.set(id, b); } }
      b.t.push(ts(c[I.response_received_at])); b.p.push(+c[I.last_price]); b.r.push(c[I.is_reference] === 't' ? 1 : 0); counters.n++;
    };
  }
  return null;
}

function jsonRowsToTables(text) {
  let data;
  try { data = JSON.parse(text); }
  catch (e) { data = text.split('\n').map(s => s.trim()).filter(Boolean).map(s => JSON.parse(s)); }
  const tables = [];
  const norm = v => v === true ? 't' : v === false ? 'f' : v == null ? '' : String(v);
  const addArr = (arr) => {
    if (!arr.length) return;
    const header = Object.keys(arr[0]);
    tables.push({ header, rows: arr.map(r => header.map(h => norm(r[h]))) });
  };
  if (Array.isArray(data)) addArr(data);
  else if (data && typeof data === 'object') for (const k of Object.keys(data)) if (Array.isArray(data[k])) addArr(data[k]);
  return tables;
}

async function ingestCsvStream(S, name, stream, onProgress) {
  let kind = null, handler = null, counters = { n: 0 };
  const t0 = Date.now();
  await eachCsvRow(stream, (header) => {
    kind = detectKind(header);
    if (!kind) return false;
    handler = makeRowHandler(kind, header, S, counters);
    return !!handler;
  }, (cols) => handler(cols), onProgress);
  const rec = { name, kind, rows: counters.n, ms: Date.now() - t0 };
  S.log.push(rec); return rec;
}
async function ingestJsonText(S, name, text) {
  const t0 = Date.now(); const recs = [];
  for (const tb of jsonRowsToTables(text)) {
    const kind = detectKind(tb.header); const counters = { n: 0 };
    if (!kind) { recs.push({ name, kind: null, rows: 0 }); continue; }
    const h = makeRowHandler(kind, tb.header, S, counters);
    for (const r of tb.rows) h(r);
    recs.push({ name: name + ' [' + kind + ']', kind, rows: counters.n, ms: Date.now() - t0 });
  }
  recs.forEach(r => S.log.push(r)); return recs;
}

/* zip reader on a Blob/File (deflate + store; zip64 not needed here) */
async function zipEntries(blob) {
  const size = blob.size; const tailLen = Math.min(size, 66000);
  const tail = new DataView(await blob.slice(size - tailLen, size).arrayBuffer());
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Not a valid ZIP file');
  const count = tail.getUint16(eocd + 10, true), cdSize = tail.getUint32(eocd + 12, true), cdOff = tail.getUint32(eocd + 16, true);
  if (cdOff === 0xffffffff) throw new Error('ZIP64 is not supported');
  const cd = new DataView(await blob.slice(cdOff, cdOff + cdSize).arrayBuffer());
  const u8 = new Uint8Array(cd.buffer); const td = new TextDecoder();
  const out = []; let p = 0;
  for (let k = 0; k < count; k++) {
    if (cd.getUint32(p, true) !== 0x02014b50) break;
    const method = cd.getUint16(p + 10, true), csize = cd.getUint32(p + 20, true), usize = cd.getUint32(p + 24, true);
    const nlen = cd.getUint16(p + 28, true), elen = cd.getUint16(p + 30, true), clen = cd.getUint16(p + 32, true), off = cd.getUint32(p + 42, true);
    const name = td.decode(u8.subarray(p + 46, p + 46 + nlen));
    out.push({ name, method, csize, usize, off }); p += 46 + nlen + elen + clen;
  }
  return out;
}
async function zipEntryStream(blob, e) {
  const lh = new DataView(await blob.slice(e.off, e.off + 30).arrayBuffer());
  const start = e.off + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
  let st = blob.slice(start, start + e.csize).stream();
  if (e.method === 8) st = st.pipeThrough(new DecompressionStream('deflate-raw'));
  else if (e.method !== 0) throw new Error('Unsupported ZIP compression method: ' + e.method);
  return st;
}

/* ingest any user file: .csv .csv.gz .json .ndjson .zip */
async function ingestFile(S, file, onProgress) {
  const nm = file.name.toLowerCase();
  if (nm.endsWith('.zip')) {
    const entries = await zipEntries(file); const res = [];
    for (const e of entries) {
      const n = e.name.toLowerCase();
      if (e.name.endsWith('/') || !(n.endsWith('.csv') || n.endsWith('.csv.gz') || n.endsWith('.json') || n.endsWith('.ndjson'))) continue;
      let st = await zipEntryStream(file, e);
      if (n.endsWith('.gz')) st = st.pipeThrough(new DecompressionStream('gzip'));
      if (n.endsWith('.json') || n.endsWith('.ndjson')) {
        const text = await new Response(st).text(); res.push(...await ingestJsonText(S, e.name, text));
      } else res.push(await ingestCsvStream(S, e.name, st, b => onProgress && onProgress(e.name, b, e.usize)));
    }
    return res;
  }
  if (nm.endsWith('.json') || nm.endsWith('.ndjson') || nm.endsWith('.jsonl')) return ingestJsonText(S, file.name, await file.text());
  let st = file.stream();
  if (nm.endsWith('.gz')) st = st.pipeThrough(new DecompressionStream('gzip'));
  return [await ingestCsvStream(S, file.name, st, b => onProgress && onProgress(file.name, b, file.size))];
}

function mkPath(b, withV) {
  const n = b.t.length; let sorted = true;
  for (let i = 1; i < n; i++) if (b.t[i] < b.t[i - 1]) { sorted = false; break; }
  const order = sorted ? null : Array.from({ length: n }, (_, i) => i).sort((x, y) => b.t[x] - b.t[y]);
  const pick = (arr, Ctor) => { const a = new Ctor(n); for (let i = 0; i < n; i++) a[i] = arr[order ? order[i] : i]; return a; };
  const P = { n, dur: MIN, t: pick(b.t, Float64Array), o: pick(b.o, Float64Array), h: pick(b.h, Float64Array), l: pick(b.l, Float64Array), c: pick(b.c, Float64Array) };
  if (withV) P.v = pick(b.v, Uint8Array);
  return P;
}
function finalizeStore(S) {
  const events = [];
  for (const [id, b] of S.sp) { const e = getEv(S, id); ensureSpot(e).path = mkPath(b, true); }
  S.sp.clear();
  for (const [id, b] of S.tr) {
    const e = getEv(S, id); const s = ensureSpot(e); const n = b.t.length;
    const order = Array.from({ length: n }, (_, i) => i).sort((x, y) => (b.t[x] - b.t[y]) || (b.o[x] - b.o[y]));
    const t = new Float64Array(n), p = new Float64Array(n); let refIdx = -1;
    for (let i = 0; i < n; i++) { const k = order[i]; t[i] = b.t[k]; p[i] = b.p[k]; if (b.r[k] && refIdx < 0) refIdx = i; }
    s.trades = { n, t, p, refIdx };
  }
  S.tr.clear();
  for (const [id, b] of S.fc) { const e = getEv(S, id); ensureFut(e).candles = mkPath(b, false); }
  S.fc.clear();
  for (const [id, b] of S.fq) {
    const e = getEv(S, id); const f = ensureFut(e); const n = b.t.length;
    const order = Array.from({ length: n }, (_, i) => i).sort((x, y) => b.t[x] - b.t[y]);
    const t = new Float64Array(n), p = new Float64Array(n); let ref = null;
    for (let i = 0; i < n; i++) { const k = order[i]; t[i] = b.t[k]; p[i] = b.p[k]; if (b.r[k] && !ref) ref = { t: b.t[k], p: b.p[k] }; }
    f.quotes = { n, dur: 0, t, o: p, h: p, l: p, c: p };
    if (!f.ref && ref) f.ref = ref;
  }
  S.fq.clear();
  for (const e of S.ev.values()) {
    if (!(e.start > 0) || !(e.end > 0)) { S.warn.push('Event without start/end time skipped: ' + e.id); continue; }
    if (e.spot && !e.spot.path && !e.spot.ref) e.spot.empty = true;
    events.push(e);
  }
  events.sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1));
  return events;
}

/* ---------------- simulator ---------------- */
const DEFAULTS = {
  market: 'spot', futSrc: 'candles', direction: 'long', side: 'long', entry: 'ref', delayMin: 0,
  sl: 5, tps: [{ pct: 10, frac: 1 }], stopMove: 'none', trailPct: 0, trailAct: 0, beTrig: 0, beOff: 0, maxHoldH: 0,
  leverage: 1, mmrPct: 0.5, capital: 1000, sizeMode: 'fixed', marginAmt: 100, marginPct: 10, maxOpen: 0, onePerCoin: true,
  dateFrom: '', dateTo: '',
  feePct: 0.1, slipPct: 0.05, fundPct8h: 0, useTrades: true, gapFill: true,
  openPolicy: 'mtm', overlapBasis: 'trade', watchSym: 'EVAA',
  btcDropPct: 0, btcVolMult: 0, btcWin: 30
};
/* BTC market filter. Daily BTC rows {day:'YYYY-MM-DD', o, c, v, m}. Uses ONLY the last completed UTC day before the event day (no look-ahead). */
let BTC = null;
function setBtc(rows) { BTC = rows && rows.length ? new Map(rows.map(r => [r.day, r])) : null; }
function btcInfo() { if (!BTC) return null; const k = [...BTC.keys()].sort(); return { n: k.length, from: k[0], to: k[k.length - 1] }; }
function dayShift(day, k) { return new Date(Date.parse(day + 'T00:00:00Z') - k * 86400000).toISOString().slice(0, 10); }
function btcPrev(startMs, win) {
  /* previous completed UTC day: return % and volume/marketCap as a multiple of the median of the days before it; null if unknown */
  if (!BTC) return null; const d = new Date(startMs).toISOString().slice(0, 10), p = BTC.get(dayShift(d, 1)); if (!p) return null;
  const w = win || 30, base = []; for (let k = 2; k < 2 + w; k++) { const r = BTC.get(dayShift(d, k)); if (r && r.m > 0) base.push(r.v / r.m); }
  base.sort((a, b) => a - b); const med = base.length >= w * 0.8 ? quantile(base, 0.5) : NaN;
  return { retPct: (p.c / p.o - 1) * 100, volX: p.m > 0 && med > 0 ? (p.v / p.m) / med : NaN };
}
function btcFlag(startMs, P) {
  /* true = skip, false = allow, null = no BTC data for this day */
  if (!BTC) return null;
  const d = new Date(startMs).toISOString().slice(0, 10), p = BTC.get(dayShift(d, 1)); if (!p) return null;
  if (P.btcDropPct > 0 && p.c / p.o - 1 <= -P.btcDropPct / 100) return true;
  if (P.btcVolMult > 0) {
    const w = P.btcWin || 30, base = []; for (let k = 2; k < 2 + w; k++) { const r = BTC.get(dayShift(d, k)); if (r && r.m > 0) base.push(r.v / r.m); }
    if (base.length < w * 0.8) return null;
    base.sort((a, b) => a - b); const med = quantile(base, 0.5);
    if (p.m > 0 && p.v / p.m >= P.btcVolMult * med) return true;
  }
  return false;
}
function lowerBound(a, x, lo, hi) { lo = lo || 0; hi = hi === undefined ? a.length : hi; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < x) lo = m + 1; else hi = m; } return lo; }
function upperBound(a, x, lo, hi) { lo = lo || 0; hi = hi === undefined ? a.length : hi; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] <= x) lo = m + 1; else hi = m; } return lo; }

function simulate(ev, Pin) {
  const P = Pin;
  if (P.btcDropPct > 0 || P.btcVolMult > 0) { const f = btcFlag(ev.start, P); if (f === null) return { skip: 'BTC_NO_DATA' }; if (f) return { skip: 'BTC_FILTER' }; }
  const mk = P.market, d = (mk === 'futures' && P.side === 'short') ? -1 : 1;
  let path, trades = null, ref = null, isPoint = false;
  if (mk === 'spot') {
    const s = ev.spot; if (!s || !s.path || !s.path.n) return { skip: 'NO_SPOT_PATH' };
    path = s.path; ref = s.ref; trades = P.useTrades ? s.trades : null;
  } else {
    const f = ev.fut; if (!f) return { skip: 'NO_FUTURES' };
    if (P.futSrc === 'quotes') { path = f.quotes; isPoint = true; } else path = f.candles;
    if (!path || !path.n) return { skip: 'NO_FUTURES_PATH' };
    ref = f.ref;
  }
  const T = path.t, n = path.n, O = path.o, H = path.h, L = path.l, C = path.c, V = path.v;
  const start = ev.start, end = ev.end;
  let tE, pE, i0, entryBar = -1;
  if (P.entry === 'ref') {
    if (!ref || !(ref.p > 0)) return { skip: 'NO_REFERENCE' };
    tE = ref.t; pE = ref.p;
    if (isPoint) i0 = upperBound(T, tE);
    else { const j = upperBound(T, tE) - 1; i0 = j + 1; if (j >= 0 && tE < T[j] + MIN) entryBar = j; }
  } else {
    const tD = start + (+P.delayMin || 0) * MIN; const k = lowerBound(T, tD);
    if (k >= n) return { skip: 'NO_DATA_AT_ENTRY' };
    tE = T[k]; pE = isPoint ? C[k] : O[k]; i0 = isPoint ? k + 1 : k;
  }
  if (!(tE >= start)) return { skip: 'LOOKAHEAD_GUARD' };
  if (!(tE < end)) return { skip: 'ENTRY_AFTER_WINDOW' };

  const sl = (+P.sl || 0) / 100, trail = (+P.trailPct || 0) / 100, trAct = (+P.trailAct || 0) / 100;
  const beTrig = (+P.beTrig || 0) / 100, beOff = (+P.beOff || 0) / 100;
  const tps = (P.tps || []).filter(x => x && x.pct > 0 && x.frac > 0).map(x => ({ pct: x.pct / 100, frac: Math.min(1, x.frac) })).sort((a, b) => a.pct - b.pct);
  const tExit = P.maxHoldH > 0 ? tE + P.maxHoldH * 3600000 : Infinity;
  const lev = mk === 'futures' ? Math.max(1, +P.leverage || 1) : 1, mmr = (+P.mmrPct || 0) / 100;
  const liqDist = lev > 1 ? Math.max(1 / lev - mmr, 0.0005) : Infinity, qLiq = lev > 1 ? -liqDist : -Infinity;
  const qs0 = sl > 0 ? -sl : -Infinity;
  let qsBE = -Infinity, qsTr = -Infinity, qsMv = -Infinity, hi = -Infinity, mfe = -Infinity, mae = Infinity, tpIdx = 0;
  let rem = 1, done = false, worstCase = false, nBars = 0, liquidated = false;
  const legs = [], tpHits = [], stopPath = qs0 > -Infinity ? [{ t: tE, q: qs0, kind: 'SL' }] : [];
  const gap = P.gapFill !== false;
  const toQ = p => d > 0 ? p / pE - 1 : 1 - p / pE;
  const exitAll = (q, tEnd, reason) => { legs.push({ f: rem, q, t: tEnd, r: reason }); rem = 0; done = true; };

  function step(t, dur, o, h, l, c) {
    if (done) return;
    nBars++;
    if (t >= tExit) { exitAll(toQ(o), t, 'TIME'); return; }
    const qo = toQ(o), qh = d > 0 ? toQ(h) : toQ(l), ql = d > 0 ? toQ(l) : toQ(h); // qh favourable, ql adverse
    if (qh > mfe) mfe = qh; if (ql < mae) mae = ql;
    const qsOther = Math.max(qs0, qsBE, qsTr, qsMv), qs = Math.max(qsOther, qLiq);
    if (ql <= qs) {
      const q = gap ? Math.min(qs, qo) : qs;
      let reason;
      if (qLiq >= qsOther && qLiq > -Infinity) { reason = 'LIQ'; liquidated = true; }
      else if (qs === qsTr && qsTr > qs0 && qsTr >= qsBE && qsTr >= qsMv) reason = 'TRAIL';
      else if ((qs === qsBE || qs === qsMv) && qs > qs0) reason = 'BE';
      else reason = 'SL';
      if (tpIdx < tps.length && qh >= tps[tpIdx].pct) worstCase = true;
      exitAll(q, t + dur, reason); return;
    }
    while (tpIdx < tps.length && qh >= tps[tpIdx].pct) {
      const lv = tps[tpIdx], fr = Math.min(lv.frac, rem);
      tpHits.push({ n: tpIdx + 1, q: lv.pct, t: t + dur });
      if (fr >= rem - 1e-9) { exitAll(lv.pct, t + dur, 'TP'); return; }
      if (fr > 1e-12) { legs.push({ f: fr, q: lv.pct, t: t + dur, r: 'PARTIAL' }); rem -= fr; }
      if (P.stopMove === 'be') qsMv = Math.max(qsMv, 0);
      else if (P.stopMove === 'ladder') qsMv = Math.max(qsMv, tpIdx > 0 ? tps[tpIdx - 1].pct : 0);
      tpIdx++;
    }
    if (qh > hi) hi = qh;
    if (trail > 0 && (trAct <= 0 || hi >= trAct)) {
      const lv = d > 0 ? (1 + hi) * (1 - trail) - 1 : 1 - (1 - hi) * (1 + trail);
      if (lv > qsTr) qsTr = lv;
    }
    if (beTrig > 0 && hi >= beTrig) qsBE = Math.max(qsBE, beOff);
    /* record every move of the stop (applies from the next bar); used only for display */
    const eff = Math.max(qs0, qsBE, qsTr, qsMv), last = stopPath.length ? stopPath[stopPath.length - 1].q : -Infinity;
    if (eff > last + 1e-12) stopPath.push({ t: t + dur, q: eff, kind: eff === qsTr ? 'TRAIL' : (eff === qsBE ? 'BE' : (eff === qsMv ? 'MOVE' : 'SL')) });
  }

  let lastC = pE, lastT = tE;
  if (entryBar >= 0) {
    // entry inside a bar that also holds pre-entry prices: only prices known after the entry are used
    const bt = T[entryBar]; let used = false;
    if (trades && V && V[entryBar]) {
      let a = trades.refIdx >= 0 ? trades.refIdx + 1 : upperBound(trades.t, tE);
      for (; a < trades.n && trades.t[a] < bt + MIN; a++) { if (trades.t[a] < tE) continue; step(trades.t[a], 0, trades.p[a], trades.p[a], trades.p[a], trades.p[a]); used = true; if (done) break; }
      if (used) { lastC = C[entryBar]; lastT = bt + MIN; }
    }
    if (!used && !done && bt + MIN <= end) { step(bt + MIN - 1, 0, C[entryBar], C[entryBar], C[entryBar], C[entryBar]); lastC = C[entryBar]; lastT = bt + MIN; }
  }
  if (!done) {
    for (let i = i0; i < n; i++) {
      const t0 = T[i];
      if (isPoint) { if (t0 >= end) break; }
      else if (t0 + MIN > end) break;
      if (!isPoint && trades && V && V[i]) {
        let a = lowerBound(trades.t, t0); const b = t0 + MIN; let used = false;
        for (; a < trades.n && trades.t[a] < b; a++) { step(trades.t[a], 0, trades.p[a], trades.p[a], trades.p[a], trades.p[a]); used = true; if (done) break; }
        if (!used) step(t0, MIN, O[i], H[i], L[i], C[i]);
      } else step(t0, isPoint ? 0 : MIN, O[i], H[i], L[i], C[i]);
      lastC = C[i]; lastT = t0 + (isPoint ? 0 : MIN);
      if (done) break;
    }
  }
  let status = 'CLOSED';
  if (!done) {
    const lastBarEnd = isPoint ? lastT + 90000 : lastT;
    const complete = lastBarEnd >= (isPoint ? end : Math.floor(end / MIN) * MIN);
    exitAll(toQ(lastC), lastT, complete ? 'WINDOW_END' : 'OPEN');
    status = complete ? 'WINDOW_END' : 'OPEN';
  }
  // costs; returns are on margin (notional / leverage) and a leg can lose at most its margin
  const s = (+P.slipPct || 0) / 100, f = (+P.feePct || 0) / 100, fund = (+P.fundPct8h || 0) / 100;
  let net = 0, gross = 0, unlev = 0; const lastLeg = legs[legs.length - 1];
  for (const lg of legs) {
    const q = lg.q;
    const r = d > 0 ? (1 + q) * (1 - s) * (1 - f) - (1 + s) * (1 + f) : (1 - s) * (1 - f) - (1 - q) * (1 + s) * (1 + f);
    const hrs = Math.max(0, (lg.t - tE) / 3600000), rn = r - d * fund * hrs / 8;
    unlev += lg.f * rn;
    net += lg.f * (lg.r === 'LIQ' ? -1 : Math.max(-1, lev * rn)); gross += lg.f * Math.max(-1, lev * q);
  }
  /* R multiple: net price result (after costs, before leverage) divided by the price distance to the stop in force at entry. No stop at entry = no R. */
  const risks = [sl, trAct <= 0 ? trail : 0].filter(x => x > 0), riskDist = risks.length ? Math.min(...risks, liqDist) : null;
  return {
    id: ev.id, ev, sym: ev.sym, cmc: ev.cmc, stars: ev.stars, market: mk, side: d > 0 ? 'long' : 'short', lev, liqDistPct: isFinite(liqDist) ? liqDist * 100 : null, liquidated,
    tE, pE, tX: lastLeg.t, reason: lastLeg.r, status, retPct: net * 100, grossPct: gross * 100, unlevPct: unlev * 100,
    mfePct: isFinite(mfe) ? mfe * 100 : 0, maePct: isFinite(mae) ? mae * 100 : 0, holdH: (lastLeg.t - tE) / 3600000,
    worstCase, partial: legs.length > 1, legs, bars: nBars, tpHits, tpCount: tps.length, stopPath,
    riskPct: riskDist === null ? null : riskDist * 100, rMult: riskDist === null ? null : unlev / riskDist
  };
}


/* Capital-constrained portfolio over a list of simulated trades (isolated margin). */
function portfolio(trades, o) {
  const T = trades.slice().sort((a, b) => a.tE - b.tE || (a.id < b.id ? -1 : 1));
  let cash = +o.capital || 0, used = 0, peak = cash, maxDD = 0, maxDDpct = 0, peakUsed = 0, realized = 0, liq = 0;
  const open = [], positions = [], skipped = { MAX_OPEN: 0, SAME_COIN: 0, NO_MARGIN: 0 }, skippedList = [], curve = [{ t: T.length ? T[0].tE : 0, e: cash }];
  const upd = (t, p) => { if (cash > peak) peak = cash; const dd = peak - cash; if (dd > maxDD) maxDD = dd; if (peak > 0 && dd / peak * 100 > maxDDpct) maxDDpct = dd / peak * 100; curve.push(p ? { t, e: cash, tr: p.tr, pnl: p.pnl } : { t, e: cash }); };   /* tr/pnl: which exit made this point (display) */
  const release = (t) => {
    open.sort((a, b) => a.x - b.x);
    while (open.length && open[0].x <= t) { const p = open.shift(); cash += p.pnl; used -= p.m; realized += p.pnl; upd(p.x, p); }
  };
  for (const tr of T) {
    release(tr.tE);
    if (o.maxOpen > 0 && open.length >= o.maxOpen) { skipped.MAX_OPEN++; skippedList.push({ tr, why: 'MAX_OPEN' }); continue; }
    if (o.onePerCoin && open.some(p => p.coin === tr.cmc)) { skipped.SAME_COIN++; skippedList.push({ tr, why: 'SAME_COIN' }); continue; }
    const m = o.sizeMode === 'pct' ? cash * (+o.marginPct || 0) / 100 : (+o.marginAmt || 0);
    if (!(m > 0) || m > cash - used + 1e-9) { skipped.NO_MARGIN++; skippedList.push({ tr, why: 'NO_MARGIN' }); continue; }
    const p = { x: tr.status === 'OPEN' ? Infinity : tr.tX, m, pnl: m * tr.retPct / 100, coin: tr.cmc, tr, unreal: tr.status === 'OPEN' };
    used += m; if (used > peakUsed) peakUsed = used; open.push(p); positions.push(p); if (tr.liquidated) liq++;
  }
  release(1e18);
  const unreal = open.reduce((s, p) => s + p.pnl, 0), endEq = cash + unreal;
  const lastT = T.length ? Math.max(...positions.map(p => isFinite(p.x) ? p.x : p.tr.tX), curve[curve.length - 1].t) : 0;
  if (open.length) { cash += unreal; upd(lastT); cash -= unreal; }
  const gains = positions.reduce((s, p) => s + (p.pnl > 0 ? p.pnl : 0), 0), losses = positions.reduce((s, p) => s + (p.pnl < 0 ? -p.pnl : 0), 0);
  const cost = positions.reduce((s, p) => s + p.m * (p.tr.grossPct - p.tr.retPct) / 100, 0), cap = +o.capital || 0;
  return { capital: cap, endEquity: endEq, netPnl: endEq - cap, retPct: cap ? (endEq - cap) / cap * 100 : NaN, realized, unrealized: unreal, taken: positions.length, skipped, skippedList, skippedTotal: skipped.MAX_OPEN + skipped.SAME_COIN + skipped.NO_MARGIN,
    maxDD, maxDDpct, peakUsed, peakUsedPct: cap ? peakUsed / cap * 100 : NaN, liq, curve, positions, pf: losses > 0 ? gains / losses : (gains > 0 ? Infinity : NaN), gains, losses, cost,
    avgMargin: positions.length ? positions.reduce((s, p) => s + p.m, 0) / positions.length : NaN, nOpen: open.length };
}

function runAll(events, P, onSlice) {
  const trades = [], skips = {};
  for (const ev of events) {
    const r = simulate(ev, P);
    if (r.skip) skips[r.skip] = (skips[r.skip] || 0) + 1; else trades.push(r);
  }
  return { trades, skips };
}

/* ---------------- statistics ---------------- */
function quantile(sorted, q) {
  if (!sorted.length) return NaN; const p = (sorted.length - 1) * q, lo = Math.floor(p), hi = Math.ceil(p);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (p - lo);
}
function summ(vals) {
  const n = vals.length; if (!n) return { n: 0 };
  const s = vals.slice().sort((a, b) => a - b); let sum = 0, win = 0, gw = 0, gl = 0;
  for (const v of vals) { sum += v; if (v > 0) { win++; gw += v; } else gl += -v; }
  const mean = sum / n; let ss = 0; for (const v of vals) ss += (v - mean) * (v - mean);
  return { n, mean, median: quantile(s, 0.5), wr: win / n, sum, p10: quantile(s, 0.1), p90: quantile(s, 0.9), min: s[0], max: s[n - 1], sd: n > 1 ? Math.sqrt(ss / (n - 1)) : NaN, pf: gl > 0 ? gw / gl : (gw > 0 ? Infinity : NaN) };
}
const dayKey = t => new Date(t).toISOString().slice(0, 10);
function layers(trades) {
  const ev = trades.map(t => t.retPct);
  const byCoin = new Map(), byDay = new Map();
  for (const t of trades) {
    (byCoin.get(t.cmc) || byCoin.set(t.cmc, []).get(t.cmc)).push(t.retPct);
    const k = dayKey(t.tE); (byDay.get(k) || byDay.set(k, []).get(k)).push(t.retPct);
  }
  const avg = a => a.reduce((x, y) => x + y, 0) / a.length;
  return { event: summ(ev), coin: summ([...byCoin.values()].map(avg)), day: summ([...byDay.values()].map(avg)), nCoins: byCoin.size, nDays: byDay.size };
}
function sampleSets(trades, basis) {
  const sorted = trades.slice().sort((a, b) => a.ev.start - b.ev.start || (a.id < b.id ? -1 : 1));
  const first = [], non = []; const seen = new Set(); const block = new Map();
  for (const t of sorted) {
    if (!seen.has(t.cmc)) { seen.add(t.cmc); first.push(t); }
    const until = block.get(t.cmc);
    if (until === undefined || t.ev.start >= until) {
      non.push(t);
      block.set(t.cmc, basis === 'window' || t.status === 'OPEN' ? t.ev.end : t.tX);
    }
  }
  return { all: trades, first, non };
}
function overlapInfo(events) {
  const by = new Map();
  for (const e of events) (by.get(e.cmc) || by.set(e.cmc, []).get(e.cmc)).push(e);
  let inGroup = 0, groups = 0, maxLen = 0, maxSym = '';
  for (const arr of by.values()) {
    arr.sort((a, b) => a.start - b.start); let cur = 1, hit = false, run = 1;
    for (let i = 1; i < arr.length; i++) {
      if (arr[i].start < arr[i - 1].end) { run++; if (!hit) { hit = true; groups++; inGroup += 2; } else inGroup++; }
      else { if (run > maxLen) { maxLen = run; maxSym = arr[i - 1].sym; } run = 1; hit = false; }
    }
    if (run > maxLen) { maxLen = run; maxSym = arr[arr.length - 1].sym; }
  }
  return { coins: by.size, inGroup, groups, maxLen, maxSym };
}
function outliers(trades, watchSym) {
  const byCoin = new Map();
  for (const t of trades) { const o = byCoin.get(t.cmc) || byCoin.set(t.cmc, { sym: t.sym, sum: 0, n: 0 }).get(t.cmc); o.sum += t.retPct; o.n++; }
  const coins = [...byCoin.values()].sort((a, b) => b.sum - a.sum);
  const total = trades.reduce((s, t) => s + t.retPct, 0), N = trades.length;
  const posSum = coins.filter(c => c.sum > 0).reduce((s, c) => s + c.sum, 0);
  const without = (pred) => { const r = trades.filter(t => !pred(t)); return r.length ? r.reduce((s, t) => s + t.retPct, 0) / r.length : NaN; };
  const top = coins[0];
  const sortedV = trades.map(t => t.retPct).sort((a, b) => a - b), k = Math.floor(N * 0.1);
  const trimmed = N > 2 * k + 0 && N ? sortedV.slice(k, N - k).reduce((s, v) => s + v, 0) / Math.max(1, N - 2 * k) : NaN;
  let looMin = Infinity, looMax = -Infinity;
  for (const c of coins) { const m = N - c.n > 0 ? (total - c.sum) / (N - c.n) : NaN; if (m < looMin) looMin = m; if (m > looMax) looMax = m; }
  const share = m => posSum > 0 ? coins.slice(0, m).filter(c => c.sum > 0).reduce((s, c) => s + c.sum, 0) / posSum : NaN;
  const watch = watchSym ? coins.find(c => c.sym === watchSym) : null;
  return {
    N, mean: N ? total / N : NaN, top: top ? { sym: top.sym, n: top.n, sum: top.sum } : null,
    meanWithoutTop: top ? without(t => t.sym === top.sym) : NaN,
    meanWithoutWatch: watch ? without(t => t.sym === watchSym) : null, watch: watch ? { sym: watch.sym, n: watch.n, sum: watch.sum } : null,
    trimmed, looMin, looMax, share1: share(1), share3: share(3), share5: share(5), coins: coins.slice(0, 8)
  };
}
function rng32(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function bootstrapByCoin(trades, B, seed) {
  const by = new Map();
  for (const t of trades) (by.get(t.cmc) || by.set(t.cmc, []).get(t.cmc)).push(t.retPct);
  const arr = [...by.values()].map(a => ({ s: a.reduce((x, y) => x + y, 0), n: a.length }));
  const m = arr.length; if (m < 3) return null;
  const rnd = rng32(seed || 12345), res = new Float64Array(B);
  for (let b = 0; b < B; b++) { let s = 0, n = 0; for (let i = 0; i < m; i++) { const c = arr[(rnd() * m) | 0]; s += c.s; n += c.n; } res[b] = s / n; }
  const sorted = Array.from(res).sort((a, b) => a - b);
  return { lo: quantile(sorted, 0.025), hi: quantile(sorted, 0.975), med: quantile(sorted, 0.5), pPos: sorted.filter(v => v > 0).length / B, coins: m, B };
}
function temporalSplit(trades) {
  if (trades.length < 4) return null;
  const s = trades.slice().sort((a, b) => a.ev.start - b.ev.start); const mid = Math.floor(s.length / 2);
  const A = s.slice(0, mid), Bq = s.slice(mid);
  return { cut: Bq[0].ev.start, a: summ(A.map(t => t.retPct)), b: summ(Bq.map(t => t.retPct)), aCoins: new Set(A.map(t => t.cmc)).size, bCoins: new Set(Bq.map(t => t.cmc)).size };
}
function cumulative(trades) {
  const s = trades.slice().sort((a, b) => a.tE - b.tE); let c = 0, peak = 0, dd = 0; const pts = [];
  for (const t of s) { c += t.retPct; if (c > peak) peak = c; if (peak - c > dd) dd = peak - c; pts.push({ t: t.tE, c, sym: t.sym }); }
  return { pts, maxDD: dd, total: c };
}
function byKey(trades, keyFn) {
  const m = new Map(); for (const t of trades) { const k = keyFn(t); (m.get(k) || m.set(k, []).get(k)).push(t.retPct); }
  return [...m.entries()].map(([k, v]) => ({ k, ...summ(v) })).sort((a, b) => a.k < b.k ? -1 : 1);
}
function hash32(str) { let h = 0x811c9dc5; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(16).padStart(8, '0'); }
function paramsVersion(P) {
  const keys = Object.keys(DEFAULTS).sort(); const o = {}; keys.forEach(k => { o[k] = P[k]; });
  return RULES_LABEL + '-' + hash32(JSON.stringify(o));
}
function tradesCsv(trades) {
  const cols = ['event_id', 'symbol', 'cmc_id', 'stars', 'market', 'side', 'entry_at', 'entry_price', 'exit_at', 'exit_reason', 'status', 'margin_net_return_pct', 'margin_gross_return_pct', 'mfe_pct', 'mae_pct', 'hold_hours', 'worst_case_rule_used', 'partial_exit', 'leverage', 'price_net_return_pct', 'initial_risk_price_pct', 'r_multiple'];
  const rows = trades.map(t => [t.id, t.sym, t.cmc, t.stars, t.market, t.side, new Date(t.tE).toISOString(), t.pE, new Date(t.tX).toISOString(), t.reason, t.status, t.retPct.toFixed(4), t.grossPct.toFixed(4), t.mfePct.toFixed(4), t.maePct.toFixed(4), t.holdH.toFixed(3), t.worstCase ? 1 : 0, t.partial ? 1 : 0, t.lev, t.unlevPct.toFixed(4), t.riskPct === null ? '' : t.riskPct.toFixed(4), t.rMult === null ? '' : t.rMult.toFixed(4)].join(','));
  return cols.join(',') + '\n' + rows.join('\n');
}

const api = { btcPrev, setBtc, btcInfo, MIN, DEFAULTS, ts, KIND_LABEL, newStore, ingestFile, ingestCsvStream, ingestJsonText, finalizeStore, detectKind, simulate, runAll, portfolio, summ, layers, sampleSets, overlapInfo, outliers, bootstrapByCoin, temporalSplit, cumulative, byKey, paramsVersion, tradesCsv, quantile, lowerBound, upperBound, dayKey, rng32, zipEntries, zipEntryStream, RULES_LABEL };
if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Sim = api;
})(typeof self !== 'undefined' ? self : globalThis);
