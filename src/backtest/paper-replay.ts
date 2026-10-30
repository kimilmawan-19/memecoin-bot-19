// Unified paper replay: the journal's graduated candidates run through the
// REAL decision stack — sidecar facts -> risk gate (runCycle/assessRisk, the
// same functions the live stream uses) -> paper fills -> policy metrics and
// equity curve. Deterministic, offline, injectable; no LLM agent is invoked
// and no execution path exists (PASS only opens a paper position here).
import { candidatesFromJournal, type BacktestCandidate, type Candle } from './candles.ts';
import type { CandleProvider, BacktestConfig, CandidateResult, BacktestSummary } from './replay.ts';
import { runBacktest } from './replay.ts';
import { runCycle } from '../cycle.ts';
import { nearestFact, riskFromFacts, type MintFact } from '../enrichment/mint-facts.ts';
import type { CandidateSnapshot } from '../domain.ts';
import type { TradeAnalytics, EquityCurve } from './analytics.ts';
import { analyzeTrades, buildEquityCurve } from './analytics.ts';

// Only the hard-rejection reasons are counted for REJECT records; every
// REJECT record also carries trailing unknown reasons (by gate design) and
// those belong to the UNKNOWN histogram of the SAME record's leftovers.
const REJECT_REASON_NAMES: ReadonlySet<string> = new Set([
  'MINT_AUTHORITY_ACTIVE', 'FREEZE_AUTHORITY_ACTIVE', 'NO_LIQUIDITY', 'LIQUIDITY_BELOW_MINIMUM'
]);

export type FactUsage = Readonly<{
  mode: 'latest' | 'nearest';
  candidates: number;
  used: number;
  skippedBeyondSkew: number;
  medianAbsSkewMs: number | null;
}>;

export type GateStats = Readonly<{
  evaluated: number;
  pass: number;
  reject: number;
  unknown: number;
  rejectReasons: Readonly<Record<string, number>>;
  unknownReasons: Readonly<Record<string, number>>;
  factUsage: FactUsage;
}>;

export type FactHistory = ReadonlyMap<string, readonly MintFact[]>;

export type ReplayOptions = Readonly<{
  factsMaxAgeMs: number;
  minLiquidityUsd: number;
  // Delay between the graduation event and the gate decision (mirrors the
  // live stream, where the candidate is judged on arrival; +60s keeps it
  // aligned with the entry-candle convention of replay.ts).
  decisionDelayMs?: number;
  // 'nearest' (default when history is supplied): the snapshot fetched
  // closest to the decision time, rejected if |skew| > factsMaxAgeMs — old
  // cohorts genuinely lack entry-time data and must read as UNKNOWN.
  // 'latest': carry-forward merged view — descriptive statistics only.
  factSelection?: 'latest' | 'nearest';
}>;

export type FilteredCandidates = Readonly<{ stats: GateStats; passed: readonly BacktestCandidate[] }>;

