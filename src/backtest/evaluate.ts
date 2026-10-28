// P1: baseline model evaluation over cohort rows. Rule predicates are pure
// functions of a row; metrics are computed only over rows whose horizon is
// resolved. Rules that consume features only knowable at time X must enter
// from X (entryMode 'sixHours' → label.entry2), otherwise they are
// descriptive statistics with look-ahead, not tradeable expectancy.
// Means and profit factors are additionally reported winsorized per trade
// (clamp to [-100%, +winCapPct]) because a single sub-sen entry print can
// otherwise move a mean into the millions of percent.
import type { CohortRow, HorizonKey, LaggedHorizonKey } from './cohorts.ts';

export type EntryMode = 'occurrence' | 'sixHours';

export type EvalRule = Readonly<{
  name: string;
  predicate: (row: CohortRow) => boolean;
  entryMode?: EntryMode;
}>;

export type RuleMetrics = Readonly<{
  rule: string;
  entryMode: EntryMode;
  entered: number;
  resolved: number;
  unresolved: number;
  winRate: number | null;
  grossExpectancyPct: number | null;
  netExpectancyPct: number | null;
  winsorizedExpectancyPct: number | null;
  netWinsorizedExpectancyPct: number | null;
  medianPct: number | null;
  profitFactor: number | null;
  profitFactorWinsorized: number | null;
  deathRate48h: number | null;
  medianMaePct: number | null;
  medianMfePct: number | null;
}>;

export type DayMetrics = Readonly<{
  day: string;
  horizon: HorizonKey;
  rows: number;
  resolved: number;
  grossExpectancyPct: number | null;
  winRate: number | null;
}>;

export type EvalReport = Readonly<{
  horizon: HorizonKey;
  netCostPct: number;
  winCapPct: number;
  rows: number;
  resolved: number;
  rules: readonly RuleMetrics[];
  byDay: readonly DayMetrics[];
}>;

const LAGGED_HORIZONS: ReadonlySet<string> = new Set(['h24', 'h48']);

export function evaluateCohorts(
  rows: readonly CohortRow[],
  rules: readonly EvalRule[],
  horizon: HorizonKey,
  netCostPct = 2.5,
  winCapPct = 1000
): EvalReport {
  const resolvedAll = rows.filter((row) => resolvedValue(row, horizon, 'occurrence') !== null);
  return {
    horizon,
    netCostPct,
    winCapPct,
    rows: rows.length,
    resolved: resolvedAll.length,
    rules: rules.map((rule) => computeMetrics(rule, rows, horizon, netCostPct, winCapPct)),
    byDay: dayBreakdown(resolvedAll, horizon)
  };
}

function resolvedValue(row: CohortRow, horizon: HorizonKey, mode: EntryMode): number | null {
  if (mode === 'sixHours') {
    if (!LAGGED_HORIZONS.has(horizon)) return null;
    const key = horizon as LaggedHorizonKey;
    if (!row.label.entry2.resolved[key]) return null;
    return row.label.entry2.returns[key];
  }
  if (row.label.entryPrice === null || !row.label.resolved[horizon]) return null;
  return row.label.returns[horizon];
}

function clamp(value: number, cap: number): number {
  return Math.min(Math.max(value, -100), cap);
}

function computeMetrics(rule: EvalRule, rows: readonly CohortRow[], horizon: HorizonKey,
  netCostPct: number, winCapPct: number): RuleMetrics {
  const mode: EntryMode = rule.entryMode ?? 'occurrence';
  const entered = rows.filter(rule.predicate);
  const values: number[] = [];
  for (const row of entered) {
    const value = resolvedValue(row, horizon, mode);
    if (value !== null) values.push(value);
  }
  const wins = values.filter((value) => value > 0);
  const losses = values.filter((value) => value <= 0);
  const winsorized = values.map((value) => clamp(value, winCapPct));
  const wWins = winsorized.filter((value) => value > 0);
  const wLosses = winsorized.filter((value) => value <= 0);
  const grossSum = sum(values);
  const lossAbs = Math.abs(sum(losses));
  const wLossAbs = Math.abs(sum(wLosses));
  const judged = entered.filter((row) => row.label.diedBefore48h !== null);
  const died = judged.filter((row) => row.label.diedBefore48h === true);
  const maes = entered.map((row) => row.label.maePct).filter((value): value is number => value !== null);
  const mfe = entered.map((row) => row.label.mfePct).filter((value): value is number => value !== null);
  return {
    rule: rule.name,
    entryMode: mode,
    entered: entered.length,
    resolved: values.length,
    unresolved: entered.length - values.length,
    winRate: values.length === 0 ? null : round(wins.length / values.length * 100),
    grossExpectancyPct: values.length === 0 ? null : round(grossSum / values.length),
    netExpectancyPct: values.length === 0 ? null : round(grossSum / values.length - netCostPct),
    winsorizedExpectancyPct: winsorized.length === 0 ? null : round(sum(winsorized) / winsorized.length),
    netWinsorizedExpectancyPct: winsorized.length === 0 ? null : round(sum(winsorized) / winsorized.length - netCostPct),
    medianPct: values.length === 0 ? null : round(median(values)),
    profitFactor: lossAbs === 0 ? null : round(sum(wins) / lossAbs),
    profitFactorWinsorized: wLossAbs === 0 ? null : round(sum(wWins) / wLossAbs),
    deathRate48h: judged.length === 0 ? null : round(died.length / judged.length * 100),
    medianMaePct: maes.length === 0 ? null : round(median(maes)),
    medianMfePct: mfe.length === 0 ? null : round(median(mfe))
  };
}

