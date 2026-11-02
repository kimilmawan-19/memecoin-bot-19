import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { candidatesFromJournal, type Candle } from '../src/backtest/candles.ts';
import { FileCandleStore } from '../src/backtest/candle-store.ts';
import { GeckoTerminalClient, parseOhlcvPayload } from '../src/backtest/gecko.ts';
import { harvestWindows, windowsFromCandidates, type HarvestGecko } from '../src/backtest/harvest.ts';
import { runBacktest, DEFAULT_CONFIG } from '../src/backtest/replay.ts';
import { parseHarvestArgs } from '../src/harvest-candles.ts';
import { parseBacktestArgs } from '../src/run-backtest.ts';

const T0 = Date.UTC(2026, 9, 20, 0, 0, 0);
const STEP = 300_000; // five minutes
const POOL = '6EGfvDZzQHeeMuTEFErwpwKZmwXPFd6rWNXWHTSTpump';
const POOL_B = 'CZp6F9oXxyW1eHZUWPJvVm6awxYhgUrrhbCRa9ZKpump';
const MINT = 'BS25eQTWCFzaqYGpeAuoDZaceS33zztBHLjKhQ1bpump';

function series(from: number, count: number, price = 1): Candle[] {
  return Array.from({ length: count }, (_, index) => ({
    t: from + index * STEP, o: price, h: price, l: price, c: price, v: 1
  }));
}

