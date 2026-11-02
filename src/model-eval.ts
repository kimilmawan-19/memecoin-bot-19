// Model-eval CLI: builds cohort rows from the journal + candle cache and
// prints baseline rule metrics. Fully offline — reads local files only.
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { candidatesFromJournal } from './backtest/candles.ts';
import { FileCandleStore } from './backtest/candle-store.ts';
import { buildCohortRows, DEFAULT_COHORT_OPTIONS, type HorizonKey, type SidecarFacts } from './backtest/cohorts.ts';
import { BASELINE_RULES, evaluateCohorts } from './backtest/evaluate.ts';
import { loadMintFacts, loadMintFactHistory } from './enrichment/mint-facts.ts';
import type { Timeframe } from './backtest/gecko.ts';

export type EvalArgs = Readonly<{
  journalPath: string;
  candlesDir: string;
  timeframe: Timeframe;
  aggregate: number;
  horizon: HorizonKey;
  netCostBps: number;
  maxRows: number;
  factsPath: string;
  factsMaxAgeHours: number;
  factSelection: 'latest' | 'nearest';
}>;

export function parseEvalArgs(argv: readonly string[]): EvalArgs {
  let journalPath = 'data/discovered-events.jsonl';
  let candlesDir = 'data/candles';
  let timeframe: Timeframe = 'minute';
  let aggregate = 5;
  let horizon: HorizonKey = 'h24';
  let netCostBps = 250;
  let maxRows = 0;
  let factsPath = '';
  let factsMaxAgeHours = 48;
  // Honest default mirrors paper-replay: cohort liquidity features come from
  // the snapshot nearest the event, never from today's survivorship-biased
  // merged view. --fact-selection latest restores the descriptive join.
  let factSelection: 'latest' | 'nearest' = 'nearest';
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
    else if (argument === '--horizon') horizon = value(argument) as HorizonKey;
    else if (argument === '--net-cost-bps') netCostBps = Number(value(argument));
    else if (argument === '--max-rows') maxRows = Number(value(argument));
    else if (argument === '--facts-path') factsPath = value(argument);
    else if (argument === '--facts-max-age-hours') factsMaxAgeHours = Number(value(argument));
    else if (argument === '--fact-selection') {
      const selection = value(argument);
      if (selection !== 'nearest' && selection !== 'latest') throw new Error('Invalid --fact-selection value');
      factSelection = selection;
    }
    else throw new Error(`Unknown argument: ${argument}`);
  }
  if (journalPath.trim().length === 0 || candlesDir.trim().length === 0) {
    throw new Error('Invalid model-eval paths');
  }
  if (!['h24', 'h48', 'd7'].includes(horizon)) throw new Error('Invalid eval horizon');
  if (!Number.isInteger(netCostBps) || netCostBps < 0 || netCostBps > 2000) throw new Error('Invalid net cost');
  if (!Number.isInteger(maxRows) || maxRows < 0 || maxRows > 100_000) throw new Error('Invalid max rows');
  if (!Number.isInteger(factsMaxAgeHours) || factsMaxAgeHours < 1 || factsMaxAgeHours > 168) {
    throw new Error('Invalid facts max age');
  }
  return { journalPath, candlesDir, timeframe, aggregate, horizon, netCostBps, maxRows,
    factsPath, factsMaxAgeHours, factSelection };
}

export async function runModelEval(args: EvalArgs): Promise<void> {
  const store = new FileCandleStore(args.candlesDir, { timeframe: args.timeframe, aggregate: args.aggregate });
  const text = await readFile(args.journalPath, 'utf8');
  const candidates = candidatesFromJournal(text.split('\n').filter((line) => line.trim().length > 0));
  let facts: SidecarFacts | undefined;
  if (args.factsPath.trim().length > 0) {
    const map = await loadMintFacts(args.factsPath);
    const history = args.factSelection === 'nearest' ? await loadMintFactHistory(args.factsPath) : undefined;
    facts = {
      map, nowMs: Date.now(), maxAgeMs: args.factsMaxAgeHours * 3_600_000,
      selection: args.factSelection, ...(history ? { history } : {})
    };
  }
  let rows = await buildCohortRows(candidates, { candles: (pool) => store.load(pool) }, {
    ...DEFAULT_COHORT_OPTIONS, intervalMs: store.intervalMs
  }, facts);
  if (args.maxRows > 0 && rows.length > args.maxRows) rows = rows.slice(-args.maxRows);
  const report = evaluateCohorts(rows, BASELINE_RULES, args.horizon, args.netCostBps / 10_000 * 100);
  process.stdout.write(`${JSON.stringify({
    mode: 'model-eval', horizon: args.horizon, candidates: candidates.length,
    factsLoaded: facts?.map.size ?? 0,
    factSelection: args.factsPath.trim().length > 0 ? args.factSelection : 'none',
    report,
    safety: { readOnly: true, signingEnabled: false, transactionsSubmitted: 0, networkAccess: false }
  })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await runModelEval(parseEvalArgs(process.argv.slice(2)));
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ mode: 'model-eval-failed', error: error instanceof Error ? error.message : 'Unknown error' })}\n`);
    process.exitCode = 1;
  }
}
