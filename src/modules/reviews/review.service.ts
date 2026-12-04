import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { And, type DataSource, LessThan, MoreThanOrEqual } from 'typeorm';
import type { z } from 'zod';

import { isUniqueViolation } from '../../common/entities/unique-violation.js';
import { zodIssueList } from '../../common/pipes/zod-validation.pipe.js';
import { addDays, isoDate } from '../../common/utils/dates.js';
import { plain } from '../../common/utils/plain.js';

import { DailyMetric } from '../daily-metrics/entities/daily-metric.entity.js';
import { CrawlBatch } from '../ingestion/entities/crawl-batch.entity.js';
import { ScanResult } from '../scan/entities/scan-result.entity.js';
import { ScanRun } from '../scan/entities/scan-run.entity.js';
import { ScanService } from '../scan/scan.service.js';
import {
  LBANK,
  type ResolvedPair,
  ReviewSchema,
  type ReviewValidation,
  blockingErrors,
  validateReview,
} from '../strategy/index.js';
import { VenueDecision } from '../venues/entities/venue-decision.entity.js';
import { VenueMappingTask } from '../venues/entities/venue-mapping-task.entity.js';

import { VenueDecisionSchema } from './dto/venue-decision.dto.js';
import { Review } from './entities/review.entity.js';
import { type LatestReviewRow, type LatestReviewView, latestReviewView } from './latest-review.js';

export { VenueDecisionSchema } from './dto/venue-decision.dto.js';

export class ReviewInputError extends Error {
  constructor(public readonly issues: string[]) {
    super(issues.join('; '));
    this.name = 'ReviewInputError';
  }
}

/** Reviews are created over HTTP, by the CLI and by tests: the service validates its own input. */
const parse = <T>(schema: z.ZodType<T>, v: unknown): T => {
  const r = schema.safeParse(v);
  if (!r.success) throw new ReviewInputError(zodIssueList(r.error));
  return r.data;
};

/**
 * Human decisions (PDF p.15, p.24–27). Every save is a new, immutable revision: a later scan or a
 * later review never overwrites an earlier one. The Tier 1 record the reviewer saw is copied into
 * the review, so it can be exported or printed alongside its evidence.
 */
