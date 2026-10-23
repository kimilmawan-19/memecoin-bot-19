// P1: cohort labels and features derived from cached candles. Pure and
// offline — every function takes plain data, no network, no clock.
import type { BacktestCandidate, Candle } from './candles.ts';

export type HorizonKey = 'h24' | 'h48' | 'd7';

export const HORIZON_MS: Readonly<Record<HorizonKey, number>> = {
  h24: 24 * 3_600_000,
  h48: 48 * 3_600_000,
  d7: 7 * 86_400_000
};

export type CohortLabel = Readonly<{
  entryTimeMs: number | null;
  entryPrice: number | null;
  observedUntilMs: number | null;
  bars: number;
  // Percent return measured at each horizon; resolved only when candles
  // cover the full horizon, never interpolated from a shorter tail.
  returns: Readonly<{ h24: number | null; h48: number | null; d7: number | null }>;
  resolved: Readonly<{ h24: boolean; h48: boolean; d7: boolean }>;
  maxDrawdownPct: number | null;
  mfePct: number | null;
  maePct: number | null;
  deathTimeMs: number | null;
  diedBefore48h: boolean | null;
}>;

export type CohortFeatures = Readonly<{
  sourceId: string;
  kind: string;
  occurredHourUtc: number;
  firstHourVolume: number | null;
  nextSixHourVolume: number | null;
  volumeDecayRatio: number | null;
  first6hReturnPct: number | null;
  mintAuthorityRevoked: boolean | null;
  freezeAuthorityRevoked: boolean | null;
}>;

export type CohortRow = Readonly<{
  mint: string;
  pool: string;
  sourceId: string;
  occurredAtMs: number;
  label: CohortLabel;
  features: CohortFeatures;
}>;

export type CohortOptions = Readonly<{
  entryDelayMs: number;
  intervalMs: number;
  deathGraceMs: number;
  deathZeroBars: number;
}>;

export const DEFAULT_COHORT_OPTIONS: CohortOptions = {
  entryDelayMs: 60_000,
  intervalMs: 300_000,
  deathGraceMs: 2 * 3_600_000,
  deathZeroBars: 72
};

function sumVolume(series: readonly Candle[], fromMs: number, toMs: number): number {
  let total = 0;
  for (const candle of series) {
    if (candle.t >= fromMs && candle.t < toMs) total += candle.v;
  }
  return total;
}

// Last close at or before targetMs; null when the series does not reach it.
function closeAtOrBefore(series: readonly Candle[], targetMs: number): number | null {
  let value: number | null = null;
  for (const candle of series) {
    if (candle.t > targetMs) break;
    value = candle.c;
  }
  return value;
}

function findDeathTime(series: readonly Candle[], fromMs: number, graceMs: number, zeroBars: number,
  intervalMs: number): number | null {
  let run = 0;
  for (const candle of series) {
    if (candle.t < fromMs + graceMs) continue;
    run = candle.v === 0 ? run + 1 : 0;
    if (run === zeroBars) return candle.t - (zeroBars - 1) * intervalMs;
  }
  return null;
}

