import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gateCandidates, replayPaper, replayPaperGrid } from '../src/backtest/paper-replay.ts';
import { DEFAULT_CONFIG } from '../src/backtest/replay.ts';
import type { BacktestCandidate, Candle } from '../src/backtest/candles.ts';
import type { CandleProvider } from '../src/backtest/replay.ts';
import type { MintFact } from '../src/enrichment/mint-facts.ts';
import { parseReplayArgs } from '../src/paper-replay.ts';

const base = Date.parse('2026-10-20T00:00:00.000Z');

function candidate(mint: string, pool: string, extra: Partial<BacktestCandidate> = {}): BacktestCandidate {
  return { mint, pool, sourceId: 'pumpfun', kind: 'PUMPSWAP_MIGRATED',
    occurredAtMs: base, ...extra };
}

// Real, valid addresses (decode to exactly 32 bytes) taken from journal data.
const PASSING = candidate('BS25eQTWCFzaqYGpeAuoDZaceS33zztBHLjKhQ1bpump', '6qFN7wzuR4W91gsbRQ3C7kgyqCTjAVfHn9dgdMYmRaYR');
const NOFACT = candidate('7SnjesJnJKzQWwNkLkUSPQfnzoxJ1A6XQn5wvp3mpump', '8NhkT23EwAJDPvr8wb9nafqFJEp1MMi8X3GSd2zdK3qx');
const LOWLIQ = candidate('F7q6cGpDRHewRpbGJ5P6e5pd1KGhv9gMbEYMmHPEpump', '2U6332TSJtwMKJG4P6yU63bQLxrDC3b9DEszXnhe7PXU');
const ACTIVE = candidate('2iZops5bYz9LR5gGNdHKQ5GR9uCrqAh4e4DXnXz1pump', '5eFaWy2cF7ugQnQV4JmXQXcN7p9ctz49in1sRTcxAegw');
const COLUMNS = candidate('AquPvxdqcx1JRGZGFTtLsUfdwCGfpvYKaUVDRUNpump', '3PMJg86hX5gDqAqLwFGRQufdMRauE79SYNaA7Fdy6HFs',
  { mintAuthorityRevoked: true, freezeAuthorityRevoked: true });
const STALE = candidate('F2mrcqUA6K3VMBiAuqqDDaHmzY8Yw9SaPiTr2A9Npump', 'EAnNH9yr86yrdcjpa1fyfuV2Wdo7TTaqELFGqpqLGLAP');

const candidates = [PASSING, NOFACT, LOWLIQ, ACTIVE, COLUMNS, STALE];

function fact(mint: string, overrides: Partial<MintFact> = {}): MintFact {
  return { v: 1, mint, pool: null, source: 'rpc+gt',
    fetchedAt: new Date(base + 3_600_000).toISOString(),
    mintAuthorityRevoked: true, freezeAuthorityRevoked: true, liquidityUsd: 5_000, ...overrides };
}

const factsMap = new Map<string, MintFact>([
  [PASSING.mint, fact(PASSING.mint)],
  [LOWLIQ.mint, fact(LOWLIQ.mint, { liquidityUsd: 50 })],
  [ACTIVE.mint, fact(ACTIVE.mint, { mintAuthorityRevoked: false })],
  // Fetched LONG before the decision time -> stale under the tiny maxAge.
  [STALE.mint, fact(STALE.mint, { fetchedAt: new Date(base - 40 * 3_600_000).toISOString() })]
]);

test('paper gate reproduces the live decision stack over mixed evidence states', () => {
  const { stats, passed } = gateCandidates(candidates, factsMap, {
    factsMaxAgeMs: 2 * 3_600_000, minLiquidityUsd: 1_000
  });
  assert.equal(stats.evaluated, 6);
  assert.equal(stats.pass, 1);
  assert.equal(stats.reject, 2);
  assert.equal(stats.unknown, 3);
  assert.deepEqual(stats.rejectReasons, { LIQUIDITY_BELOW_MINIMUM: 1, MINT_AUTHORITY_ACTIVE: 1 });
  // NOFACT and STALE both lack everything (3 unknowns each); COLUMNS has
  // authorities from journal columns, so only liquidity stays unknown.
  assert.deepEqual(stats.unknownReasons, {
    MINT_AUTHORITY_UNKNOWN: 2, FREEZE_AUTHORITY_UNKNOWN: 2, LIQUIDITY_UNKNOWN: 3
  });
  assert.deepEqual(stats.factUsage, {
    mode: 'latest', candidates: 6, used: 4, skippedBeyondSkew: 0, medianAbsSkewMs: null
  });
  assert.deepEqual(passed, [PASSING]);
});

