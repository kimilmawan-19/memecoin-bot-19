import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_COHORT_OPTIONS, buildCohortRows, featureCohort, labelCohort
} from '../src/backtest/cohorts.ts';
import { BASELINE_RULES, evaluateCohorts } from '../src/backtest/evaluate.ts';
import type { BacktestCandidate, Candle } from '../src/backtest/candles.ts';

const MINT = 'BS25eQTWCFzaqYGpeAuoDZaceS33zztBHLjKhQ1bpump';
const POOL = '6qFN7wzuR4W91gsbRQ3C7kgyqCTjAVfHn9dgdMYmRaYR';
const OCCURRED = 1792600000000;

function candidate(extra: Partial<BacktestCandidate> = {}): BacktestCandidate {
  return { mint: MINT, pool: POOL, sourceId: 'pumpfun', kind: 'PUMPSWAP_MIGRATED', occurredAtMs: OCCURRED, ...extra };
}

// 600 five-minute bars (~50h): entry close 100 at t0+300k; closes 110 for the
// first 101 bars then 90; high spike 125 at bar 50, low spike 80 at bar 100;
// volume 10 per bar until bar 500, then zero (72-bar dead run -> death).
function syntheticSeries(): Candle[] {
  const candles: Candle[] = [];
  for (let i = 0; i < 600; i++) {
    const t = OCCURRED + 300_000 + i * 300_000;
    const close = i <= 100 ? 110 : 90;
    candles.push({
      t, o: close, c: close,
      h: i === 50 ? 125 : close,
      l: i === 100 ? 80 : close,
      v: i >= 500 ? 0 : 10
    });
  }
  return candles;
}

test('labels follow entry convention, horizon resolution, excursions and death runs', () => {
  const series = syntheticSeries();
  const label = labelCohort(candidate(), series);
  assert.equal(label.entryTimeMs, OCCURRED + 300_000);
  assert.equal(label.entryPrice, 110);
  // Entry close is 110 (bar 0); h24 close still 90 by bar 288 -> -18.18%.
  assert.equal(Math.round((label.returns.h24 as number) * 100) / 100, -18.18);
  assert.equal(label.resolved.h24, true);
  assert.equal(label.resolved.h48, true);
  assert.equal(label.resolved.d7, false);
  assert.equal(label.returns.d7, null);
  // peak 110 -> trough 90 = -18.18 drawdown; MFE +13.64%, MAE -27.27% vs 110.
  assert.equal(Math.round((label.maxDrawdownPct as number) * 100) / 100, -18.18);
  assert.equal(Math.round((label.mfePct as number) * 100) / 100, 13.64);
  assert.equal(Math.round((label.maePct as number) * 100) / 100, -27.27);
  const expectedDeath = series[500].t;
  assert.equal(label.deathTimeMs, expectedDeath);
  assert.equal(label.diedBefore48h, expectedDeath <= OCCURRED + 48 * 3_600_000);
});

test('labels degrade to nulls without candles or observations', () => {
  const label = labelCohort(candidate(), []);
  assert.equal(label.entryPrice, null);
  assert.equal(label.returns.h24, null);
  assert.equal(label.resolved.h24, false);
  assert.equal(label.mfePct, null);
  assert.equal(label.diedBefore48h, null);
});

test('features summarize volumes, first-6h return, hour and authority passthrough', () => {
  const series = syntheticSeries();
  const label = labelCohort(candidate({ mintAuthorityRevoked: true, freezeAuthorityRevoked: false }), series);
  const features = featureCohort(candidate({ mintAuthorityRevoked: true, freezeAuthorityRevoked: false }), series, label);
  assert.equal(features.firstHourVolume, 12 * 10);
  assert.equal(features.nextSixHourVolume, 72 * 10);
  assert.equal(features.volumeDecayRatio, 1);
  assert.equal(Math.round((features.first6hReturnPct as number) * 100) / 100, 0);
  assert.equal(features.occurredHourUtc, new Date(OCCURRED).getUTCHours());
  assert.equal(features.mintAuthorityRevoked, true);
  assert.equal(features.freezeAuthorityRevoked, false);

  const unknown = featureCohort(candidate(), series, label);
  assert.equal(unknown.mintAuthorityRevoked, null);
});

test('buildCohortRows reads every pool through the injected source', async () => {
  const series = syntheticSeries();
  const POOL2 = '8NhkT23EwAJDPvr8wb9nafqFJEp1MMi8X3GSd2zdK3qx';
  const rows = await buildCohortRows([candidate(), candidate({ pool: POOL2 })], {
    async candles(pool: string) {
      return pool === POOL ? series : [];
    }
  }, DEFAULT_COHORT_OPTIONS);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].label.bars, 600);
  assert.equal(rows[1].label.bars, 0);
  assert.equal(rows[1].label.entryPrice, null);
});

test('walk-forward evaluation computes honest metrics over resolved rows only', () => {
  const mk = (overrides: {
    occurredAtMs?: number; entry?: boolean; h24?: number | null; resolved?: boolean;
    died?: boolean | null; revoked?: boolean | null;
  }) => ({
    mint: MINT, pool: POOL, sourceId: 'pumpfun',
    occurredAtMs: overrides.occurredAtMs ?? OCCURRED,
    label: {
      entryTimeMs: overrides.entry === false ? null : OCCURRED + 300_000,
      entryPrice: overrides.entry === false ? null : 100,
      observedUntilMs: OCCURRED + 30 * 3_600_000,
      bars: 100,
      returns: { h24: overrides.h24 ?? null, h48: null, d7: null },
      resolved: { h24: overrides.resolved === true, h48: false, d7: false },
      maxDrawdownPct: -10, mfePct: 20, maePct: -20, deathTimeMs: null,
      diedBefore48h: overrides.died ?? null
    },
    features: {
      sourceId: 'pumpfun', kind: 'PUMPSWAP_MIGRATED',
      occurredHourUtc: new Date(overrides.occurredAtMs ?? OCCURRED).getUTCHours(),
      firstHourVolume: 10, nextSixHourVolume: 10, volumeDecayRatio: 1,
      first6hReturnPct: 5, mintAuthorityRevoked: overrides.revoked ?? null,
      freezeAuthorityRevoked: null
    }
  });
  const rows = [
    mk({ h24: 10, resolved: true, died: false, revoked: true }),
    mk({ h24: -30, resolved: true, died: true }),
    mk({ resolved: false, died: false })
  ];
  const report = evaluateCohorts(rows, BASELINE_RULES, 'h24', 2.5);
  const all = report.rules.find((rule) => rule.rule === 'enter-all');
  assert.ok(all);
  assert.deepEqual(
    { entered: all.entered, resolved: all.resolved, unresolved: all.unresolved, winRate: all.winRate, gross: all.grossExpectancyPct, net: all.netExpectancyPct, pf: all.profitFactor, death: all.deathRate48h },
    { entered: 3, resolved: 2, unresolved: 1, winRate: 50, gross: -10, net: -12.5, pf: 0.3333, death: 33.3333 }
  );
  const revoked = report.rules.find((rule) => rule.rule === 'mint-authority-revoked');
  assert.ok(revoked);
  assert.deepEqual({ entered: revoked.entered, resolved: revoked.resolved, winRate: revoked.winRate, pf: revoked.profitFactor },
    { entered: 1, resolved: 1, winRate: 100, pf: null });
  // day breakdown only covers resolved rows, one bucket for the same day
  assert.equal(report.byDay.length, 1);
  assert.equal(report.byDay[0].rows, 2);
  assert.equal(report.resolved, 2);
});
