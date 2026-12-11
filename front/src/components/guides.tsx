// "How it works" guides behind the help (?) buttons: one per page and per Data-page section, in
// plain words, condensed from docs/ (operator-guide.md, strategy-two-tier-vmc.md, forward-test.md,
// lbank-spot-observation.md, adr/0008-storage-scope.md). Keep them in step when those docs change.
import type { ReactNode } from 'react';

export interface GuideSection {
  h: string;
  items: ReactNode[];
}
export interface Guide {
  title: string;
  /** One or two sentences: what the page or section is for. */
  intro: ReactNode;
  sections: GuideSection[];
  /** The document in docs/ with the full rules. */
  doc?: string;
}

export type GuideKey =
  | 'overview'
  | 'queue'
  | 'observation'
  | 'observationResults'
  | 'forward'
  | 'forwardResults'
  | 'data'
  | 'context'
  | 'lab'
  | 'dataQuality'
  | 'exclusions'
  | 'storage'
  | 'batches'
  | 'access'
  | 'users'
  | 'tokens'
  | 'chat'
  | 'account';

const NOT_ADVICE =
  'Research material for a human reviewer: nothing here is a buy signal, a prediction or a profit claim, and no order is ever placed.';

export const GUIDES: Record<GuideKey, Guide> = {
  overview: {
    title: 'How to read the Overview',
    intro:
      'The first screen for two jobs: what LBank prices did after each published star signal, and whether collection and publication are running. Every value comes from stored records; details are one click away.',
    sections: [
      {
        h: 'System pulse',
        items: [
          'Last published scan: when the latest Review Queue was committed (the LBank observation window starts at the scan stage record right after it), how long after the crawl start that was, and the run. A slow publication (over 2 min) and a running or failed run are shown separately, never as the last success.',
          'Spot data through: how far the oldest open Spot window is fetched (closed one-minute candles), with the whole closed minutes still missing (normal: 0, or 1 just before the minute cycle finishes).',
          'Futures observed through: when our latest response for the oldest open Futures row arrived (once-a-minute samples), and whether the last request succeeded. Coverage, not order-execution latency; the two venues are never assumed to be in step.',
          'Gaps / attention: each check is its own stored count (open Spot windows with gaps, rows waiting for trade checks, pairs whose last fetch failed, a failed Futures request, pipeline notices), linked to where it is explained. The counts are never added together.',
        ],
      },
      {
        h: 'Top 5 unique coins by observed rise',
        items: [
          'Spot and Futures are separate tabs: a row shows only the selected venue’s reference, high, low, times and status, all from ONE signal of the coin (its representative). A coin with both can appear in each tab with that venue’s own result.',
          'Over every signal matching the market and filters (status, signal start, stars), signals are grouped by CMC id; each coin is represented by its highest eligible observed rise vs that signal’s own reference (equal values: the earlier signal start, then the observation id), coins are ranked the same way, and only then the first five are shown — fewer when fewer coins qualify. Signals without a valid reference or high, Partial or unavailable ones, no-contract Futures and older-method Futures are counted under the table, never ranked.',
          'View N signals lists every matching signal of that coin (ranked or not), each with its own Details and Chart. View all LBank observation events opens the complete event-level page. Overlapping signals may share one market move: they are not separate gains.',
          'Time to high: from the event’s window start to the evidence of its high — Spot: the verified trade that set it; Futures: our first sampled observation of it (prices are sampled about once a minute, so not the moment the market first reached it). Equal highs: the earliest. “Unavailable” is never estimated.',
          'Provisional rows (Active) can still change; Final (Spot, fully verified coverage) and Closed (Futures, as observed) no longer do. Details and Chart open the event’s own evidence. The table refreshes itself when Spot or Futures values change.',
        ],
      },
      {
        h: 'Review queue, forward test and pipeline',
        items: [
          'Review queue: the latest CMC VMC candidates for a human chart review — not ranked by any later price move.',
          'CMC Forward Test: the older, separate measurement with CMC daily Highs for events before the LBank cutover; never an LBank result.',
          'Pipeline status: the newest run, stage by stage in the pipeline’s order, with each stage’s recorded duration and finish time (as on Runs & health). A stage without a record says so.',
        ],
      },
      { h: 'Remember', items: [NOT_ADVICE] },
    ],
    doc: 'docs/lbank-spot-observation.md § 8d',
  },
  queue: {
    title: 'How the review queue is built',
    intro:
      'The coins whose trading activity is unusual compared with their own history, ranked for a human chart review.',
    sections: [
      {
        h: 'Eligible coins (all must hold)',
        items: [
          'Rank 101–1,200, circulating market cap at least $15M, listed at least 60 days.',
          'Not a stablecoin or tokenized asset, and a verified LBank Spot pair.',
          'Missing or ambiguous data never passes: such a coin is not evaluated for stars.',
        ],
      },
      {
        h: 'Stars',
        items: [
          'VMC = rolling 24 h volume ÷ circulating market cap.',
          'The current VMC is compared with the coin’s own means of completed UTC days over 3, 7 and 30 days (14 days is context only).',
          'A window is YES when the current VMC is at least 1.5 × its mean; stars = number of YES windows.',
        ],
      },
      {
        h: 'Order',
        items: [
          'By stars, then weighted points: 3-day 60 · 7-day 25 · 30-day 15 per YES. “≥ n” means a window was not available, so the score is a lower bound.',
          'Click a row for the coin page: the calculation trace, the live chart and the review form.',
        ],
      },
      { h: 'Remember', items: [NOT_ADVICE] },
    ],
    doc: 'docs/strategy-two-tier-vmc.md',
  },
  observation: {
    title: 'How the LBank price observation works',
    intro:
      'Each 1, 2 or 3-star event found by the hourly screen since the cutover is followed for exactly 168 hours from the moment the signal could be used, on LBank Spot (rules lbank-spot-obs-2, verified trades) and separately on LBank Futures (rules lbank-futures-quote-1: the first price observed after the signal, then about once a minute; older events keep their original method). Use Spot / Futures / Compare above the table to switch.',
    sections: [
      {
        h: 'Reading the table',
        items: [
          'Spot / Futures / Compare switches the venue. Compare stacks both venues in the same cells; each is measured only against its own reference and through its own time. “Spot · verified” values are verified trades; “Fut · sampled” values are prices our once-a-minute requests observed (a move between two requests can be missed).',
          'Status · data through (Compare): how far each venue’s values reach — Spot: the one-minute candles fetched so far (its verified trades lie before that); Futures: our latest observation. Highlighted with the difference when they are more than a minute apart: the two venues’ numbers then cover different spans and are not a same-moment comparison.',
          'Observed through (Futures): when our latest response for that row arrived. Old-method rows show “LBank snapshot time through” instead: LBank’s own refresh time of its snapshot, a different clock (a few seconds earlier than our receipt), never converted, and not the time of a trade. The longest gap uses the same time base.',
          'Window start: when the Review Queue holding the signal was published; underneath, how long after the CMC crawl that was (about 5 s normally, about 8.5 min at 00:07 UTC when the daily rows are refreshed first).',
          'Reference: the first verified trade after the start; underneath, its market delay (e.g. +0.660 s). That is market time, not how long the page took to show it: Details → Timing shows those separately.',
          'Time to high (under Highest, e.g. “2 h 13 m to high”): from this event’s own window start to the evidence of its highest price — Spot: the highest verified trade; Futures: the response that carried the highest observed price. Equal highs count from the earliest one. Each venue and each overlapping event has its own. Marked * while provisional: a later, higher price can change both the high and its time. Final (Spot) or Closed (Futures) values no longer change. “Unavailable” when there is no reference, no highest or no evidence time yet, and for old-method Futures rows: it is never estimated. Exact times are in Details.',
          'Provisional: the 168-hour window is still running or a needed trade is not verified yet, so values can change. Final (Spot only): the window is over and every needed trade was verified. A job that succeeded, or 168 hours passing, is not enough on its own.',
          'Sampling (Futures): the window is running and LBank Futures prices are observed about once a minute; it becomes Closed (sampled) at the end and is never Final.',
          'Status · data · flags: the status, any reason beyond “window running”, data through (how far LBank data has been fetched — the last job may only have recomputed), gaps, review flags and overlapping windows.',
          'Delayed: at least one whole minute after the window start passed without a trade before the reference trade.',
          'Thin high: the highest verified price occurred in a minute with exactly one trade. Thin low: the lowest verified price occurred in a minute with exactly one trade.',
          'Flags are interpretation aids, not proof of an error; flagged observations stay in every count. “N overlapping” is not a flag: it lists the same coin’s other windows that share time with this one.',
          'More filters (listing evidence, coverage, flags, crawl dates) opens a small panel; the button shows how many are set.',
        ],
      },
      {
        h: 'Events',
        items: [
          'One event per coin, UTC day and star count: a different star count on the same UTC day opens a new event whether the count is higher or lower; the same count again that day adds nothing; a new UTC day starts over.',
          'The CMC crawl time names the event (its UTC date) and decides the tracker at the cutover. The CMC price is context only and never used in a result.',
          'Events of the same coin can overlap in time: they follow one price path, so they are correlated. Click “overlapping” in a row to see them.',
        ],
      },
      {
        h: 'The window',
        items: [
          'It starts when the star signal was proven usable: the moment the Review Queue holding it was published (normally seconds, at 00:07 UTC several minutes, after the crawl). Never the crawl time.',
          'It ends exactly 168 hours later; a trade at the start counts, one at the end does not. It is never stretched to the end of a day.',
          'Without a publication record the start is when the event itself was stored (marked as later than the earliest possible moment).',
        ],
      },
      {
        h: 'Prices (all LBank Spot trades)',
        items: [
          'Reference price: the first LBank Spot trade at or after the start, with its exact time and delay. An observed trade, not an order that could have been filled.',
          'Delayed: at least one whole minute after the start passed without any trade. The delay is always shown; nothing is excluded.',
          'Highest and lowest: real trades only. 1-minute candles only point to where to look; a candle’s High or Low can be the previous close without any trade, so every deciding minute is checked trade by trade.',
          'Maximum rise = highest ÷ reference − 1 (never below 0). Maximum decline = lowest ÷ reference − 1 (never above 0). Two independent extremes: never summed, not profit, not a stop loss.',
          'Thin high: the highest verified price occurred in a minute with exactly one trade. Thin low: the lowest verified price occurred in a minute with exactly one trade. Flags help interpretation; they are not proof of an error and nothing is removed. Overlapping windows are a different thing, not a flag.',
        ],
      },
      {
        h: 'Futures: first price observed after the signal',
        items: [
          'The moment the Review Queue is published, we ask LBank Futures for its current market data. The first valid lastPrice returned by a request sent at or after that moment is the Futures reference: “First Futures price observed after signal”. Its delay is measured to when the response arrived; Details also shows when the request was sent and stored, and any failed attempts before it.',
          'This is the price LBank reported when we asked, not a trade we can time: LBank’s response has no trade time, so the price may come from a trade before the signal. It is not the first Futures trade after the signal and not the price an order of ours would have filled at (no order is placed).',
          'Nothing waits for a minute tick or a change in 24 h turnover; if the first request fails, it is retried within seconds and the real delay of the first valid price is shown, with what sent it (publication, retry or minute tick).',
          'Highest and lowest: the extreme prices our requests observed during the window (about once a minute), vs the first observed price. Observed quotes, not verified trades; LBank’s 24 h high/low is never used.',
          'Time to high (Futures): from the window start to when the response carrying the highest observed price arrived. Prices are observed about once a minute, so it is the time until we observed this high, not the moment the market first reached that price.',
          'Spot quote at publication (Compare, Details): when the Review Queue is published, LBank Spot is asked for every pair’s latest price right behind the Futures request. It is indicative context for a same-moment comparison only — never the Spot reference (the first verified trade), never in a Spot return, highest, lowest, status or coverage. The two requests are queued together but LBank requests are spaced at least a second apart, so the two prices are never from the same instant: Details shows both requests’ sent and received times and the difference.',
          'Order book (Details): best bid and ask read once, after the first price, as context only — its own capture time is shown with how long after the quote it arrived (typically 1–6 s): a later book, not the book at the quote’s moment, and never the reference, an entry or a fill price.',
          'Entry evidence (Futures status, Details): “Immediate quote” = the first price came from the request fired at publication (or its prompt retry) — the only kind counted as an immediate Futures entry. “Minute-sample quote” = that request failed, so the first price came from the minute sampler. Old-method rows say what their records can establish: “before collection” (the window began before Futures collection existed), “first response kept” (the first price observed after the signal is known, from a minute sample) or “first response lost” (it cannot be reconstructed). Old and new results are never pooled.',
          'Contract: the one LBank Futures contract CMC attributes to this coin’s CMC id (by its market link) that LBank lists; a ticker match alone never counts (Contract ambiguous).',
          'Older events (before 2026-11-27) keep their original Futures method, labelled “old method”: a turnover-rise snapshot pair, or “Not sampled at start”. Their first price observed after the fix is shown apart and is never treated as their entry. Futures values are never taken from Spot or a listing. Never Final: an ended Futures window is “Closed (sampled)”.',
        ],
      },
      {
        h: 'Listing evidence',
        items: [
          'Spot at the signal comes from LBank’s own candles and pair list around the signal.',
          'Futures listing (the filter under “More filters”) is a snapshot before (CMC’s LBank Futures list) and after (LBank’s contract list) the signal: listing evidence, not proof a contract was tradable at that instant.',
        ],
      },
      {
        h: 'Status',
        items: [
          'Active: the window is running or its data is still being fetched or verified. Values are provisional (marked *).',
          'Final: the 168 hours passed, the reference and every deciding trade verified, and no minute missing. Only Final events enter the statistics.',
          'No trades in window: every minute was verified and nothing traded (no percentage exists).',
          'Partial: the window is over but some minutes could not be fetched or verified after a day of retries; values cover the rest. Unverifiable: no first trade could be proven.',
          'Data unavailable, Mapping ambiguous, Eligibility unknown: no usable LBank pair, the pair cannot be tied to the coin, or Spot at the signal stayed unknown.',
          'A failed or rate-limited request is never read as a quiet market: it is a gap, retried until a day after the window.',
        ],
      },
      {
        h: 'Updates',
        items: [
          'A background job runs every 15 minutes, and also about a minute after each new event’s start minute closes (and every minute while a new reference is still pending), so a reference shows within a minute or two. “Update now” on the Data page starts it at once and says whether it fetched new data or only recomputed.',
          'Reference delay (+0.660 s) is market time from the start to the trade. Details → Timing shows separately when the job verified it and when this page showed it.',
          'This page checks every 30 s while it is open (one small request): a Spot change (a job run or stored Spot values) reloads the rows and the summary; a Futures change (a new observation, price, extreme, status or data-through — about once a minute while a window runs) reloads only the rows. An open Details or overlap list reloads with it.',
          'LBank requests wait in three queues: publication requests first, then minute samples and order books, then the Spot verification job. Requests are still started at most once per second, so a publication request waits at most for that spacing (it may run alongside one request already in flight), never behind the job’s backlog; the job is never stopped by it.',
          'Data through = how far LBank data was fetched; last recomputed is not new data. Each row shows its data through; “Details” lists every gap and the evidence behind each number.',
        ],
      },
      {
        h: 'Remember',
        items: [
          'A measurement, not a trade: no order, stop, target, fee, leverage or profit is modelled. 1-minute candles cannot tell the order of trades inside a minute.',
        ],
      },
    ],
    doc: 'docs/lbank-spot-observation.md (rules lbank-spot-obs-2; Futures § 13–13b, lbank-futures-quote-1)',
  },
  observationResults: {
    title: 'Reading the observation results',
    intro:
      'Summary of the LBank Spot price observation (rules lbank-spot-obs-2), counted on Final events only.',
    sections: [
      {
        h: 'Tiles',
        items: [
          'Cutover: from this UTC midnight new star events go to the LBank observation; earlier ones stay in the legacy forward test.',
          'Final is the denominator of every statistic, in events and in distinct coins. Active, partial, no-trade, unverifiable and unmeasured events are counted apart and never mixed in.',
          'Data freshness: how far behind the oldest open window’s LBank data is, and the last successful fetch, separate from when the job last ran.',
          'Last update: the most recent run of the 15-minute job and whether it fetched new LBank data or only recomputed.',
        ],
      },
      {
        h: 'Table',
        items: [
          'Median and 25th–75th percentile of the highest and the lowest return, per star count and per Spot / Futures evidence class.',
          'Events of one coin are correlated: the coin count shows how many independent price paths stand behind a row. No coin weighting is applied.',
          'Flagged events (thin-market extremes, delayed references) stay in the statistics; the tile shows how many.',
        ],
      },
    ],
    doc: 'docs/lbank-spot-observation.md § 8',
  },
  forward: {
    title: 'How the forward test works',
    intro:
      'The legacy tracker for star events found before the LBank cutover. It takes no new events; since every event has a final outcome it is retired, and stays here for reading.',
    sections: [
      {
        h: 'Events and window',
        items: [
          'One event per coin, UTC day and star count, at the CMC price recorded when the coin was identified.',
          'The window runs 168 hours from identification, through the end of the UTC day in which those 168 hours end. Day 0 is the UTC date of identification.',
        ],
      },
      {
        h: 'Return',
        items: [
          'Return = highest High confirmed after identification ÷ identification price − 1: the maximum rise, not trading profit (a stop may have been hit first).',
          '“≥” means so far: the window is open, the final day is pending or a day is missing. Final values are exact.',
          'Highs come only from the coin’s CMC USD daily (and, for day 0, hourly) data: never the Close, sampled prices or LBank.',
        ],
      },
      {
        h: 'Day 0 (yellow)',
        items: [
          'The identification day’s High may come from before identification. It counts only when CMC dates it at or after identification; otherwise it is shown in yellow and left out of Return and every statistic.',
        ],
      },
      {
        h: 'High checks',
        items: [
          'Once per closed UTC day by the first hourly run after 00:00 UTC, again while a day’s High is missing, and on “Update Highs now” (Data page). Never when the page opens.',
          'Not checked yet · New record found · Checked, record unchanged · Data unavailable · Data retrieval error.',
        ],
      },
      {
        h: 'Other columns',
        items: [
          'Average Return (coin): the mean Return of all of the coin’s events, whatever the filters; “≥” while any of them is still a lower bound. Events without a Return are left out, never counted as 0 %.',
          'LBank Spot / Futures and Bithumb: whether the coin is listed there now, from each exchange’s own list on CMC by CMC id. Unknown = the list is not verified, never No.',
          'Overlapping: the same coin’s other events whose windows overlap this one. They follow one price path, so they are correlated.',
          'Stars, points and the 3d / 7d / 30d ratios are recorded at identification and never change.',
        ],
      },
    ],
    doc: 'docs/forward-test.md',
  },
  forwardResults: {
    title: 'Reading the forward-test results',
    intro: 'Summary of the legacy forward test: counts, results by stars and the High checks.',
    sections: [
      {
        h: 'Results',
        items: [
          'Active returns are so far (≥). Final statistics use Final events only; an unconfirmed day-0 High is never counted.',
          'By pass pattern and by weighted points group the outcomes by what the coin had at identification: use them to judge the 60 / 25 / 15 weights on later data, not as a forecast.',
          'Rejected triggers: queue rows that opened no event, with every reason.',
        ],
      },
      {
        h: 'Warnings',
        items: [
          'Daily update stale or failed: the High check has not succeeded recently; check the run’s forward stage and the source health.',
          'Partial update: some Highs are not published yet; they are retried automatically.',
          'Day 0 never confirmed: the signal day’s High came before identification and nothing later reached it, so those peaks are lower bounds.',
        ],
      },
    ],
    doc: 'docs/forward-test.md § 7–9',
  },
  data: {
    title: 'What the Data page shows',
    intro:
      'The health of the latest hourly batch, why coins are left out of the screen, the summaries of the two trackers and how much space the database takes.',
    sections: [
      {
        h: 'Sections',
        items: [
          'Data quality: quotes, the LBank mapping and list, scan warnings and the last export.',
          'Why coins are left out: every coin is screened each hour, but only the review queue is stored per coin; the others are counted here by reason.',
          'LBank Spot observation and Forward test: their statistics, exports and update buttons.',
          'Database storage: the size on disk, per area and per table.',
        ],
      },
    ],
    doc: 'docs/operator-guide.md § 2, docs/adr/0008-storage-scope.md',
  },
  context: {
    title: 'What the BTC / ETH context page shows',
    intro:
      'CoinMarketCap’s hourly and daily rows of BTC and ETH as stored here, and the context events found on them, so you can check them by eye. Display only: no signal, star, score or rule reads this page.',
    sections: [
      {
        h: 'Rows',
        items: [
          'The BTC and ETH tabs show one coin at a time. Scroll to the end of a table to load more rows.',
          'Each row is one closed UTC hour (or day). Volume is CMC’s rolling 24 h volume at the period’s end; market cap is circulating. Ratio = volume ÷ market cap of the same row.',
          'Live = stored within one interval of the period’s close by the hourly job; backfill = read later from CMC’s history. A changed value is kept as a new revision, never overwritten.',
          'The status line says when the last request succeeded, the last error (for 24 h after it happened), rows added in 24 h, STALE when the newest row is more than two intervals old, and the gaps.',
        ],
      },
      {
        h: 'Baselines',
        items: [
          'For each window (default 3, 7, 14 and 30 days): the median ratio of the rows in those days before the row, never the row itself, and the multiple = ratio ÷ that median. A window with a missing row is N/A.',
          'Windows, levels and the highlight level are fields above the tables; changing them changes only this display.',
        ],
      },
      {
        h: 'Events',
        items: [
          'VOLUME_HIGH: any window’s multiple at or above the lowest level (1.2); the levels reached per window are recorded. PRICE_DROP / PRICE_PUMP: a 1 h, 6 h or 24 h change at or beyond −2 / −3 / −5 % or +2 / +3 / +5 %.',
          'Each hour is evaluated once, with the rows stored before it, and never recomputed; a parameter change is a new version. Consecutive hours of one type form an episode.',
          'Per day: how many events fired each UTC day, to see whether a level fires all the time.',
        ],
      },
      { h: 'Not advice', items: [NOT_ADVICE] },
    ],
    doc: 'docs/market-context.md',
  },
  lab: {
    title: 'How the Backtest Lab works',
    intro:
      'The Lab team’s five frozen strategies (A, B, C, S and E), run as PAPER accounts on LBank Futures 1-minute candles on every signal since 27 Nov 2026. Paper only: no order is placed, nothing is confirmed, nothing here is advice. All five are NOT RELIABLE yet.',
    sections: [
      {
        h: 'Backtest and Forward',
        items: [
          'One paper account of 1,000 USDT per strategy from the first usable signal (27 Nov 2026), never reset. Margin is locked while a position is open; a signal is skipped when the coin already has an open position, when the strategy’s maximum of open positions is reached, or when free margin is too low.',
          'Each strategy’s rule is frozen with a hash (shown as “verified” when it matches the Lab’s frozen file) and a time. Signals that started at or before that time are tagged “backtest”, later ones “forward”. The switch at the top shows one or the other; both views have the same cards, comparison, open positions, equity curve, profit by day and trades.',
          'Backtest view: the backtest phase alone, from 1,000 USDT to the freeze; the equity curve ends at the freeze. Forward view: the whole account and, under it, the forward phase alone (“since freeze”), starting from the account’s realized equity at the freeze.',
          'The worker runs the Lab’s own engine (ported to TypeScript line for line, and checked trade by trade against the Lab’s reference results) over every usable signal from scratch and stores the result in one step. A signal is usable when it has LBank Futures 1-minute candles and a Futures reference price (the first valid price requested at or after the observation start). Spot prices are never used.',
          'Stops, targets and exits are decided only on closed 1-minute candles. When a minute touches both the stop and a target, the stop is counted (worst case, flagged). Entry “1 min after start” is the open of the first candle starting at or after start + 1 min; B enters at the reference price.',
          'Results update when new candles are stored: about every 5 minutes for the first 6 hours of a signal, every 15 minutes after that. Late data is filled in by the next run, so older results can change slightly.',
          'Open positions show the last closed candle the engine used, the stop now and what set it, “Targets hit: n of m” with their times, and the time left to the time exit. The latest Futures price between candles is for viewing only. A trade with more than 30 minutes without candles is marked “data gap”.',
          'Times are Iran time (UTC+3:30); profit by day groups trades by the Iran date of their entry.',
        ],
      },
      {
        h: 'Trade chart',
        items: [
          'Click any trade row (or a day, then a trade) to open its chart under it: the minute closes (at each minute’s end) with a light high-low band, the entry, the starting stop (dashed red), each target (dashed green, solid with ✓ and a dot when hit), liquidation, and the stop over time (orange).',
          'Wheel to zoom, drag to move, double-click (or Trade view) to return; Whole window shows the full 168 h; Levels in scale keeps every level in view. A skipped trade’s chart shows what the rule would have done.',
        ],
      },
      {
        h: 'Limits',
        items: [
          'The strategies were chosen on 14 days (27 Nov to 10 Dec 2026) that contain one big market fall (3–5 Dec).',
          'Fees, slippage, funding and maintenance margin are the Lab’s assumptions, not exchange data. Futures exists only for part of the signals (a biased subset); overlapping signals of one coin share one price path.',
          'Judge only after at least 150 closed positions and 21 days of forward signals.',
        ],
      },
    ],
    doc: 'docs/backtest-lab.md',
  },
  dataQuality: {
    title: 'Reading data quality',
    intro: 'Whether the latest hourly batch can be trusted.',
    sections: [
      {
        h: 'What is checked',
        items: [
          'Quotes: each coin’s current volume and market cap must be fresh (provider update within 2 hours), timestamped and consistent; otherwise the coin fails closed.',
          'LBank list: a pair in LBank’s Spot markets list on CMC counts as tradable. The list is refreshed every 30 days or with “Refresh LBank list now”; older than 35 days withholds the queue.',
          'A batch is complete only when every listed coin was read and ranks 1–1,200 are contiguous; an incomplete batch withholds the queue.',
        ],
      },
    ],
    doc: 'docs/operator-guide.md § 2, § 4',
  },
  exclusions: {
    title: 'Why coins are left out',
    intro:
      'Every listed coin is screened every hour. Only the review queue is stored per coin, so these counts are the record of everything else.',
    sections: [
      {
        h: 'Reading the bars',
        items: [
          'Ranked above 1,200 or unranked: checked, but outside the screen’s range.',
          'Each other bar is one rule a coin failed: rank, market cap, listing age, stablecoin or tokenized asset, LBank pair, or missing or invalid data.',
          'A coin can fail several rules, so the bars can add up to more than the number of coins.',
          'Any coin still opens on its own page (search at the top), evaluated on request from that hour’s stored inputs.',
        ],
      },
    ],
    doc: 'docs/adr/0008-storage-scope.md',
  },
  storage: {
    title: 'How storage is kept small',
    intro:
      'Sizes come from PostgreSQL itself (tables, their indexes and large values); row counts are the planner’s estimates.',
    sections: [
      {
        h: 'What is kept',
        items: [
          'Hourly snapshots of ranks 1–1,200 are kept in full for the detail window; afterwards only the queue’s inputs, forward-test snapshots and BTC / ETH stay.',
          'LBank 1-minute candles are shared per pair; after their retention (once no unfinished observation needs them) each UTC day is archived compressed before the raw rows go. Verified trades are kept; results keep a hash of the candles and trades used.',
          'Review queue rows, daily rows, reviews and tracker data are never pruned.',
        ],
      },
      {
        h: 'If it grows',
        items: [
          'The largest tables are listed first. A growing candle table usually means many open observation windows.',
          'Earlier rows are removed only by the operator, after a backup (storage:prune).',
        ],
      },
    ],
    doc: 'docs/adr/0008-storage-scope.md, docs/lbank-spot-observation.md § 7',
  },
  batches: {
    title: 'Runs and health',
    intro: 'Whether the hourly pipeline and the data source are working.',
    sections: [
      {
        h: 'On this page',
        items: [
          'Source health: after repeated failures the source pauses (circuit open) and resumes by itself; a suspended source needs the cause fixed first.',
          'Request budget: the monthly number of requests to the CMC website collector.',
          'Batches: each hour’s crawl, with missing or duplicate ranks. A stored hour is never crawled again; the next hour usually recovers.',
          'Runs: each stage of the pipeline with its timing; a failed or missed run can be recovered.',
        ],
      },
    ],
    doc: 'docs/operator-guide.md § 7',
  },
  access: {
    title: 'Telegram',
    intro: 'Who receives the hourly summary, and reports that did not arrive.',
    sections: [
      {
        h: 'On this page',
        items: [
          'Pending requests: people who asked the bot for access; approve or decline them.',
          'Members: who receives the report. Missed reports can be sent again.',
          'The summary is review material, never trading advice.',
        ],
      },
    ],
  },
  chat: {
    title: 'Claude chat',
    intro:
      "Talk to the analyst desk: a risk manager, a pro trader and a market data analyst in one, working from this panel's stored data and the current strategy.",
    sections: [
      {
        h: 'What it does',
        items: [
          'Answers from the stored data (review queue, coin traces, hourly prices, BTC/ETH, forward test, LBank observation) and the strategy as built now.',
          'When the strategy is updated, the desk uses the new rules with the next message; a banner tells you the conversation began under the old ones.',
          NOT_ADVICE,
        ],
      },
      {
        h: 'Limits',
        items: [
          'Read-only: it cannot change, add, delete or re-run anything, and refuses when asked to.',
          'A conversation holds a fixed number of your messages (shown on the page). Start a new conversation to continue.',
          'Model sets the Claude model; Effort sets how hard it thinks (higher is slower). Haiku has no effort setting.',
          'One reply is written at a time.',
        ],
      },
    ],
  },
  users: {
    title: 'Users and roles',
    intro: 'Who can sign in to this dashboard and what each role may do.',
    sections: [
      {
        h: 'Roles',
        items: [
          'Owner: everything, including users, Telegram and the Claude agent.',
          'Analyzer: every data page, run health and exports; can reprocess a batch and refresh the LBank list.',
          'Reviewer: market pages and coin details; records reviews and LBank decisions.',
          'The last active owner can never be removed or demoted.',
        ],
      },
    ],
    doc: 'docs/adr/0003-dashboard-users.md',
  },
  tokens: {
    title: 'API tokens',
    intro:
      'Personal read-only tokens that let an external research client (such as the Backtest Lab) read research data without your password or session cookie.',
    sections: [
      {
        h: 'Rules',
        items: [
          'Read-only: GET requests on the research routes only. Every write, export, admin route and MCP refuses a token.',
          'Shown once at creation; the server keeps only a hash. Lost? Revoke it and create a new one.',
          'At most 5 active tokens; each lasts 1 to 90 days (30 by default).',
          'A token works only while your account is active and still has the owner role.',
          'Limited per token per minute; repeated wrong tokens from one address are blocked for a minute.',
        ],
      },
    ],
    doc: 'docs/adr/0018-personal-api-tokens.md',
  },
  account: {
    title: 'Preferences',
    intro:
      'Your sign-in details, what your role allows, and how the dashboard looks in this browser.',
    sections: [],
  },
};