function dayBreakdown(resolved: readonly CohortRow[], horizon: HorizonKey): readonly DayMetrics[] {
  const days = new Map<string, CohortRow[]>();
  for (const row of resolved) {
    const day = new Date(row.occurredAtMs).toISOString().slice(0, 10);
    const bucket = days.get(day) ?? [];
    bucket.push(row);
    days.set(day, bucket);
  }
  return [...days.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, bucket]) => {
    const values = bucket.map((row) => row.label.returns[horizon] as number);
    const wins = values.filter((value) => value > 0);
    return {
      day,
      horizon,
      rows: bucket.length,
      resolved: bucket.length,
      grossExpectancyPct: round(sum(values) / values.length),
      winRate: round(wins.length / values.length * 100)
    };
  });
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function round(value: number): number {
  return Math.round(value * 10000) / 10000;
}

// Rules consuming 0..6h information enter from 6h (entryMode sixHours) so
// their expectancy stays tradeable; 'enter-all'/'pumpfun-source'/'quiet-hour'
// only use information available at the occurrence-minute entry.
export const BASELINE_RULES: readonly EvalRule[] = [
  { name: 'enter-all', predicate: () => true },
  { name: 'pumpfun-source', predicate: (row) => row.sourceId === 'pumpfun' },
  { name: 'quiet-hour-entry', predicate: (row) => row.features.occurredHourUtc >= 22 || row.features.occurredHourUtc < 8 },
  { name: 'mint-authority-revoked', predicate: (row) => row.features.mintAuthorityRevoked === true },
  {
    name: 'first6h-green',
    predicate: (row) => row.features.first6hReturnPct !== null && row.features.first6hReturnPct > 0,
    entryMode: 'sixHours'
  },
  {
    name: 'decay-not-collapsed',
    predicate: (row) => row.features.volumeDecayRatio === null || row.features.volumeDecayRatio >= 0.05,
    entryMode: 'sixHours'
  },
  {
    name: 'alive-at-6h',
    predicate: (row) => row.label.deathTimeMs === null || row.label.deathTimeMs > row.occurredAtMs + 6 * 3_600_000,
    entryMode: 'sixHours'
  },
  {
    name: 'trade-density-ok',
    predicate: (row) => row.features.coverage2to6h !== null && row.features.coverage2to6h >= 0.25,
    entryMode: 'sixHours'
  },
  {
    // P4′ sidecar join. Liquidity is a POINT-IN-TIME snapshot at fetchedAt,
    // not the value at graduation — 'occurrence' here is honest only because
    // a revoked authority is permanent; treat liquidity filters as a
    // structural pool-quality proxy, not an entry-moment fact.
    name: 'liquidity-ge-1k',
    predicate: (row) => row.features.liquidityUsd !== null && row.features.liquidityUsd >= 1_000
  },
  {
    name: 'revoked-and-liquid',
    predicate: (row) => row.features.mintAuthorityRevoked === true &&
      row.features.freezeAuthorityRevoked === true &&
      row.features.liquidityUsd !== null && row.features.liquidityUsd >= 1_000
  },
  {
    name: 'green-and-dense',
    predicate: (row) =>
      row.features.first6hReturnPct !== null && row.features.first6hReturnPct > 0 &&
      row.features.coverage2to6h !== null && row.features.coverage2to6h >= 0.25,
    entryMode: 'sixHours'
  },
  {
    name: 'green-and-revoked',
    predicate: (row) =>
      row.features.first6hReturnPct !== null && row.features.first6hReturnPct > 0 &&
      row.features.mintAuthorityRevoked === true,
    entryMode: 'sixHours'
  }
];
