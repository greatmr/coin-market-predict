// Excel export of the LBank price observation (docs/lbank-spot-observation.md § 8e): one button in
// the page's controls opens a small dialog with its own filters (coin by CMC id, Asia/Tehran dates of
// the signal start, market, stars, status group; all AND). It never inherits the table's page, sort
// or filters: its defaults mean every eligible row. The server counts the rows with the same filters
// and builds the file; no match gives no file.
import { useEffect, useMemo, useRef, useState } from 'react';

import { api, apiDownload, errorMessage } from '../../lib/api';
import { infoDialog, toast } from '../../lib/feedback';
import { fmtInt } from '../../lib/format';

import { type ExportCoin, type ExportFilters, exportQuery, filterSummary } from './export-query';

const MARKETS = [
  ['all', 'All'],
  ['spot', 'Spot only'],
  ['futures', 'Futures only'],
] as const;
const STARS = [
  ['', 'All'],
  ['1', '1★'],
  ['2', '2★'],
  ['3', '3★'],
] as const;
const GROUPS = [
  ['all', 'All'],
  ['in_progress', 'In progress'],
  ['completed', 'Completed'],
  ['unavailable', 'Unavailable'],
] as const;

function Seg<T extends string>({
  label,
  items,
  value,
  onPick,
}: {
  label: string;
  items: readonly (readonly [T, string])[];
  value: T;
  onPick: (v: T) => void;
}) {
  return (
    <div className="xls-row">
      <span className="k">{label}</span>
      <div className="seg" role="group" aria-label={label}>
        {items.map(([v, text]) => (
          <button key={v} type="button" aria-pressed={value === v} onClick={() => onPick(v)}>
            {text}
          </button>
        ))}
      </div>
    </div>
  );
}

type Count =
  | { state: 'loading' }
  | { state: 'ok'; rows: number; spot: number; futures: number }
  | { state: 'error'; message: string };

function CoinPicker({
  coin,
  onPick,
  onPending,
}: {
  coin: ExportCoin | null;
  onPick: (c: ExportCoin | null) => void;
  /** Text typed but no coin chosen yet. */
  onPending: (pending: boolean) => void;
}) {
  const [text, setText] = useState('');
  const [matches, setMatches] = useState<ExportCoin[] | null>(null);
  const [error, setError] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => onPending(!coin && text.trim() !== ''), [coin, text, onPending]);
  const search = (v: string) => {
    setText(v);
    clearTimeout(timer.current);
    const s = v.trim();
    if (!s) {
      setMatches(null);
      return;
    }
    timer.current = setTimeout(() => {
      api<ExportCoin[]>(`observations/export/coins?search=${encodeURIComponent(s)}`)
        .then((m) => {
          setMatches(m);
          setError('');
        })
        .catch((e: unknown) => setError(errorMessage(e)));
    }, 250);
  };
  if (coin)
    return (
      <div className="xls-row">
        <span className="k">Coin</span>
        <span className="xls-coin">
          <b>{coin.symbol}</b> {coin.name}
          <span className="muted"> · CMC id {coin.cmcId}</span>
          <button
            type="button"
            className="btn small"
            onClick={() => {
              onPick(null);
              setText('');
              setMatches(null);
            }}
          >
            All coins
          </button>
        </span>
      </div>
    );
  return (
    <div className="xls-row">
      <label className="k" htmlFor="xls-coin">
        Coin <span className="muted">(name or symbol; empty = all coins)</span>
      </label>
      <div className="field">
        <input
          id="xls-coin"
          type="search"
          value={text}
          placeholder="All coins"
          autoComplete="off"
          onChange={(e) => search(e.target.value)}
          onKeyDown={(e) => {
            // Enter would submit (and close) the dialog's form.
            if (e.key === 'Enter') e.preventDefault();
          }}
        />
      </div>
      {error ? <span className="form-error">{error}</span> : null}
      {text.trim() && matches ? (
        matches.length ? (
          <>
            <span className="muted small">
              {matches.length > 1
                ? `${matches.length} assets match: choose one (assets are told apart by CMC id).`
                : 'Choose the asset to export it.'}
            </span>
            <div className="xls-matches" role="listbox" aria-label="Matching coins">
              {matches.map((m) => (
                <button
                  key={m.cmcId}
                  type="button"
                  role="option"
                  aria-selected={false}
                  onClick={() => onPick(m)}
                >
                  <b>{m.symbol}</b> {m.name}
                  <span className="muted">
                    {` · CMC id ${m.cmcId} · ${fmtInt(m.events)} event${m.events === 1 ? '' : 's'}`}
                  </span>
                </button>
              ))}
            </div>
          </>
        ) : (
          <span className="muted small">No observed coin matches “{text.trim()}”.</span>
        )
      ) : null}
    </div>
  );
}

