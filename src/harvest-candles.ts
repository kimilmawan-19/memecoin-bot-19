// Harvest GeckoTerminal candles for every pool in the discovery journal.
// Public GETs only, paced (default 25 req/min); no Helius and no signing.
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { candidatesFromJournal } from './backtest/candles.ts';
import { FileCandleStore } from './backtest/candle-store.ts';
import { harvestWindows, windowsFromCandidates, type HarvestCounts } from './backtest/harvest.ts';
import { GeckoTerminalClient, TIMEFRAME_AGGREGATES, type Timeframe } from './backtest/gecko.ts';

export type HarvestArgs = Readonly<{
  journalPath: string;
  candlesDir: string;
  timeframe: Timeframe;
  aggregate: number;
  requestsPerMinute: number;
  pageLimit: number;
  maxPages: number;
  windowDays: number;
  maxPools: number;
  refreshHours: number;
  minPoolAgeHours: number;
  missingRecheckHours: number;
  deadlineMinutes: number;
  priority: 'oldest' | 'recent';
  dryRun: boolean;
}>;

export function parseHarvestArgs(argv: readonly string[]): HarvestArgs {
  let journalPath = 'data/discovered-events.jsonl';
  let candlesDir = 'data/candles';
  let timeframe: Timeframe = 'minute';
  let aggregate = 5;
  let requestsPerMinute = 25;
  let pageLimit = 1_000;
  let maxPages = 14;
  let windowDays = 7;
  let maxPools = 0;
  let refreshHours = 24;
  let minPoolAgeHours = 24;
  let missingRecheckHours = 24;
  let deadlineMinutes = 0;
  let priority: 'oldest' | 'recent' = 'oldest';
  let dryRun = false;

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
    else if (argument === '--aggregate') aggregate = Number(value(argument));
    else if (argument === '--requests-per-minute') requestsPerMinute = Number(value(argument));
    else if (argument === '--page-limit') pageLimit = Number(value(argument));
    else if (argument === '--max-pages') maxPages = Number(value(argument));
    else if (argument === '--window-days') windowDays = Number(value(argument));
    else if (argument === '--max-pools') maxPools = Number(value(argument));
    else if (argument === '--refresh-hours') refreshHours = Number(value(argument));
    else if (argument === '--min-pool-age-hours') minPoolAgeHours = Number(value(argument));
    else if (argument === '--missing-recheck-hours') missingRecheckHours = Number(value(argument));
    else if (argument === '--deadline-minutes') deadlineMinutes = Number(value(argument));
    else if (argument === '--priority') {
      const given = value(argument);
      if (given !== 'oldest' && given !== 'recent') throw new Error('Invalid --priority value');
      priority = given;
    }
    else if (argument === '--dry-run') dryRun = true;
    else throw new Error(`Unknown argument ${argument}`);
  }

  if (!TIMEFRAME_AGGREGATES[timeframe] || !TIMEFRAME_AGGREGATES[timeframe].includes(aggregate) ||
      !Number.isInteger(requestsPerMinute) || requestsPerMinute < 1 || requestsPerMinute > 30 ||
      !Number.isInteger(pageLimit) || pageLimit < 1 || pageLimit > 1_000 ||
      !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 50 ||
      !Number.isInteger(windowDays) || windowDays < 1 || windowDays > 60 ||
      !Number.isInteger(maxPools) || maxPools < 0 || maxPools > 1_000_000 ||
      !Number.isInteger(refreshHours) || refreshHours < 1 || refreshHours > 72 ||
      !Number.isInteger(minPoolAgeHours) || minPoolAgeHours < 0 || minPoolAgeHours > 168 ||
      !Number.isInteger(missingRecheckHours) || missingRecheckHours < 1 || missingRecheckHours > 168 ||
      !Number.isInteger(deadlineMinutes) || deadlineMinutes < 0 || deadlineMinutes > 1_440) {
    throw new Error('Invalid harvest arguments');
  }
  return {
    journalPath, candlesDir, timeframe, aggregate, requestsPerMinute, pageLimit,
    maxPages, windowDays, maxPools, refreshHours, minPoolAgeHours, missingRecheckHours,
    deadlineMinutes, priority, dryRun
  };
}

function safety(): Readonly<{ readOnly: true; signingEnabled: false; transactionsSubmitted: 0 }> {
  return { readOnly: true, signingEnabled: false, transactionsSubmitted: 0 };
}

function emit(value: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

export async function runHarvest(args: HarvestArgs): Promise<HarvestCounts> {
  const store = new FileCandleStore(args.candlesDir, {
    timeframe: args.timeframe,
    aggregate: args.aggregate
  });
  const text = await readFile(args.journalPath, 'utf8');
  const lines = text.split('\n').filter((line) => line.trim().length > 0);
  const candidates = candidatesFromJournal(lines);
  let windows = windowsFromCandidates(candidates, args.windowDays * 86_400_000, args.priority);
  if (args.maxPools > 0 && windows.length > args.maxPools) {
    windows = windows.slice(0, args.maxPools);
  }
  emit({
    mode: 'harvest-start', candidates: candidates.length, pools: windows.length,
    timeframe: args.timeframe, aggregate: args.aggregate,
    requestsPerMinute: args.requestsPerMinute, deadlineMinutes: args.deadlineMinutes,
    priority: args.priority, dryRun: args.dryRun, safety: safety()
  });
  if (args.dryRun) {
    const preview = windows.slice(0, 20);
    for (const window of preview) {
      emit({
        mode: 'harvest-plan', pool: window.pool,
        since: new Date(window.sinceMs).toISOString(),
        until: new Date(window.untilMs).toISOString()
      });
    }
    if (windows.length > preview.length) {
      emit({ mode: 'harvest-plan', omitted: windows.length - preview.length });
    }
    return { fetched: 0, skipped: 0, missing: 0, failed: 0, pages: 0 };
  }
  const gecko = new GeckoTerminalClient({ requestsPerMinute: args.requestsPerMinute });
  return harvestWindows(
    { store, gecko, log: async (entry) => emit(entry) },
    windows,
    {
      pageLimit: args.pageLimit,
      maxPagesPerPool: args.maxPages,
      refreshIntervalMs: args.refreshHours * 3_600_000,
      missingRecheckMs: args.missingRecheckHours * 3_600_000,
      minPoolAgeMs: args.minPoolAgeHours * 3_600_000,
      ...(args.deadlineMinutes > 0
        ? { deadlineMs: Date.now() + args.deadlineMinutes * 60_000 }
        : {})
    }
  );
}

export async function main(argv: readonly string[]): Promise<number> {
  let args: HarvestArgs;
  try {
    args = parseHarvestArgs(argv);
  } catch {
    emit({ mode: 'harvest-error', reason: 'invalid harvest arguments' });
    return 2;
  }
  const startedAt = Date.now();
  try {
    const counts = await runHarvest(args);
    emit({
      mode: 'harvest-done', ...counts,
      elapsedMs: Date.now() - startedAt,
      safety: safety()
    });
    return 0;
  } catch (error) {
    const fatal = error instanceof Error && error.message === 'Invalid journal line';
    emit({
      mode: 'harvest-error',
      reason: error instanceof Error && error.message.includes('ENOENT')
        ? 'journal file not found'
        : fatal ? 'journal file corrupt' : 'harvest aborted'
    });
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch(() => {
      emit({ mode: 'harvest-error', reason: 'harvest aborted' });
      process.exitCode = 1;
    });
}
