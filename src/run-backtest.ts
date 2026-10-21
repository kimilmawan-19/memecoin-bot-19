// Offline backtest: discovery journal + cached candles -> replay summary.
// This process performs no network requests whatsoever.
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { candidatesFromJournal } from './backtest/candles.ts';
import { FileCandleStore } from './backtest/candle-store.ts';
import { runBacktest, type BacktestConfig } from './backtest/replay.ts';
import {
  analyzeTrades, buildEquityCurve, runPolicyGrid
} from './backtest/analytics.ts';
import { TIMEFRAME_AGGREGATES, type Timeframe } from './backtest/gecko.ts';

export type BacktestArgs = Readonly<{
  journalPath: string;
  candlesDir: string;
  timeframe: Timeframe;
  aggregate: number;
  config: BacktestConfig;
  maxCandidates: number;
  resultsPath: string;
  grid: boolean;
  equityPath: string;
}>;

function parseInteger(value: string | undefined, name: string): number {
  if (value === undefined || !/^-?\d+$/.test(value)) throw new Error(`Missing value for ${name}`);
  return Number(value);
}

export function parseBacktestArgs(argv: readonly string[]): BacktestArgs {
  let journalPath = 'data/discovered-events.jsonl';
  let candlesDir = 'data/candles';
  let timeframe: Timeframe = 'minute';
  let aggregate = 5;
  let entryDelayMinutes = 1;
  let maxHoldHours = 6;
  let windowDays = 7;
  let slippageBps = 100;
  let feeBps = 25;
  let stopLossPct = 35;
  let takeProfitPct = 50;
  let positionUsd = 100;
  let maxCandidates = 0;
  let resultsPath = '';
  let grid = false;
  let equityPath = '';

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    const value = (name: string): string => {
      const next = argv[++index];
      if (next === undefined) throw new Error(`Missing value for ${name}`);
      return next;
    };
    if (argument === '--journal-path') journalPath = value(argument);
    else if (argument === '--candles-dir') candlesDir = value(argument);
    else if (argument === '--timeframe') timeframe = value(argument) as Timeframe;
    else if (argument === '--aggregate') aggregate = parseInteger(value(argument), argument);
    else if (argument === '--entry-delay-minutes') entryDelayMinutes = parseInteger(value(argument), argument);
    else if (argument === '--max-hold-hours') maxHoldHours = parseInteger(value(argument), argument);
    else if (argument === '--window-days') windowDays = parseInteger(value(argument), argument);
    else if (argument === '--slippage-bps') slippageBps = parseInteger(value(argument), argument);
    else if (argument === '--fee-bps') feeBps = parseInteger(value(argument), argument);
    else if (argument === '--stop-loss-pct') stopLossPct = parseInteger(value(argument), argument);
    else if (argument === '--take-profit-pct') takeProfitPct = parseInteger(value(argument), argument);
    else if (argument === '--position-usd') positionUsd = parseInteger(value(argument), argument);
    else if (argument === '--max-candidates') maxCandidates = parseInteger(value(argument), argument);
    else if (argument === '--results-path') resultsPath = value(argument);
    else if (argument === '--grid') grid = true;
    else if (argument === '--equity-path') equityPath = value(argument);
    else throw new Error(`Unknown argument ${argument}`);
  }

  if (!TIMEFRAME_AGGREGATES[timeframe] || !TIMEFRAME_AGGREGATES[timeframe].includes(aggregate)) {
    throw new Error('Invalid candle timeframe or aggregate');
  }
  const config: BacktestConfig = {
    entryDelayMs: entryDelayMinutes * 60_000,
    maxHoldMs: maxHoldHours * 3_600_000,
    windowMs: windowDays * 86_400_000,
    slippageBps,
    feeBps,
    stopLossFraction: stopLossPct / 100,
    takeProfitFraction: takeProfitPct / 100,
    positionUsd
  };
  if (!Number.isInteger(maxCandidates) || maxCandidates < 0 || maxCandidates > 1_000_000) {
    throw new Error('Invalid backtest arguments');
  }
  return { journalPath, candlesDir, timeframe, aggregate, config, maxCandidates,
    resultsPath, grid, equityPath };
}

function safety(): Readonly<{ readOnly: true; signingEnabled: false; transactionsSubmitted: 0 }> {
  return { readOnly: true, signingEnabled: false, transactionsSubmitted: 0 };
}

function emit(value: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

export async function main(argv: readonly string[]): Promise<number> {
  let args: BacktestArgs;
  try {
    args = parseBacktestArgs(argv);
  } catch {
    emit({ mode: 'backtest-error', reason: 'invalid backtest arguments' });
    return 2;
  }
  let text: string;
  try {
    text = await readFile(args.journalPath, 'utf8');
  } catch {
    emit({ mode: 'backtest-error', reason: 'journal file not found' });
    return 1;
  }
  let candidates;
  try {
    candidates = candidatesFromJournal(text.split('\n').filter((line) => line.trim().length > 0));
  } catch {
    emit({ mode: 'backtest-error', reason: 'journal file corrupt' });
    return 1;
  }
  if (args.maxCandidates > 0 && candidates.length > args.maxCandidates) {
    candidates = candidates.slice(0, args.maxCandidates);
  }
  const store = new FileCandleStore(args.candlesDir, {
    timeframe: args.timeframe,
    aggregate: args.aggregate
  });
  if (args.grid) {
    let rows;
    try {
      rows = await runPolicyGrid(candidates, store.provider(), args.config);
    } catch {
      emit({ mode: 'backtest-error', reason: 'invalid backtest config' });
      return 1;
    }
    for (const row of rows) {
      emit({ mode: 'backtest-grid-row', ...row, safety: safety() });
    }
    emit({ mode: 'backtest-grid-done', policies: rows.length, safety: safety() });
    return 0;
  }
  let outcome;
  try {
    outcome = await runBacktest(candidates, store.provider(), args.config);
  } catch {
    emit({ mode: 'backtest-error', reason: 'invalid backtest config' });
    return 1;
  }
  const analytics = analyzeTrades(outcome.results);
  const equity = buildEquityCurve(outcome.results);
  emit({
    mode: 'backtest-summary',
    candidates: candidates.length,
    simulated: outcome.summary.simulated,
    noData: outcome.summary.noData,
    winRate: outcome.summary.winRate,
    avgReturnPct: outcome.summary.avgReturnPct,
    medianReturnPct: outcome.summary.medianReturnPct,
    totalPnlUsd: outcome.summary.totalPnlUsd,
    exitReasons: outcome.summary.exitReasons,
    analytics,
    maxDrawdownUsd: equity.maxDrawdownUsd,
    finalEquityUsd: equity.finalEquityUsd,
    config: args.config,
    resolution: { timeframe: args.timeframe, aggregate: args.aggregate },
    safety: safety()
  });
  try {
    if (args.resultsPath) {
      await writeFile(args.resultsPath, `${JSON.stringify({
        generatedAt: new Date().toISOString(),
        config: args.config,
        results: outcome.results
      })}\n`, 'utf8');
    }
    if (args.equityPath) {
      await writeFile(args.equityPath, `${JSON.stringify({
        generatedAt: new Date().toISOString(),
        config: args.config,
        ...equity
      })}\n`, 'utf8');
    }
  } catch {
    emit({ mode: 'backtest-error', reason: 'output write failed' });
    return 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch(() => {
      emit({ mode: 'backtest-error', reason: 'backtest aborted' });
      process.exitCode = 1;
    });
}
