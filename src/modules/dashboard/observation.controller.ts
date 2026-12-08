import { Controller, Get, NotFoundException, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';

import { ErrorCodes } from '../../common/dto/error-codes.js';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';

import { AllowBearer, BearerBulk, RequirePermission } from '../auth/auth.guard.js';
import {
  exportFilterText,
  observationWorkbook,
  tehranText,
} from '../lbank-observation/observation-export.js';
import { ObservationReadService } from '../lbank-observation/observation-read.service.js';
import { ObservationService } from '../lbank-observation/observation.service.js';
import { PricePathService } from '../lbank-observation/price-path.service.js';
import { decodeChangesCursor } from '../lbank-observation/research-cursor.js';
import { ResearchService } from '../lbank-observation/research.service.js';
import { SignalFeedService } from '../lbank-observation/signal-feed.service.js';
import { ContextReadService } from '../market-context/context-read.service.js';
import {
  CONTEXT_PARAMS,
  isContextId,
  symbolOfContextId,
} from '../market-context/market-context.constants.js';

import { UuidSchema } from './dto/common.dto.js';
import {
  ContextPathQuerySchema,
  type ObservationChangesQueryDto,
  ObservationChangesQuerySchema,
  type ObservationExportCoinsQueryDto,
  ObservationExportCoinsQuerySchema,
  type ObservationExportQueryDto,
  ObservationExportQuerySchema,
  type ObservationFilterDto,
  ObservationFilterSchema,
  type ObservationListQueryDto,
  ObservationListQuerySchema,
  ObservationPathIdSchema,
  type ObservationPathQueryDto,
  ObservationPathQuerySchema,
  type ObservationXlsxQueryDto,
  ObservationXlsxQuerySchema,
  type TopRiseCoinsQueryDto,
  TopRiseCoinsQuerySchema,
  type TopRiseHistoryQueryDto,
  TopRiseHistoryQuerySchema,
  type TopRisesQueryDto,
  TopRisesQuerySchema,
} from './dto/observation.dto.js';

/**
 * LBank Spot Price Observation (docs/lbank-spot-observation.md): observations of CMC star events
 * detected at or after the cutover, measured on LBank Spot 1-minute candles. Market-derived data
 * (`data:read`); the CSV export needs `exports:read`; starting a run needs `scan:operate`. The
 * list, its change token and the price path also accept a read-only API token (`@AllowBearer`).
 */
@Controller('observations')
export class ObservationController {
  constructor(
    private readonly read: ObservationReadService,
    private readonly job: ObservationService,
    private readonly paths: PricePathService,
    private readonly research: ResearchService,
    private readonly context: ContextReadService,
    private readonly signalFeed: SignalFeedService,
  ) {}

  /**
   * Each row also carries `pathSig`: the `sig` its `/path` has now, so a client can skip the paths
   * it already holds (docs/adr/0019-research-api-delta.md).
   *
   * Each row also carries `btcAtSignal`, `ethAtSignal` (the BTC / ETH listing snapshots stored at or
   * before its signal time) and `contextAtSignal` (the context episodes active then), additive
   * (docs/market-context.md § 6). `?kind=market_context` lists the two context series instead.
   */
  @AllowBearer()
  @Get()
  async list(@Query(new ZodValidationPipe(ObservationListQuerySchema)) q: ObservationListQueryDto) {
    const { kind, ...filters } = q;
    if (kind) return this.context.listRows(new Date());
    const res = await this.read.list({ ...filters, search: filters.search || undefined });
    const sigs = await this.paths.signatures(res.rows.map((r) => r.id));
    const at = await this.context.atSignals(
      res.rows.map((r) => ({ id: r.id, signalAt: r.window?.start ?? null })),
    );
    return {
      ...res,
      rows: res.rows.map((r) => ({
        ...r,
        pathSig: sigs.get(r.id) ?? null,
        ...(at.get(r.id) ?? { btcAtSignal: null, ethAtSignal: null, contextAtSignal: null }),
      })),
    };
  }

  /**
   * Research API delta (docs/adr/0019-research-api-delta.md): the observations whose stored Spot or
   * Futures data changed after the cursor, each with its changed series from the first changed point
   * on. Without `since`: `full: true` and the cursor to start from after loading everything.
   */
  @BearerBulk()
  @Get('changes')
  async changes(
    @Query(new ZodValidationPipe(ObservationChangesQuerySchema)) q: ObservationChangesQueryDto,
  ) {
    const page = await this.research.changes(q.since, q.limit);
    if (!q.kinds) return page;
    // Context rows and events from the cursor's transaction on, once per cursor sequence (its first
    // page); `full` answers load everything through the paths instead.
    const c = q.since ? decodeChangesCursor(q.since) : null;
    const context = page.full || !c || c.a ? [] : await this.context.changes(c.s);
    return { ...page, context };
  }

  /** Final-only statistics (with denominators) for the same filters, the cutover and the last run. */
  @Get('summary')
  summary(@Query(new ZodValidationPipe(ObservationFilterSchema)) q: ObservationFilterDto) {
    return this.read.summary({ ...q, search: q.search || undefined });
  }

  /**
   * Change token: the page reloads when the latest run or stored change differs. `signals` is the
   * open-signal token of the push stream (docs/adr/0021-signal-stream.md), for clients that poll.
   */
  @AllowBearer()
  @Get('version')
  async version() {
    return {
      ...(await this.read.version()),
      context: await this.context.version(new Date()),
      signals: await this.signalFeed.state(),
    };
  }

  /**
   * Overview: one venue's events ranked by that venue's highest return vs its own reference, over
   * the whole filtered set (docs § 8d). Market-derived data (`data:read`).
   */
  @Get('top-rises')
  topRises(@Query(new ZodValidationPipe(TopRisesQuerySchema)) q: TopRisesQueryDto) {
    return this.read.topRises(q);
  }

  /**
   * Overview "Unique coins": one row per CMC id, its best rank-eligible event of the venue, ranked
   * after grouping the whole filtered set, then limited (docs § 8d). Market-derived (`data:read`).
   */
  @Get('top-rises/coins')
  topRiseCoins(@Query(new ZodValidationPipe(TopRiseCoinsQuerySchema)) q: TopRiseCoinsQueryDto) {
    return this.read.topRiseCoins(q);
  }

  /** Overview: one coin's matching events under the same venue and filters (never truncated). */
  @Get('top-rises/history')
  topRiseHistory(
    @Query(new ZodValidationPipe(TopRiseHistoryQuerySchema)) q: TopRiseHistoryQueryDto,
  ) {
    return this.read.topRiseHistory(q);
  }

  /** Overview: Spot / Futures attention checks, each a count with its own definition. */
  @Get('attention')
  attention() {
    return this.read.attention();
  }

  /** The job's recent runs. */
  @Get('runs')
  runs() {
    return this.read.runs();
  }

  /** Routing check: every post-cutover queue row accounted for, nothing in both trackers. */
  @RequirePermission('health:read')
  @Get('routing-check')
  routingCheck() {
    return this.read.routingCheck();
  }

  @RequirePermission('exports:read')
  @Get('export.csv')
  async export(
    @Query(new ZodValidationPipe(ObservationExportQuerySchema)) q: ObservationExportQueryDto,
    @Res() res: Response,
  ) {
    const body = await this.read.csv({ ...q, search: q.search || undefined });
    const stamp = new Date().toISOString().slice(0, 16).replace(':', '-');
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader(
      'content-disposition',
      `attachment; filename="lbank-spot-observation_${stamp}Z.csv"`,
    );
    res.send(body);
  }

  /** Excel export dialog (docs § 8e): coins with observations matching a name or symbol. */
  @RequirePermission('exports:read')
  @Get('export/coins')
  exportCoins(
    @Query(new ZodValidationPipe(ObservationExportCoinsQuerySchema))
    q: ObservationExportCoinsQueryDto,
  ) {
    return this.read.exportCoins(q.search);
  }

  /** The rows the Excel export would hold for these filters (same rows, same snapshot rule). */
  @RequirePermission('exports:read')
  @Get('export/count')
  async exportCount(
    @Query(new ZodValidationPipe(ObservationXlsxQuerySchema)) q: ObservationXlsxQueryDto,
  ) {
    const rows = await this.read.exportRows(q);
    const spot = rows.filter((r) => r.market === 'Spot').length;
    return { rows: rows.length, spot, futures: rows.length - spot };
  }

  /**
   * The Excel workbook (docs § 8e): one row per event, market and method, every matching row (no
   * page size). No file for no match. `x-row-count` = the rows in the file.
   */
  @RequirePermission('exports:read')
  @Get('export.xlsx')
  async exportXlsx(
    @Query(new ZodValidationPipe(ObservationXlsxQuerySchema)) q: ObservationXlsxQueryDto,
    @Res() res: Response,
  ) {
    const now = new Date();
    const rows = await this.read.exportRows(q, now);
    if (!rows.length)
      throw new NotFoundException({
        message: 'No matching observations',
        code: ErrorCodes.OBSERVATION_EXPORT_EMPTY,
      });
    const coin = q.cmcId
      ? ((await this.read.exportCoins(String(q.cmcId))).find((c) => c.cmcId === q.cmcId) ?? null)
      : null;
    const body = observationWorkbook(rows, {
      exportedAtMs: now.getTime(),
      filters: exportFilterText(q, coin),
    });
    const stamp = tehranText(now.getTime()).slice(0, 16).replace(' ', '_').replace(':', '');
    res.setHeader(
      'content-type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader(
      'content-disposition',
      `attachment; filename="lbank-observation_${stamp}_Tehran.xlsx"`,
    );
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-row-count', String(rows.length));
    res.send(body);
  }

  @Get(':id')
  async detail(@Param('id', new ZodValidationPipe(UuidSchema)) id: string) {
    const d = await this.read.detail(id);
    if (!d)
      throw new NotFoundException({
        message: 'no observation with this id',
        code: ErrorCodes.OBSERVATION_NOT_FOUND,
      });
    return d;
  }

  /**
   * The stored Spot and Futures price path behind this observation's values, for its Chart view
   * (docs § 8a): its own whole window up to each venue's data-through; `unless` = the signature the
   * chart holds, answered with `{ unchanged: true }` while nothing behind it changed; `have` = what it
   * holds, so only the new tail is sent when that prefix is unchanged.
   */
  @AllowBearer()
  @Get(':id/path')
  async path(
    @Param('id', new ZodValidationPipe(ObservationPathIdSchema)) id: string,
    @Query() raw: unknown,
  ) {
    const meta = { type: 'query' } as const;
    if (isContextId(id)) {
      const q = new ZodValidationPipe(ContextPathQuerySchema).transform(raw, meta);
      const symbol = symbolOfContextId(id);
      if (q.view === 'table')
        return {
          id,
          symbol,
          interval: q.interval,
          view: 'table',
          windows: q.windows ?? CONTEXT_PARAMS.windowsDays,
          levels: q.levels ?? CONTEXT_PARAMS.volumeLevels,
          ...(await this.context.table(symbol, {
            interval: q.interval,
            windows: q.windows ?? CONTEXT_PARAMS.windowsDays,
            levels: q.levels ?? CONTEXT_PARAMS.volumeLevels,
            limit: q.limit,
            before: q.before,
          })),
        };
      if (q.view === 'events') return this.context.eventsView(id, symbol, q.since, new Date());
      return this.context.path(
        id,
        symbol,
        { interval: q.interval, since: q.since, unless: q.unless },
        new Date(),
      );
    }
    const q: ObservationPathQueryDto = new ZodValidationPipe(ObservationPathQuerySchema).transform(
      raw,
      meta,
    );
    const p = await this.paths.path(id, new Date(), q.unless, q.have);
    if (!p)
      throw new NotFoundException({
        message: 'no observation with this id',
        code: ErrorCodes.OBSERVATION_NOT_FOUND,
      });
    return p;
  }

  /** The same coin's other observations whose windows overlap this one (correlated). */
  @Get(':id/overlaps')
  async overlaps(@Param('id', new ZodValidationPipe(UuidSchema)) id: string) {
    const o = await this.read.overlaps(id);
    if (!o)
      throw new NotFoundException({
        message: 'no observation with this id',
        code: ErrorCodes.OBSERVATION_NOT_FOUND,
      });
    return o;
  }

  /**
   * The same coin's later published signals inside this observation's window (docs § 8b), each
   * with its own observation: vertical markers in the Chart view. Read-only.
   */
  @Get(':id/subsequent')
  async subsequent(@Param('id', new ZodValidationPipe(UuidSchema)) id: string) {
    const s = await this.read.subsequentSignals(id);
    if (!s)
      throw new NotFoundException({
        message: 'no observation with this id',
        code: ErrorCodes.OBSERVATION_NOT_FOUND,
      });
    return s;
  }

  /** Run the observation job now, in the background under its own lease. */
  @RequirePermission('scan:operate')
  @Post('update')
  async update() {
    const r = await this.job.start();
    return r.started ? { ok: true } : { ok: false, reason: r.reason };
  }
}
