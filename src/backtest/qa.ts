// P2: corpus quality report over the discovery journal and the candle cache.
// Everything is computed from injected data sources so it runs fully offline;
// live pool probing is a separate CLI concern (probePool via GeckoFetcher).
import { candidatesFromJournal } from './candles.ts';
import type { Candle } from './candles.ts';
import type { PoolHarvestMeta } from './candle-store.ts';

export type QaDeps = Readonly<{
  journalLines: readonly string[];
  nowMs: number;
  listPools: () => Promise<readonly string[]>;
  loadCandles: (pool: string) => Promise<readonly Candle[]>;
  readMeta: (pool: string) => Promise<PoolHarvestMeta | null>;
}>;

export type QaReport = Readonly<{
  generatedAt: string;
  journal: Readonly<{
    events: number;
    kinds: Readonly<Record<string, number>>;
    firstOccurredAt: string | null;
    lastOccurredAt: string | null;
    hourHistogramUtc: readonly number[];
    days: readonly Readonly<{ day: string; events: number; activeHours: number }>[];
  }>;
  candidates: Readonly<{ poolCandidates: number; distinctPools: number }>;
  continuity: Readonly<{
    cachedPools: number;
    medianCoveragePct: number | null;
    p10CoveragePct: number | null;
    poolsWithHoles: number;
    totalHoleBars: number;
  }>;
  reconciliation: Readonly<{
    fetched: number;
    exhausted: number;
    missingIndexed: number;
    youngNotYetHarvested: number;
    absentNoMeta: number;
    absentCandidatePools: readonly string[];
  }>;
}>;

export type ProbeResult = Readonly<{
  pool: string;
  httpStatus: number;
  delisted: boolean | null;
  created: string | null;
  name: string | null;
}>;

type DayBucket = { events: number; hours: Set<number> };

export async function buildQaReport(
  deps: QaDeps,
  options: Readonly<{ intervalMs: number; minPoolAgeMs: number }>
): Promise<QaReport> {
  const kinds: Record<string, number> = {};
  const hourHistogramUtc = Array<number>(24).fill(0);
  const dayBuckets = new Map<string, DayBucket>();
  let firstMs = Number.POSITIVE_INFINITY;
  let lastMs = Number.NEGATIVE_INFINITY;
  let events = 0;

  for (const line of deps.journalLines) {
    if (line.trim().length === 0) continue;
    events++;
    const parsed = JSON.parse(line) as Record<string, unknown>;
    const kind = String(parsed.kind ?? '?');
    kinds[kind] = (kinds[kind] ?? 0) + 1;
    const ms = Date.parse(String(parsed.occurredAt ?? ''));
    if (Number.isNaN(ms)) continue;
    firstMs = Math.min(firstMs, ms);
    lastMs = Math.max(lastMs, ms);
    const date = new Date(ms);
    hourHistogramUtc[date.getUTCHours()]++;
    const day = date.toISOString().slice(0, 10);
    const bucket = dayBuckets.get(day) ?? { events: 0, hours: new Set<number>() };
    bucket.events++;
    bucket.hours.add(date.getUTCHours());
    dayBuckets.set(day, bucket);
  }

  const cleanLines = deps.journalLines.filter((line) => line.trim().length > 0);
  const candidates = candidatesFromJournal(cleanLines);
  const poolFirstSeen = new Map<string, number>();
  for (const candidate of candidates) {
    const prior = poolFirstSeen.get(candidate.pool);
    if (prior === undefined || candidate.occurredAtMs < prior) poolFirstSeen.set(candidate.pool, candidate.occurredAtMs);
  }
  const cachedPools = await deps.listPools();
  const cachedSet = new Set(cachedPools);

  const coverages: number[] = [];
  let poolsWithHoles = 0;
  let totalHoleBars = 0;
  for (const pool of cachedPools) {
    const series = await deps.loadCandles(pool);
    if (series.length < 2) continue;
    const spanBars = Math.round((series[series.length - 1].t - series[0].t) / options.intervalMs) + 1;
    if (spanBars < series.length) continue;
    coverages.push(series.length / spanBars * 100);
    const holes = spanBars - series.length;
    if (holes > 0) {
      poolsWithHoles++;
      totalHoleBars += holes;
    }
  }
  coverages.sort((a, b) => a - b);

  let fetched = 0;
  let exhausted = 0;
  let missingIndexed = 0;
  let youngNotYetHarvested = 0;
  let absentNoMeta = 0;
  const absentCandidatePools: string[] = [];
  for (const [pool, firstSeenMs] of poolFirstSeen) {
    const meta = await deps.readMeta(pool);
    if (meta !== null && meta.missing) {
      missingIndexed++;
      continue;
    }
    if (meta !== null && meta.exhausted) {
      exhausted++;
      continue;
    }
    if (cachedSet.has(pool) && (await deps.loadCandles(pool)).length > 0) {
      fetched++;
      continue;
    }
    if (meta === null && deps.nowMs - firstSeenMs < options.minPoolAgeMs) {
      youngNotYetHarvested++;
      continue;
    }
    absentNoMeta++;
    if (absentCandidatePools.length < 20) absentCandidatePools.push(pool);
  }

  return {
    generatedAt: new Date(deps.nowMs).toISOString(),
    journal: {
      events,
      kinds,
      firstOccurredAt: Number.isFinite(firstMs) ? new Date(firstMs).toISOString() : null,
      lastOccurredAt: Number.isFinite(lastMs) ? new Date(lastMs).toISOString() : null,
      hourHistogramUtc,
      days: [...dayBuckets.entries()].sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([day, bucket]) => ({ day, events: bucket.events, activeHours: bucket.hours.size }))
    },
    candidates: { poolCandidates: candidates.length, distinctPools: poolFirstSeen.size },
    continuity: {
      cachedPools: cachedPools.length,
      medianCoveragePct: quantile(coverages, 0.5),
      p10CoveragePct: quantile(coverages, 0.1),
      poolsWithHoles,
      totalHoleBars
    },
    reconciliation: {
      fetched,
      exhausted,
      missingIndexed,
      youngNotYetHarvested,
      absentNoMeta,
      absentCandidatePools
    }
  };
}

function quantile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * q)));
  return Math.round(sorted[index] * 100) / 100;
}
