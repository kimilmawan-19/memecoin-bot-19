import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Candle } from '../src/backtest/candles.ts';
import {
  analyzeTrades, buildEquityCurve, dayBreakdown, memoizeProvider, runPolicyGrid,
  DEFAULT_POLICY_GRID, type LabeledPolicy
} from '../src/backtest/analytics.ts';
import {
  DEFAULT_CONFIG, runBacktest,
  type BacktestCandidate, type CandleProvider, type CandidateResult
} from '../src/backtest/replay.ts';
import { parseBacktestArgs } from '../src/run-backtest.ts';

const T0 = Date.UTC(2026, 9, 20, 0, 0, 0);
const POOL = '6EGfvDZzQHeeMuTEFErwpwKZmwXPFd6rWNXWHTSTpump';
const MINT = 'BS25eQTWCFzaqYGpeAuoDZaceS33zztBHLjKhQ1bpump';

function trade(overrides: Partial<CandidateResult>): CandidateResult {
  return {
    mint: MINT, pool: POOL, exitReason: 'STOP',
    entryTimeMs: T0, exitTimeMs: T0, entryPrice: 1, exitPrice: 1,
    returnPct: 0, pnlUsd: 0, holdMs: 0,
    ...overrides
  };
}

const candidate: BacktestCandidate = {
  mint: MINT, pool: POOL, sourceId: 'pumpfun', kind: 'PUMPSWAP_MIGRATED', occurredAtMs: T0
};

function series(count: number, stepMs: number,
  priceAt: (index: number) => { o: number; h: number; l: number; c: number }): Candle[] {
  return Array.from({ length: count }, (_, index) => {
    const p = priceAt(index);
    return { t: T0 + index * stepMs, o: p.o, h: p.h, l: p.l, c: p.c, v: 1 };
  });
}

test('equity curve orders trades by exit time, skips NO_DATA, and measures drawdown', () => {
  const { points, maxDrawdownUsd, finalEquityUsd } = buildEquityCurve([
    trade({ exitReason: 'TARGET', exitTimeMs: T0 + 3_000, pnlUsd: 50, returnPct: 50 }),
    trade({ exitReason: 'STOP', exitTimeMs: T0 + 1_000, pnlUsd: -30, returnPct: -30 }),
    trade({ exitReason: 'TARGET', exitTimeMs: T0 + 2_000, pnlUsd: 20, returnPct: 20 }),
    trade({ exitReason: 'NO_DATA', entryTimeMs: null, exitTimeMs: null,
      entryPrice: null, exitPrice: null, returnPct: null, pnlUsd: null, holdMs: null })
  ]);
  assert.deepEqual(points.map((p) => [p.t, p.equityUsd]),
    [[T0 + 1_000, -30], [T0 + 2_000, -10], [T0 + 3_000, 40]]);
  assert.equal(maxDrawdownUsd, 30);
  assert.equal(finalEquityUsd, 40);
});

test('trade analytics: profit factor, expectancy, resolved vs early-exit split', () => {
  const stats = analyzeTrades([
    trade({ exitReason: 'TARGET', returnPct: 10, pnlUsd: 10, holdMs: 2_000 }),
    trade({ exitReason: 'TARGET', returnPct: 30, pnlUsd: 30, holdMs: 4_000 }),
    trade({ exitReason: 'STOP', returnPct: -15, pnlUsd: -15, holdMs: 2_000 }),
    trade({ exitReason: 'DATA_END', returnPct: 5, pnlUsd: 5, holdMs: 6_000 })
  ]);
  assert.equal(stats.trades, 4);
  assert.equal(stats.resolvedTrades, 3);
  assert.equal(stats.earlyExitTrades, 1);
  assert.equal(stats.avgWinPct, 15);
  assert.equal(stats.avgLossPct, -15);
  assert.equal(stats.profitFactor, 3); // grossWin 45 / grossLoss 15
  assert.equal(stats.expectancyUsd, 7.5);
  assert.equal(stats.avgHoldMs, 3_500);
  // no trade exceeds the clamp here, so winsorized mirrors the raw math
  assert.equal(stats.winsorizedAvgReturnPct, 7.5); // (10+30-15+5)/4
  assert.equal(stats.profitFactorWinsorized, 3);
});