test('nearest mode uses the entry-adjacent snapshot, not the week-later one', () => {
  // PASSING.mint was fetched +60s with tiny liquidity and +7d with big
  // liquidity: 'latest' would borrow the survivor (PASS), 'nearest' must use
  // the entry-time truth (REJECT below-minimum).
  const history = new Map([[PASSING.mint, [
    { ...fact(PASSING.mint, { liquidityUsd: 100 }),
      fetchedAt: new Date(base + 60_000).toISOString() },
    fact(PASSING.mint, { fetchedAt: new Date(base + 7 * 86_400_000).toISOString() })
  ].sort((a, b) => Date.parse(a.fetchedAt) - Date.parse(b.fetchedAt)) as unknown as MintFact[]]]);
  const nearestRun = gateCandidates([PASSING], factsMap, {
    factsMaxAgeMs: 48 * 3_600_000, minLiquidityUsd: 1_000, factSelection: 'nearest'
  }, history);
  assert.equal(nearestRun.stats.pass, 0);
  assert.deepEqual(nearestRun.stats.rejectReasons, { LIQUIDITY_BELOW_MINIMUM: 1 });
  assert.equal(nearestRun.stats.factUsage.mode, 'nearest');
  assert.equal(nearestRun.stats.factUsage.used, 1);
  assert.ok(nearestRun.stats.factUsage.medianAbsSkewMs !== null);
  assert.ok(nearestRun.stats.factUsage.medianAbsSkewMs < 3_600_000);
  // The same candidate under 'latest' would have PASSED via the +7d row:
  assert.equal(gateCandidates([PASSING], new Map([[PASSING.mint,
    fact(PASSING.mint)]]), { factsMaxAgeMs: 48 * 3_600_000, minLiquidityUsd: 1_000 }).stats.pass, 1);
});

test('nearest mode refuses to borrow far-future snapshots for old cohorts', () => {
  // Only snapshot for NOFACT.mint was fetched 10 days after the event.
  const history = new Map([[NOFACT.mint, [fact(NOFACT.mint, {
    fetchedAt: new Date(base + 10 * 86_400_000).toISOString()
  })] as unknown as MintFact[]]]);
  const run = gateCandidates([NOFACT], new Map(), {
    factsMaxAgeMs: 48 * 3_600_000, minLiquidityUsd: 1_000, factSelection: 'nearest'
  }, history);
  assert.equal(run.stats.unknown, 1);
  assert.equal(run.stats.factUsage.used, 0);
  assert.equal(run.stats.factUsage.skippedBeyondSkew, 1);
});

test('min-liquidity threshold turns the low-liquidity reject into a pass', () => {
  const { stats } = gateCandidates(candidates, factsMap, {
    factsMaxAgeMs: 2 * 3_600_000, minLiquidityUsd: 0
  });
  assert.equal(stats.pass, 2);
  assert.equal(stats.rejectReasons.LIQUIDITY_BELOW_MINIMUM, undefined);
});

function climbingSeries(): Candle[] {
  const candles: Candle[] = [];
  for (let i = 0; i <= 36; i++) {
    const price = i === 0 ? 1 : Math.min(1 + i * 0.05, 2.8);
    candles.push({ t: base + i * 300_000, o: price, h: price * 1.01, l: price * 0.99, c: price, v: 100 });
  }
  return candles;
}

function providerFor(series: Candle[]): CandleProvider {
  return {
    async candles() { return series; }
  };
}

function journalLines(): string[] {
  return candidates.map((c, i) => JSON.stringify({
    v: 1, kind: 'PUMPSWAP_MIGRATED', sourceId: 'pumpfun',
    mint: c.mint, pool: c.pool, slot: 100 + i,
    occurredAt: new Date(c.occurredAtMs).toISOString(),
    evidenceId: `solana:${'5'.repeat(80 + (i % 8))}:outer-1`,
    loggedAt: new Date(c.occurredAtMs).toISOString()
  }));
}

test('replayPaper trades ONLY gate-passed candidates', async () => {
  const result = await replayPaper(journalLines(), providerFor(climbingSeries()), DEFAULT_CONFIG,
    factsMap, { factsMaxAgeMs: 2 * 3_600_000, minLiquidityUsd: 1_000 });
  assert.equal(result.gate.pass, 1);
  assert.equal(result.summary.candidates, 1);
  assert.equal(result.summary.simulated, 1);
  assert.ok(result.summary.totalPnlUsd > 0);
  assert.equal(result.equity.points, 1);
  assert.ok(result.equity.finalEquityUsd > 0);
  assert.ok((result.summary.exitReasons.TARGET ?? 0) >= 1);
});

test('grid replay feeds the gate-passed universe to the policy runner', async () => {
  let seenCandidates = -1;
  const { gate, rows } = await replayPaperGrid(journalLines(), providerFor(climbingSeries()),
    DEFAULT_CONFIG, factsMap, { factsMaxAgeMs: 2 * 3_600_000, minLiquidityUsd: 1_000 },
    async (passed) => {
      seenCandidates = passed.length;
      return [{ label: 'stub', policy: {}, summary: {}, analytics: {}, equity: { points: [] } }];
    });
  assert.equal(seenCandidates, 1);
  assert.equal(gate.pass, 1);
  assert.equal(rows.length, 1);
});

test('replay CLI arguments fail closed and policy overrides rebuild config', () => {
  const defaults = parseReplayArgs([]);
  assert.equal(defaults.grid, false);
  assert.equal(defaults.minLiquidityUsd, 1_000);
  assert.equal(defaults.factsPath, '');
  assert.equal(defaults.factSelection, 'nearest');
  assert.equal(defaults.factsMaxAgeHours, 48);
  assert.throws(() => parseReplayArgs(['--min-liquidity-usd', '-5']), /Invalid --min-liquidity-usd value/);
  assert.throws(() => parseReplayArgs(['--fact-selection', 'sideways']), /Invalid --fact-selection value/);
  assert.throws(() => parseReplayArgs(['--nope']), /Unknown argument/);
  const tuned = parseReplayArgs(['--grid', '--stop-loss-pct', '20', '--facts-path', 'x.jsonl']);
  assert.equal(tuned.grid, true);
  assert.equal(tuned.config.stopLossFraction, 0.2);
  assert.equal(tuned.factsPath, 'x.jsonl');
});
