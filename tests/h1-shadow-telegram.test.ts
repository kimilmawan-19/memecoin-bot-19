import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createTelegramNotifierFromEnv, escapeHtml, formatEntryMessage, formatExitMessage,
  TelegramNotifier
} from '../src/notifications/telegram.ts';
import {
  decodeBase58, encodeBase58, generateBurnerKeypair, initOrLoadBurnerWallet, loadBurnerSigner
} from '../src/wallet/burner.ts';
import { JupiterSwapV2Client, USDC_MINT, WSOL_MINT } from '../src/providers/jupiter/swap-v2.ts';
import {
  DEFAULT_SHADOW_CONFIG, initialShadowState, ShadowTraderEngine,
  type ClosedShadowTrade, type ShadowStateDocument
} from '../src/shadow/engine.ts';

const SAMPLE_MINT = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const SAMPLE_MINT_2 = '9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E';
const SAMPLE_POOL = '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2';

test('TelegramNotifier sends escaped HTML, cancels error streams, and never leaks bot token', async () => {
  const token = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ_12345678';
  const chatId = '-100987654321';
  let capturedUrl = '';
  let capturedBody = '';
  const okNotifier = new TelegramNotifier({
    botToken: token,
    chatId,
    fetcher: async (input, init) => {
      capturedUrl = String(input);
      capturedBody = String(init?.body ?? '');
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });

  const entryHtml = formatEntryMessage({
    mode: 'SHADOW',
    mint: SAMPLE_MINT,
    pool: SAMPLE_POOL,
    liquidityUsd: 42_500,
    solAmount: 0.02,
    usdAmount: 3,
    priceImpactBps: 45,
    router: 'metis',
    openCount: 1,
    maxConcurrent: 3,
    walletPublicKey: SAMPLE_MINT_2
  });
  await okNotifier.sendHtml(entryHtml);
  assert.equal(capturedUrl.includes(token), true);
  assert.match(capturedBody, /GMGN Chart/);
  assert.match(capturedBody, /GMGN Wallet/);
  assert.equal(escapeHtml('<script>"&'), '&lt;script&gt;&quot;&amp;');

  let canceled = false;
  const badStream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); },
    cancel() { canceled = true; }
  });
  const failingNotifier = new TelegramNotifier({
    botToken: token,
    chatId,
    fetcher: async () => new Response(badStream, {
      status: 401,
      headers: { 'content-type': 'application/json' }
    })
  });

  await assert.rejects(
    () => failingNotifier.sendHtml('hello'),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes(token), false);
      assert.equal(error.message, 'Telegram API request rejected');
      return true;
    }
  );
  assert.equal(canceled, true);
  assert.equal(createTelegramNotifierFromEnv({}).enabled, false);
});