test('winsorized grid metrics tame the sub-sen print that corrupts raw mean/PF', () => {
  const stats = analyzeTrades([
    trade({ exitReason: 'TARGET', returnPct: 700_000, pnlUsd: 70_000 }),   // one absurd print
    trade({ exitReason: 'TARGET', returnPct: 10, pnlUsd: 1 }),
    trade({ exitReason: 'STOP', returnPct: -100, pnlUsd: -1 }),
    trade({ exitReason: 'STOP', returnPct: -100, pnlUsd: -1 })
  ]);
  assert.ok(stats.profitFactor !== null && stats.profitFactor > 35_000); // raw PF swamped by the print
  assert.equal(stats.profitFactorWinsorized, 5.05); // clamped (1000+10)/(|-100|+|-100|)
  assert.equal(stats.winsorizedAvgReturnPct, 202.5); // (1000+10-100-100)/4
});

test('profit factor is null when there are no losing trades (Infinity is not JSON-safe)', () => {
  assert.equal(analyzeTrades([
    trade({ exitReason: 'TARGET', returnPct: 10, pnlUsd: 10 })
  ]).profitFactor, null);
  const empty = analyzeTrades([]);
  assert.equal(empty.trades, 0);
  assert.equal(empty.profitFactor, null);
  assert.equal(empty.expectancyUsd, 0);
});

test('dayBreakdown routes unknown mints and clamps winsorized per-day metrics', () => {
  const rows = dayBreakdown([
    trade({ mint: MINT, returnPct: 1_500, pnlUsd: 15 }),
    trade({ mint: MINT, returnPct: -50, pnlUsd: -5 }),
    trade({ mint: MINT, returnPct: 10, pnlUsd: 1 }),
    trade({ mint: 'UnknownMint1111111111111111111111111111', returnPct: -120, pnlUsd: -2 })
  ], new Map([[MINT, '2026-10-20']]));
  assert.deepEqual(rows.map((r) => r.day), ['2026-10-20', 'unknown']);
  const day = rows[0];
  assert.equal(day.trades, 3);
  assert.equal(day.winRate, 2 / 3);
  assert.equal(day.medianReturnPct, 10);
  assert.equal(day.winsorizedAvgReturnPct, (1_000 - 50 + 10) / 3); // 1500 clamped to 1000
  assert.equal(day.profitFactorWinsorized, 1_010 / 50);
  assert.equal(day.totalPnlUsd, 11);
  assert.equal(rows[1].profitFactorWinsorized, 0); // loss-only day -> 0, not null
});

test('grid rows break trades down by cohort occurrence day', async () => {
  const MINT2 = 'CZp6F9oXxyW1eHZUWPJvVm6awxYhgUrrhbCRa9ZKpump';
  const cand2: BacktestCandidate = {
    mint: MINT2, pool: MINT2, sourceId: 'pumpfun', kind: 'PUMPSWAP_MIGRATED', occurredAtMs: T0 + 86_400_000
  };
  // hourly candles rising steadily — both candidates end positive at max-hold
  const up = series(50, 3_600_000, (i) => {
    const p = 1 + i * 0.01;
    return { o: p, h: p * 1.001, l: p * 0.999, c: p };
  });
  const rows = await runPolicyGrid([candidate, cand2], { async candles() { return up; } }, DEFAULT_CONFIG, [
    { label: 'wide-24h', stopLossFraction: 0.5, takeProfitFraction: 0.5, maxHoldMs: 24 * 3_600_000 }
  ]);
  const byDay = rows[0].byDay;
  assert.deepEqual(byDay.map((d) => d.day), ['2026-10-20', '2026-10-21']);
  for (const d of byDay) {
    assert.equal(d.trades, 1);
    assert.equal(d.winRate, 1);
    assert.equal(d.profitFactorWinsorized, null); // no losing trades that day
    assert.ok(d.medianReturnPct > 0);
  }
});

