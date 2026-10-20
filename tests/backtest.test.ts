import assert from 'node:assert/strict';
import { test } from 'node:test';
import { candidatesFromJournal, validateCandles, type Candle } from '../src/backtest/candles.ts';
import { runBacktest, type BacktestCandidate, type CandleProvider } from '../src/backtest/replay.ts';

function assertClose(actual: number | null, expected: number, label: string): void {
  assert.ok(actual !== null && Number.isFinite(actual) &&
    Math.abs(actual - expected) < 1e-9, `${label}: ${actual} != ${expected}`);
}

const T0 = Date.UTC(2026, 9, 20, 0, 0, 0);
const POOL = '6EGfvDZzQHeeMuTEFErwpwKZmwXPFd6rWNXWHTSTpump';
const MINT_A = 'BS25eQTWCFzaqYGpeAuoDZaceS33zztBHLjKhQ1bpump';
const MINT_B = 'CWb9CCki9rhfNwUCgBcdcfnvUzrp3ceC66jhKADtpump';
const MINT_C = '42337hBrMRriLzin85WiKYzxn7f3LsSPfArrjST8766q';

function journalLine(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    v: 1, kind: 'PUMPSWAP_MIGRATED', sourceId: 'pumpfun',
    mint: MINT_A, pool: POOL, slot: 1,
    occurredAt: new Date(T0).toISOString(),
    evidenceId: `solana:${'5'.repeat(87)}:outer-2`,
    loggedAt: new Date(T0).toISOString(),
    ...overrides
  });
}

function candles(
  count: number,
  stepMs: number,
  priceAt: (index: number) => { o: number; h: number; l: number; c: number }
): Candle[] {
  return Array.from({ length: count }, (_, index) => {
    const p = priceAt(index);
    return { t: T0 + index * stepMs, o: p.o, h: p.h, l: p.l, c: p.c, v: 1 };
  });
}

function providerFor(series: readonly Candle[] | 'throws'): CandleProvider {
  return {
    async candles() {
      if (series === 'throws') throw new Error('network down');
      return series;
    }
  };
}

const candidate: BacktestCandidate = {
  mint: MINT_A, pool: POOL, sourceId: 'pumpfun', kind: 'PUMPSWAP_MIGRATED', occurredAtMs: T0
};

test('journal loader keeps only pool-bearing unique candidates and rejects malformed lines', () => {
  const loaded = candidatesFromJournal([
    '',
    journalLine({ kind: 'TOKEN_CREATED', pool: null }),
    journalLine({ mint: MINT_B }),
    journalLine({ mint: MINT_B }),
    journalLine({ mint: MINT_C, kind: 'RAYDIUM_POOL_CREATED', occurredAt: new Date(T0 + 1).toISOString() })
  ]);
  assert.deepEqual(loaded.map((value) => value.mint), [MINT_B, MINT_C]);
  assert.equal(loaded[0].pool, POOL);
  assert.throws(() => candidatesFromJournal(['broken{']), /Invalid journal line/);
  assert.throws(() => candidatesFromJournal([journalLine({ pool: 42 })]), /Invalid journal line/);
});

test('replay exits on take-profit after the entry candle with slippage and fees', async () => {
  const series = candles(10, 60_000, (index) => (
    index <= 2 ? { o: 1, h: 1, l: 1, c: 1 } : { o: 1, h: 2, l: 1, c: 2 }
  ));
  const { results, summary } = await runBacktest([candidate], providerFor(series));
  assert.equal(results[0].exitReason, 'TARGET');
  assert.equal(results[0].entryPrice, 1.01);
  assertClose(results[0].exitPrice, 1.515, 'exitPrice');
  assert.equal(results[0].holdMs, 2 * 60_000);
  assertClose(results[0].returnPct, 49.5, 'returnPct');
  assertClose(results[0].pnlUsd, 49.5, 'pnlUsd');
  assert.equal(summary.simulated, 1);
  assert.equal(summary.winRate, 1);
  assert.equal(summary.exitReasons.TARGET, 1);
});

test('replay treats same-candle stop and target as a stop (conservative)', async () => {
  const series = candles(5, 60_000, () => ({ o: 1, h: 2, l: 0.5, c: 1.9 }));
  const { results } = await runBacktest([candidate], providerFor(series));
  assert.equal(results[0].exitReason, 'STOP');
  assertClose(results[0].exitPrice, 1.01 * 0.65, 'exitPrice');
  assertClose(results[0].returnPct, -35.5, 'returnPct');
});

test('replay exits at close when max-hold deadline is reached', async () => {
  const series = candles(400, 60_000, () => ({ o: 1, h: 1, l: 1, c: 1 }));
  const { results } = await runBacktest([candidate], providerFor(series));
  assert.equal(results[0].exitReason, 'MAX_HOLD');
  assertClose(results[0].returnPct, (1 / 1.01 - 1 - 0.005) * 100, 'returnPct');
  assert.equal(results[0].holdMs, 6 * 60 * 60_000);
});

test('replay marks missing or failed candle data as NO_DATA without aborting', async () => {
  const empty = await runBacktest([candidate], providerFor([]));
  assert.equal(empty.results[0].exitReason, 'NO_DATA');
  assert.equal(empty.summary.noData, 1);
  assert.equal(empty.summary.simulated, 0);
  const failed = await runBacktest([candidate], providerFor('throws'));
  assert.equal(failed.results[0].exitReason, 'NO_DATA');
});

test('candle series validation rejects out-of-order or inconsistent candles', () => {
  assert.throws(
    () => validateCandles([
      { t: T0 + 60_000, o: 1, h: 1, l: 1, c: 1, v: 1 },
      { t: T0, o: 1, h: 1, l: 1, c: 1, v: 1 }
    ]),
    /Invalid candle series/
  );
  assert.throws(
    () => validateCandles([{ t: T0, o: 1, h: 0.5, l: 1, c: 1, v: 1 }]),
    /Invalid candle series/
  );
});
