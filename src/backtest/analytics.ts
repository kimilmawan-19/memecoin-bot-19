import type { BacktestCandidate, Candle } from './candles.ts';
import type {
  BacktestConfig, BacktestSummary, CandleProvider, CandidateResult
} from './replay.ts';
import { runBacktest } from './replay.ts';

export type EquityPoint = Readonly<{ t: number; equityUsd: number }>;

// Realized-only curve: equity steps at each trade's exit time. DATA_END
// trades are included (their exit price is the last cached candle) but are
// counted separately in TradeAnalytics.earlyExitTrades so readers know how
// much of the curve is unresolved-position noise.
export type EquityCurve = Readonly<{
  points: readonly EquityPoint[];
  maxDrawdownUsd: number;
  finalEquityUsd: number;
}>;

export type TradeAnalytics = Readonly<{
  trades: number;
  resolvedTrades: number;
  earlyExitTrades: number;
  avgWinPct: number;
  avgLossPct: number;
  // null means undefined (no losing trades); Infinity is not JSON-safe.
  profitFactor: number | null;
  // Same two metrics with every trade return clamped to [-100%, +1000%] —
  // the convention docs/backtest-data-sources.md mandates, because one
  // sub-sen print turns the raw mean/PF into noise (evaluate.ts does the
  // identical clamp for cohort rules; grid rows must not tempt raw reads).
  winsorizedAvgReturnPct: number;
  profitFactorWinsorized: number | null;
  expectancyUsd: number;
  avgHoldMs: number;
}>;

export type LabeledPolicy = Readonly<{
  label: string;
  stopLossFraction: number;
  takeProfitFraction: number;
  maxHoldMs: number;
}>;

export type PolicyGridRow = Readonly<{
  label: string;
  policy: LabeledPolicy;
  summary: BacktestSummary;
  analytics: TradeAnalytics;
  equity: EquityCurve;
  // Walk-forward consistency: per occurrence-UTC-day metrics for the SAME
  // policy. An edge that lives only in one cohort day is luck, not signal —
  // this table is the gate before any threshold/portfolio decision.
  byDay: readonly PolicyDayMetrics[];
}>;

export type PolicyDayMetrics = Readonly<{
  day: string;
  trades: number;
  winRate: number;
  medianReturnPct: number;
  winsorizedAvgReturnPct: number;
  profitFactorWinsorized: number | null;
  totalPnlUsd: number;
}>;