test('replay now exposes per-trade entry and exit timestamps', async () => {
  const candles = series(5, 60_000, (index) =>
    index === 0 ? { o: 1, h: 1, l: 1, c: 1 } : { o: 1, h: 2.5, l: 0.95, c: 2 });
  const { results } = await runBacktest([candidate], { async candles() { return candles; } });
  assert.equal(results[0].exitReason, 'TARGET');
  assert.equal(results[0].entryTimeMs, T0 + 60_000);
  assert.equal(results[0].exitTimeMs, T0 + 60_000); // hit inside the entry candle
});

test('runPolicyGrid differentiates exit policies over one memoized candle read', async () => {
  const longSeries = series(25, 3_600_000, (index) =>
    index === 0 ? { o: 1, h: 1, l: 1, c: 1 } : { o: 1, h: 2.5, l: 0.9, c: 2 });
  let underlyingCalls = 0;
  const counting: CandleProvider = {
    async candles() { underlyingCalls++; return longSeries; }
  };
  const policies: LabeledPolicy[] = [
    { label: 'quick-target', stopLossFraction: 0.35, takeProfitFraction: 0.5, maxHoldMs: 6 * 3_600_000 },
    { label: 'moon-hold', stopLossFraction: 0.35, takeProfitFraction: 1.5, maxHoldMs: 12 * 3_600_000 }
  ];
  const rows = await runPolicyGrid([candidate], counting, DEFAULT_CONFIG, policies);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].summary.exitReasons.TARGET, 1);
  assert.equal(rows[1].summary.exitReasons.MAX_HOLD, 1);
  // Same fetch window across both passes -> the store is read exactly once.
  assert.equal(underlyingCalls, 1);
  assert.equal(rows[1].analytics.resolvedTrades, 1);
});

test('the default grid is complete, unique, and handles missing data honestly', async () => {
  assert.equal(DEFAULT_POLICY_GRID.length, 8);
  assert.equal(new Set(DEFAULT_POLICY_GRID.map((p) => p.label)).size, 8);
  const rows = await runPolicyGrid([candidate], { async candles() { return []; } }, DEFAULT_CONFIG);
  assert.equal(rows.length, 8);
  for (const row of rows) {
    assert.equal(row.summary.noData, 1);
    assert.equal(row.summary.simulated, 0);
    assert.equal(row.equity.finalEquityUsd, 0);
  }
  await assert.rejects(runPolicyGrid([candidate], { async candles() { return []; } },
    DEFAULT_CONFIG, []), /Invalid policy grid/);
  await assert.rejects(runPolicyGrid([candidate], { async candles() { return []; } },
    DEFAULT_CONFIG, [
      { label: 'dup', stopLossFraction: 0.3, takeProfitFraction: 0.5, maxHoldMs: 3_600_000 },
      { label: 'dup', stopLossFraction: 0.4, takeProfitFraction: 0.5, maxHoldMs: 3_600_000 }
    ]), /Invalid policy grid/);
});

test('memoizeProvider caches successes but propagates and retries failures', async () => {
  const good = series(3, 60_000, () => ({ o: 1, h: 1, l: 1, c: 1 }));
  let calls = 0;
  const flaky: CandleProvider = {
    async candles() {
      calls++;
      if (calls === 1) throw new Error('store hiccup');
      return good;
    }
  };
  const memo = memoizeProvider(flaky);
  await assert.rejects(memo.candles(POOL, 0, T0 + 1_000_000), /store hiccup/);
  const first = await memo.candles(POOL, 0, T0 + 1_000_000);
  const second = await memo.candles(POOL, 0, T0 + 1_000_000);
  assert.equal(first.length, 3);
  assert.equal(second.length, 3);
  assert.equal(calls, 2); // failure not cached; success cached on call 2, hit on 3rd
});

test('backtest CLI accepts --grid and --equity-path', () => {
  const defaults = parseBacktestArgs([]);
  assert.equal(defaults.grid, false);
  assert.equal(defaults.equityPath, '');
  const grid = parseBacktestArgs(['--grid', '--equity-path', 'data\\equity.json']);
  assert.equal(grid.grid, true);
  assert.equal(grid.equityPath, 'data\\equity.json');
});
