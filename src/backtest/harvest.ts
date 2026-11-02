import type { BacktestCandidate, Candle } from './candles.ts';
import type { FileCandleStore, PoolHarvestMeta } from './candle-store.ts';
import type { OhlcvResult } from './gecko.ts';

export type PoolWindow = Readonly<{
  pool: string;
  sinceMs: number;
  untilMs: number;
}>;

// One harvest window per pool, anchored at the earliest in-scope event and
// extended by the backtest horizon. Pre-graduation windows are not requested:
// there is no pool before graduation (see docs/backtest-data-sources.md).
// order: 'oldest' (default, two-pass backfill) or 'recent' — newest cohorts
// first. Without 'recent', the open-tail cohorts behind ~1,900 covered old
// pools starve every deadline-bounded run (Nov 2: zero candles for the
// nearest-facts cohorts, grid sim=0).
export function windowsFromCandidates(
  candidates: readonly BacktestCandidate[],
  horizonMs: number,
  order: 'oldest' | 'recent' = 'oldest'
): PoolWindow[] {
  if (!Number.isSafeInteger(horizonMs) || horizonMs < 1) throw new Error('Invalid harvest horizon');
  const earliestByPool = new Map<string, number>();
  for (const candidate of candidates) {
    const previous = earliestByPool.get(candidate.pool);
    if (previous === undefined || candidate.occurredAtMs < previous) {
      earliestByPool.set(candidate.pool, candidate.occurredAtMs);
    }
  }
  return [...earliestByPool.entries()]
    .map(([pool, sinceMs]) => ({ pool, sinceMs, untilMs: sinceMs + horizonMs }))
    .sort((a, b) => (order === 'recent' ? b.sinceMs - a.sinceMs : a.sinceMs - b.sinceMs)
      || (a.pool < b.pool ? -1 : a.pool > b.pool ? 1 : 0));
}

export type HarvestOptions = Readonly<{
  pageLimit: number;
  maxPagesPerPool: number;
  refreshIntervalMs: number;
  missingRecheckMs: number;
  minPoolAgeMs: number;
  // Wall-clock stop boundary (epoch ms); 0/undefined = unlimited. The Task
  // Scheduler's ExecutionTimeLimit failed to kill a slept-over run on Oct 30
  // (5.9h zombie holding the GT budget), so the deadline lives in-process —
  // harvest is idempotent, an early exit simply resumes on the next run.
  deadlineMs?: number;
}>;

export type HarvestCounts = Readonly<{
  fetched: number;
  skipped: number;
  missing: number;
  failed: number;
  pages: number;
}>;

export interface HarvestGecko {
  fetchOhlcv(
    pool: string,
    timeframe: 'minute' | 'hour' | 'day',
    aggregate: number,
    query?: { beforeTimestampSec?: number; limit?: number }
  ): Promise<OhlcvResult>;
}

export type HarvestDeps = Readonly<{
  store: FileCandleStore;
  gecko: HarvestGecko;
  now?: () => number;
  log?: (entry: Record<string, unknown>) => void | Promise<void>;
}>;