// Group resolved trades by the candidate's occurrence day. Mints missing
// from the day map (cannot happen via runPolicyGrid, but the function is
// exported and must not guess) land in an explicit 'unknown' bucket.
export function dayBreakdown(
  results: readonly CandidateResult[],
  dayOfMint: ReadonlyMap<string, string>
): PolicyDayMetrics[] {
  const trades = results.filter((r) => r.returnPct !== null && r.pnlUsd !== null);
  const byDay = new Map<string, CandidateResult[]>();
  for (const t of trades) {
    const day = dayOfMint.get(t.mint) ?? 'unknown';
    let list = byDay.get(day);
    if (!list) { list = []; byDay.set(day, list); }
    list.push(t);
  }
  const rows: PolicyDayMetrics[] = [];
  for (const [day, list] of [...byDay.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const returns = list.map((r) => r.returnPct as number).sort((a, b) => a - b);
    const wins = returns.filter((v) => v > 0).length;
    const clamped = returns.map((v) => Math.min(Math.max(v, -100), 1_000));
    const clampedWin = clamped.filter((v) => v > 0).reduce((s, v) => s + v, 0);
    const clampedLoss = Math.abs(clamped.filter((v) => v <= 0).reduce((s, v) => s + v, 0));
    rows.push({
      day,
      trades: list.length,
      winRate: wins / list.length,
      medianReturnPct: returns[Math.floor(returns.length / 2)],
      winsorizedAvgReturnPct: clamped.reduce((s, v) => s + v, 0) / clamped.length,
      profitFactorWinsorized: clampedLoss === 0 ? null : clampedWin / clampedLoss,
      totalPnlUsd: list.reduce((s, r) => s + (r.pnlUsd as number), 0)
    });
  }
  return rows;
}

const HOUR = 3_600_000;

// A compact grid over the axes that matter for post-graduation memecoin
// exits: stop tightness, target height, and the max-hold deadline. Entry
// delay, slippage, fees, and the window come from the base config.
export const DEFAULT_POLICY_GRID: readonly LabeledPolicy[] = [
  { label: 'stop25-target50-6h', stopLossFraction: 0.25, takeProfitFraction: 0.5, maxHoldMs: 6 * HOUR },
  { label: 'stop35-target50-6h', stopLossFraction: 0.35, takeProfitFraction: 0.5, maxHoldMs: 6 * HOUR },
  { label: 'stop50-target50-6h', stopLossFraction: 0.5, takeProfitFraction: 0.5, maxHoldMs: 6 * HOUR },
  { label: 'stop35-target100-6h', stopLossFraction: 0.35, takeProfitFraction: 1.0, maxHoldMs: 6 * HOUR },
  { label: 'stop35-target150-12h', stopLossFraction: 0.35, takeProfitFraction: 1.5, maxHoldMs: 12 * HOUR },
  { label: 'stop35-target50-3h', stopLossFraction: 0.35, takeProfitFraction: 0.5, maxHoldMs: 3 * HOUR },
  { label: 'stop35-target50-12h', stopLossFraction: 0.35, takeProfitFraction: 0.5, maxHoldMs: 12 * HOUR },
  { label: 'stop20-target25-3h', stopLossFraction: 0.2, takeProfitFraction: 0.25, maxHoldMs: 3 * HOUR }
];

export function buildEquityCurve(results: readonly CandidateResult[]): EquityCurve {
  const closed = results
    .filter((result) => result.pnlUsd !== null && result.exitTimeMs !== null)
    .sort((a, b) => (a.exitTimeMs as number) - (b.exitTimeMs as number));
  const points: EquityPoint[] = [];
  let equity = 0;
  let peak = 0;
  let maxDrawdown = 0;
  for (const trade of closed) {
    equity += trade.pnlUsd as number;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
    points.push({ t: trade.exitTimeMs as number, equityUsd: equity });
  }
  return { points, maxDrawdownUsd: maxDrawdown, finalEquityUsd: equity };
}

export function analyzeTrades(results: readonly CandidateResult[]): TradeAnalytics {
  const trades = results.filter((r) => r.returnPct !== null && r.pnlUsd !== null);
  const wins = trades.filter((r) => (r.returnPct as number) > 0);
  const losses = trades.filter((r) => (r.returnPct as number) <= 0);
  const grossWin = wins.reduce((sum, r) => sum + (r.pnlUsd as number), 0);
  const grossLoss = Math.abs(losses.reduce((sum, r) => sum + (r.pnlUsd as number), 0));
  const holds = trades
    .map((r) => r.holdMs)
    .filter((ms): ms is number => ms !== null);
  // Clamp per-trade returns to [-100%, +1000%] (evaluate.ts convention).
  // Position sizing is flat USD here, so return-space clamping is the direct
  // analogue of the cohort-rule winsorization.
  const clamped = trades.map((r) => Math.min(Math.max(r.returnPct as number, -100), 1_000));
  const clampedWin = clamped.filter((value) => value > 0).reduce((sum, value) => sum + value, 0);
  const clampedLoss = Math.abs(clamped.filter((value) => value <= 0).reduce((sum, value) => sum + value, 0));
  return {
    trades: trades.length,
    resolvedTrades: trades.filter((r) => r.exitReason !== 'DATA_END').length,
    earlyExitTrades: trades.filter((r) => r.exitReason === 'DATA_END').length,
    avgWinPct: wins.length === 0 ? 0
      : wins.reduce((sum, r) => sum + (r.returnPct as number), 0) / wins.length,
    avgLossPct: losses.length === 0 ? 0
      : losses.reduce((sum, r) => sum + (r.returnPct as number), 0) / losses.length,
    profitFactor: losses.length === 0 ? null : grossWin / grossLoss,
    winsorizedAvgReturnPct: clamped.length === 0 ? 0 : clamped.reduce((sum, value) => sum + value, 0) / clamped.length,
    profitFactorWinsorized: clampedLoss === 0 ? null : clampedWin / clampedLoss,
    expectancyUsd: trades.length === 0 ? 0 : (grossWin - grossLoss) / trades.length,
    avgHoldMs: holds.length === 0 ? 0 : holds.reduce((sum, ms) => sum + ms, 0) / holds.length
  };
}

// Grids re-run the same candidates under many configs; caching windowed reads
// keeps that at one store lookup per (pool, from, to). Failures are not
// cached, so a transient error is retried by the next pass like today.
export function memoizeProvider(provider: CandleProvider): CandleProvider {
  const cache = new Map<string, readonly Candle[]>();
  return {
    async candles(pool: string, fromMs: number, toMs: number): Promise<readonly Candle[]> {
      const key = `${pool}:${fromMs}:${toMs}`;
      const hit = cache.get(key);
      if (hit) return hit;
      const series = await provider.candles(pool, fromMs, toMs);
      cache.set(key, series);
      return series;
    }
  };
}

export async function runPolicyGrid(
  candidates: readonly BacktestCandidate[],
  provider: CandleProvider,
  baseConfig: BacktestConfig,
  policies: readonly LabeledPolicy[] = DEFAULT_POLICY_GRID
): Promise<PolicyGridRow[]> {
  if (policies.length === 0 ||
      new Set(policies.map((policy) => policy.label)).size !== policies.length) {
    throw new Error('Invalid policy grid');
  }
  const memo = memoizeProvider(provider);
  const dayOfMint = new Map(candidates.map((c) =>
    [c.mint, new Date(c.occurredAtMs).toISOString().slice(0, 10)]));
  const rows: PolicyGridRow[] = [];
  for (const policy of policies) {
    const config: BacktestConfig = {
      ...baseConfig,
      stopLossFraction: policy.stopLossFraction,
      takeProfitFraction: policy.takeProfitFraction,
      maxHoldMs: policy.maxHoldMs
    };
    const { results, summary } = await runBacktest(candidates, memo, config);
    rows.push({
      label: policy.label,
      policy,
      summary,
      analytics: analyzeTrades(results),
      equity: buildEquityCurve(results),
      byDay: dayBreakdown(results, dayOfMint)
    });
  }
  return rows;
}
