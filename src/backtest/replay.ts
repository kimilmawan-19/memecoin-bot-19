import { validateCandles, type BacktestCandidate, type Candle } from './candles.ts';

export type { BacktestCandidate } from './candles.ts';

export interface CandleProvider {
  candles(pool: string, fromMs: number, toMs: number): Promise<readonly Candle[]>;
}

export type BacktestConfig = Readonly<{
  entryDelayMs: number;
  maxHoldMs: number;
  windowMs: number;
  slippageBps: number;
  feeBps: number;
  stopLossFraction: number;
  takeProfitFraction: number;
  positionUsd: number;
}>;

export type ExitReason = 'STOP' | 'TARGET' | 'MAX_HOLD' | 'DATA_END' | 'NO_DATA';

export type CandidateResult = Readonly<{
  mint: string;
  pool: string;
  exitReason: ExitReason;
  entryTimeMs: number | null;
  exitTimeMs: number | null;
  entryPrice: number | null;
  exitPrice: number | null;
  returnPct: number | null;
  pnlUsd: number | null;
  holdMs: number | null;
}>;

export type BacktestSummary = Readonly<{
  candidates: number;
  simulated: number;
  noData: number;
  winRate: number;
  avgReturnPct: number;
  medianReturnPct: number;
  totalPnlUsd: number;
  exitReasons: Readonly<Record<Exclude<ExitReason, 'NO_DATA'>, number>>;
}>;

export const DEFAULT_CONFIG: BacktestConfig = {
  entryDelayMs: 60_000,
  maxHoldMs: 6 * 60 * 60_000,
  windowMs: 7 * 24 * 60 * 60_000,
  slippageBps: 100,
  feeBps: 25,
  stopLossFraction: 0.35,
  takeProfitFraction: 0.5,
  positionUsd: 100
};

export async function runBacktest(
  candidates: readonly BacktestCandidate[],
  provider: CandleProvider,
  config: BacktestConfig = DEFAULT_CONFIG
): Promise<{ results: CandidateResult[]; summary: BacktestSummary }> {
  validateConfig(config);
  const results: CandidateResult[] = [];
  for (const candidate of candidates) {
    const fromMs = candidate.occurredAtMs + config.entryDelayMs;
    const toMs = candidate.occurredAtMs + config.windowMs;
    let series: readonly Candle[];
    try {
      series = await provider.candles(candidate.pool, fromMs, toMs);
    } catch {
      series = [];
    }
    validateCandles(series);
    const entryCandle = series.find((candle) => candle.t >= fromMs);
    if (!entryCandle) {
      results.push(baseResult(candidate, { exitReason: 'NO_DATA' }));
      continue;
    }
    results.push(simulate(candidate, entryCandle, series, config));
  }
  return { results, summary: summarize(results) };
}

function simulate(
  candidate: BacktestCandidate,
  entryCandle: Candle,
  series: readonly Candle[],
  config: BacktestConfig
): CandidateResult {
  const entryTimeMs = entryCandle.t;
  const entryPrice = entryCandle.o * (1 + config.slippageBps / 10_000);
  const stop = entryPrice * (1 - config.stopLossFraction);
  const target = entryPrice * (1 + config.takeProfitFraction);
  const deadline = entryTimeMs + config.maxHoldMs;
  for (const candle of series) {
    if (candle.t < entryTimeMs) continue;
    // Stop is checked before target within the same candle: conservative when
    // both levels are touched inside one interval.
    if (candle.l <= stop) {
      return closed(candidate, entryPrice, stop, candle.t, entryTimeMs, 'STOP', config);
    }
    if (candle.h >= target) {
      return closed(candidate, entryPrice, target, candle.t, entryTimeMs, 'TARGET', config);
    }
    if (candle.t >= deadline) {
      return closed(candidate, entryPrice, candle.c, candle.t, entryTimeMs, 'MAX_HOLD', config);
    }
  }
  const last = series[series.length - 1];
  return closed(candidate, entryPrice, last.c, last.t, entryTimeMs, 'DATA_END', config);
}

function closed(
  candidate: BacktestCandidate,
  entryPrice: number,
  exitPrice: number,
  exitTimeMs: number,
  entryTimeMs: number,
  exitReason: Exclude<ExitReason, 'NO_DATA'>,
  config: BacktestConfig
): CandidateResult {
  const gross = exitPrice / entryPrice - 1;
  const net = gross - 2 * config.feeBps / 10_000;
  return baseResult(candidate, {
    exitReason,
    entryTimeMs,
    exitTimeMs,
    entryPrice,
    exitPrice,
    returnPct: net * 100,
    pnlUsd: config.positionUsd * net,
    holdMs: exitTimeMs - entryTimeMs
  });
}

function baseResult(
  candidate: BacktestCandidate,
  partial: Partial<Omit<CandidateResult, 'mint' | 'pool'>>
): CandidateResult {
  return {
    mint: candidate.mint,
    pool: candidate.pool,
    exitReason: 'NO_DATA',
    entryTimeMs: null,
    exitTimeMs: null,
    entryPrice: null,
    exitPrice: null,
    returnPct: null,
    pnlUsd: null,
    holdMs: null,
    ...partial
  };
}

export function summarize(results: readonly CandidateResult[]): BacktestSummary {
  const simulated = results.filter((result) => result.returnPct !== null);
  const returns = simulated.map((result) => result.returnPct as number).sort((a, b) => a - b);
  const exitReasons: Record<Exclude<ExitReason, 'NO_DATA'>, number> = {
    STOP: 0, TARGET: 0, MAX_HOLD: 0, DATA_END: 0
  };
  for (const result of simulated) exitReasons[result.exitReason as Exclude<ExitReason, 'NO_DATA'>]++;
  const mid = Math.floor(returns.length / 2);
  return {
    candidates: results.length,
    simulated: simulated.length,
    noData: results.length - simulated.length,
    winRate: returns.length === 0 ? 0 : returns.filter((value) => value > 0).length / returns.length,
    avgReturnPct: returns.length === 0 ? 0 : returns.reduce((sum, value) => sum + value, 0) / returns.length,
    medianReturnPct: returns.length === 0 ? 0
      : returns.length % 2 === 1 ? returns[mid] : (returns[mid - 1] + returns[mid]) / 2,
    totalPnlUsd: simulated.reduce((sum, result) => sum + (result.pnlUsd as number), 0),
    exitReasons
  };
}

function validateConfig(config: BacktestConfig): void {
  if (!Number.isSafeInteger(config.entryDelayMs) || config.entryDelayMs < 0 ||
      !Number.isSafeInteger(config.maxHoldMs) || config.maxHoldMs < 1 ||
      !Number.isSafeInteger(config.windowMs) || config.windowMs < config.maxHoldMs ||
      !Number.isFinite(config.slippageBps) || config.slippageBps < 0 ||
      !Number.isFinite(config.feeBps) || config.feeBps < 0 ||
      !(config.stopLossFraction > 0 && config.stopLossFraction < 1) ||
      !(config.takeProfitFraction > 0) ||
      !(config.positionUsd > 0)) {
    throw new Error('Invalid backtest config');
  }
}