function ExportDialog() {
  const [f, setF] = useState<ExportFilters>({
    coin: null,
    from: '',
    to: '',
    market: 'all',
    stars: '',
    group: 'all',
  });
  const [coinPending, setCoinPending] = useState(false);
  const [count, setCount] = useState<Count>({ state: 'loading' });
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const set = (p: Partial<ExportFilters>) => {
    setNote('');
    setF((x) => ({ ...x, ...p }));
  };
  const badDates = !!(f.from && f.to && f.from > f.to);
  const query = useMemo(() => exportQuery(f), [f]);

  useEffect(() => {
    if (badDates) return undefined;
    let live = true;
    setCount({ state: 'loading' });
    const id = setTimeout(() => {
      api<{ rows: number; spot: number; futures: number }>(`observations/export/count?${query}`)
        .then((c) => live && setCount({ state: 'ok', ...c }))
        .catch((e: unknown) => live && setCount({ state: 'error', message: errorMessage(e) }));
    }, 200);
    return () => {
      live = false;
      clearTimeout(id);
    };
  }, [query, badDates]);

  const rows = count.state === 'ok' ? count.rows : null;
  const blocked = badDates || coinPending;
  const canDownload = !blocked && !busy && rows !== null && rows > 0;

  const download = async () => {
    setBusy(true);
    setNote('');
    try {
      const { blob, headers, filename } = await apiDownload(`observations/export.xlsx?${query}`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename ?? 'lbank-observation.xlsx';
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      const inFile = Number(headers.get('x-row-count'));
      if (Number.isFinite(inFile) && inFile > 0 && rows !== null && inFile !== rows)
        setNote(
          `The file holds ${fmtInt(inFile)} rows: the data changed after the count (${fmtInt(rows)}).`,
        );
      toast(`Excel file downloaded (${fmtInt(inFile || rows || 0)} rows).`);
    } catch (e) {
      setNote(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="xls-form">
      <p className="muted small xls-scope">
        LBank observation events since the cutover only (not the legacy forward test, deleted events
        or 0-star coins). One row per event, market and method; every matching row, not only the
        page shown.
      </p>
      <CoinPicker coin={f.coin} onPick={(c) => set({ coin: c })} onPending={setCoinPending} />
      <div className="xls-row">
        <span className="k">
          Signal start <span className="muted">(window start, Asia/Tehran calendar dates)</span>
        </span>
        <div className="xls-dates">
          <label className="select-field">
            <span>From</span>
            <input type="date" value={f.from} onChange={(e) => set({ from: e.target.value })} />
          </label>
          <label className="select-field">
            <span>To</span>
            <input type="date" value={f.to} onChange={(e) => set({ to: e.target.value })} />
          </label>
          <span className="chip small">Asia/Tehran</span>
          {f.from || f.to ? (
            <button type="button" className="btn small" onClick={() => set({ from: '', to: '' })}>
              All dates
            </button>
          ) : null}
        </div>
        {badDates ? <span className="form-error">“From” is after “To”.</span> : null}
      </div>
      <div className="xls-segs">
        <Seg label="Market" items={MARKETS} value={f.market} onPick={(v) => set({ market: v })} />
        <Seg label="Stars" items={STARS} value={f.stars} onPick={(v) => set({ stars: v })} />
        <Seg label="Status" items={GROUPS} value={f.group} onPick={(v) => set({ group: v })} />
      </div>
      <div className="xls-foot">
        <p className="xls-summary">{filterSummary(f)}</p>
        <p className="xls-count" aria-live="polite">
          {badDates
            ? 'Fix the dates to count the rows.'
            : coinPending
              ? 'Choose a coin from the list, or clear the search for all coins.'
              : count.state === 'loading'
                ? 'Counting…'
                : count.state === 'error'
                  ? count.message
                  : count.rows === 0
                    ? 'No matching observations'
                    : `${fmtInt(count.rows)} rows match (Spot ${fmtInt(count.spot)} · Futures ${fmtInt(count.futures)})`}
        </p>
        {note ? <p className="muted small">{note}</p> : null}
        <button
          type="button"
          className="btn primary"
          disabled={!canDownload}
          onClick={() => void download()}
        >
          {busy ? 'Preparing…' : 'Download .xlsx'}
        </button>
      </div>
    </div>
  );
}

export const openExportExcel = () =>
  void infoDialog('Export to Excel', <ExportDialog />, { wide: true });