async function withStore(
  run: (dir: string, store: FileCandleStore) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'candlestore-test-'));
  try {
    await run(dir, new FileCandleStore(dir, { timeframe: 'minute', aggregate: 5 }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

class FakeGecko implements HarvestGecko {
  requests: Array<{ pool: string; before?: number; limit?: number }> = [];
  private readonly byPool: ReadonlyMap<string, readonly Candle[]>;
  private readonly behavior: 'ok' | 'missing' | 'throws';

  constructor(
    byPool: ReadonlyMap<string, readonly Candle[]>,
    behavior: 'ok' | 'missing' | 'throws' = 'ok'
  ) {
    this.byPool = byPool;
    this.behavior = behavior;
  }

  async fetchOhlcv(
    pool: string, _timeframe: 'minute' | 'hour' | 'day', _aggregate: number,
    query: { beforeTimestampSec?: number; limit?: number } = {}
  ) {
    this.requests.push({ pool, before: query.beforeTimestampSec, limit: query.limit });
    if (this.behavior === 'throws') throw new Error('transport boom');
    if (this.behavior === 'missing') return { status: 'missing' } as const;
    const all = this.byPool.get(pool) ?? [];
    const limit = query.limit ?? 1_000;
    const beforeMs = query.beforeTimestampSec === undefined
      ? Number.POSITIVE_INFINITY
      : query.beforeTimestampSec * 1000;
    const eligible = all.filter((candle) => candle.t < beforeMs);
    return { status: 'ok', candles: eligible.slice(-limit) } as const;
  }
}

test('parseOhlcvPayload normalizes, sorts, and dedupes rows', () => {
  const parsed = parseOhlcvPayload({
    data: { attributes: { ohlcv: [
      [String((T0 + STEP) / 1000), '1', '2', '0.5', '1.5', '10'],
      [String(T0 / 1000), 1, 1, 1, 1, 1],
      [String(T0 / 1000), 2, 2, 2, 2, 2]
    ] } }
  });
  assert.deepEqual(parsed.map((candle) => candle.t), [T0, T0 + STEP]);
  assert.equal(parsed[0].o, 2); // later duplicate row wins
  assert.equal(parsed[1].v, 10);
});

test('parseOhlcvPayload rejects malformed payloads fail-closed', () => {
  assert.throws(() => parseOhlcvPayload({}), /GeckoTerminal response malformed/);
  assert.throws(() => parseOhlcvPayload({ data: { attributes: { ohlcv: [['1', '2']] } } }),
    /GeckoTerminal response malformed/);
  assert.throws(() => parseOhlcvPayload({ data: { attributes: { ohlcv: [['abc', '1', '1', '1', '1', '1']] } } }),
    /GeckoTerminal response malformed/);
});

test('parseOhlcvPayload accepts the live ohlcv_list key with numeric rows', () => {
  const parsed = parseOhlcvPayload({
    data: { type: 'ohlcv_request_response', attributes: { ohlcv_list: [
      [1792548600, 2.01e-6, 2.01e-6, 2.0e-6, 2.0e-6, 0.037],
      [1792548300, 2.0e-6, 2.02e-6, 1.99e-6, 2.01e-6, 0.02]
    ] } }
  });
  assert.deepEqual(parsed.map((candle) => candle.t), [1792548300 * 1000, 1792548600 * 1000]);
  assert.equal(parsed[1].o, 2.01e-6);
});

test('gecko client validates urls and rejects untrusted inputs', () => {
  const client = new GeckoTerminalClient({ fetcher: async () => {
    throw new Error('unused');
  } });
  assert.match(client.buildUrl(POOL, 'minute', 5, {}),
    /^https:\/\/api\.geckoterminal\.com\/api\/v2\/networks\/solana\/pools\//);
  assert.throws(() => client.buildUrl('bad-pool!', 'minute', 5, {}), /Invalid pool address/);
  assert.throws(() => client.buildUrl(POOL, 'minute', 7, {}), /Invalid candle timeframe/);
  assert.throws(() => client.buildUrl(POOL, 'minute', 5, { limit: 5000 }), /Invalid candle page size/);
  assert.throws(() => client.buildUrl(POOL, 'minute', 5, { beforeTimestampSec: -1 }),
    /Invalid candle cursor timestamp/);
});

test('gecko client paces requests to the configured rate', async () => {
  let clock = 0;
  const fetchTimes: number[] = [];
  const client = new GeckoTerminalClient({
    fetcher: async () => {
      fetchTimes.push(clock);
      return { status: 200, json: async () => ({ data: { attributes: { ohlcv: [] } } }) };
    },
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    requestsPerMinute: 30
  });
  await client.fetchOhlcv(POOL, 'minute', 5);
  await client.fetchOhlcv(POOL, 'minute', 5);
  assert.deepEqual(fetchTimes, [0, 2_000]);
});

test('gecko client treats 404 as missing and retries transient statuses', async () => {
  let clock = 0;
  let calls = 0;
  const client = new GeckoTerminalClient({
    fetcher: async () => {
      calls++;
      if (calls === 1) return { status: 404, json: async () => ({}) };
      if (calls <= 3) return { status: 429, json: async () => ({}) };
      return {
        status: 200,
        json: async () => ({
          data: { attributes: { ohlcv: [[String(T0 / 1000), '1', '1', '1', '1', '1']] } }
        })
      };
    },
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    requestsPerMinute: 30
  });
  assert.deepEqual(await client.fetchOhlcv(POOL, 'minute', 5), { status: 'missing' });
  const ok = await client.fetchOhlcv(POOL, 'minute', 5);
  assert.equal(ok.status, 'ok');
  const exhausted = new GeckoTerminalClient({
    fetcher: async () => ({ status: 500, json: async () => ({}) }),
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    maxRetries: 2
  });
  await assert.rejects(exhausted.fetchOhlcv(POOL, 'minute', 5), /after retries/);
});

test('file candle store roundtrips candles and metadata', async () => {
  await withStore(async (dir, store) => {
    const merged = await store.merge(POOL, series(T0, 5));
    assert.equal(merged.length, 5);
    assert.deepEqual(await store.load(POOL), series(T0, 5));
    // Overlapping incoming rows win per timestamp.
    await store.merge(POOL, [{ t: T0 + 2 * STEP, o: 9, h: 9, l: 9, c: 9, v: 1 }]);
    const reloaded = await store.load(POOL);
    assert.equal(reloaded[2].o, 9);
    assert.equal(reloaded.length, 5);

    await store.writeMeta({
      pool: POOL, timeframe: 'minute', aggregate: 5,
      oldestT: T0, newestT: T0 + 4 * STEP, missing: false, exhausted: false,
      lastHarvestAt: new Date(T0).toISOString()
    });
    const meta = await store.readMeta(POOL);
    assert.equal(meta?.newestT, T0 + 4 * STEP);
    assert.equal(meta?.exhausted, false);
    assert.equal(await store.readMeta(POOL_B), null);
    assert.throws(() => new FileCandleStore('', { timeframe: 'minute', aggregate: 5 }),
      /Invalid candle directory/);
    assert.throws(() => new FileCandleStore(dir, { timeframe: 'minute', aggregate: 7 }),
      /Invalid candle timeframe or aggregate/);
  });
});

test('store provider filters the window and fails closed on corrupt cache', async () => {
  await withStore(async (dir, store) => {
    await store.merge(POOL, series(T0, 10));
    const provider = store.provider();
    const window = await provider.candles(POOL, T0 + 3 * STEP, T0 + 5 * STEP);
    assert.deepEqual(window.map((candle) => candle.t), [T0 + 3 * STEP, T0 + 4 * STEP, T0 + 5 * STEP]);
    assert.deepEqual(await provider.candles('nonsense', T0, T0 + STEP), []);
    assert.deepEqual(await provider.candles(POOL_B, T0, T0 + STEP), []);

    await writeFile(join(dir, POOL, 'minute5-candles.jsonl'), 'not-a-candle\n', 'utf8');
    await assert.rejects(store.load(POOL), /Invalid candle series/);
    assert.deepEqual(await provider.candles(POOL, T0, T0 + STEP), []);
  });
});

test('windowsFromCandidates groups by pool at the earliest event', () => {
  const windows = windowsFromCandidates([
    { mint: MINT, pool: POOL, sourceId: 'p', kind: 'k', occurredAtMs: T0 + STEP },
    { mint: MINT, pool: POOL, sourceId: 'p', kind: 'k', occurredAtMs: T0 },
    { mint: MINT, pool: POOL_B, sourceId: 'p', kind: 'k', occurredAtMs: T0 + 2 * STEP }
  ], STEP * 40);
  assert.equal(windows.length, 2);
  assert.equal(windows[0].pool, POOL);
  assert.equal(windows[0].sinceMs, T0);
  assert.equal(windows[0].untilMs, T0 + STEP * 40);
  assert.throws(() => windowsFromCandidates([], 0), /Invalid harvest horizon/);
});

test('harvest walks pages back to the window start and records once', async () => {
  await withStore(async (_dir, store) => {
    const gecko = new FakeGecko(new Map([[POOL, series(T0, 22)]]));
    const logs: Record<string, unknown>[] = [];
    const windows = [{ pool: POOL, sinceMs: T0 + 5 * STEP, untilMs: T0 + 35 * STEP }];
    const counts = await harvestWindows(
      { store, gecko, now: () => T0 + 21 * STEP, log: (entry) => { logs.push(entry); } },
      windows,
      { pageLimit: 2, maxPagesPerPool: 50, refreshIntervalMs: 3_600_000, missingRecheckMs: 3_600_000, minPoolAgeMs: 0 }
    );
    assert.equal(counts.fetched, 1);
    assert.equal(counts.pages, 9); // pages [20,21], [18,19] ... [4,5]
    const loaded = await store.load(POOL);
    assert.equal(loaded.length, 18);
    assert.equal(loaded[0].t, T0 + 4 * STEP);
    assert.equal((await store.readMeta(POOL))?.missing, false);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].mode, 'harvest-pool');
    // Open window harvested recently: skipped without touching the network.
    const second = await harvestWindows(
      { store, gecko, now: () => T0 + 21 * STEP + 60_000 },
      windows,
      { pageLimit: 2, maxPagesPerPool: 50, refreshIntervalMs: 3_600_000, missingRecheckMs: 3_600_000, minPoolAgeMs: 0 }
    );
    assert.equal(second.skipped, 1);
    assert.equal(gecko.requests.length, 9);
  });
});

test('harvest skips fully covered closed windows and respects missing recheck', async () => {
  await withStore(async (_dir, store) => {
    await store.merge(POOL, series(T0, 41));
    await store.writeMeta({
      pool: POOL, timeframe: 'minute', aggregate: 5,
      oldestT: T0, newestT: T0 + 40 * STEP, missing: false, exhausted: false,
      lastHarvestAt: new Date(T0).toISOString()
    });
    const gecko = new FakeGecko(new Map());
    const counts = await harvestWindows(
      { store, gecko, now: () => T0 + 40 * STEP },
      [{ pool: POOL, sinceMs: T0 + 5 * STEP, untilMs: T0 + 35 * STEP }],
      { pageLimit: 2, maxPagesPerPool: 5, refreshIntervalMs: 1, missingRecheckMs: 1, minPoolAgeMs: 0 }
    );
    assert.equal(counts.skipped, 1);
    assert.equal(gecko.requests.length, 0);

    const missingGecko = new FakeGecko(new Map(), 'missing');
    const missingCounts = await harvestWindows(
      { store, gecko: missingGecko, now: () => T0 + 40 * STEP },
      [{ pool: POOL_B, sinceMs: T0, untilMs: T0 + 30 * STEP }],
      { pageLimit: 2, maxPagesPerPool: 5, refreshIntervalMs: 1, missingRecheckMs: 24 * 3_600_000, minPoolAgeMs: 0 }
    );
    assert.equal(missingCounts.missing, 1);
    assert.equal((await store.readMeta(POOL_B))?.missing, true);
    const recheck = await harvestWindows(
      { store, gecko: missingGecko, now: () => T0 + 41 * STEP },
      [{ pool: POOL_B, sinceMs: T0, untilMs: T0 + 30 * STEP }],
      { pageLimit: 2, maxPagesPerPool: 5, refreshIntervalMs: 1, missingRecheckMs: 24 * 3_600_000, minPoolAgeMs: 0 }
    );
    assert.equal(recheck.skipped, 1);
    assert.equal(missingGecko.requests.length, 1);
  });
});

test('harvest failures never corrupt existing cache or meta', async () => {
  await withStore(async (_dir, store) => {
    await store.merge(POOL, series(T0, 6));
    const gecko = new FakeGecko(new Map(), 'throws');
    const logs: Record<string, unknown>[] = [];
    const counts = await harvestWindows(
      { store, gecko, now: () => T0, log: (entry) => { logs.push(entry); } },
      [{ pool: POOL, sinceMs: T0 - 40 * STEP, untilMs: T0 + 30 * STEP }],
      { pageLimit: 2, maxPagesPerPool: 5, refreshIntervalMs: 0, missingRecheckMs: 0, minPoolAgeMs: 0 }
    );
    assert.equal(counts.failed, 1);
    assert.deepEqual(await store.load(POOL), series(T0, 6));
    assert.equal(logs[0]?.mode, 'harvest-failed');
    assert.equal(logs[0]?.reason, 'transport boom');

    const freshGecko = new FakeGecko(new Map(), 'throws');
    const freshCounts = await harvestWindows(
      { store, gecko: freshGecko, now: () => T0 },
      [{ pool: POOL_B, sinceMs: T0, untilMs: T0 + STEP }],
      { pageLimit: 2, maxPagesPerPool: 5, refreshIntervalMs: 0, missingRecheckMs: 0, minPoolAgeMs: 0 }
    );
    assert.equal(freshCounts.failed, 1);
    assert.equal(await store.readMeta(POOL_B), null);
  });
});

test('end-to-end offline: journal plus cached cache candle store yields replay result', async () => {
  await withStore(async (dir, store) => {
    const candles = series(T0, 8, 1).map((candle, index) => index === 2
      ? { ...candle, h: 1, l: 0.5, c: 0.6 }
      : candle);
    await store.merge(POOL, candles);
    const journalLine = JSON.stringify({
      v: 1, kind: 'PUMPSWAP_MIGRATED', sourceId: 'pumpfun',
      mint: MINT, pool: POOL, occurredAt: new Date(T0).toISOString()
    });
    const candidates = candidatesFromJournal([journalLine]);
    const { summary } = await runBacktest(candidates, store.provider(), DEFAULT_CONFIG);
    assert.equal(summary.simulated, 1);
    assert.equal(summary.noData, 0);
    assert.equal(summary.exitReasons.STOP, 1);

    const missing = candidatesFromJournal([JSON.stringify({
      v: 1, kind: 'PUMPSWAP_MIGRATED', sourceId: 'pumpfun',
      mint: MINT, pool: POOL_B, occurredAt: new Date(T0).toISOString()
    })]);
    const missingRun = await runBacktest(missing, store.provider(), DEFAULT_CONFIG);
    assert.equal(missingRun.summary.noData, 1);
  });
});

test('harvest defers pools younger than the minimum pool age', async () => {
  await withStore(async (_dir, store) => {
    const gecko = new FakeGecko(new Map([[POOL, series(T0, 10)]]));
    const counts = await harvestWindows(
      { store, gecko, now: () => T0 + 3_600_000 },
      [{ pool: POOL, sinceMs: T0, untilMs: T0 + 7 * 86_400_000 }],
      { pageLimit: 50, maxPagesPerPool: 5, refreshIntervalMs: 0, missingRecheckMs: 0, minPoolAgeMs: 24 * 3_600_000 }
    );
    assert.equal(counts.skipped, 1);
    assert.equal(gecko.requests.length, 0);
    assert.equal(await store.readMeta(POOL), null);
  });
});

test('harvest marks never-coverable pools exhausted and skips them forever', async () => {
  await withStore(async (_dir, store) => {
    // Provider history starts 10 intervals after the event: the window head
    // can never be covered, so after one short page the pool is exhausted.
    const gecko = new FakeGecko(new Map([[POOL, series(T0 + 10 * STEP, 5)]]));
    const counts = await harvestWindows(
      { store, gecko, now: () => T0 + 2 * 86_400_000 },
      [{ pool: POOL, sinceMs: T0, untilMs: T0 + 7 * 86_400_000 }],
      { pageLimit: 2, maxPagesPerPool: 50, refreshIntervalMs: 24 * 3_600_000, missingRecheckMs: 0, minPoolAgeMs: 24 * 3_600_000 }
    );
    assert.equal(counts.fetched, 1);
    const meta = await store.readMeta(POOL);
    assert.equal(meta?.exhausted, true);
    assert.equal(meta?.newestT, T0 + 14 * STEP);
    assert.equal(gecko.requests.length, 3);
    const again = await harvestWindows(
      { store, gecko, now: () => T0 + 3 * 86_400_000 },
      [{ pool: POOL, sinceMs: T0, untilMs: T0 + 7 * 86_400_000 }],
      { pageLimit: 2, maxPagesPerPool: 50, refreshIntervalMs: 24 * 3_600_000, missingRecheckMs: 0, minPoolAgeMs: 24 * 3_600_000 }
    );
    assert.equal(again.skipped, 1);
    assert.equal(gecko.requests.length, 3);
  });
});

test('harvest and backtest CLI argument parsing stays strict', () => {
  const defaults = parseHarvestArgs([]);
  assert.equal(defaults.aggregate, 5);
  assert.equal(defaults.requestsPerMinute, 25);
  assert.equal(defaults.refreshHours, 24);
  assert.equal(defaults.minPoolAgeHours, 24);
  assert.equal(defaults.dryRun, false);
  assert.equal(defaults.deadlineMinutes, 0);
  assert.equal(parseHarvestArgs(['--deadline-minutes', '150']).deadlineMinutes, 150);
  assert.throws(() => parseHarvestArgs(['--deadline-minutes', '1441']), /Invalid harvest arguments/);
  assert.equal(defaults.priority, 'oldest');
  assert.equal(parseHarvestArgs(['--priority', 'recent']).priority, 'recent');
  assert.throws(() => parseHarvestArgs(['--priority', 'newest']), /Invalid --priority value/);
  assert.throws(() => parseHarvestArgs(['--aggregate', '7']), /Invalid harvest arguments/);
  assert.throws(() => parseHarvestArgs(['--requests-per-minute', '31']), /Invalid harvest arguments/);
  assert.throws(() => parseHarvestArgs(['--nope']), /Unknown argument/);
  const backtest = parseBacktestArgs(['--stop-loss-pct', '25', '--max-hold-hours', '3']);
  assert.equal(backtest.config.stopLossFraction, 0.25);
  assert.equal(backtest.config.maxHoldMs, 3 * 3_600_000);
  assert.throws(() => parseBacktestArgs(['--stop-loss-pct', 'abc']), /invalid backtest arguments|Missing value/);
});

test('harvest stops at its wall-clock deadline before requesting anything', async () => {
  await withStore(async (_dir, store) => {
    const gecko = new FakeGecko(new Map());
    const logs: Array<Record<string, unknown>> = [];
    const windows = [
      { pool: POOL, sinceMs: T0 - 3 * 86_400_000, untilMs: T0 - 2 * 86_400_000 },
      { pool: POOL_B, sinceMs: T0 - 3 * 86_400_000, untilMs: T0 - 2 * 86_400_000 }
    ];
    const counts = await harvestWindows(
      { store, gecko, now: () => T0, log: async (entry) => { logs.push(entry); } },
      windows,
      {
        pageLimit: 1_000, maxPagesPerPool: 2, refreshIntervalMs: 86_400_000,
        missingRecheckMs: 86_400_000, minPoolAgeMs: 86_400_000,
        deadlineMs: T0 - 1 // already past when the first window is reached
      }
    );
    assert.equal(gecko.requests.length, 0, 'deadline must stop the loop before any fetch');
    assert.deepEqual(counts, { fetched: 0, skipped: 0, missing: 0, failed: 0, pages: 0 });
    assert.equal(logs.length, 1);
    assert.equal(logs[0].mode, 'harvest-deadline');
    assert.equal(logs[0].stoppedBeforePool, POOL);
  });
});

test('windowsFromCandidates recent priority flips cohort order without touching coverage', () => {
  const day = 86_400_000;
  const oldPool = { mint: MINT, pool: POOL, sourceId: 'pumpfun', kind: 'PUMPSWAP_MIGRATED' as const, occurredAtMs: T0 - 10 * day };
  const midPool = { mint: MINT, pool: POOL_B, sourceId: 'pumpfun', kind: 'PUMPSWAP_MIGRATED' as const, occurredAtMs: T0 - 5 * day };
  const base = windowsFromCandidates([oldPool, midPool], 7 * day);
  assert.equal(base[0].pool, POOL, 'default stays oldest-first for the backfill path');
  const recent = windowsFromCandidates([oldPool, midPool], 7 * day, 'recent');
  assert.deepEqual(recent.map((w) => w.pool), [POOL_B, POOL]);
  // same windows, same until-horizon — only the queue order changed
  assert.deepEqual(recent.map((w) => w.untilMs).sort(), base.map((w) => w.untilMs).sort());
});
