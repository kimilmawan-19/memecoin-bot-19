// Unified paper-replay CLI (roadmap item 7): journal + sidecar facts -> real
// risk gate -> paper fills -> per-policy metrics (single or --grid).
// Deterministic and fully offline: local file reads only, no LLM agent, and
// no execution path — 'PASS' opens PAPER positions exclusively.
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { FileCandleStore } from './backtest/candle-store.ts';
import { replayPaper, replayPaperGrid } from './backtest/paper-replay.ts';
import { DEFAULT_CONFIG, type BacktestConfig } from './backtest/replay.ts';
import { runPolicyGrid } from './backtest/analytics.ts';
import { loadMintFacts, loadMintFactHistory } from './enrichment/mint-facts.ts';
import type { Timeframe } from './backtest/gecko.ts';

export type ReplayArgs = Readonly<{
  journalPath: string;
  candlesDir: string;
  factsPath: string;
  timeframe: Timeframe;
  aggregate: number;
  minLiquidityUsd: number;
  factsMaxAgeHours: number;
  factSelection: 'nearest' | 'latest';
  config: BacktestConfig;
  grid: boolean;
}>;

const CAVEATS: readonly string[] = [
  'fact-selection=nearest: only the sidecar snapshot CLOSEST to decision time is used, and only within facts-max-age-hours (default 48) — old cohorts without an entry-adjacent fetch read as UNKNOWN instead of borrowing a week-later survivorship-biased number',
  'fact-selection=latest: carry-forward merged snapshot (descriptive statistics only — liquidity at fetchedAt is NOT liquidity at entry)',
  'authority permanence caveat: revocation could have occurred between graduation and the fetch; within-48h nearest snapshots minimize but do not eliminate this',
  'the LLM screener agent is NOT invoked in replay; the deterministic gate+screen alone decide',
  'all fills are paper: no wallet, no signer, no transaction submission exists in this code path'
];

function parseInteger(value: string | undefined, name: string): number {
  if (!value || !/^[0-9]+$/.test(value)) throw new Error(`Invalid ${name} value`);
  return Number(value);
}

export function parseReplayArgs(argv: readonly string[]): ReplayArgs {
  let journalPath = 'data/discovered-events.jsonl';
  let candlesDir = 'data/candles';
  let factsPath = '';
  let timeframe: Timeframe = 'minute';
  let aggregate = 5;
  let minLiquidityUsd = 1_000;
  let factsMaxAgeHours = 48;
  let factSelection: 'nearest' | 'latest' = 'nearest';
  let config: BacktestConfig = DEFAULT_CONFIG;
  let grid = false;
  const overrides: Partial<{ entryDelayMinutes: number; maxHoldHours: number; windowDays: number;
    slippageBps: number; feeBps: number; stopLossPct: number; takeProfitPct: number; positionUsd: number }> = {};
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    const value = (name: string): string => {
      const next = argv[++index];
      if (next === undefined) throw new Error(`Missing value for ${name}`);
      return next;
    };
    if (argument === '--journal-path') journalPath = value(argument);
    else if (argument === '--candles-dir') candlesDir = value(argument);
    else if (argument === '--facts-path') factsPath = value(argument);
    else if (argument === '--timeframe') timeframe = value(argument) as Timeframe;
    else if (argument === '--aggregate') aggregate = Number(value(argument));
    else if (argument === '--min-liquidity-usd') minLiquidityUsd = parseInteger(value(argument), argument);
    else if (argument === '--facts-max-age-hours') factsMaxAgeHours = parseInteger(value(argument), argument);
    else if (argument === '--fact-selection') {
      const v = value(argument);
      if (v !== 'nearest' && v !== 'latest') throw new Error('Invalid --fact-selection value');
      factSelection = v;
    }
    else if (argument === '--entry-delay-minutes') overrides.entryDelayMinutes = parseInteger(value(argument), argument);
    else if (argument === '--max-hold-hours') overrides.maxHoldHours = parseInteger(value(argument), argument);
    else if (argument === '--window-days') overrides.windowDays = parseInteger(value(argument), argument);
    else if (argument === '--slippage-bps') overrides.slippageBps = parseInteger(value(argument), argument);
    else if (argument === '--fee-bps') overrides.feeBps = parseInteger(value(argument), argument);
    else if (argument === '--stop-loss-pct') overrides.stopLossPct = parseInteger(value(argument), argument);
    else if (argument === '--take-profit-pct') overrides.takeProfitPct = parseInteger(value(argument), argument);
    else if (argument === '--position-usd') overrides.positionUsd = parseInteger(value(argument), argument);
    else if (argument === '--grid') grid = true;
    else throw new Error(`Unknown argument: ${argument}`);
  }
  if (journalPath.trim().length === 0 || candlesDir.trim().length === 0) {
    throw new Error('Invalid replay paths');
  }
  if (minLiquidityUsd > 100_000_000) throw new Error('Invalid min liquidity');
  // Default 720 (30 days) must stay inside the cap — replay deliberately
  // tolerates snapshot facts older than the live gate would accept.
  if (factsMaxAgeHours < 1 || factsMaxAgeHours > 720) throw new Error('Invalid facts max age');
  if (overrides.entryDelayMinutes !== undefined || overrides.maxHoldHours !== undefined ||
      overrides.windowDays !== undefined || overrides.slippageBps !== undefined ||
      overrides.feeBps !== undefined || overrides.stopLossPct !== undefined ||
      overrides.takeProfitPct !== undefined || overrides.positionUsd !== undefined) {
    config = {
      entryDelayMs: (overrides.entryDelayMinutes ?? 1) * 60_000,
      maxHoldMs: (overrides.maxHoldHours ?? 6) * 3_600_000,
      windowMs: (overrides.windowDays ?? 7) * 86_400_000,
      slippageBps: overrides.slippageBps ?? 100,
      feeBps: overrides.feeBps ?? 25,
      stopLossFraction: (overrides.stopLossPct ?? 35) / 100,
      takeProfitFraction: (overrides.takeProfitPct ?? 50) / 100,
      positionUsd: overrides.positionUsd ?? 100
    };
    if (config.stopLossFraction <= 0 || config.stopLossFraction >= 1 ||
        config.takeProfitFraction <= 0 || config.positionUsd < 1 || config.positionUsd > 100_000) {
      throw new Error('Invalid replay policy');
    }
  }
  return { journalPath, candlesDir, factsPath, timeframe, aggregate,
    minLiquidityUsd, factsMaxAgeHours, factSelection, config, grid };
}

