// QA CLI: corpus quality report over journal + candle cache (offline), with
// an optional capped probe of unresolved pools against the public
// GeckoTerminal pool endpoint to diagnose delists (default OFF).
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FileCandleStore } from './backtest/candle-store.ts';
import { buildQaReport, type ProbeResult } from './backtest/qa.ts';
import { GECKO_BASE_URL, TIMEFRAME_AGGREGATES, type GeckoFetcher, type Timeframe } from './backtest/gecko.ts';
import { validSolanaAddress } from './core/address.ts';

export type QaArgs = Readonly<{
  journalPath: string;
  candlesDir: string;
  timeframe: Timeframe;
  aggregate: number;
  probeFailed: number;
  requestsPerMinute: number;
  minPoolAgeHours: number;
}>;

export function parseQaArgs(argv: readonly string[]): QaArgs {
  let journalPath = 'data/discovered-events.jsonl';
  let candlesDir = 'data/candles';
  let timeframe: Timeframe = 'minute';
  let aggregate = 5;
  let probeFailed = 0;
  let requestsPerMinute = 5;
  let minPoolAgeHours = 24;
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
    else if (argument === '--probe-failed') probeFailed = Number(value(argument));
    else if (argument === '--requests-per-minute') requestsPerMinute = Number(value(argument));
    else if (argument === '--min-pool-age-hours') minPoolAgeHours = Number(value(argument));
    else throw new Error(`Unknown argument: ${argument}`);
  }
  if (journalPath.trim().length === 0 || candlesDir.trim().length === 0) throw new Error('Invalid QA paths');
  if (!TIMEFRAME_AGGREGATES[timeframe] || !TIMEFRAME_AGGREGATES[timeframe].includes(aggregate)) {
    throw new Error('Invalid candle timeframe or aggregate');
  }
  if (!Number.isInteger(probeFailed) || probeFailed < 0 || probeFailed > 50) throw new Error('Invalid probe cap');
  if (!Number.isInteger(requestsPerMinute) || requestsPerMinute < 1 || requestsPerMinute > 30) {
    throw new Error('Invalid probe rate');
  }
  return { journalPath, candlesDir, timeframe, aggregate, probeFailed, requestsPerMinute, minPoolAgeHours };
}

const fetcher: GeckoFetcher = async (url) => {
  const response = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'memecoin-bot-qa/1.0' },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000)
  });
  return { status: response.status, json: () => response.json() as Promise<unknown> };
};

export async function probePool(pool: string, requestsPerMinute: number,
  wait: (ms: number) => Promise<void>): Promise<ProbeResult> {
  await wait(Math.ceil(60_000 / requestsPerMinute));
  if (!validSolanaAddress(pool)) throw new Error('Invalid pool address');
  const response = await fetcher(`${GECKO_BASE_URL}/networks/solana/pools/${pool}?include=funding_rate`);
  if (response.status !== 200) {
    return { pool, httpStatus: response.status, delisted: null, created: null, name: null };
  }
  const payload = await response.json();
  const attributes = ((payload as Record<string, unknown>).data as Record<string, unknown> | undefined)?.attributes as Record<string, unknown> | undefined;
  return {
    pool,
    httpStatus: 200,
    delisted: typeof attributes?.is_pool_delist === 'boolean' ? attributes.is_pool_delist : null,
    created: typeof attributes?.pool_created_at === 'string' ? attributes.pool_created_at : null,
    name: typeof attributes?.name === 'string' ? attributes.name : null
  };
}

export async function runQa(args: QaArgs): Promise<void> {
  const store = new FileCandleStore(args.candlesDir, { timeframe: args.timeframe, aggregate: args.aggregate });
  const text = await readFile(args.journalPath, 'utf8');
  const report = await buildQaReport({
    journalLines: text.split('\n'),
    nowMs: Date.now(),
    listPools: async () => {
      try {
        return (await readdir(args.candlesDir, { withFileTypes: true }))
          .filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      } catch {
        return [];
      }
    },
    loadCandles: (pool) => store.load(pool),
    readMeta: (pool) => store.readMeta(pool)
  }, { intervalMs: store.intervalMs, minPoolAgeMs: args.minPoolAgeHours * 3_600_000 });

  let probes: ProbeResult[] = [];
  if (args.probeFailed > 0) {
    const wait = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));
    for (const pool of report.reconciliation.absentCandidatePools.slice(0, args.probeFailed)) {
      probes.push(await probePool(pool, args.requestsPerMinute, wait));
    }
  }
  process.stdout.write(`${JSON.stringify({
    mode: 'qa-report', report, probes,
    safety: { readOnly: true, signingEnabled: false, transactionsSubmitted: 0, heliusRequests: 0 }
  })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await runQa(parseQaArgs(process.argv.slice(2)));
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ mode: 'qa-failed', error: error instanceof Error ? error.message : 'Unknown error' })}\n`);
    process.exitCode = 1;
  }
}
