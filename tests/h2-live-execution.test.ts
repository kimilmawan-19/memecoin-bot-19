import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { test } from 'node:test';
import { decodeBase58, encodeBase58, generateBurnerKeypair } from '../src/wallet/burner.ts';
import {
  buildSystemTransferTransaction, decodeCompactU16, encodeCompactU16,
  inspectAndPartiallySignTransaction
} from '../src/solana/transaction.ts';
import {
  SolanaTxRpcClient, SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID
} from '../src/providers/solana/tx-rpc.ts';
import {
  deriveRetryExclusion, isRetryableProgramFailure, JupiterSwapV2Executor,
  validateAndSignSwapOrder
} from '../src/execution/jupiter/swap-v2-exec.ts';
import { WSOL_MINT } from '../src/providers/jupiter/swap-v2.ts';
import {
  DEFAULT_LIVE_CONFIG, initialLiveState, LiveTraderEngine,
  type ClosedLiveTrade, type LiveStateDocument
} from '../src/live/engine.ts';

const SAMPLE_MINT = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const SAMPLE_POOL = '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2';
const SAMPLE_SIG = '5'.repeat(88);

function makeUnsignedV0Tx(
  signerKeys: readonly Uint8Array[],
  prePopulatedSlot?: Readonly<{ index: number; signature: Uint8Array }>
): string {
  const sigCount = encodeCompactU16(signerKeys.length);
  const sigBytes = new Uint8Array(signerKeys.length * 64);
  if (prePopulatedSlot) {
    sigBytes.set(prePopulatedSlot.signature, prePopulatedSlot.index * 64);
  }
  const blockhash = new Uint8Array(32).fill(7);
  // v0 prefix (0x80), header (required, 0, 0), account keys, blockhash, 0 ix, 0 ALT
  const header = Uint8Array.from([0x80, signerKeys.length, 0, 0]);
  const keyCount = encodeCompactU16(signerKeys.length);
  const keyTotal = signerKeys.reduce((sum, k) => sum + k.byteLength, 0);
  const msg = new Uint8Array(header.length + keyCount.length + keyTotal + 32 + 2);
  let off = 0;
  msg.set(header, off); off += header.length;
  msg.set(keyCount, off); off += keyCount.length;
  for (const k of signerKeys) { msg.set(k, off); off += k.byteLength; }
  msg.set(blockhash, off); off += 32;
  msg[off] = 0; // 0 instructions
  msg[off + 1] = 0; // 0 address table lookups

  const tx = new Uint8Array(sigCount.length + sigBytes.length + msg.length);
  tx.set(sigCount, 0);
  tx.set(sigBytes, sigCount.length);
  tx.set(msg, sigCount.length + sigBytes.length);
  return Buffer.from(tx).toString('base64');
}

test('Solana compact-u16, legacy SystemProgram transfer, and v0 partial signing verify cleanly', () => {
  for (const n of [0, 1, 127, 128, 16383, 16384, 65535]) {
    const enc = encodeCompactU16(n);
    const dec = decodeCompactU16(enc, 0);
    assert.equal(dec.value, n);
    assert.equal(dec.nextOffset, enc.length);
  }

  const burner = generateBurnerKeypair(new Date('2026-12-24T00:00:00.000Z'));
  const dest = generateBurnerKeypair(new Date('2026-12-24T00:00:00.000Z'));
  const blockhash = encodeBase58(new Uint8Array(32).fill(9));

  const built = buildSystemTransferTransaction({
    signer: burner.signer,
    to: dest.signer.publicKey,
    lamports: 15_000_000n,
    recentBlockhash: blockhash
  });
  const pubKeyObj = createPublicKey({
    key: {
      kty: 'OKP',
      crv: 'Ed25519',
      x: Buffer.from(burner.signer.publicKeyBytes).toString('base64url')
    },
    format: 'jwk'
  });
  assert.equal(verify(null, built.messageBytes, pubKeyObj, decodeBase58(built.signatureBase58)), true);

  // Reject self-transfer
  assert.throws(() => buildSystemTransferTransaction({
    signer: burner.signer,
    to: burner.signer.publicKey,
    lamports: 1_000n,
    recentBlockhash: blockhash
  }), /self-transfer/);

  // Partial signing a v0 tx with JupiterZ/gasless co-signer slot preserves slot 0.
  const coSignerSig = new Uint8Array(64).fill(0xab);
  const v0Tx = makeUnsignedV0Tx(
    [dest.signer.publicKeyBytes, burner.signer.publicKeyBytes],
    { index: 0, signature: coSignerSig }
  );
  const signed = inspectAndPartiallySignTransaction(v0Tx, burner.signer, {
    maxRequiredSignatures: 2,
    allowGaslessCoSigner: true
  });
  assert.equal(signed.inspected.version, 0);
  assert.equal(signed.inspected.signerIndex, 1);
  const rawSigned = Buffer.from(signed.signedTransactionBase64, 'base64');
  assert.deepEqual(rawSigned.subarray(1, 65), Buffer.from(coSignerSig));

  // Reject signing a tx where burner is not a signer.
  const strangerTx = makeUnsignedV0Tx([dest.signer.publicKeyBytes]);
  assert.throws(
    () => inspectAndPartiallySignTransaction(strangerTx, burner.signer, { maxRequiredSignatures: 1 }),
    /not a required signer/
  );
});

