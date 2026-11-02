import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildQaReport } from '../src/backtest/qa.ts';
import type { PoolHarvestMeta } from '../src/backtest/candle-store.ts';
import type { Candle } from '../src/backtest/candles.ts';
import { parseQaArgs } from '../src/qa-report.ts';
import { parseEvalArgs } from '../src/model-eval.ts';

const MINT = 'BS25eQTWCFzaqYGpeAuoDZaceS33zztBHLjKhQ1bpump';
const MINT2 = '7SnjesJnJKzQWwNkLkUSPQfnzoxJ1A6XQn5wvp3mpump';
const P_FETCHED = '6qFN7wzuR4W91gsbRQ3C7kgyqCTjAVfHn9dgdMYmRaYR';
const P_MISSING = '8NhkT23EwAJDPvr8wb9nafqFJEp1MMi8X3GSd2zdK3qx';
const P_EXHAUSTED = '2U6332TSJtwMKJG4P6yU63bQLxrDC3b9DEszXnhe7PXU';
const P_YOUNG = '5eFaWy2cF7ugQnQV4JmXQXcN7p9ctz49in1sRTcxAegw';
const P_ABSENT = 'Dui4U4TMjvVAothMCy1UjoCsSM3LmTjT7X7ZbCA6iTcn';

const NOW = 1792700000000; // chosen so P_YOUNG is <24h and the rest older

function journalLine(pool: string | null, mint: string, occurredISO: string, index: number,
  authorities?: Readonly<{ mintAuthorityRevoked?: boolean }>): string {
  return JSON.stringify({
    v: 1, kind: pool === null ? 'TOKEN_CREATED' : 'PUMPSWAP_MIGRATED', sourceId: 'pumpfun',
    mint, pool, slot: 460000000 + index, occurredAt: occurredISO,
    evidenceId: `solana:${'5'.repeat(80 + (index % 8))}:outer-0`, loggedAt: occurredISO,
    ...(authorities ?? {})
  });
}

const DAY1 = '2026-10-21T09:00:00.000Z';
const DAY1_LATE = '2026-10-21T22:30:00.000Z';
const YOUNG = new Date(NOW - 3 * 3_600_000).toISOString();

const lines = [
  journalLine(null, MINT, DAY1, 0),
  journalLine(P_FETCHED, MINT, DAY1, 1, { mintAuthorityRevoked: true }),
  journalLine(P_MISSING, MINT, DAY1_LATE, 2),
  journalLine(P_EXHAUSTED, MINT, DAY1, 3),
  journalLine(P_YOUNG, MINT2, YOUNG, 4),
  journalLine(P_ABSENT, MINT2, DAY1, 5)
];

function meta(pool: string): PoolHarvestMeta | null {
  const base = { pool, timeframe: 'minute' as const, aggregate: 5, oldestT: null, newestT: null, lastHarvestAt: DAY1 };
  if (pool === P_MISSING) return { ...base, missing: true, exhausted: false };
  if (pool === P_EXHAUSTED) return { ...base, missing: false, exhausted: true, oldestT: 1, newestT: 2 };
  if (pool === P_FETCHED) return { ...base, missing: false, exhausted: false, oldestT: 1, newestT: 2 };
  return null;
}

// Five bars spanning a 6-bar window -> one hole (t2 missing).
function holedSeries(): Candle[] {
  const start = Date.parse(DAY1);
  const offsets = [0, 300_000, 600_000, 1_200_000, 1_500_000];
  return offsets.map((offset) => ({ t: start + offset, o: 1, h: 1, l: 1, c: 1, v: 1 }));
}

test('qa report summarizes wake bias, continuity gaps and harvest reconciliation', async () => {
  const report = await buildQaReport({
    journalLines: lines,
    nowMs: NOW,
    listPools: async () => [P_FETCHED],
    loadCandles: async (pool) => (pool === P_FETCHED ? holedSeries() : []),
    readMeta: async (pool) => meta(pool)
  }, { intervalMs: 300_000, minPoolAgeMs: 24 * 3_600_000 });

  assert.equal(report.journal.events, 6);
  assert.deepEqual(report.journal.kinds, { TOKEN_CREATED: 1, PUMPSWAP_MIGRATED: 5 });
  assert.equal(report.journal.hourHistogramUtc[9], 4);
  assert.equal(report.journal.hourHistogramUtc[22], 1);
  assert.equal(report.journal.days.length, 2);
  const day1 = report.journal.days.find((d) => d.day === '2026-10-21');
  assert.ok(day1);
  assert.equal(day1.events, 5);
  assert.equal(day1.activeHours, 2);

  assert.equal(report.candidates.distinctPools, 5);
  assert.equal(report.continuity.cachedPools, 1);
  assert.equal(report.continuity.medianCoveragePct, 83.33);
  assert.equal(report.continuity.poolsWithHoles, 1);
  assert.equal(report.continuity.totalHoleBars, 1);

  assert.deepEqual(
    {
      fetched: report.reconciliation.fetched,
      exhausted: report.reconciliation.exhausted,
      missing: report.reconciliation.missingIndexed,
      young: report.reconciliation.youngNotYetHarvested,
      absent: report.reconciliation.absentNoMeta
    },
    { fetched: 1, exhausted: 1, missing: 1, young: 1, absent: 1 }
  );
  assert.deepEqual(report.reconciliation.absentCandidatePools, [P_ABSENT]);
});

test('qa and eval argument parsing fail closed on invalid input', () => {
  assert.doesNotThrow(() => parseQaArgs([]));
  assert.throws(() => parseQaArgs(['--probe-failed', '51']), /Invalid probe cap/);
  assert.throws(() => parseQaArgs(['--requests-per-minute', '0']), /Invalid probe rate/);
  assert.throws(() => parseQaArgs(['--timeframe', 'week']), /Invalid candle timeframe/);
  assert.throws(() => parseQaArgs(['--nope']), /Unknown argument/);
  assert.deepEqual(parseQaArgs([]).probeFailed, 0);
  assert.throws(() => parseEvalArgs(['--horizon', 'h99']), /Invalid eval horizon/);
  assert.throws(() => parseEvalArgs(['--net-cost-bps', '-5']), /Invalid net cost/);
  assert.equal(parseEvalArgs([]).factsPath, '');
  assert.equal(parseEvalArgs([]).factsMaxAgeHours, 48);
  assert.throws(() => parseEvalArgs(['--facts-max-age-hours', '999']), /Invalid facts max age/);
  assert.equal(parseEvalArgs(['--horizon', 'd7', '--net-cost-bps', '0']).horizon, 'd7');
  assert.equal(parseEvalArgs(['--facts-path', 'data/mint-facts.jsonl']).factsPath, 'data/mint-facts.jsonl');
  assert.equal(parseEvalArgs([]).factSelection, 'nearest');
  assert.equal(parseEvalArgs(['--fact-selection', 'latest']).factSelection, 'latest');
  assert.throws(() => parseEvalArgs(['--fact-selection', 'sideways']), /Invalid --fact-selection value/);
});
