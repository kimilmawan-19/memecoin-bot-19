import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_COHORT_OPTIONS, buildCohortRows, featureCohort, labelCohort, type CohortRow
} from '../src/backtest/cohorts.ts';
import { BASELINE_RULES, evaluateCohorts } from '../src/backtest/evaluate.ts';
import type { MintFact } from '../src/enrichment/mint-facts.ts';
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

function mk(overrides: {
  occurredAtMs?: number; entry?: boolean; h24?: number | null; resolved?: boolean;
  died?: boolean | null; revoked?: boolean | null;
  entry2H24?: number | null; entry2Resolved?: boolean; liquidityUsd?: number | null;
  freezeRevoked?: boolean | null;
}): CohortRow {
  return {
    mint: MINT, pool: POOL, sourceId: 'pumpfun',
    occurredAtMs: overrides.occurredAtMs ?? OCCURRED,
    label: {
      entryTimeMs: overrides.entry === false ? null : OCCURRED + 300_000,
      entryPrice: overrides.entry === false ? null : 100,
      observedUntilMs: OCCURRED + 30 * 3_600_000,
      bars: 100,
      returns: { h24: overrides.h24 ?? null, h48: null, d7: null },
      resolved: { h24: overrides.resolved === true, h48: false, d7: false },
      entry2: {
        timeMs: OCCURRED + 6 * 3_600_000 + 300_000,
        price: 110,
        returns: { h24: overrides.entry2H24 ?? null, h48: null },
        resolved: { h24: overrides.entry2Resolved === true, h48: false }
      },
      maxDrawdownPct: -10, mfePct: 20, maePct: -20, deathTimeMs: null,
      diedBefore48h: overrides.died ?? null
    },
    features: {
      sourceId: 'pumpfun', kind: 'PUMPSWAP_MIGRATED',
      occurredHourUtc: new Date(overrides.occurredAtMs ?? OCCURRED).getUTCHours(),
      firstHourVolume: 10, nextSixHourVolume: 10, volumeDecayRatio: 1,
      first6hReturnPct: 5, coverage2to6h: null,
      mintAuthorityRevoked: overrides.revoked ?? null,
      freezeAuthorityRevoked: overrides.freezeRevoked ?? null,
      liquidityUsd: overrides.liquidityUsd ?? null,
      factSource: null
    }
  };
}