export function labelCohort(candidate: BacktestCandidate, candles: readonly Candle[],
  options: CohortOptions = DEFAULT_COHORT_OPTIONS): CohortLabel {
  const { entryDelayMs } = options;
  const entry = candles.find((candle) => candle.t >= candidate.occurredAtMs + entryDelayMs) ?? null;
  const observedUntilMs = candles.length > 0 ? candles[candles.length - 1].t : null;
  const entryPrice = entry ? entry.c : null;
  const horizonResolved = (key: HorizonKey): boolean =>
    observedUntilMs !== null && observedUntilMs >= candidate.occurredAtMs + HORIZON_MS[key];
  const horizonValue = (key: HorizonKey): number | null => {
    if (entry === null || entryPrice === null || entryPrice <= 0) return null;
    // A horizon without full observation is unresolved — never a tail value.
    if (!horizonResolved(key)) return null;
    const close = closeAtOrBefore(candles, candidate.occurredAtMs + HORIZON_MS[key]);
    return close === null ? null : (close / entryPrice - 1) * 100;
  };

  let maxDrawdownPct: number | null = null;
  let mfePct: number | null = null;
  let maePct: number | null = null;
  if (entry !== null && entryPrice !== null && entryPrice > 0) {
    let peak = entry.c;
    for (const candle of candles) {
      if (candle.t < entry.t) continue;
      if (candle.t > candidate.occurredAtMs + HORIZON_MS.d7) break;
      peak = Math.max(peak, candle.c);
      const dd = (candle.c / peak - 1) * 100;
      maxDrawdownPct = maxDrawdownPct === null ? dd : Math.min(maxDrawdownPct, dd);
      mfePct = mfePct === null ? (candle.h / entryPrice - 1) * 100 : Math.max(mfePct, (candle.h / entryPrice - 1) * 100);
      maePct = maePct === null ? (candle.l / entryPrice - 1) * 100 : Math.min(maePct, (candle.l / entryPrice - 1) * 100);
    }
  }

  const deathTimeMs = entry === null
    ? null
    : findDeathTime(candles, entry.t, options.deathGraceMs, options.deathZeroBars, options.intervalMs);
  let diedBefore48h: boolean | null = null;
  if (deathTimeMs !== null) {
    diedBefore48h = deathTimeMs <= candidate.occurredAtMs + HORIZON_MS.h48;
  } else if (observedUntilMs !== null && observedUntilMs >= candidate.occurredAtMs + HORIZON_MS.h48) {
    diedBefore48h = false;
  }

  return {
    entryTimeMs: entry ? entry.t : null,
    entryPrice,
    observedUntilMs,
    bars: candles.length,
    returns: { h24: horizonValue('h24'), h48: horizonValue('h48'), d7: horizonValue('d7') },
    resolved: { h24: horizonResolved('h24'), h48: horizonResolved('h48'), d7: horizonResolved('d7') },
    maxDrawdownPct,
    mfePct,
    maePct,
    deathTimeMs,
    diedBefore48h
  };
}

export function featureCohort(candidate: BacktestCandidate, candles: readonly Candle[],
  label: CohortLabel, options: CohortOptions = DEFAULT_COHORT_OPTIONS): CohortFeatures {
  const hourVolume = label.entryTimeMs === null ? null : sumVolume(candles, label.entryTimeMs, label.entryTimeMs + 3_600_000);
  const nextSix = label.entryTimeMs === null ? null
    : sumVolume(candles, label.entryTimeMs + 3_600_000, label.entryTimeMs + 7 * 3_600_000);
  const observedEnough1h = label.observedUntilMs !== null && label.entryTimeMs !== null &&
    label.observedUntilMs >= label.entryTimeMs + 3_600_000;
  const observedEnough7h = label.observedUntilMs !== null && label.entryTimeMs !== null &&
    label.observedUntilMs >= label.entryTimeMs + 7 * 3_600_000;
  const entryPrice = label.entryPrice;
  const first6hClose = label.entryTimeMs === null || entryPrice === null || entryPrice <= 0
    ? null
    : closeAtOrBefore(candles, candidate.occurredAtMs + 6 * 3_600_000);
  const enough6h = label.observedUntilMs !== null && candidate.occurredAtMs + 6 * 3_600_000 <= label.observedUntilMs;
  return {
    sourceId: candidate.sourceId,
    kind: candidate.kind,
    occurredHourUtc: new Date(candidate.occurredAtMs).getUTCHours(),
    firstHourVolume: observedEnough1h ? hourVolume : null,
    nextSixHourVolume: observedEnough7h ? nextSix : null,
    volumeDecayRatio: observedEnough1h && observedEnough7h && hourVolume !== null && hourVolume > 0 && nextSix !== null
      ? nextSix / (hourVolume * 6)
      : null,
    first6hReturnPct: enough6h && first6hClose !== null && entryPrice !== null && entryPrice > 0
      ? (first6hClose / entryPrice - 1) * 100
      : null,
    mintAuthorityRevoked: candidate.mintAuthorityRevoked ?? null,
    freezeAuthorityRevoked: candidate.freezeAuthorityRevoked ?? null
  };
}

export interface CandleSource {
  candles(pool: string): Promise<readonly Candle[]>;
}

export async function buildCohortRows(
  candidates: readonly BacktestCandidate[],
  source: CandleSource,
  options: CohortOptions = DEFAULT_COHORT_OPTIONS
): Promise<CohortRow[]> {
  const rows: CohortRow[] = [];
  for (const candidate of candidates) {
    let series: readonly Candle[];
    try {
      series = await source.candles(candidate.pool);
    } catch {
      series = [];
    }
    const label = labelCohort(candidate, series, options);
    rows.push({
      mint: candidate.mint,
      pool: candidate.pool,
      sourceId: candidate.sourceId,
      occurredAtMs: candidate.occurredAtMs,
      label,
      features: featureCohort(candidate, series, label, options)
    });
  }
  return rows;
}
