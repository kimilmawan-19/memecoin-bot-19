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
  JupiterSwapV2Executor, validateAndSignSwapOrder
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