test('walk-forward evaluation computes honest metrics over resolved rows only', () => {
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

test('entry2 labels measure lagged returns from the 6h momentum moment', () => {
  const candles: Candle[] = [];
  for (let i = 0; i <= 360; i++) {
    const close = i === 0 ? 100 : i <= 72 ? 110 : i <= 144 ? 150 : 60;
    candles.push({ t: OCCURRED + 300_000 + i * 300_000, o: close, h: close, l: close, c: close, v: 10 });
  }
  const label = labelCohort(candidate(), candles);
  assert.equal(label.entryPrice, 100);
  assert.equal(label.entry2.price, 110);
  assert.equal(label.entry2.timeMs, OCCURRED + 300_000 + 72 * 300_000);
  assert.equal(Math.round((label.returns.h24 as number) * 100) / 100, -40);
  assert.equal(Math.round((label.entry2.returns.h24 as number) * 100) / 100, -45.45);
  assert.equal(label.entry2.resolved.h48, false);
  assert.equal(label.entry2.returns.h48, null);
});

test('death detector fires on missing-bar runs and ignores data tails', () => {
  const bars: Candle[] = [];
  const bar = (i: number): Candle => ({
    t: OCCURRED + 300_000 + i * 300_000, o: 1, h: 1, l: 1, c: 1, v: 5
  });
  for (let i = 0; i < 48; i++) bars.push(bar(i));
  for (let i = 128; i < 158; i++) bars.push(bar(i)); // 80-slot hole from slot 48
  const label = labelCohort(candidate(), bars);
  assert.equal(label.deathTimeMs, OCCURRED + 300_000 + 48 * 300_000);
  assert.equal(label.diedBefore48h, true);

  const tailOnly: Candle[] = [];
  for (let i = 0; i < 48; i++) tailOnly.push(bar(i));
  const tailLabel = labelCohort(candidate(), tailOnly);
  assert.equal(tailLabel.deathTimeMs, null);
  assert.equal(tailLabel.diedBefore48h, null);
});

test('winsorized expectancy and profit factor tame sub-sen entry outliers', () => {
  const rows = [
    mk({ h24: 10, resolved: true }),
    mk({ h24: -30, resolved: true }),
    mk({ h24: 5000, resolved: true })
  ];
  const report = evaluateCohorts(rows, [{ name: 'enter-all', predicate: () => true }], 'h24', 2.5, 1000);
  const all = report.rules[0];
  assert.equal(all.grossExpectancyPct, 1660);
  assert.equal(all.winsorizedExpectancyPct, 326.6667);
  assert.equal(all.netWinsorizedExpectancyPct, 324.1667);
  assert.equal(all.profitFactor, 167);
  assert.equal(all.profitFactorWinsorized, 33.6667);
});

test('sixHours rules resolve on lagged labels only, never on occurrence returns', () => {
  const rows = [
    mk({ resolved: true, h24: -40, entry2Resolved: true, entry2H24: -5 }),
    mk({ resolved: true, h24: -90 }),
    mk({ resolved: false })
  ];
  const lagged: typeof BASELINE_RULES[number] = {
    name: 'always', predicate: () => true, entryMode: 'sixHours'
  };
  const report = evaluateCohorts(rows, [{ name: 'enter-all', predicate: () => true }, lagged], 'h24');
  assert.equal(report.rules[0].resolved, 2);
  assert.equal(report.rules[0].grossExpectancyPct, -65);
  assert.equal(report.rules[1].entryMode, 'sixHours');
  assert.equal(report.rules[1].resolved, 1);
  assert.equal(report.rules[1].grossExpectancyPct, -5);
});

test('buildCohortRows joins the mint-facts sidecar: fresh facts fill authorities and liquidity', async () => {
  const series = syntheticSeries();
  const nowMs = Date.parse('2026-10-28T12:00:00.000Z');
  const MINTX = '7SnjesJnJKzQWwNkLkUSPQfnzoxJ1A6XQn5wvp3mpump';
  const fresh: MintFact = {
    v: 1, mint: MINT, pool: POOL, source: 'rpc+gt',
    fetchedAt: new Date(nowMs - 3_600_000).toISOString(),
    mintAuthorityRevoked: true, freezeAuthorityRevoked: true, liquidityUsd: 2_500
  };
  const rows = await buildCohortRows(
    [candidate(), { mint: MINTX, pool: POOL, sourceId: 'pumpfun', kind: 'PUMPSWAP_MIGRATED', occurredAtMs: OCCURRED }],
    { async candles() { return series; } },
    DEFAULT_COHORT_OPTIONS,
    { map: new Map<string, MintFact>([[MINT, fresh]]), nowMs, maxAgeMs: 48 * 3_600_000 }
  );
  assert.equal(rows[0].features.mintAuthorityRevoked, true);
  assert.equal(rows[0].features.freezeAuthorityRevoked, true);
  assert.equal(rows[0].features.liquidityUsd, 2_500);
  assert.equal(rows[0].features.factSource, 'rpc+gt');
  assert.equal(rows[1].features.mintAuthorityRevoked, null);
  assert.equal(rows[1].features.liquidityUsd, null);
  assert.equal(rows[1].features.factSource, null);

  // A stale snapshot never leaks into the cohort: authorities and liquidity
  // fall back to the (absent) event evidence, i.e. UNKNOWN.
  const staleRows = await buildCohortRows([candidate()], { async candles() { return series; } },
    DEFAULT_COHORT_OPTIONS, {
      map: new Map<string, MintFact>([[MINT, { ...fresh, fetchedAt: new Date(nowMs - 100 * 3_600_000).toISOString() }]]),
      nowMs, maxAgeMs: 48 * 3_600_000
    });
  assert.equal(staleRows[0].features.mintAuthorityRevoked, null);
  assert.equal(staleRows[0].features.liquidityUsd, null);
});

test('nearest selection joins the entry-adjacent snapshot, not the merged latest view', async () => {
  const series = syntheticSeries();
  const near: MintFact = {
    v: 1, mint: MINT, pool: POOL, source: 'rpc+gt',
    fetchedAt: new Date(OCCURRED + 2 * 3_600_000).toISOString(),
    mintAuthorityRevoked: true, freezeAuthorityRevoked: true, liquidityUsd: 120
  };
  const later: MintFact = {
    ...near, fetchedAt: new Date(OCCURRED + 7 * 86_400_000).toISOString(), liquidityUsd: 2_500
  };
  const history = new Map([[MINT, [near, later]]]);
  // the merged 'latest' map deliberately holds the +7d survivor: nearest mode
  // must ignore it and read the +2h entry-adjacent truth (120, below min).
  const rows = await buildCohortRows([candidate()], { async candles() { return series; } },
    DEFAULT_COHORT_OPTIONS, {
      map: new Map<string, MintFact>([[MINT, later]]),
      nowMs: Date.parse('2026-12-01T00:00:00.000Z'), maxAgeMs: 48 * 3_600_000,
      selection: 'nearest', history
    });
  assert.equal(rows[0].features.liquidityUsd, 120);
  assert.equal(rows[0].features.mintAuthorityRevoked, true);
  // with ONLY the week-later snapshot available, nearest refuses to borrow it
  const farRows = await buildCohortRows([candidate()], { async candles() { return series; } },
    DEFAULT_COHORT_OPTIONS, {
      map: new Map<string, MintFact>([[MINT, later]]),
      nowMs: Date.parse('2026-12-01T00:00:00.000Z'), maxAgeMs: 48 * 3_600_000,
      selection: 'nearest', history: new Map([[MINT, [later]]])
    });
  assert.equal(farRows[0].features.liquidityUsd, null);
  assert.equal(farRows[0].features.mintAuthorityRevoked, null);
});

test('liquidity baseline rules filter cohorts on sidecar facts only', () => {
  const rows = [
    mk({ h24: 10, resolved: true, liquidityUsd: 2_500, revoked: true, freezeRevoked: true }),
    mk({ h24: -30, resolved: true, liquidityUsd: 10 }),
    mk({ h24: 20, resolved: true })
  ];
  const rules = BASELINE_RULES.filter((rule) =>
    rule.name === 'enter-all' || rule.name === 'liquidity-ge-1k' || rule.name === 'revoked-and-liquid');
  const report = evaluateCohorts(rows, rules, 'h24');
  assert.equal(report.rules[0].entered, 3);
  assert.equal(report.rules[1].entered, 1); // only the 2.5k pool
  assert.equal(report.rules[1].grossExpectancyPct, 10);
  assert.equal(report.rules[2].entered, 1); // revoked AND liquid
});