test('SolanaTxRpcClient sums Token & Token-2022 balances cleanly', async () => {
  const burner = generateBurnerKeypair();
  const rpc = new SolanaTxRpcClient({
    endpoint: 'https://api.mainnet-beta.solana.com',
    fetcher: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { method: string; id: number };
      if (body.method === 'getTokenAccountsByOwner') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            value: [
              { account: { owner: SPL_TOKEN_PROGRAM_ID, data: { parsed: { info: { tokenAmount: { amount: '1234' } } } } } },
              { account: { owner: TOKEN_2022_PROGRAM_ID, data: { parsed: { info: { tokenAmount: { amount: '566' } } } } } }
            ]
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        jsonrpc: '2.0', id: body.id, result: { value: 200_000_000 }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });
  assert.equal(await rpc.getBalanceLamports(burner.signer.publicKey), 200_000_000n);
  assert.equal(await rpc.getTokenBalanceRaw(burner.signer.publicKey, SAMPLE_MINT), 1_800n);
});

test('JupiterSwapV2Executor validates order fields, enforces guards, and marks unknown codes safely', async () => {
  const burner = generateBurnerKeypair();
  const unsignedTx = makeUnsignedV0Tx([burner.signer.publicKeyBytes]);
  const executor = new JupiterSwapV2Executor({
    requestsPerMinute: 600,
    sleep: async () => {},
    fetcher: async (input) => {
      const url = String(input);
      if (url.includes('/order')) {
        return new Response(JSON.stringify({
          requestId: 'req-123',
          inputMint: WSOL_MINT,
          outputMint: SAMPLE_MINT,
          inAmount: '20000000',
          outAmount: '500000',
          priceImpact: -0.8,
          feeBps: 50,
          router: 'metis',
          transaction: unsignedTx,
          lastValidBlockHeight: '999999',
          gasless: false,
          signatureFeeLamports: 5000,
          prioritizationFeeLamports: 50000,
          rentFeeLamports: 0,
          taker: burner.signer.publicKey
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        status: 'Failed',
        signature: null,
        code: -1001,
        error: 'Unknown error'
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });

  const orderRes = await executor.requestOrder({
    inputMint: WSOL_MINT,
    outputMint: SAMPLE_MINT,
    amountRaw: '20000000',
    taker: burner.signer.publicKey,
    slippageBps: 250
  });
  assert.equal(orderRes.status, 'ok');
  if (orderRes.status !== 'ok') return;

  assert.throws(() => validateAndSignSwapOrder(orderRes.order, burner.signer, {
    maxPriceImpactBps: 50, // 80bps > 50bps
    maxSlippageBps: 250,
    maxFeeLamports: 5_000_000,
    allowGasless: true
  }), /price impact/);

  const signed = validateAndSignSwapOrder(orderRes.order, burner.signer, {
    maxPriceImpactBps: 500,
    maxSlippageBps: 250,
    maxFeeLamports: 5_000_000,
    allowGasless: true
  });
  const exec = await executor.executeOrder({
    signedTransactionBase64: signed.signedTransactionBase64,
    requestId: orderRes.order.requestId,
    lastValidBlockHeight: orderRes.order.lastValidBlockHeight
  });
  assert.equal(exec.status, 'UNKNOWN');
});

test('LiveTraderEngine runs BUY -> 4s quote STOP exit with real fill accounting, reserves SOL, and trips kill-switch on failures', async () => {
  const burner = generateBurnerKeypair();
  const unsignedTx = makeUnsignedV0Tx([burner.signer.publicKeyBytes]);
  let clockMs = Date.parse('2026-12-24T15:00:00.000Z');
  let solBalance = 200_000_000n; // 0.2 SOL
  let tokenBalance = 0n;
  let sellQuoteOut = '12000000'; // -40% -> hits STOP -35%
  let execCount = 0;
  let failNextExecute = false;
  const trades: ClosedLiveTrade[] = [];
  const alerts: string[] = [];
  let savedState: LiveStateDocument = initialLiveState(clockMs);

  const engine = new LiveTraderEngine({
    config: { ...DEFAULT_LIVE_CONFIG, positionUsd: 3, maxExecutionFailures: 2 },
    signer: burner.signer,
    now: () => clockMs,
    sleep: async () => {},
    authorities: {
      async fetchMintAuthorities(mints) {
        return new Map(mints.map((m) => [m, { mintAuthorityRevoked: true, freezeAuthorityRevoked: true }]));
      }
    },
    liquidity: { async fetchPoolLiquidityUsd() { return 35_000; } },
    quoteClient: {
      async solPriceUsd() { return 150; },
      async quoteOrder(params) {
        return {
          status: 'ok',
          quote: {
            inputMint: params.inputMint,
            outputMint: WSOL_MINT,
            inAmountRaw: params.amountRaw,
            outAmountRaw: sellQuoteOut,
            inUsdValue: 1.8,
            outUsdValue: 1.8,
            priceImpactBps: 50,
            feeBps: 50,
            router: 'metis'
          }
        };
      }
    },
    executor: {
      async requestOrder(params) {
        return {
          status: 'ok',
          order: {
            requestId: `req-${execCount}`,
            inputMint: params.inputMint,
            outputMint: params.outputMint,
            inAmountRaw: params.amountRaw,
            outAmountRaw: params.inputMint === WSOL_MINT ? '900000' : sellQuoteOut,
            otherAmountThresholdRaw: null,
            priceImpactBps: 45,
            feeBps: 50,
            feeMint: null,
            router: 'metis',
            transactionBase64: unsignedTx,
            lastValidBlockHeight: '100',
            gasless: false,
            signatureFeeLamports: 5000,
            prioritizationFeeLamports: 10000,
            rentFeeLamports: 0,
            signatureFeePayer: burner.signer.publicKey
          }
        };
      },
      async executeOrder() {
        execCount++;
        if (failNextExecute) {
          return { status: 'FAILED', signature: null, code: -1000, reason: 'execute_code_-1000' };
        }
        if (execCount === 1) {
          tokenBalance = 905_000n; // actual wallet balance after buy
          return {
            status: 'CONFIRMED',
            signature: SAMPLE_SIG,
            slot: '100',
            totalInputAmountRaw: '20000000',
            totalOutputAmountRaw: '905000',
            inputAmountResultRaw: '19900000',
            outputAmountResultRaw: '905000'
          };
        }
        tokenBalance = 0n;
        return {
          status: 'CONFIRMED',
          signature: '6'.repeat(88),
          slot: '102',
          totalInputAmountRaw: '905000',
          totalOutputAmountRaw: '12000000',
          inputAmountResultRaw: '905000',
          outputAmountResultRaw: '12000000'
        };
      }
    },
    rpc: {
      async getBalanceLamports() { return solBalance; },
      async getTokenBalanceRaw() { return tokenBalance; },
      async getLatestBlockhash() { return { blockhash: encodeBase58(new Uint8Array(32).fill(1)), lastValidBlockHeight: 100 }; },
      async simulateTransaction() { return { ok: true, err: null, unitsConsumed: 5000 }; },
      async sendTransaction() { return SAMPLE_SIG; },
      async getSignatureStatus() { return { found: true, confirmationStatus: 'confirmed', err: null }; }
    },
    notifier: {
      enabled: true,
      async sendHtml(html) { alerts.push(html); }
    },
    persistence: {
      async saveState(next) { savedState = next; },
      async appendTrade(trade) { trades.push(trade); }
    }
  }, savedState);

  const line = JSON.stringify({
    v: 1,
    kind: 'PUMPSWAP_MIGRATED',
    sourceId: 'pumpfun',
    mint: SAMPLE_MINT,
    pool: SAMPLE_POOL,
    slot: 1,
    occurredAt: new Date(clockMs).toISOString(),
    evidenceId: `solana:${SAMPLE_SIG}:outer-1`,
    loggedAt: new Date(clockMs).toISOString()
  });

  await engine.ingestJournalChunk([line], 100);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 1);
  assert.equal(engine.snapshot().openPositions[0].entryTokensRaw, '905000');
  assert.match(alerts[0], /\[LIVE\] BUY/);
  assert.match(alerts[0], /solscan\.io\/tx\//);

  // Trigger STOP exit at -40%
  clockMs += 4_000;
  assert.equal(await engine.pollOpenPositions(), 1);
  assert.equal(trades.length, 1);
  assert.equal(trades[0].exitReason, 'STOP');
  assert.equal(trades[0].returnPct, -40);
  assert.equal(trades[0].pnlUsd, -1.2);
  assert.equal(trades[0].exitTxSignature, '6'.repeat(88));

  // Verify SOL reserve guard blocks BUY when balance is too low.
  solBalance = 25_000_000n; // 0.025 SOL < 0.02 entry + 0.02 reserve
  const line2 = JSON.stringify({
    v: 1,
    kind: 'PUMPSWAP_MIGRATED',
    sourceId: 'pumpfun',
    mint: '9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E',
    pool: SAMPLE_POOL,
    slot: 2,
    occurredAt: new Date(clockMs).toISOString(),
    evidenceId: `solana:${'7'.repeat(88)}:outer-1`,
    loggedAt: new Date(clockMs).toISOString()
  });
  await engine.ingestJournalChunk([line2], 200);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 0);
  assert.equal(engine.snapshot().stats.skipReasons.INSUFFICIENT_SOL_RESERVE, 1);

  // Verify 2 execution failures trigger auto kill-switch.
  solBalance = 200_000_000n;
  failNextExecute = true;
  for (const mint of [
    'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'
  ]) {
    await engine.ingestJournalChunk([JSON.stringify({
      v: 1,
      kind: 'PUMPSWAP_MIGRATED',
      sourceId: 'pumpfun',
      mint,
      pool: SAMPLE_POOL,
      slot: 3,
      occurredAt: new Date(clockMs).toISOString(),
      evidenceId: `solana:${'8'.repeat(88)}:outer-1`,
      loggedAt: new Date(clockMs).toISOString()
    })], 300);
    clockMs += 60_000;
    await engine.processPendingEntries();
  }
  assert.equal(engine.snapshot().killSwitch.active, true);
  assert.equal(engine.snapshot().killSwitch.reason, 'EXECUTION_FAILURES');
  assert.equal(alerts.some((a) => a.includes('KILL-SWITCH LIVE')), true);
});

test('JupiterSwapV2Executor serializes excludeDexes/excludeRouters and parses routePlan labels', async () => {
  const burner = generateBurnerKeypair();
  const unsignedTx = makeUnsignedV0Tx([burner.signer.publicKeyBytes]);
  let capturedUrl: URL | null = null;
  const executor = new JupiterSwapV2Executor({
    requestsPerMinute: 600,
    sleep: async () => {},
    fetcher: async (input) => {
      capturedUrl = new URL(String(input));
      return new Response(JSON.stringify({
        requestId: 'req-filter-1',
        inputMint: SAMPLE_MINT,
        outputMint: WSOL_MINT,
        inAmount: '1499648',
        outAmount: '24409514',
        priceImpact: 0,
        feeBps: 2,
        router: 'metis',
        routePlan: [
          { swapInfo: { label: 'Meteora DLMM Pro' } },
          { swapInfo: { label: 'Meteora DLMM Pro' } },
          { swapInfo: { label: 'Raydium CLMM' } }
        ],
        transaction: unsignedTx,
        lastValidBlockHeight: '123456',
        gasless: false,
        signatureFeeLamports: 5000,
        prioritizationFeeLamports: 0,
        rentFeeLamports: 0,
        taker: burner.signer.publicKey
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });

  const res = await executor.requestOrder({
    inputMint: SAMPLE_MINT,
    outputMint: WSOL_MINT,
    amountRaw: '1499648',
    taker: burner.signer.publicKey,
    slippageBps: 250,
    excludeDexes: ['Meteora DLMM', 'Meteora DLMM'],
    excludeRouters: ['jupiterz']
  });
  assert.equal(res.status, 'ok');
  assert.equal(capturedUrl?.searchParams.get('excludeDexes'), 'Meteora DLMM');
  assert.equal(capturedUrl?.searchParams.get('excludeRouters'), 'jupiterz');
  if (res.status === 'ok') {
    assert.deepEqual(res.order.routeLabels, ['Meteora DLMM Pro', 'Raydium CLMM']);
  }

  await assert.rejects(() => executor.requestOrder({
    inputMint: SAMPLE_MINT,
    outputMint: WSOL_MINT,
    amountRaw: '1499648',
    taker: burner.signer.publicKey,
    slippageBps: 250,
    excludeDexes: ['bad,label']
  }), /Invalid excludeDexes/);

  assert.equal(isRetryableProgramFailure({ status: 'FAILED', signature: SAMPLE_SIG, code: 4615026, reason: 'execute_code_4615026' }), true);
  assert.equal(isRetryableProgramFailure({ status: 'FAILED', signature: null, code: -1005, reason: 'execute_code_-1005' }), false);
  assert.equal(isRetryableProgramFailure({ status: 'UNKNOWN', signature: null, code: 4615026, reason: 'x' }), false);

  assert.deepEqual(
    deriveRetryExclusion({ router: 'metis', routeLabels: ['Meteora DLMM Pro'] }),
    { excludeDexes: ['Meteora DLMM Pro'], excludeRouters: [] }
  );
  assert.deepEqual(
    deriveRetryExclusion({ router: 'metis', routeLabels: [] }),
    { excludeDexes: [], excludeRouters: ['metis'] }
  );
});

test('LiveTraderEngine retries SELL once excluding failing route on positive program error code', async () => {
  const burner = generateBurnerKeypair();
  const unsignedTx = makeUnsignedV0Tx([burner.signer.publicKeyBytes]);
  const clockMs = Date.parse('2026-12-24T16:00:00.000Z');
  const orderCalls: Array<{ excludeDexes?: readonly string[]; excludeRouters?: readonly string[] }> = [];
  const events: Array<Record<string, unknown>> = [];
  const trades: ClosedLiveTrade[] = [];

  const initial: LiveStateDocument = {
    ...initialLiveState(clockMs),
    openPositions: [{
      id: `live:${SAMPLE_MINT}:1`,
      mint: SAMPLE_MINT,
      pool: SAMPLE_POOL,
      router: 'metis',
      openedAtMs: clockMs - 60_000,
      deadlineMs: clockMs + 3_600_000,
      entryLiquidityUsd: 40_000,
      entrySolLamports: '20000000',
      entrySol: 0.02,
      entryUsd: 3,
      entrySolPriceUsd: 150,
      entryTokensRaw: '1499648',
      entryImpactBps: 10,
      entryTxSignature: SAMPLE_SIG,
      peakReturnPct: 0,
      troughReturnPct: 0,
      lastReturnPct: 0,
      lastCheckedAtMs: clockMs - 4_000,
      consecutiveNoRoute: 0
    }]
  };

  let sellExecAttempt = 0;
  const engine = new LiveTraderEngine({
    config: { ...DEFAULT_LIVE_CONFIG, maxExecutionFailures: 1 },
    signer: burner.signer,
    now: () => clockMs,
    sleep: async () => {},
    authorities: { async fetchMintAuthorities() { return new Map(); } },
    liquidity: { async fetchPoolLiquidityUsd() { return 40_000; } },
    quoteClient: {
      async solPriceUsd() { return 150; },
      async quoteOrder(params) {
        return {
          status: 'ok',
          quote: {
            inputMint: params.inputMint,
            outputMint: WSOL_MINT,
            inAmountRaw: params.amountRaw,
            outAmountRaw: '32000000', // +60% -> TARGET
            inUsdValue: 4.8,
            outUsdValue: 4.8,
            priceImpactBps: 10,
            feeBps: 50,
            router: 'metis'
          }
        };
      }
    },
    executor: {
      async requestOrder(params) {
        orderCalls.push({ excludeDexes: params.excludeDexes, excludeRouters: params.excludeRouters });
        return {
          status: 'ok',
          order: {
            requestId: `sell-req-${orderCalls.length}`,
            inputMint: params.inputMint,
            outputMint: params.outputMint,
            inAmountRaw: params.amountRaw,
            outAmountRaw: '32000000',
            otherAmountThresholdRaw: null,
            priceImpactBps: 10,
            feeBps: 50,
            feeMint: null,
            router: orderCalls.length === 1 ? 'metis' : 'jupiterz',
            routeLabels: orderCalls.length === 1 ? [] : [],
            transactionBase64: unsignedTx,
            lastValidBlockHeight: '100',
            gasless: false,
            signatureFeeLamports: 5000,
            prioritizationFeeLamports: 0,
            rentFeeLamports: 0,
            signatureFeePayer: burner.signer.publicKey
          }
        };
      },
      async executeOrder() {
        sellExecAttempt++;
        if (sellExecAttempt === 1) {
          return {
            status: 'FAILED',
            signature: SAMPLE_SIG,
            code: 4615026,
            reason: 'execute_code_4615026'
          };
        }
        return {
          status: 'CONFIRMED',
          signature: '7'.repeat(88),
          slot: '200',
          totalInputAmountRaw: '1499648',
          totalOutputAmountRaw: '32000000',
          inputAmountResultRaw: '1499648',
          outputAmountResultRaw: '32000000'
        };
      }
    },
    rpc: {
      async getBalanceLamports() { return 200_000_000n; },
      async getTokenBalanceRaw() { return 1_499_648n; },
      async getLatestBlockhash() { return { blockhash: encodeBase58(new Uint8Array(32).fill(1)), lastValidBlockHeight: 100 }; },
      async simulateTransaction() { return { ok: true, err: null, unitsConsumed: 5000 }; },
      async sendTransaction() { return SAMPLE_SIG; },
      async getSignatureStatus() { return { found: true, confirmationStatus: 'confirmed', err: null }; }
    },
    notifier: { enabled: false, async sendHtml() {} },
    persistence: {
      async saveState() {},
      async appendTrade(trade) { trades.push(trade); },
      onEvent(event) { events.push(event); }
    }
  }, initial);

  assert.equal(await engine.pollOpenPositions(), 1);
  assert.equal(orderCalls.length, 2);
  assert.deepEqual(orderCalls[1].excludeRouters, ['metis']);
  assert.equal(trades.length, 1);
  assert.equal(trades[0].exitTxSignature, '7'.repeat(88));
  assert.equal(engine.snapshot().stats.executionFailures, 0);
  assert.equal(engine.snapshot().killSwitch.active, false);
  assert.equal(events.some((e) => e.mode === 'live-sell-retry'), true);
});

test('LiveTraderEngine enforces minSellsM5 gate before requesting BUY order', async () => {
  const burner = generateBurnerKeypair();
  let clockMs = Date.parse('2026-12-27T02:00:00.000Z');
  let orderCalls = 0;
  const engine = new LiveTraderEngine({
    config: { ...DEFAULT_LIVE_CONFIG, minLiquidityUsd: 25_000, minSellsM5: 5 },
    signer: burner.signer,
    now: () => clockMs,
    sleep: async () => {},
    authorities: {
      async fetchMintAuthorities(mints) {
        return new Map(mints.map((m) => [m, { mintAuthorityRevoked: true, freezeAuthorityRevoked: true }]));
      }
    },
    liquidity: {
      async fetchPoolLiquidityUsd() { return 1_135_000; },
      async fetchPoolEntrySnapshot() {
        return { liquidityUsd: 1_135_000, telemetry: { buysM5: 10, sellsM5: 1 } };
      }
    },
    quoteClient: {
      async solPriceUsd() { return 60; },
      async quoteOrder() { return { status: 'no_route' }; }
    },
    executor: {
      async requestOrder() { orderCalls++; return { status: 'no_route' }; },
      async executeOrder() { throw new Error('must not execute'); }
    },
    rpc: {
      async getBalanceLamports() { return 200_000_000n; },
      async getTokenBalanceRaw() { return 0n; },
      async getLatestBlockhash() { return { blockhash: encodeBase58(new Uint8Array(32).fill(1)), lastValidBlockHeight: 100 }; },
      async simulateTransaction() { return { ok: true, err: null, unitsConsumed: 5000 }; },
      async sendTransaction() { return SAMPLE_SIG; },
      async getSignatureStatus() { return { found: true, confirmationStatus: 'confirmed', err: null }; }
    },
    notifier: { enabled: false, async sendHtml() {} },
    persistence: { async saveState() {}, async appendTrade() {} }
  }, initialLiveState(clockMs));

  await engine.ingestJournalChunk([JSON.stringify({
    v: 1, kind: 'PUMPSWAP_MIGRATED', sourceId: 'pumpfun', mint: SAMPLE_MINT, pool: SAMPLE_POOL, slot: 1,
    occurredAt: new Date(clockMs).toISOString(), evidenceId: `solana:${SAMPLE_SIG}:outer-1`,
    loggedAt: new Date(clockMs).toISOString()
  })], 100);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 0);
  assert.equal(orderCalls, 0);
  assert.equal(engine.snapshot().stats.skipReasons.SELLS_M5_BELOW_MINIMUM, 1);
});

test('SolanaTxRpcClient.getTokenSupplyAndLargest feeds holder concentration safely', async () => {
  const { computeHolderConcentration } = await import('../src/shadow/engine.ts');
  const seenMethods: string[] = [];
  const rpc = new SolanaTxRpcClient({
    endpoint: 'https://mainnet.helius-rpc.com/',
    apiKey: 'helius_test_key_abc123',
    fetcher: async (input, init) => {
      assert.equal(String(input).includes('api-key=helius_test_key_abc123'), true);
      const body = JSON.parse(String(init?.body ?? '{}')) as { method: string; id: number };
      seenMethods.push(body.method);
      const result = body.method === 'getTokenSupply'
        ? { value: { amount: '1000' } }
        : { value: [{ amount: '350' }, { amount: '150' }, { amount: '100' }] };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }
  });
  const { supply, largest } = await rpc.getTokenSupplyAndLargest(SAMPLE_MINT);
  assert.deepEqual(seenMethods, ['getTokenSupply', 'getTokenLargestAccounts']);
  assert.deepEqual(computeHolderConcentration(supply, largest), {
    top1HolderPct: 35,
    top10ExclMaxPct: 25
  });
});

test('LiveTraderEngine V4 enforces hygiene gates and executes Partial TP1 + Runner TP2 swaps', async () => {
  const burner = generateBurnerKeypair();
  const unsignedTx = makeUnsignedV0Tx([burner.signer.publicKeyBytes]);
  let clockMs = Date.parse('2026-12-30T03:00:00.000Z');
  let tokenBalance = 0n;
  let quoteOutLamports = '30000000'; // +50% on 20_000_000
  let snapLiq = 120_000;
  let snapTelemetry = { buysM5: 28, sellsM5: 14, sellersM5: 9 };
  const sellAmounts: string[] = [];
  const alerts: string[] = [];
  const trades: ClosedLiveTrade[] = [];
  let execStep = 0;

  const engine = new LiveTraderEngine({
    config: {
      ...DEFAULT_LIVE_CONFIG,
      positionUsd: 3,
      minLiquidityUsd: 25_000,
      maxLiquidityUsd: 100_000,
      minSellsM5: 10,
      minSellersM5: 5,
      maxBuySellRatio: 3,
      ratchetActivateFraction: 0.25,
      ratchetFloorFraction: -0.05,
      partialExitFraction: 0.50,
      runnerStopFloorFraction: 0.05,
      runnerTrailActivateFraction: 0.60,
      runnerTrailDropFraction: 0.20,
      runnerTakeProfitFraction: 1.50,
      stagnationHoldMs: 30 * 60_000
    },
    signer: burner.signer,
    now: () => clockMs,
    sleep: async () => {},
    authorities: {
      async fetchMintAuthorities(mints) {
        return new Map(mints.map((m) => [m, { mintAuthorityRevoked: true, freezeAuthorityRevoked: true }]));
      }
    },
    liquidity: {
      async fetchPoolLiquidityUsd() { return snapLiq; },
      async fetchPoolEntrySnapshot() { return { liquidityUsd: snapLiq, telemetry: snapTelemetry }; }
    },
    quoteClient: {
      async solPriceUsd() { return 150; },
      async quoteOrder(params) {
        return {
          status: 'ok',
          quote: {
            inputMint: params.inputMint, outputMint: WSOL_MINT,
            inAmountRaw: params.amountRaw, outAmountRaw: quoteOutLamports,
            inUsdValue: 3, outUsdValue: 3, priceImpactBps: 25, feeBps: 50, router: 'metis'
          }
        };
      }
    },
    executor: {
      async requestOrder(params) {
        if (params.outputMint === WSOL_MINT) sellAmounts.push(params.amountRaw);
        return {
          status: 'ok',
          order: {
            requestId: `req-v4-${execStep}`,
            inputMint: params.inputMint, outputMint: params.outputMint,
            inAmountRaw: params.amountRaw,
            outAmountRaw: params.inputMint === WSOL_MINT ? '1000000' : (execStep === 1 ? '15000000' : '25000000'),
            otherAmountThresholdRaw: null, priceImpactBps: 20, feeBps: 50, feeMint: null,
            router: 'metis', transactionBase64: unsignedTx, lastValidBlockHeight: '100',
            gasless: false, signatureFeeLamports: 5000, prioritizationFeeLamports: 0,
            rentFeeLamports: 0, signatureFeePayer: burner.signer.publicKey
          }
        };
      },
      async executeOrder() {
        execStep++;
        if (execStep === 1) {
          tokenBalance = 1_000_000n;
          return {
            status: 'CONFIRMED', signature: SAMPLE_SIG, slot: '100',
            totalInputAmountRaw: '20000000', totalOutputAmountRaw: '1000000',
            inputAmountResultRaw: '20000000', outputAmountResultRaw: '1000000'
          };
        }
        if (execStep === 2) {
          tokenBalance = 500_000n;
          return {
            status: 'CONFIRMED', signature: '6'.repeat(88), slot: '102',
            totalInputAmountRaw: '500000', totalOutputAmountRaw: '15000000',
            inputAmountResultRaw: '500000', outputAmountResultRaw: '15000000'
          };
        }
        tokenBalance = 0n;
        return {
          status: 'CONFIRMED', signature: '7'.repeat(88), slot: '104',
          totalInputAmountRaw: '500000', totalOutputAmountRaw: '25000000',
          inputAmountResultRaw: '500000', outputAmountResultRaw: '25000000'
        };
      }
    },
    rpc: {
      async getBalanceLamports() { return 200_000_000n; },
      async getTokenBalanceRaw() { return tokenBalance; },
      async getLatestBlockhash() { return { blockhash: encodeBase58(new Uint8Array(32).fill(1)), lastValidBlockHeight: 100 }; },
      async simulateTransaction() { return { ok: true, err: null, unitsConsumed: 5000 }; },
      async sendTransaction() { return SAMPLE_SIG; },
      async getSignatureStatus() { return { found: true, confirmationStatus: 'confirmed', err: null }; }
    },
    notifier: { enabled: true, async sendHtml(html) { alerts.push(html); } },
    persistence: { async saveState() {}, async appendTrade(trade) { trades.push(trade); } }
  }, initialLiveState(clockMs));

  const emit = (mint: string, sigChar: string) => JSON.stringify({
    v: 1, kind: 'PUMPSWAP_MIGRATED', sourceId: 'pumpfun', mint, pool: SAMPLE_POOL, slot: 1,
    occurredAt: new Date(clockMs).toISOString(), evidenceId: `solana:${sigChar.repeat(88)}:outer-1`,
    loggedAt: new Date(clockMs).toISOString()
  });

  // Blocked by maxLiquidityUsd and maxBuySellRatio
  await engine.ingestJournalChunk([emit('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', '1')], 100);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 0);
  assert.equal(engine.snapshot().stats.skipReasons.LIQUIDITY_ABOVE_MAXIMUM, 1);

  snapLiq = 32_000;
  snapTelemetry = { buysM5: 45, sellsM5: 15, sellersM5: 8 };
  await engine.ingestJournalChunk([emit('Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', '2')], 200);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 0);
  assert.equal(engine.snapshot().stats.skipReasons.BUY_SELL_RATIO_TOO_HIGH, 1);

  // Valid organic pool enters cleanly
  snapTelemetry = { buysM5: 28, sellsM5: 14, sellersM5: 9 };
  await engine.ingestJournalChunk([emit(SAMPLE_MINT, '3')], 300);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 1);

  // Partial TP1 at +50% sells 500,000 tokens
  quoteOutLamports = '30000000';
  clockMs += 60_000;
  assert.equal(await engine.pollOpenPositions(), 0);
  assert.deepEqual(sellAmounts, ['500000']);
  assert.equal(engine.snapshot().openPositions[0].partialExited, true);
  assert.equal(alerts.some((a) => a.includes('PARTIAL TP1 (50% SOLD)')), true);

  // Runner TP2 at +150% sells remaining 500,000 tokens
  quoteOutLamports = '25000000'; // +150% on 10_000_000 remaining cost
  clockMs += 60_000;
  assert.equal(await engine.pollOpenPositions(), 1);
  assert.deepEqual(sellAmounts, ['500000', '500000']);
  assert.equal(trades.length, 1);
  assert.equal(trades[0].exitReason, 'RUNNER_TP');
  assert.equal(trades[0].exitSolLamports, '40000000');
  assert.equal(trades[0].returnPct, 100);
  assert.equal(trades[0].partialExited, true);
  assert.equal(trades[0].partialRealizedSolLamports, '15000000');
  assert.equal(trades[0].partialExitTxSignature, '6'.repeat(88));
  assert.equal(trades[0].exitTxSignature, '7'.repeat(88));
});