function emit(value: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function safety(): Readonly<{
  readOnly: true; signingEnabled: false; transactionsSubmitted: 0;
  networkAccess: false; agentInvoked: false;
}> {
  return { readOnly: true, signingEnabled: false, transactionsSubmitted: 0,
    networkAccess: false, agentInvoked: false };
}

export async function runPaperReplay(args: ReplayArgs): Promise<void> {
  const store = new FileCandleStore(args.candlesDir, { timeframe: args.timeframe, aggregate: args.aggregate });
  const journalLines = (await readFile(args.journalPath, 'utf8')).split('\n')
    .filter((line) => line.trim().length > 0);
  const wantFacts = args.factsPath.trim().length > 0;
  const facts = wantFacts ? await loadMintFacts(args.factsPath) : new Map();
  const history = wantFacts && args.factSelection === 'nearest'
    ? await loadMintFactHistory(args.factsPath) : undefined;
  const options = {
    factsMaxAgeMs: args.factsMaxAgeHours * 3_600_000,
    minLiquidityUsd: args.minLiquidityUsd,
    decisionDelayMs: args.config.entryDelayMs,
    factSelection: args.factSelection
  };
  emit({
    mode: 'replay-start', journalLines: journalLines.length, factsLoaded: facts.size,
    grid: args.grid, minLiquidityUsd: args.minLiquidityUsd, factsMaxAgeHours: args.factsMaxAgeHours,
    factSelection: args.factSelection, caveats: CAVEATS, safety: safety()
  });
  if (args.grid) {
    const { gate, rows } = await replayPaperGrid(journalLines, store.provider(), args.config, facts, options,
      runPolicyGrid, history);
    emit({ mode: 'replay-gate', gate, safety: safety() });
    for (const row of rows as readonly { label?: string; policy?: unknown; summary?: unknown; analytics?: unknown; byDay?: unknown }[]) {
      emit({ mode: 'replay-grid-row', label: row.label, policy: row.policy, summary: row.summary,
        analytics: row.analytics, byDay: row.byDay });
    }
  } else {
    const result = await replayPaper(journalLines, store.provider(), args.config, facts, options, history);
    emit({ mode: 'replay-gate', gate: result.gate, safety: safety() });
    emit({ mode: 'replay-result', summary: result.summary, analytics: result.analytics,
      equity: result.equity, safety: safety() });
  }
  emit({ mode: 'replay-done', safety: safety() });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await runPaperReplay(parseReplayArgs(process.argv.slice(2)));
  } catch (error) {
    emit({ mode: 'replay-failed', error: error instanceof Error ? error.message : 'Unknown error' });
    process.exitCode = 1;
  }
}