export async function harvestWindows(
  deps: HarvestDeps,
  windows: readonly PoolWindow[],
  options: HarvestOptions
): Promise<HarvestCounts> {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? (() => undefined);
  const interval = deps.store.intervalMs;
  const counts = { fetched: 0, skipped: 0, missing: 0, failed: 0, pages: 0 };

  for (const window of windows) {
    if (options.deadlineMs !== undefined && options.deadlineMs > 0 &&
        now() >= options.deadlineMs) {
      await log({
        mode: 'harvest-deadline', deadlineMs: options.deadlineMs,
        stoppedBeforePool: window.pool
      });
      break;
    }
    let existing: Candle[];
    let meta: PoolHarvestMeta | null;
    try {
      existing = await deps.store.load(window.pool);
      meta = await deps.store.readMeta(window.pool);
    } catch {
      counts.failed++;
      await log({ mode: 'harvest-failed', pool: window.pool, reason: 'cache unreadable' });
      continue;
    }
    const nowMs = now();
    const oldestT = existing.length > 0 ? existing[0].t : null;
    const newestT = existing.length > 0 ? existing[existing.length - 1].t : null;
    const windowClosed = nowMs >= window.untilMs;
    const lastHarvestMs = meta === null ? Number.NaN : Date.parse(meta.lastHarvestAt);

    // Two-pass policy keeps public-API volume sane at thousands of pools/day:
    // a pool is only first fetched once it is at least minPoolAgeMs old (its
    // history is indexed by then), refreshed at most every refreshIntervalMs
    // while the window is open, and fetched a final time after the window
    // closes. Fully covered closed windows and exhausted/missing pools are
    // never requested again (within recheck windows).
    if (windowClosed && oldestT !== null && oldestT <= window.sinceMs &&
        newestT !== null && newestT >= window.untilMs - interval) {
      counts.skipped++;
      continue;
    }
    if (meta !== null && meta.exhausted) {
      counts.skipped++;
      continue;
    }
    if (meta !== null && meta.missing && nowMs - lastHarvestMs < options.missingRecheckMs) {
      counts.skipped++;
      continue;
    }
    if (!windowClosed) {
      if (meta === null && nowMs - window.sinceMs < options.minPoolAgeMs) {
        counts.skipped++;
        continue;
      }
      if (meta !== null && nowMs - lastHarvestMs < options.refreshIntervalMs) {
        counts.skipped++;
        continue;
      }
    }

    const collected: Candle[] = [];
    let missing = false;
    let exhausted = false;
    let pages = 0;
    try {
      let cursor: number | undefined;
      let oldest = oldestT;
      while (pages < options.maxPagesPerPool) {
        const result = await deps.gecko.fetchOhlcv(
          window.pool, deps.store.resolution.timeframe, deps.store.resolution.aggregate,
          { beforeTimestampSec: cursor, limit: options.pageLimit }
        );
        pages++;
        counts.pages++;
        if (result.status === 'missing') {
          missing = true;
          break;
        }
        const page = result.candles;
        const shortPage = page.length < options.pageLimit;
        if (page.length === 0) {
          exhausted = oldest === null || oldest > window.sinceMs;
          break;
        }
        collected.push(...page);
        const pageOldest = page[0].t;
        oldest = oldest === null ? pageOldest : Math.min(oldest, pageOldest);
        if (oldest <= window.sinceMs) break;
        if (shortPage) {
          // Provider history starts later than the event (e.g. first indexed
          // candle is after pool creation): the window can never be covered.
          exhausted = true;
          break;
        }
        cursor = Math.floor(pageOldest / 1000);
      }
      const merged = collected.length > 0 ? await deps.store.merge(window.pool, collected) : existing;
      const mergedOldest = merged.length > 0 ? merged[0].t : null;
      const mergedNewest = merged.length > 0 ? merged[merged.length - 1].t : null;
      await deps.store.writeMeta({
        pool: window.pool,
        timeframe: deps.store.resolution.timeframe,
        aggregate: deps.store.resolution.aggregate,
        oldestT: mergedOldest,
        newestT: mergedNewest,
        missing,
        exhausted,
        lastHarvestAt: new Date(nowMs).toISOString()
      });
      if (missing) {
        counts.missing++;
        await log({ mode: 'harvest-missing', pool: window.pool, pages });
      } else {
        counts.fetched++;
        await log({
          mode: 'harvest-pool', pool: window.pool, pages, exhausted,
          candles: merged.length, oldestT: mergedOldest, newestT: mergedNewest
        });
      }
    } catch (error) {
      // Existing cache and meta stay untouched so the next run retries; the
      // failure itself is always logged, never silent — with a bounded error
      // reason so transient-transport diagnosis is possible from the log alone.
      counts.failed++;
      const reason = error instanceof Error ? error.message : 'Unknown error';
      await log({ mode: 'harvest-failed', pool: window.pool, pages,
        reason: reason.length > 160 ? `${reason.slice(0, 157)}...` : reason });
    }
  }
  return counts;
}
