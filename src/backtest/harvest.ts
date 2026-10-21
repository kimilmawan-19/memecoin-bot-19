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
export function windowsFromCandidates(
  candidates: readonly BacktestCandidate[],
  horizonMs: number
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
    .sort((a, b) => a.sinceMs - b.sinceMs || (a.pool < b.pool ? -1 : a.pool > b.pool ? 1 : 0));
}

export type HarvestOptions = Readonly<{
  pageLimit: number;
  maxPagesPerPool: number;
  refreshIntervalMs: number;
  missingRecheckMs: number;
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

    if (windowClosed && oldestT !== null && oldestT <= window.sinceMs &&
        newestT !== null && newestT >= window.untilMs - interval) {
      counts.skipped++;
      continue;
    }
    if (meta !== null && meta.missing &&
        nowMs - Date.parse(meta.lastHarvestAt) < options.missingRecheckMs) {
      counts.skipped++;
      continue;
    }
    if (!windowClosed && meta !== null && !meta.missing &&
        nowMs - Date.parse(meta.lastHarvestAt) < options.refreshIntervalMs) {
      counts.skipped++;
      continue;
    }

    const collected: Candle[] = [];
    let missing = false;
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
        if (page.length === 0) break;
        collected.push(...page);
        const pageOldest = page[0].t;
        oldest = oldest === null ? pageOldest : Math.min(oldest, pageOldest);
        if (oldest <= window.sinceMs) break;
        if (page.length < options.pageLimit) break;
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
        lastHarvestAt: new Date(nowMs).toISOString()
      });
      if (missing) {
        counts.missing++;
        await log({ mode: 'harvest-missing', pool: window.pool, pages });
      } else {
        counts.fetched++;
        await log({
          mode: 'harvest-pool', pool: window.pool, pages,
          candles: merged.length, oldestT: mergedOldest, newestT: mergedNewest
        });
      }
    } catch {
      // Existing cache and meta stay untouched so the next run retries; the
      // failure itself is always logged, never silent.
      counts.failed++;
      await log({ mode: 'harvest-failed', pool: window.pool, pages });
    }
  }
  return counts;
}