test('Burner wallet generates valid Ed25519 Solana keypair, preserves existing key, and enforces chmod 600', async () => {
  const sample = new Uint8Array([0, 0, 1, 2, 3, 255]);
  assert.deepEqual(decodeBase58(encodeBase58(sample)), sample);

  const generated = generateBurnerKeypair(new Date('2026-12-24T00:00:00.000Z'));
  const sig = generated.signer.signMessage(new Uint8Array([10, 20, 30]));
  assert.equal(sig.byteLength, 64);

  const dir = await mkdtemp(join(tmpdir(), 'burner-test-'));
  try {
    const walletPath = join(dir, 'burner-wallet.json');
    const first = await initOrLoadBurnerWallet(walletPath, new Date('2026-12-24T00:00:00.000Z'));
    assert.equal(first.status, 'created');
    const second = await initOrLoadBurnerWallet(walletPath, new Date('2026-12-24T01:00:00.000Z'));
    assert.equal(second.status, 'existing');
    assert.equal(second.publicKey, first.publicKey);

    if (process.platform !== 'win32') {
      await chmod(walletPath, 0o644);
      await assert.rejects(() => loadBurnerSigner(walletPath), /permissions are too open/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('JupiterSwapV2Client parses quotes, handles no_route, and caches SOL/USD price', async () => {
  let calls = 0;
  let seenApiKey: string | null = null;
  const client = new JupiterSwapV2Client({
    apiKey: 'jup_free_test_key_123456',
    requestsPerMinute: 600,
    sleep: async () => {},
    fetcher: async (input, init) => {
      calls++;
      const headers = init?.headers as Record<string, string> | undefined;
      seenApiKey = headers?.['x-api-key'] ?? null;
      const url = new URL(String(input));
      assert.equal(url.searchParams.has('api-key'), false);
      if (url.searchParams.get('outputMint') === USDC_MINT) {
        return new Response(JSON.stringify({
          inAmount: '100000000',
          outAmount: '15000000',
          priceImpact: -0.01,
          feeBps: 2,
          router: 'metis'
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        inAmount: '20000000',
        outAmount: '500000000',
        inUsdValue: 3,
        outUsdValue: 2.98,
        priceImpact: -0.42,
        feeBps: 50,
        router: 'metis'
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });

  const solPrice1 = await client.solPriceUsd();
  const solPrice2 = await client.solPriceUsd();
  assert.equal(solPrice1, 150);
  assert.equal(solPrice2, 150);
  assert.equal(calls, 1);
  assert.equal(seenApiKey, 'jup_free_test_key_123456');

  const buy = await client.quoteOrder({
    inputMint: WSOL_MINT,
    outputMint: SAMPLE_MINT,
    amountRaw: '20000000',
    slippageBps: 250
  });
  assert.equal(buy.status, 'ok');
  if (buy.status === 'ok') {
    assert.equal(buy.quote.outAmountRaw, '500000000');
    assert.equal(buy.quote.priceImpactBps, 42);
    assert.equal(buy.quote.router, 'metis');
  }
});

test('ShadowTraderEngine enforces +60s gate, retries unindexed pool, exits at TARGET/STOP, and triggers kill-switch', async () => {
  let clockMs = Date.parse('2026-12-24T12:00:00.000Z');
  const notifications: string[] = [];
  const closedTrades: ClosedShadowTrade[] = [];
  let savedState: ShadowStateDocument = initialShadowState(clockMs);
  let poolLiquidity: number | null = null;
  let sellLamportsOut = '30000000'; // +50% on 20_000_000 lamports

  const engine = new ShadowTraderEngine({
    config: {
      ...DEFAULT_SHADOW_CONFIG,
      positionUsd: 3,
      maxDailyLossUsd: 1,
      maxCumulativeLossUsd: 5
    },
    now: () => clockMs,
    authorities: {
      async fetchMintAuthorities(mints) {
        return new Map(mints.map((m) => [m, { mintAuthorityRevoked: true, freezeAuthorityRevoked: true }]));
      }
    },
    liquidity: {
      async fetchPoolLiquidityUsd() {
        return poolLiquidity;
      }
    },
    jupiter: {
      async solPriceUsd() { return 150; },
      async quoteOrder(params) {
        if (params.inputMint === WSOL_MINT) {
          return {
            status: 'ok',
            quote: {
              inputMint: WSOL_MINT,
              outputMint: params.outputMint,
              inAmountRaw: '20000000',
              outAmountRaw: '999000000',
              inUsdValue: 3,
              outUsdValue: 2.98,
              priceImpactBps: 35,
              feeBps: 50,
              router: 'metis'
            }
          };
        }
        return {
          status: 'ok',
          quote: {
            inputMint: params.inputMint,
            outputMint: WSOL_MINT,
            inAmountRaw: params.amountRaw,
            outAmountRaw: sellLamportsOut,
            inUsdValue: 4.5,
            outUsdValue: 4.5,
            priceImpactBps: 40,
            feeBps: 50,
            router: 'metis'
          }
        };
      }
    },
    notifier: {
      enabled: true,
      async sendHtml(html) { notifications.push(html); }
    },
    persistence: {
      async saveState(next) { savedState = next; },
      async appendTrade(trade) { closedTrades.push(trade); }
    }
  }, savedState);

  const line1 = JSON.stringify({
    v: 1,
    kind: 'PUMPSWAP_MIGRATED',
    sourceId: 'pumpfun',
    mint: SAMPLE_MINT,
    pool: SAMPLE_POOL,
    slot: 485400000,
    occurredAt: new Date(clockMs).toISOString(),
    evidenceId: `solana:${'5'.repeat(88)}:outer-1`,
    loggedAt: new Date(clockMs).toISOString()
  });

  assert.equal(await engine.ingestJournalChunk([line1], 200), 1);
  // Before +60s: nothing evaluated yet.
  clockMs += 30_000;
  assert.equal(await engine.processPendingEntries(), 0);

  // At +60s: pool is still null (unindexed on GeckoTerminal) -> scheduled for +30s retry.
  clockMs += 30_000;
  assert.equal(await engine.processPendingEntries(), 0);
  assert.equal(engine.snapshot().pending.length, 1);

  // At +120s (after 60s retry delay): pool indexed with $28,000 liquidity -> enters shadow position!
  poolLiquidity = 28_000;
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 1);
  assert.equal(engine.snapshot().openPositions.length, 1);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0], /\[SHADOW\] BUY/);

  // 4 seconds later: quote returns 30_000_000 lamports (+50%) -> closes at TARGET!
  clockMs += 4_000;
  assert.equal(await engine.pollOpenPositions(), 1);
  assert.equal(engine.snapshot().openPositions.length, 0);
  assert.equal(closedTrades.length, 1);
  assert.equal(closedTrades[0].exitReason, 'TARGET');
  assert.equal(closedTrades[0].returnPct, 50);
  assert.equal(closedTrades[0].pnlUsd, 1.5);

  // Second trade hits STOP (-40% -> -$1.20), breaching maxDailyLossUsd=$1 -> activates kill-switch!
  const line2 = JSON.stringify({
    v: 1,
    kind: 'RAYDIUM_POOL_CREATED',
    sourceId: 'raydium-cpmm',
    mint: SAMPLE_MINT_2,
    pool: SAMPLE_POOL,
    slot: 485400100,
    occurredAt: new Date(clockMs).toISOString(),
    evidenceId: `solana:${'6'.repeat(88)}:outer-1`,
    loggedAt: new Date(clockMs).toISOString()
  });
  await engine.ingestJournalChunk([line2], 400);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 1);

  sellLamportsOut = '5000000'; // -75% -> net -$2.25, daily PnL becomes +1.50 - 2.25 = -0.75... wait let's make it 0 -> -100% (-$3.00 -> daily = -$1.50 <= -$1.00)
  sellLamportsOut = '1000000'; // -95% -> -$2.85, daily PnL = +1.50 - 2.85 = -$1.35 <= -$1.00!
  clockMs += 4_000;
  assert.equal(await engine.pollOpenPositions(), 1);
  assert.equal(closedTrades.at(-1)?.exitReason, 'STOP');
  assert.equal(engine.snapshot().killSwitch.active, true);
  assert.equal(engine.snapshot().killSwitch.reason, 'DAILY_LOSS_CAP');
  assert.equal(notifications.some((msg) => msg.includes('DAILY LOSS CAP AKTIF')), true);
  assert.match(formatExitMessage({
    mode: 'SHADOW',
    reason: 'STOP',
    mint: SAMPLE_MINT_2,
    holdMs: 4_000,
    returnPct: -95,
    pnlUsd: -2.85,
    dailyPnlUsd: -1.35,
    cumulativePnlUsd: -1.35,
    openCount: 0,
    maxConcurrent: 3
  }), /SELL \(STOP \/ RUG\)/);
});

test('PoolInfo adapter reads reserveInUsd and ignores delisted pools', async () => {
  const { GeckoTerminalClient } = await import('../src/backtest/gecko.ts');
  const gecko = new GeckoTerminalClient({
    requestsPerMinute: 30,
    sleep: async () => {},
    fetcher: async () => ({
      status: 200,
      json: async () => ({
        data: { attributes: { reserve_in_usd: '42500.50' } }
      })
    })
  });
  const info = await gecko.fetchPoolInfo(SAMPLE_POOL);
  assert.equal(info.delisted, null);
  assert.equal(info.reserveInUsd, 42500.5);
});

test('Shadow entry captures observe-only Gecko m5 telemetry and round-trip spread without blocking', async () => {
  const { GeckoTerminalClient } = await import('../src/backtest/gecko.ts');
  const gecko = new GeckoTerminalClient({
    requestsPerMinute: 30,
    sleep: async () => {},
    fetcher: async () => ({
      status: 200,
      json: async () => ({
        data: {
          attributes: {
            reserve_in_usd: '31200.5',
            fdv_usd: '250000',
            market_cap_usd: '210000',
            volume_usd: { m5: '18500.25' },
            transactions: { m5: { buys: 42, sells: 19 } },
            price_change_percentage: { m5: '-4.75' }
          }
        }
      })
    })
  });
  const info = await gecko.fetchPoolInfo(SAMPLE_POOL);
  assert.equal(info.fdvUsd, 250000);
  assert.equal(info.marketCapUsd, 210000);
  assert.equal(info.volumeM5Usd, 18500.25);
  assert.equal(info.buysM5, 42);
  assert.equal(info.sellsM5, 19);
  assert.equal(info.priceChangeM5Pct, -4.75);

  let clockMs = Date.parse('2026-12-25T02:00:00.000Z');
  const closedTrades: ClosedShadowTrade[] = [];
  let quoteCall = 0;
  const engine = new ShadowTraderEngine({
    config: DEFAULT_SHADOW_CONFIG,
    now: () => clockMs,
    authorities: {
      async fetchMintAuthorities(mints) {
        return new Map(mints.map((m) => [m, { mintAuthorityRevoked: true, freezeAuthorityRevoked: true }]));
      }
    },
    liquidity: {
      async fetchPoolLiquidityUsd() { return 31200.5; },
      async fetchPoolEntrySnapshot() {
        return {
          liquidityUsd: 31200.5,
          telemetry: {
            fdvUsd: info.fdvUsd,
            marketCapUsd: info.marketCapUsd,
            volumeM5Usd: info.volumeM5Usd,
            buysM5: info.buysM5,
            sellsM5: info.sellsM5,
            priceChangeM5Pct: info.priceChangeM5Pct
          }
        };
      }
    },
    jupiter: {
      async solPriceUsd() { return 60; },
      async quoteOrder(params) {
        quoteCall++;
        if (params.inputMint === WSOL_MINT) {
          return {
            status: 'ok',
            quote: {
              inputMint: WSOL_MINT, outputMint: params.outputMint,
              inAmountRaw: params.amountRaw, outAmountRaw: '1000000',
              inUsdValue: 3, outUsdValue: 2.98, priceImpactBps: 50, feeBps: 50, router: 'metis'
            }
          };
        }
        // First SELL quote is the observe-only round-trip probe (-2% = 200bps spread).
        // Second SELL quote triggers TARGET (+50%).
        const outAmountRaw = quoteCall === 2 ? '49000000' : '75000000';
        return {
          status: 'ok',
          quote: {
            inputMint: params.inputMint, outputMint: WSOL_MINT,
            inAmountRaw: params.amountRaw, outAmountRaw,
            inUsdValue: 3, outUsdValue: 3, priceImpactBps: 40, feeBps: 50, router: 'metis'
          }
        };
      }
    },
    notifier: { enabled: false, async sendHtml() {} },
    persistence: {
      async saveState() {},
      async appendTrade(trade) { closedTrades.push(trade); }
    }
  }, initialShadowState(clockMs));

  await engine.ingestJournalChunk([JSON.stringify({
    v: 1,
    kind: 'PUMPSWAP_MIGRATED',
    sourceId: 'pumpfun',
    mint: SAMPLE_MINT_2,
    pool: SAMPLE_POOL,
    slot: 1,
    occurredAt: new Date(clockMs).toISOString(),
    evidenceId: `solana:${'4'.repeat(88)}:outer-1`,
    loggedAt: new Date(clockMs).toISOString()
  })], 100);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 1);
  const open = engine.snapshot().openPositions[0];
  assert.equal(open.entryTelemetry?.buysM5, 42);
  assert.equal(open.entryTelemetry?.sellsM5, 19);
  assert.equal(open.entryTelemetry?.roundTripSpreadBps, 200);
  assert.equal(open.entryTelemetry?.roundTripSellNoRoute, false);

  clockMs += 4_000;
  assert.equal(await engine.pollOpenPositions(), 1);
  assert.equal(closedTrades[0].entryTelemetry?.fdvUsd, 250000);
  assert.equal(closedTrades[0].entryTelemetry?.roundTripSpreadBps, 200);
});

test('ShadowTraderEngine enforces minSellsM5 fail-closed when configured', async () => {
  let clockMs = Date.parse('2026-12-27T02:00:00.000Z');
  let nextSells: number | null = 0;
  const engine = new ShadowTraderEngine({
    config: { ...DEFAULT_SHADOW_CONFIG, minLiquidityUsd: 25_000, minSellsM5: 5, maxLiquidityRetries: 1 },
    now: () => clockMs,
    authorities: {
      async fetchMintAuthorities(mints) {
        return new Map(mints.map((m) => [m, { mintAuthorityRevoked: true, freezeAuthorityRevoked: true }]));
      }
    },
    liquidity: {
      async fetchPoolLiquidityUsd() { return 1_200_000; },
      async fetchPoolEntrySnapshot() {
        return {
          liquidityUsd: 1_200_000,
          telemetry: nextSells === null ? {} : { buysM5: 12, sellsM5: nextSells }
        };
      }
    },
    jupiter: {
      async solPriceUsd() { return 60; },
      async quoteOrder(params) {
        return {
          status: 'ok',
          quote: {
            inputMint: params.inputMint, outputMint: params.outputMint,
            inAmountRaw: params.amountRaw, outAmountRaw: '1000000',
            inUsdValue: 3, outUsdValue: 3, priceImpactBps: 20, feeBps: 50, router: 'metis'
          }
        };
      }
    },
    notifier: { enabled: false, async sendHtml() {} },
    persistence: { async saveState() {}, async appendTrade() {} }
  }, initialShadowState(clockMs));

  const emit = (mint: string, sigChar: string) => JSON.stringify({
    v: 1, kind: 'PUMPSWAP_MIGRATED', sourceId: 'pumpfun', mint, pool: SAMPLE_POOL, slot: 1,
    occurredAt: new Date(clockMs).toISOString(), evidenceId: `solana:${sigChar.repeat(88)}:outer-1`,
    loggedAt: new Date(clockMs).toISOString()
  });

  // 1. Spoofed $1.2M pool with sellsM5=0 -> rejected immediately
  nextSells = 0;
  await engine.ingestJournalChunk([emit(SAMPLE_MINT, '1')], 100);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 0);
  assert.equal(engine.snapshot().stats.skipReasons.SELLS_M5_BELOW_MINIMUM, 1);

  // 2. Missing sellsM5 -> retries once, then fails closed with SELLS_M5_UNAVAILABLE
  nextSells = null;
  await engine.ingestJournalChunk([emit('9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E', '2')], 200);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 0);
  assert.equal(engine.snapshot().pending.length, 1);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 0);
  assert.equal(engine.snapshot().stats.skipReasons.SELLS_M5_UNAVAILABLE, 1);

  // 3. Organic pool with sellsM5=6 -> opens cleanly
  nextSells = 6;
  await engine.ingestJournalChunk([emit('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', '3')], 300);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 1);
});

test('Shadow observe-only telemetry parses buyers/sellers/age/quote, holder concentration, and path checkpoints', async () => {
  const { GeckoTerminalClient } = await import('../src/backtest/gecko.ts');
  const { computeHolderConcentration } = await import('../src/shadow/engine.ts');
  const createdIso = '2026-12-27T01:55:00.000Z';
  const gecko = new GeckoTerminalClient({
    requestsPerMinute: 30,
    sleep: async () => {},
    fetcher: async () => ({
      status: 200,
      json: async () => ({
        data: {
          attributes: {
            reserve_in_usd: '35000',
            pool_created_at: createdIso,
            transactions: { m5: { buys: 40, sells: 18, buyers: 25, sellers: 14 } }
          },
          relationships: {
            quote_token: { data: { id: `solana_${WSOL_MINT}` } }
          }
        }
      })
    })
  });
  const info = await gecko.fetchPoolInfo(SAMPLE_POOL);
  assert.equal(info.buyersM5, 25);
  assert.equal(info.sellersM5, 14);
  assert.equal(info.poolCreatedAtMs, Date.parse(createdIso));
  assert.equal(info.quoteTokenMint, WSOL_MINT);

  // BigInt holder concentration: unsorted input sorted descending before slicing top 1 and next 10
  const concentration = computeHolderConcentration(
    { value: { amount: '1000000000000000' } },
    {
      value: [
        { amount: '400000000000000' },
        ...Array.from({ length: 10 }, () => ({ amount: '30000000000000' })),
        { amount: '50000000000000' } // intentionally unsorted -> sorted into top 2!
      ]
    }
  );
  // Sorted: 400T (40%), 50T (5%), 10x 30T (9 of them in top10ExclMax => 270T) => 32%
  assert.deepEqual(concentration, { top1HolderPct: 40, top10ExclMaxPct: 32 });
  assert.equal(computeHolderConcentration({ value: { amount: '0' } }, { value: [{ amount: '10' }] }), null);
  assert.equal(computeHolderConcentration({ value: { amount: '100' } }, { value: [] }), null);

  let clockMs = Date.parse('2026-12-27T02:00:00.000Z');
  const closedTrades: ClosedShadowTrade[] = [];
  let holderThrows = false;
  let quoteIdx = 0;
  let quoteOutLamports = '100000000';
  let noRouteMode = false;
  let quoteMintForSnap: string = USDC_MINT;
  const sellTimeline = [
    120_000_000, // +2m: +20% (peak)
    110_000_000, // +5m: +10% (returnAt5mPct)
    85_000_000,  // +10m: -15% (trough)
    105_000_000, // +15m: +5% (returnAt15mPct)
    102_000_000  // +180m: +2% (MAX_HOLD)
  ];

  const engine = new ShadowTraderEngine({
    config: { ...DEFAULT_SHADOW_CONFIG, minLiquidityUsd: 25_000 },
    now: () => clockMs,
    authorities: {
      async fetchMintAuthorities(mints) {
        return new Map(mints.map((m) => [m, { mintAuthorityRevoked: true, freezeAuthorityRevoked: true }]));
      }
    },
    liquidity: {
      async fetchPoolLiquidityUsd() { return 35_000; },
      async fetchPoolEntrySnapshot() {
        return {
          liquidityUsd: 35_000,
          poolCreatedAtMs: Date.parse(createdIso),
          quoteTokenMint: quoteMintForSnap,
          telemetry: {
            buysM5: info.buysM5,
            sellsM5: info.sellsM5,
            buyersM5: info.buyersM5,
            sellersM5: info.sellersM5
          }
        };
      }
    },
    holders: {
      async fetchHolderConcentration() {
        if (holderThrows) throw new Error('RPC timeout');
        return concentration;
      }
    },
    jupiter: {
      async solPriceUsd() { return 60; },
      async quoteOrder(params) {
        if (params.inputMint === WSOL_MINT) {
          return {
            status: 'ok',
            quote: {
              inputMint: WSOL_MINT, outputMint: params.outputMint,
              inAmountRaw: '100000000', outAmountRaw: '900000',
              inUsdValue: 6, outUsdValue: 5.95, priceImpactBps: 30, feeBps: 50, router: 'metis'
            }
          };
        }
        if (noRouteMode) return { status: 'no_route', reason: 'no_route' };
        return {
          status: 'ok',
          quote: {
            inputMint: params.inputMint, outputMint: WSOL_MINT,
            inAmountRaw: params.amountRaw, outAmountRaw: quoteOutLamports,
            inUsdValue: 6, outUsdValue: 6, priceImpactBps: 25, feeBps: 50, router: 'metis'
          }
        };
      }
    },
    notifier: { enabled: false, async sendHtml() {} },
    persistence: {
      async saveState() {},
      async appendTrade(trade) { closedTrades.push(trade); }
    }
  }, initialShadowState(clockMs));

  const emit = (mint: string, sigChar: string) => JSON.stringify({
    v: 1, kind: 'PUMPSWAP_MIGRATED', sourceId: 'pumpfun', mint, pool: SAMPLE_POOL, slot: 1,
    occurredAt: new Date(clockMs).toISOString(), evidenceId: `solana:${sigChar.repeat(88)}:outer-1`,
    loggedAt: new Date(clockMs).toISOString()
  });

  // Trade 1: full path checkpoints + USDC quoteSide + holder concentration
  await engine.ingestJournalChunk([emit(SAMPLE_MINT, '7')], 100);
  clockMs += 60_000; // 02:01:00 -> poolAgeSec = 360s
  assert.equal(await engine.processPendingEntries(), 1);
  const open1 = engine.snapshot().openPositions[0];
  assert.equal(open1.entryTelemetry?.buyersM5, 25);
  assert.equal(open1.entryTelemetry?.sellersM5, 14);
  assert.equal(open1.entryTelemetry?.poolAgeSec, 360);
  assert.equal(open1.entryTelemetry?.quoteSide, 'USDC');
  assert.equal(open1.entryTelemetry?.top1HolderPct, 40);
  assert.equal(open1.entryTelemetry?.top10ExclMaxPct, 32);

  const offsetsMs = [2 * 60_000, 5 * 60_000, 10 * 60_000, 15 * 60_000, 180 * 60_000];
  const entryMs = open1.openedAtMs;
  for (quoteIdx = 0; quoteIdx < sellTimeline.length; quoteIdx++) {
    clockMs = entryMs + offsetsMs[quoteIdx];
    quoteOutLamports = String(sellTimeline[quoteIdx]);
    await engine.pollOpenPositions();
  }
  assert.equal(closedTrades.length, 1);
  assert.equal(closedTrades[0].exitReason, 'MAX_HOLD');
  assert.deepEqual(closedTrades[0].pathTelemetry, {
    timeToPeakMs: 2 * 60_000,
    timeToTroughMs: 10 * 60_000,
    returnAt5mPct: 10,
    returnAt15mPct: 5
  });

  // Trade 2: holders RPC error is fail-open; RUG_NO_ROUTE updates timeToTroughMs to holdMs
  holderThrows = true;
  quoteMintForSnap = SAMPLE_MINT_2;
  await engine.ingestJournalChunk([emit(SAMPLE_MINT_2, '8')], 200);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 1);
  const open2 = engine.snapshot().openPositions[0];
  assert.equal(open2.entryTelemetry?.top1HolderPct, null);
  assert.equal(open2.entryTelemetry?.top10ExclMaxPct, null);
  assert.equal(open2.entryTelemetry?.quoteSide, 'OTHER');

  noRouteMode = true;
  for (let i = 0; i < 3; i++) {
    clockMs += 4_000;
    await engine.pollOpenPositions();
  }
  assert.equal(closedTrades.length, 2);
  assert.equal(closedTrades[1].exitReason, 'RUG_NO_ROUTE');
  assert.deepEqual(closedTrades[1].pathTelemetry, {
    timeToPeakMs: 0,
    timeToTroughMs: 12_000,
    returnAt5mPct: null,
    returnAt15mPct: null
  });
});