// The gate runs at decisionTime = occurrence + delay. In 'nearest' mode the
// fact used is the snapshot closest to decisionTime; in 'latest' mode it is
// the merged carry-forward view (survivorship-biased for old cohorts — the
// mode choice is reported in every stats object so readers cannot forget it).
export function gateCandidates(
  candidates: readonly BacktestCandidate[],
  facts: ReadonlyMap<string, MintFact>,
  options: ReplayOptions,
  history?: FactHistory
): FilteredCandidates {
  const decisionDelayMs = options.decisionDelayMs ?? 60_000;
  const mode = options.factSelection ?? (history ? 'nearest' : 'latest');
  const rejectReasons: Record<string, number> = {};
  const unknownReasons: Record<string, number> = {};
  const passed: BacktestCandidate[] = [];
  const skews: number[] = [];
  let used = 0;
  let skippedBeyondSkew = 0;
  let pass = 0;
  let reject = 0;
  let unknown = 0;
  for (const candidate of candidates) {
    const decisionTimeMs = candidate.occurredAtMs + decisionDelayMs;
    let chosen: MintFact | undefined;
    if (mode === 'nearest' && history) {
      const nearest = nearestFact(history.get(candidate.mint), decisionTimeMs, options.factsMaxAgeMs);
      if (nearest) { chosen = nearest.fact; used++; skews.push(nearest.skewMs); }
      else if (history.get(candidate.mint)?.length) skippedBeyondSkew++;
    } else {
      chosen = facts.get(candidate.mint);
      if (chosen) used++;
    }
    const enriched = riskFromFacts(
      chosen,
      {
        mintAuthorityRevoked: candidate.mintAuthorityRevoked,
        freezeAuthorityRevoked: candidate.freezeAuthorityRevoked
      },
      decisionTimeMs,
      options.factsMaxAgeMs
    );
    const snapshot: CandidateSnapshot = {
      mint: candidate.mint,
      observedAt: new Date(decisionTimeMs).toISOString(),
      source: 'solana',
      risk: {
        mintAuthorityRevoked: enriched.mintAuthorityRevoked,
        freezeAuthorityRevoked: enriched.freezeAuthorityRevoked,
        liquidityUsd: enriched.liquidityUsd
      }
    };
    const [record] = runCycle([snapshot], new Date(decisionTimeMs), {
      minLiquidityUsd: options.minLiquidityUsd
    });
    if (record.gate.status === 'PASS') {
      pass++;
      passed.push(candidate);
      continue;
    }
    if (record.gate.status === 'REJECT') {
      reject++;
      for (const reason of record.gate.reasons) {
        if (REJECT_REASON_NAMES.has(reason)) rejectReasons[reason] = (rejectReasons[reason] ?? 0) + 1;
      }
    } else {
      unknown++;
      for (const reason of record.gate.reasons) {
        if (reason.endsWith('_UNKNOWN') || reason === 'STALE_OR_INVALID_OBSERVATION') {
          unknownReasons[reason] = (unknownReasons[reason] ?? 0) + 1;
        }
      }
    }
  }
  const sortedSkews = skews.sort((a, b) => a - b);
  const factUsage: FactUsage = {
    mode, candidates: candidates.length, used, skippedBeyondSkew,
    medianAbsSkewMs: sortedSkews.length > 0 ? sortedSkews[Math.floor(sortedSkews.length / 2)] : null
  };
  return {
    stats: { evaluated: candidates.length, pass, reject, unknown, rejectReasons, unknownReasons, factUsage },
    passed
  };
}

export type PaperReplayResult = Readonly<{
  gate: GateStats;
  summary: BacktestSummary;
  analytics: TradeAnalytics;
  // Cumulative realized-PnL curve (starts at 0), matching buildEquityCurve.
  equity: Readonly<{ points: number; finalEquityUsd: number; maxDrawdownUsd: number }>;
  results: readonly CandidateResult[];
}>;

export async function replayPaper(
  journalLines: readonly string[],
  provider: CandleProvider,
  config: BacktestConfig,
  facts: ReadonlyMap<string, MintFact>,
  options: ReplayOptions,
  history?: FactHistory
): Promise<PaperReplayResult> {
  const candidates = candidatesFromJournal(journalLines);
  const filtered = gateCandidates(candidates, facts, options, history);
  const { results, summary } = await runBacktest(filtered.passed, provider, config);
  const analytics = analyzeTrades(results);
  const curve: EquityCurve = buildEquityCurve(results);
  return {
    gate: filtered.stats,
    summary,
    analytics,
    equity: {
      points: curve.points.length,
      finalEquityUsd: curve.finalEquityUsd,
      maxDrawdownUsd: curve.maxDrawdownUsd
    },
    results
  };
}

export type GridReplayResult = Readonly<{
  gate: GateStats;
  rows: readonly unknown[];
}>;

// Same gate filter, but every labeled policy is compared over the PASS
// universe (memoized provider keeps it to one store read per pool).
export async function replayPaperGrid(
  journalLines: readonly string[],
  provider: CandleProvider,
  config: BacktestConfig,
  facts: ReadonlyMap<string, MintFact>,
  options: ReplayOptions,
  gridRunner: (
    candidates: readonly BacktestCandidate[],
    provider: CandleProvider,
    config: BacktestConfig
  ) => Promise<readonly unknown[]>,
  history?: FactHistory
): Promise<GridReplayResult> {
  const candidates = candidatesFromJournal(journalLines);
  const filtered = gateCandidates(candidates, facts, options, history);
  const rows = await gridRunner(filtered.passed, provider, config);
  return { gate: filtered.stats, rows };
}

export type { Candle };
