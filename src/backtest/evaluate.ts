// P1: baseline model evaluation over cohort rows. Rule predicates are pure
// functions of a row; metrics are computed only over rows whose horizon is
// resolved, and cohort-day breakdowns act as the walk-forward consistency
// check for label-based evaluation (no training involved in baselines).
import type { CohortRow, HorizonKey } from './cohorts.ts';

export type EvalRule = Readonly<{
  name: string;
  predicate: (row: CohortRow) => boolean;
}>;

export type RuleMetrics = Readonly<{
  rule: string;
  entered: number;
  resolved: number;
  unresolved: number;
  winRate: number | null;
  grossExpectancyPct: number | null;
  netExpectancyPct: number | null;
  medianPct: number | null;
  profitFactor: number | null;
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
  rows: number;
  resolved: number;
  rules: readonly RuleMetrics[];
  byDay: readonly DayMetrics[];
}>;

export function evaluateCohorts(
  rows: readonly CohortRow[],
  rules: readonly EvalRule[],
  horizon: HorizonKey,
  netCostPct = 2.5
): EvalReport {
  const resolvedAll = rows.filter((row) => row.label.entryPrice !== null && row.label.resolved[horizon]);
  return {
    horizon,
    netCostPct,
    rows: rows.length,
    resolved: resolvedAll.length,
    rules: rules.map((rule) => computeMetrics(rule, rows, horizon, netCostPct)),
    byDay: dayBreakdown(resolvedAll, horizon)
  };
}

function isResolved(row: CohortRow, horizon: HorizonKey): boolean {
  return row.label.entryPrice !== null && row.label.resolved[horizon];
}

function computeMetrics(rule: EvalRule, rows: readonly CohortRow[], horizon: HorizonKey,
  netCostPct: number): RuleMetrics {
  const entered = rows.filter(rule.predicate);
  const resolved = entered.filter((row) => isResolved(row, horizon));
  const values = resolved.map((row) => row.label.returns[horizon] as number);
  const wins = values.filter((value) => value > 0);
  const losses = values.filter((value) => value <= 0);
  const grossSum = sum(values);
  const lossAbs = Math.abs(sum(losses));
  const judged = entered.filter((row) => row.label.diedBefore48h !== null);
  const died = judged.filter((row) => row.label.diedBefore48h === true);
  const maes = entered.map((row) => row.label.maePct).filter((value): value is number => value !== null);
  const mfe = entered.map((row) => row.label.mfePct).filter((value): value is number => value !== null);
  return {
    rule: rule.name,
    entered: entered.length,
    resolved: resolved.length,
    unresolved: entered.length - resolved.length,
    winRate: values.length === 0 ? null : round(wins.length / values.length * 100),
    grossExpectancyPct: values.length === 0 ? null : round(grossSum / values.length),
    netExpectancyPct: values.length === 0 ? null : round(grossSum / values.length - netCostPct),
    medianPct: values.length === 0 ? null : round(median(values)),
    profitFactor: lossAbs === 0 ? null : round(sum(wins) / lossAbs),
    deathRate48h: judged.length === 0 ? null : round(died.length / judged.length * 100),
    // Medians, not means: a handful of sub-cent entry prints in sparse
    // pump.fun series explode percentage means into meaningless numbers.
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

export const BASELINE_RULES: readonly EvalRule[] = [
  { name: 'enter-all', predicate: () => true },
  { name: 'pumpfun-source', predicate: (row) => row.sourceId === 'pumpfun' },
  { name: 'decay-not-collapsed', predicate: (row) => row.features.volumeDecayRatio === null || row.features.volumeDecayRatio >= 0.05 },
  { name: 'first6h-green', predicate: (row) => row.features.first6hReturnPct !== null && row.features.first6hReturnPct > 0 },
  { name: 'mint-authority-revoked', predicate: (row) => row.features.mintAuthorityRevoked === true },
  { name: 'quiet-hour-entry', predicate: (row) => row.features.occurredHourUtc >= 22 || row.features.occurredHourUtc < 8 },
  { name: 'decay-and-green', predicate: (row) =>
    (row.features.volumeDecayRatio === null || row.features.volumeDecayRatio >= 0.05) &&
    row.features.first6hReturnPct !== null && row.features.first6hReturnPct > 0 },
  { name: 'green-and-revoked', predicate: (row) =>
    row.features.first6hReturnPct !== null && row.features.first6hReturnPct > 0 &&
    row.features.mintAuthorityRevoked === true }
];