@Injectable()
export class ReviewService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly scan: ScanService,
  ) {}

  /**
   * The Tier 1 record a venue decision is checked against: the coin's row in the given batch (or
   * the latest scanned one), stored or, outside the Review Queue, evaluated on request from that
   * batch's stored inputs (D4); without a batch id, its most recent stored row as a last resort.
   */
  private async venueRecord(providerId: string, cmcId: number, batchId?: string) {
    const target =
      batchId ??
      (
        await this.db.getRepository(ScanRun).findOne({
          where: { providerId, status: 'succeeded' },
          order: { asOf: 'DESC' },
          select: { batchId: true },
        })
      )?.batchId;
    const rows = this.db.getRepository(ScanResult);
    if (target) {
      const stored = await rows.findOneBy({ batchId: target, cmcId });
      if (stored) return stored;
      const [onRequest] = await this.scan.evaluateCoins(target, [cmcId]);
      if (onRequest) return onRequest;
    }
    return batchId
      ? null
      : rows.findOne({ where: { providerId, cmcId }, order: { crawledAt: 'DESC' } });
  }

  /** LBank pairs of the asset that are verified tradable now (feed proof in the record or a reviewer). */
  private async lbankPairsNow(providerId: string, cmcId: number, recordPairs: ResolvedPair[]) {
    const listed = recordPairs
      .filter((p) => p.mapping === 'OK' || p.mapping === 'CONFIRMED')
      .map((p) => p.marketPair);
    const decisions = await this.db
      .getRepository(VenueDecision)
      .find({ where: { providerId, cmcId, exchange: LBANK }, order: { decidedAt: 'ASC' } });
    const latest = new Map<string, string>();
    for (const d of decisions)
      if (d.marketPair && (d.decision === 'VERIFIED_TRADABLE' || d.decision === 'NOT_TRADABLE'))
        latest.set(d.marketPair, d.decision);
    const verified = listed.filter(
      (mp) =>
        latest.get(mp) !== 'NOT_TRADABLE' &&
        (latest.get(mp) === 'VERIFIED_TRADABLE' ||
          recordPairs.find((p) => p.marketPair === mp)?.trading === 'TRADING'),
    );
    return { listed, verified };
  }

  async create(
    body: unknown,
  ): Promise<{ review: Record<string, unknown>; validation: ReviewValidation }> {
    const input = parse(ReviewSchema, body);
    const record = await this.db
      .getRepository(ScanResult)
      .findOneBy({ batchId: input.batchId, cmcId: input.cmcId });
    if (!record)
      throw new ReviewInputError([
        `CMC id ${input.cmcId} has no stored Review Queue row in batch ${input.batchId}: reviews are kept for the coins the scan put in the queue`,
      ]);
    const pairs = record.lbankPairs ?? [];
    const lb = await this.lbankPairsNow(record.providerId, record.cmcId, pairs);
    const validation = validateReview(input, {
      symbol: record.symbol,
      verifiedLbankPairs: lb.verified,
      listedLbankPairs: lb.listed,
    });
    const blocking = blockingErrors(validation);
    if (blocking.length) throw new ReviewInputError(blocking);

    const asOfDate = isoDate(record.crawledAt);
    const [batch, recentDaily] = await Promise.all([
      this.db.getRepository(CrawlBatch).findOneByOrFail({ id: record.batchId }),
      this.db.getRepository(DailyMetric).find({
        where: {
          providerId: record.providerId,
          cmcId: record.cmcId,
          dateUtc: And(MoreThanOrEqual(addDays(asOfDate, -7)), LessThan(asOfDate)),
        },
        order: { dateUtc: 'DESC' },
      }),
    ]);
    const tier1Snapshot = plain<Record<string, unknown>>({
      record,
      batch: {
        id: batch.id,
        slotTime: batch.slotTime,
        crawledAt: batch.crawledAt,
        status: batch.status,
        statusReasons: batch.statusReasons,
        isLive: batch.isLive,
      },
      lastSevenDays: recentDaily.map((d) => ({
        dateUtc: d.dateUtc,
        volumeUsd: d.volumeUsd?.toString() ?? null,
        marketCapUsd: d.marketCapUsd?.toString() ?? null,
        vmc: d.vmc?.toString() ?? null,
        closeUsd: d.closeUsd?.toString() ?? null,
        valid: d.valid,
        revision: d.revision,
      })),
      lbankPairsAtReview: lb,
    });

    const reviews = this.db.getRepository(Review);
    for (let attempt = 0; attempt < 3; attempt++) {
      const prev = await reviews.findOne({
        where: { providerId: record.providerId, cmcId: record.cmcId, batchId: record.batchId },
        order: { revision: 'DESC' },
      });
      try {
        const saved = await reviews.save(
          reviews.create({
            providerId: record.providerId,
            cmcId: record.cmcId,
            batchId: record.batchId,
            revision: (prev?.revision ?? 0) + 1,
            supersedesId: prev?.id ?? null,
            reviewer: input.reviewer,
            reviewedAt: new Date(),
            venueDecision: input.venueDecision,
            venueNote: input.venueNote ?? null,
            eventDay: input.eventDay,
            lbankPair: input.lbankPair ?? null,
            chartExchange: input.chartExchange ?? null,
            chartSymbol: input.chartSymbol ?? null,
            chartQuote: input.chartQuote ?? null,
            chartUrl: input.chartUrl ?? null,
            chartTimezone: input.chartTimezone ?? null,
            chartProxyReason: input.chartProxyReason ?? null,
            chartTimestamp: input.chartTimestamp ? new Date(input.chartTimestamp) : null,
            rangeLow: input.rangeLow ?? null,
            chartHistory: input.chartHistory ?? null,
            priorPumpResponse: input.priorPumpResponse ?? null,
            candleState: input.candleState ?? null,
            marketRegime: input.marketRegime ?? null,
            finalDecision: input.finalDecision,
            rationale: input.rationale ?? null,
            plan: validation.plan ?? null,
            planStatus: validation.planStatus,
            validation: { errors: validation.errors, warnings: validation.warnings },
            tier1Snapshot,
          }),
        );
        return { review: plain(await reviews.findOneByOrFail({ id: saved.id })), validation };
      } catch (err) {
        // Two saves at once: the unique (asset, batch, revision) key rejects one; take the next number.
        if (attempt === 2 || !isUniqueViolation(err)) throw err;
      }
    }
    throw new Error('unreachable');
  }

  async list(providerId: string, cmcId: number) {
    const rows = await this.db
      .getRepository(Review)
      .find({ where: { providerId, cmcId }, order: { reviewedAt: 'DESC', revision: 'DESC' } });
    return plain<Array<Record<string, unknown>>>(rows.map(({ tier1Snapshot: _s, ...r }) => r));
  }

  /**
   * The current (highest) revision per (provider, CMC id, batch), limited to those saved at or
   * after `since`, oldest first. A later revision replaces an earlier one in this list, so a
   * withdrawn plan shows up as its new decision, never as the old PLAN_READY.
   */
  async latest(
    providerId: string,
    opts: { since?: Date; limit: number },
  ): Promise<{ rows: LatestReviewView[]; serverTime: string }> {
    const params: unknown[] = [providerId];
    let since = '';
    if (opts.since) {
      params.push(opts.since);
      since = `AND cur.reviewed_at >= $${params.length}`;
    }
    params.push(Math.min(500, Math.max(1, opts.limit)));
    const raw = (await this.db.query(
      `SELECT cur.* FROM (
         SELECT DISTINCT ON (provider_id, cmc_id, batch_id) *
           FROM review WHERE provider_id = $1
          ORDER BY provider_id, cmc_id, batch_id, revision DESC
       ) cur
       WHERE TRUE ${since}
       ORDER BY cur.reviewed_at ASC, cur.id ASC
       LIMIT $${params.length}`,
      params,
    )) as Array<Record<string, unknown>>;
    const rows = raw.map((r): LatestReviewRow => ({
      id: String(r.id),
      revision: Number(r.revision),
      supersedesId: (r.supersedes_id as string | null) ?? null,
      providerId: String(r.provider_id),
      cmcId: Number(r.cmc_id),
      batchId: String(r.batch_id),
      reviewer: String(r.reviewer),
      reviewedAt: new Date(r.reviewed_at as string | Date),
      venueDecision: String(r.venue_decision),
      venueNote: (r.venue_note as string | null) ?? null,
      eventDay: String(r.event_day),
      lbankPair: (r.lbank_pair as string | null) ?? null,
      chartExchange: (r.chart_exchange as string | null) ?? null,
      chartSymbol: (r.chart_symbol as string | null) ?? null,
      chartUrl: (r.chart_url as string | null) ?? null,
      chartTimezone: (r.chart_timezone as string | null) ?? null,
      chartProxyReason: (r.chart_proxy_reason as string | null) ?? null,
      rangeLow: (r.range_low as string | null) ?? null,
      chartHistory: (r.chart_history as string | null) ?? null,
      priorPumpResponse: (r.prior_pump_response as string | null) ?? null,
      candleState: (r.candle_state as string | null) ?? null,
      marketRegime: (r.market_regime as string | null) ?? null,
      finalDecision: String(r.final_decision),
      rationale: (r.rationale as string | null) ?? null,
      planStatus: (r.plan_status as string | null) ?? null,
      plan: (r.plan as LatestReviewRow['plan']) ?? null,
      validation: (r.validation as LatestReviewRow['validation']) ?? null,
      tier1Snapshot: (r.tier1_snapshot as Record<string, unknown> | null) ?? null,
    }));
    return { rows: rows.map(latestReviewView), serverTime: new Date().toISOString() };
  }

  /** One review with the Tier 1 record it was based on (PDF p.27: export alongside its Tier 1 snapshot). */
  async exportReview(id: string) {
    const reviews = this.db.getRepository(Review);
    const r = await reviews.findOneBy({ id });
    if (!r) return null;
    const history = await reviews.find({
      where: { providerId: r.providerId, cmcId: r.cmcId, batchId: r.batchId },
      order: { revision: 'ASC' },
      select: {
        id: true,
        revision: true,
        reviewer: true,
        reviewedAt: true,
        finalDecision: true,
        planStatus: true,
      },
    });
    return plain<Record<string, unknown>>({
      review: r,
      revisions: history,
      note: 'Human review record. Research tooling only: no order was placed and none is implied.',
    });
  }

  /** Append a venue decision (LBank tradability verification or mapping evidence). */
  async decideVenue(body: unknown, providerId: string) {
    const input = parse(VenueDecisionSchema, body);
    if (input.decision !== 'NOT_TRADABLE' && !input.marketPair)
      throw new ReviewInputError([`${input.decision} needs the LBank market pair`]);
    const record = await this.venueRecord(providerId, input.cmcId, input.batchId);
    if (!record) throw new ReviewInputError([`no Tier 1 record for CMC id ${input.cmcId}`]);
    if (input.marketPair) {
      const pairs = (record.lbankPairs ?? []).map((p) => p.marketPair);
      if (!pairs.includes(input.marketPair))
        throw new ReviewInputError([
          `${input.marketPair} is not an LBank pair of CMC id ${input.cmcId} in batch ${record.batchId}`,
        ]);
    }
    const decisions = this.db.getRepository(VenueDecision);
    const decision = await decisions.save(
      decisions.create({
        providerId,
        cmcId: input.cmcId,
        exchange: input.exchange,
        marketPair: input.marketPair ?? null,
        decision: input.decision,
        reviewer: input.reviewer,
        note: input.note ?? null,
        batchId: record.batchId,
        decidedAt: new Date(),
      }),
    );
    if (
      input.marketPair &&
      (input.decision === 'MAPPING_CONFIRMED' || input.decision === 'MAPPING_REJECTED')
    ) {
      await this.db.getRepository(VenueMappingTask).update(
        {
          providerId,
          cmcId: input.cmcId,
          exchange: input.exchange,
          marketPair: input.marketPair,
          status: 'OPEN',
        },
        { status: 'RESOLVED', resolvedAt: decision.decidedAt, resolvedByDecisionId: decision.id },
      );
    }
    return plain<Record<string, unknown>>({
      decision,
      note: 'Applies from the next scan; reprocess the latest batch to see it now.',
    });
  }
}
