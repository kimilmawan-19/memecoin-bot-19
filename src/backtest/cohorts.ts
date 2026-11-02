// P1: cohort labels and features derived from cached candles. Pure and
// offline — every function takes plain data, no network, no clock.
import type { BacktestCandidate, Candle } from './candles.ts';
import { nearestFact, riskFromFacts, type MintFact } from '../enrichment/mint-facts.ts';

export type HorizonKey = 'h24' | 'h48' | 'd7';
export type LaggedHorizonKey = 'h24' | 'h48';

export const HORIZON_MS: Readonly<Record<HorizonKey, number>> = {
  h24: 24 * 3_600_000,
  h48: 48 * 3_600_000,
  d7: 7 * 86_400_000
};

// Q1: momentum rules are only honest when the return is measured AFTER the
// filter's own information window — entry2 is the first bar after
// occurred+6h, the earliest moment the 6h feature could be known live.
export const MOMENTUM_DELAY_MS = 6 * 3_600_000;

export type CohortLabel = Readonly<{
  entryTimeMs: number | null;
  entryPrice: number | null;
  observedUntilMs: number | null;
  bars: number;
  // Percent return measured at each horizon; resolved only when candles
  // cover the full horizon, never interpolated from a shorter tail.
  returns: Readonly<{ h24: number | null; h48: number | null; d7: number | null }>;
  resolved: Readonly<{ h24: boolean; h48: boolean; d7: boolean }>;
  entry2: Readonly<{
    timeMs: number | null;
    price: number | null;
    returns: Readonly<{ h24: number | null; h48: number | null }>;
    resolved: Readonly<{ h24: boolean; h48: boolean }>;
  }>;
  maxDrawdownPct: number | null;
  mfePct: number | null;
  maePct: number | null;
  // Q2: death = a run of `deathZeroBars` consecutive grid slots that are
  // missing from the series (GeckoTerminal does not emit volume-zero bars)
  // or present with zero volume, starting after the grace period. Runs only
  // inside the observed span count — a series ending is a data tail, not a
  // death.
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
  // Q2 feature: share of live (present, v>0) grid slots in hours 2..6 after
  // graduation — known by the 6h entry2 moment, so safe for momentum rules.
  coverage2to6h: number | null;
  mintAuthorityRevoked: boolean | null;
  freezeAuthorityRevoked: boolean | null;
  // P4′: liquidity from the public mint-facts sidecar (point-in-time at
  // fetchedAt; see backtest-data-sources caveats). Null = unknown.
  liquidityUsd: number | null;
  factSource: string | null;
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

function countLive(series: readonly Candle[], fromMs: number, toMs: number): number {
  let total = 0;
  for (const candle of series) {
    if (candle.t >= fromMs && candle.t < toMs && candle.v > 0) total++;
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

function findDeathTime(series: readonly Candle[], fromMs: number, graceMs: number,
  deadRunBars: number, intervalMs: number): number | null {
  if (series.length === 0) return null;
  const volume = new Map<number, number>();
  for (const candle of series) volume.set(candle.t, candle.v);
  const startT = series[0].t;
  const endT = series[series.length - 1].t;
  const graceUntil = fromMs + graceMs;
  let run = 0;
  let runStart = 0;
  for (let t = startT; t <= endT; t += intervalMs) {
    const v = volume.get(t);
    const dead = v === undefined || v === 0;
    if (!dead) {
      run = 0;
      continue;
    }
    if (run === 0) runStart = t;
    run++;
    if (run >= deadRunBars && runStart >= graceUntil) return runStart;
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

  const momentumAtMs = candidate.occurredAtMs + MOMENTUM_DELAY_MS;
  const entry2 = candles.find((candle) => candle.t >= momentumAtMs + entryDelayMs) ?? null;
  const entry2Price = entry2 ? entry2.c : null;
  const laggedReturns: Readonly<{ h24: number | null; h48: number | null }> = {
    h24: laggedValue('h24'),
    h48: laggedValue('h48')
  };
  const laggedResolved: Readonly<{ h24: boolean; h48: boolean }> = {
    h24: laggedDone('h24'),
    h48: laggedDone('h48')
  };
  function laggedDone(key: LaggedHorizonKey): boolean {
    return observedUntilMs !== null && observedUntilMs >= momentumAtMs + HORIZON_MS[key];
  }
  function laggedValue(key: LaggedHorizonKey): number | null {
    if (entry2 === null || entry2Price === null || entry2Price <= 0) return null;
    if (!laggedDone(key)) return null;
    const close = closeAtOrBefore(candles, momentumAtMs + HORIZON_MS[key]);
    return close === null ? null : (close / entry2Price - 1) * 100;
  }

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
    entry2: {
      timeMs: entry2 ? entry2.t : null,
      price: entry2Price,
      returns: laggedReturns,
      resolved: laggedResolved
    },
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
    : closeAtOrBefore(candles, candidate.occurredAtMs + MOMENTUM_DELAY_MS);
  const enough6h = label.observedUntilMs !== null && candidate.occurredAtMs + MOMENTUM_DELAY_MS <= label.observedUntilMs;
  const windowLive = countLive(candles, candidate.occurredAtMs + 2 * 3_600_000, candidate.occurredAtMs + MOMENTUM_DELAY_MS);
  const windowSlots = Math.floor((MOMENTUM_DELAY_MS - 2 * 3_600_000) / options.intervalMs);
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
    coverage2to6h: enough6h && windowSlots > 0 ? windowLive / windowSlots : null,
    mintAuthorityRevoked: candidate.mintAuthorityRevoked ?? null,
    freezeAuthorityRevoked: candidate.freezeAuthorityRevoked ?? null,
    liquidityUsd: null,
    factSource: null
  };
}

// Sidecar join (P4′ -> backtest): fresh public facts override/complete the
// authority features and supply the only liquidity number the cohort has.
// Semantics are shared with the live stream gate via riskFromFacts — stale or
// missing facts keep UNKNOWN, never a guess. Liquidity is POINT-IN-TIME at
// fetchedAt (see docs/backtest-data-sources.md caveats).
export type SidecarFacts = Readonly<{
  map: ReadonlyMap<string, MintFact>;
  nowMs: number;
  maxAgeMs: number;
  // 'nearest' mirrors paper-replay's entry-time semantics: use only the
  // snapshot closest to the candidate OCCURRENCE, and only if |skew| fits
  // maxAgeMs — cohorts whose nearest fetch is far read UNKNOWN instead of
  // borrowing a later survivorship-biased number. 'latest' (default) measures
  // freshness against nowMs: a descriptive join performed at evaluation time.
  selection?: 'latest' | 'nearest';
  history?: ReadonlyMap<string, readonly MintFact[]>;
}>;

export interface CandleSource {
  candles(pool: string): Promise<readonly Candle[]>;
}

export async function buildCohortRows(
  candidates: readonly BacktestCandidate[],
  source: CandleSource,
  options: CohortOptions = DEFAULT_COHORT_OPTIONS,
  facts?: SidecarFacts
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
    let features = featureCohort(candidate, series, label, options);
    if (facts) {
      const nearestMode = facts.selection === 'nearest' && facts.history !== undefined;
      const chosen = nearestMode
        ? nearestFact(facts.history.get(candidate.mint), candidate.occurredAtMs, facts.maxAgeMs)?.fact
        : facts.map.get(candidate.mint);
      const enriched = riskFromFacts(
        chosen,
        {
          mintAuthorityRevoked: candidate.mintAuthorityRevoked,
          freezeAuthorityRevoked: candidate.freezeAuthorityRevoked
        },
        // nearestMode: occurrence-anchored freshness is already enforced by
        // nearestFact's |skew| bound; latest: evaluation-now freshness as before.
        nearestMode ? candidate.occurredAtMs : facts.nowMs,
        facts.maxAgeMs
      );
      features = {
        ...features,
        mintAuthorityRevoked: enriched.mintAuthorityRevoked,
        freezeAuthorityRevoked: enriched.freezeAuthorityRevoked,
        liquidityUsd: enriched.liquidityUsd,
        factSource: enriched.factSource
      };
    }
    rows.push({
      mint: candidate.mint,
      pool: candidate.pool,
      sourceId: candidate.sourceId,
      occurredAtMs: candidate.occurredAtMs,
      label,
      features
    });
  }
  return rows;
}