test('ShadowTraderEngine V4 enforces entry hygiene gates and executes ratchet, time-stop, and partial exit runners', async () => {
  let clockMs = Date.parse('2026-12-30T03:00:00.000Z');
  const closedTrades: ClosedShadowTrade[] = [];
  const notifications: string[] = [];
  const events: Array<Record<string, unknown>> = [];
  let snapLiq = 120_000;
  let snapTelemetry: Record<string, unknown> = { buysM5: 28, sellsM5: 14, sellersM5: 9 };
  let sellOutLamports = '50000000';
  let noRouteMode = false;

  const engine = new ShadowTraderEngine({
    config: {
      ...DEFAULT_SHADOW_CONFIG,
      minLiquidityUsd: 25_000,
      maxLiquidityUsd: 100_000,
      minSellsM5: 10,
      minSellersM5: 5,
      maxBuySellRatio: 3,
      maxLiquidityRetries: 1,
      ratchetActivateFraction: 0.25,
      ratchetFloorFraction: -0.05,
      partialExitFraction: 0.50,
      runnerStopFloorFraction: 0.05,
      runnerTrailActivateFraction: 0.60,
      runnerTrailDropFraction: 0.20,
      runnerTakeProfitFraction: 1.50,
      stagnationHoldMs: 30 * 60_000,
      stagnationMaxPeakFraction: 0.08,
      stagnationMaxReturnFraction: 0.05,
      maxConcurrent: 5,
      maxDailyLossUsd: 50,
      maxCumulativeLossUsd: 50
    },
    now: () => clockMs,
    authorities: {
      async fetchMintAuthorities(mints) {
        return new Map(mints.map((m) => [m, { mintAuthorityRevoked: true, freezeAuthorityRevoked: true }]));
      }
    },
    liquidity: {
      async fetchPoolLiquidityUsd() { return snapLiq; },
      async fetchPoolEntrySnapshot() {
        return { liquidityUsd: snapLiq, telemetry: snapTelemetry };
      }
    },
    jupiter: {
      async solPriceUsd() { return 60; },
      async quoteOrder(params) {
        if (params.inputMint === WSOL_MINT) {
          return {
            status: 'ok',
            quote: {
              inputMint: WSOL_MINT, outputMint: params.outputMint,
              inAmountRaw: '50000000', outAmountRaw: '1000000',
              inUsdValue: 3, outUsdValue: 2.98, priceImpactBps: 30, feeBps: 50, router: 'metis'
            }
          };
        }
        if (noRouteMode) return { status: 'no_route', reason: 'no_route' };
        return {
          status: 'ok',
          quote: {
            inputMint: params.inputMint, outputMint: WSOL_MINT,
            inAmountRaw: params.amountRaw, outAmountRaw: sellOutLamports,
            inUsdValue: 3, outUsdValue: 3, priceImpactBps: 25, feeBps: 50, router: 'metis'
          }
        };
      }
    },
    notifier: {
      enabled: true,
      async sendHtml(html) { notifications.push(html); }
    },
    persistence: {
      async saveState() {},
      async appendTrade(trade) { closedTrades.push(trade); },
      onEvent(event) { events.push(event); }
    }
  }, initialShadowState(clockMs));

  const emit = (mint: string, sigChar: string) => JSON.stringify({
    v: 1, kind: 'PUMPSWAP_MIGRATED', sourceId: 'pumpfun', mint, pool: SAMPLE_POOL, slot: 1,
    occurredAt: new Date(clockMs).toISOString(), evidenceId: `solana:${sigChar.repeat(88)}:outer-1`,
    loggedAt: new Date(clockMs).toISOString()
  });

  // Paket 2 rejections
  snapLiq = 120_000;
  await engine.ingestJournalChunk([emit('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', '1')], 100);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 0);
  assert.equal(engine.snapshot().stats.skipReasons.LIQUIDITY_ABOVE_MAXIMUM, 1);

  snapLiq = 32_000;
  snapTelemetry = { buysM5: 28, sellsM5: 14 }; // sellersM5 missing -> retry once, then unavailable
  await engine.ingestJournalChunk([emit('Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', '2')], 200);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 0);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 0);
  assert.equal(engine.snapshot().stats.skipReasons.SELLERS_M5_UNAVAILABLE, 1);

  snapTelemetry = { buysM5: 28, sellsM5: 14, sellersM5: 4 };
  await engine.ingestJournalChunk([emit('4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R', '3')], 300);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 0);
  assert.equal(engine.snapshot().stats.skipReasons.SELLERS_M5_BELOW_MINIMUM, 1);

  snapTelemetry = { buysM5: 45, sellsM5: 15, sellersM5: 8 }; // B/S = 3.0 >= 3
  await engine.ingestJournalChunk([emit('DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', '4')], 400);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 0);
  assert.equal(engine.snapshot().stats.skipReasons.BUY_SELL_RATIO_TOO_HIGH, 1);

  // Valid organic pool settings for all 5 Paket 1 trades
  snapLiq = 32_000;
  snapTelemetry = { buysM5: 28, sellsM5: 14, sellersM5: 9 };

  // Trade 1: Breakeven Ratchet (+27% -> -6% => RATCHET_STOP)
  await engine.ingestJournalChunk([emit(SAMPLE_MINT, 'a')], 500);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 1);
  sellOutLamports = '63500000'; // +27%
  clockMs += 4_000;
  assert.equal(await engine.pollOpenPositions(), 0);
  assert.equal(engine.snapshot().openPositions[0].slRatcheted, true);
  sellOutLamports = '47000000'; // -6%
  clockMs += 4_000;
  assert.equal(await engine.pollOpenPositions(), 1);
  assert.equal(closedTrades[0].exitReason, 'RATCHET_STOP');
  assert.equal(closedTrades[0].returnPct, -6);

  // Trade 2: Stagnation Time-Stop (peak +4%, hold 31m at +2% => TIME_STOP)
  await engine.ingestJournalChunk([emit(SAMPLE_MINT_2, 'b')], 600);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 1);
  sellOutLamports = '52000000'; // +4%
  clockMs += 10 * 60_000;
  assert.equal(await engine.pollOpenPositions(), 0);
  sellOutLamports = '51000000'; // +2%
  clockMs += 21 * 60_000;
  assert.equal(await engine.pollOpenPositions(), 1);
  assert.equal(closedTrades[1].exitReason, 'TIME_STOP');

  // Trade 3: Partial Exit + Runner TP2 (+50% sell 50%, runner +150% => blended +100%, +$3.00)
  await engine.ingestJournalChunk([emit('JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', 'c')], 700);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 1);
  sellOutLamports = '75000000'; // +50% on 1,000,000 tokens
  clockMs += 60_000;
  assert.equal(await engine.pollOpenPositions(), 0);
  assert.equal(engine.snapshot().openPositions.length, 1);
  assert.equal(engine.snapshot().openPositions[0].partialExited, true);
  assert.equal(engine.snapshot().openPositions[0].remainingTokensRaw, '500000');
  assert.equal(notifications.some((msg) => msg.includes('PARTIAL TP1 (50% SOLD)')), true);
  assert.equal(events.some((e) => e.mode === 'shadow-partial-exit'), true);
  sellOutLamports = '62500000'; // +150% on 500,000 tokens (cost 25,000,000)
  clockMs += 60_000;
  assert.equal(await engine.pollOpenPositions(), 1);
  assert.equal(closedTrades[2].exitReason, 'RUNNER_TP');
  assert.equal(closedTrades[2].returnPct, 100);
  assert.equal(closedTrades[2].pnlUsd, 3);
  assert.equal(closedTrades[2].exitSolLamports, '100000000');
  assert.equal(closedTrades[2].partialExited, true);
  assert.equal(closedTrades[2].partialRealizedSolLamports, '37500000');

  // Trade 4: Partial Exit + Runner Trail (+50% sell 50%, runner peak +100% -> drop to +55% => blended +52.5%)
  await engine.ingestJournalChunk([emit('mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So', 'd')], 800);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 1);
  sellOutLamports = '75000000';
  clockMs += 60_000;
  assert.equal(await engine.pollOpenPositions(), 0);
  sellOutLamports = '50000000'; // +100% (2.0x)
  clockMs += 60_000;
  assert.equal(await engine.pollOpenPositions(), 0);
  sellOutLamports = '38750000'; // +55% (1.55x, 22.5% drop from peak)
  clockMs += 60_000;
  assert.equal(await engine.pollOpenPositions(), 1);
  assert.equal(closedTrades[3].exitReason, 'RUNNER_TRAIL');
  assert.equal(closedTrades[3].returnPct, 52.5);

  // Trade 5: Partial Exit + Runner Rug (+50% sell 50%, then 3x no_route => blended -25%)
  await engine.ingestJournalChunk([emit('7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', 'e')], 900);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 1);
  sellOutLamports = '75000000';
  clockMs += 60_000;
  assert.equal(await engine.pollOpenPositions(), 0);
  noRouteMode = true;
  for (let i = 0; i < 3; i++) {
    clockMs += 4_000;
    await engine.pollOpenPositions();
  }
  assert.equal(closedTrades.length, 5);
  assert.equal(closedTrades[4].exitReason, 'RUG_NO_ROUTE');
  assert.equal(closedTrades[4].returnPct, -25);
  assert.equal(closedTrades[4].partialRealizedSolLamports, '37500000');
});
