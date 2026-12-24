import { homedir } from 'node:os';
import { join } from 'node:path';
import { validSolanaAddress } from './core/address.ts';
import { loadBurnerSigner } from './wallet/burner.ts';
import { JupiterSwapV2Client, USDC_MINT, WSOL_MINT } from './providers/jupiter/swap-v2.ts';
import { SolanaTxRpcClient } from './providers/solana/tx-rpc.ts';
import {
  deriveRetryExclusion, isRetryableProgramFailure, JupiterSwapV2Executor,
  validateAndSignSwapOrder, type SwapGuardLimits
} from './execution/jupiter/swap-v2-exec.ts';

const DEFAULT_WALLET_PATH = join(homedir(), '.config', 'memecoin-bot', 'burner-wallet.json');
const DEFAULT_RPC_URL = 'https://api.mainnet-beta.solana.com';
const HARD_MAX_DUST_USD = 5;

type DustMode = 'buy' | 'sell' | 'roundtrip';

type CliArgs = Readonly<{
  mode: DustMode;
  mint: string;
  usd: number;
  slippageBps: number;
  amountBps: number;
  excludeDexes: readonly string[];
  excludeRouters: readonly string[];
  confirm: boolean;
  walletPath: string;
  rpcUrl: string;
}>;

function parseCsvList(raw: string): string[] {
  return raw.split(',').map((item) => item.trim()).filter((item) => item.length > 0);
}

function parseArgs(argv: readonly string[]): CliArgs {
  const modeRaw = argv[0] ?? 'roundtrip';
  if (modeRaw !== 'buy' && modeRaw !== 'sell' && modeRaw !== 'roundtrip') {
    throw new Error(
      'Usage: node src/dust-swap.ts [buy|sell|roundtrip] [--mint MINT] [--usd 1.5] [--slippage-bps 250] [--amount-bps 10000] [--exclude-dexes A,B] [--exclude-routers metis] [--dry-run | --confirm]'
    );
  }
  let mint = USDC_MINT;
  let usd = 1.5;
  let slippageBps = 250;
  let amountBps = 10_000;
  let excludeDexes: string[] = [];
  let excludeRouters: string[] = [];
  let confirm = false;
  let walletPath = DEFAULT_WALLET_PATH;
  let rpcUrl = DEFAULT_RPC_URL;

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--confirm') { confirm = true; continue; }
    if (arg === '--dry-run') { confirm = false; continue; }
    const next = argv[++i];
    if (!next) throw new Error(`Missing value for ${arg}`);
    if (arg === '--mint') mint = next;
    else if (arg === '--usd') usd = Number(next);
    else if (arg === '--slippage-bps') slippageBps = Number(next);
    else if (arg === '--amount-bps') amountBps = Number(next);
    else if (arg === '--exclude-dexes') excludeDexes = parseCsvList(next);
    else if (arg === '--exclude-routers') excludeRouters = parseCsvList(next);
    else if (arg === '--wallet-path') walletPath = next;
    else if (arg === '--rpc-url') rpcUrl = next;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!validSolanaAddress(mint) || mint === WSOL_MINT) {
    throw new Error('Invalid --mint (must be a non-WSOL Solana mint address)');
  }
  if (!Number.isFinite(usd) || usd < 0.25 || usd > HARD_MAX_DUST_USD) {
    throw new Error(`--usd must be between 0.25 and ${HARD_MAX_DUST_USD} (hard dust-test ceiling)`);
  }
  if (!Number.isInteger(slippageBps) || slippageBps < 10 || slippageBps > 1_000) {
    throw new Error('--slippage-bps must be an integer between 10 and 1000');
  }
  if (!Number.isInteger(amountBps) || amountBps < 5_000 || amountBps > 10_000) {
    throw new Error('--amount-bps must be an integer between 5000 and 10000');
  }
  return {
    mode: modeRaw,
    mint,
    usd,
    slippageBps,
    amountBps,
    excludeDexes,
    excludeRouters,
    confirm,
    walletPath,
    rpcUrl
  };
}

function resolveRpcEndpoint(explicitUrl: string): { endpoint: string; apiKey?: string } {
  const heliusKey = process.env.HELIUS_API_KEY?.trim();
  if (explicitUrl === DEFAULT_RPC_URL && heliusKey) {
    return { endpoint: 'https://mainnet.helius-rpc.com/', apiKey: heliusKey };
  }
  return { endpoint: explicitUrl };
}

async function pollTokenBalance(
  rpc: SolanaTxRpcClient,
  owner: string,
  mint: string,
  expectNonZero: boolean
): Promise<bigint> {
  for (let i = 0; i < 6; i++) {
    try {
      const bal = await rpc.getTokenBalanceRaw(owner, mint);
      if (!expectNonZero || bal > 0n) return bal;
    } catch {
      // retry briefly
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  return await rpc.getTokenBalanceRaw(owner, mint);
}

// Manual mainnet dust-swap verification CLI. Defaults strictly to --dry-run;
// only broadcasts when --confirm is passed. Hard-capped at $5.
async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const { signer } = await loadBurnerSigner(args.walletPath);
  const rpc = new SolanaTxRpcClient(resolveRpcEndpoint(args.rpcUrl));
  const quoteClient = new JupiterSwapV2Client({ apiKey: process.env.JUPITER_API_KEY });
  const executor = new JupiterSwapV2Executor({ apiKey: process.env.JUPITER_API_KEY });

  const limits: SwapGuardLimits = {
    maxPriceImpactBps: 500,
    maxSlippageBps: args.slippageBps,
    maxFeeLamports: 5_000_000, // 0.005 SOL hard cap for dust test
    allowGasless: true
  };

  const solBalanceBefore = await rpc.getBalanceLamports(signer.publicKey);
  const solPriceUsd = await quoteClient.solPriceUsd();
  const lamportsIn = BigInt(Math.max(100_000, Math.round((args.usd / solPriceUsd) * 1_000_000_000)));

  process.stdout.write(`${JSON.stringify({
    mode: 'dust-swap-start',
    action: args.mode,
    dryRun: !args.confirm,
    wallet: signer.publicKey,
    mint: args.mint,
    usdTarget: args.usd,
    solPriceUsd: +solPriceUsd.toFixed(2),
    solBalanceBefore: +(Number(solBalanceBefore) / 1_000_000_000).toFixed(6)
  })}\n`);

  if (args.mode === 'buy' || args.mode === 'roundtrip') {
    const orderOutcome = await executor.requestOrder({
      inputMint: WSOL_MINT,
      outputMint: args.mint,
      amountRaw: lamportsIn.toString(),
      taker: signer.publicKey,
      slippageBps: args.slippageBps,
      excludeDexes: args.excludeDexes,
      excludeRouters: args.excludeRouters
    });
    if (orderOutcome.status !== 'ok') {
      throw new Error(`BUY order unavailable: ${orderOutcome.status}`);
    }
    const signed = validateAndSignSwapOrder(orderOutcome.order, signer, limits);
    process.stdout.write(`${JSON.stringify({
      step: 'buy-order-inspected',
      router: orderOutcome.order.router,
      routeLabels: orderOutcome.order.routeLabels ?? [],
      inLamports: orderOutcome.order.inAmountRaw,
      expectedOutRaw: orderOutcome.order.outAmountRaw,
      priceImpactBps: orderOutcome.order.priceImpactBps,
      feeBps: orderOutcome.order.feeBps,
      gasless: orderOutcome.order.gasless,
      txVersion: signed.inspected.version,
      requiredSigs: signed.inspected.numRequiredSignatures,
      signerIndex: signed.inspected.signerIndex,
      byteLength: signed.inspected.byteLength
    })}\n`);

    if (!args.confirm) {
      process.stdout.write(`${JSON.stringify({
        mode: 'dust-swap-done',
        dryRun: true,
        note: 'Dry-run passed signature & guard inspection. Re-run with --confirm to execute on mainnet.'
      })}\n`);
      return;
    }

    const exec = await executor.executeOrder({
      signedTransactionBase64: signed.signedTransactionBase64,
      requestId: orderOutcome.order.requestId,
      lastValidBlockHeight: orderOutcome.order.lastValidBlockHeight
    });
    process.stdout.write(`${JSON.stringify({
      step: 'buy-executed',
      ...exec,
      ...(exec.signature ? { solscanTxUrl: `https://solscan.io/tx/${encodeURIComponent(exec.signature)}` } : {})
    })}\n`);
    if (exec.status !== 'CONFIRMED') {
      process.exitCode = 1;
      return;
    }
  }

  if (args.mode === 'sell' || args.mode === 'roundtrip') {
    const tokenBalance = args.confirm
      ? await pollTokenBalance(rpc, signer.publicKey, args.mint, true)
      : await rpc.getTokenBalanceRaw(signer.publicKey, args.mint);
    if (tokenBalance <= 0n) {
      if (!args.confirm) {
        process.stdout.write(`${JSON.stringify({
          step: 'sell-skipped-dry-run',
          reason: 'no existing token balance in burner wallet'
        })}\n`);
        return;
      }
      throw new Error('No token balance found on-chain to sell');
    }

    const sellAmountRaw = args.amountBps < 10_000
      ? (tokenBalance * BigInt(args.amountBps)) / 10_000n
      : tokenBalance;
    if (sellAmountRaw <= 0n) {
      throw new Error('Computed sell amount is zero');
    }

    let excludeDexes: readonly string[] = args.excludeDexes;
    let excludeRouters: readonly string[] = args.excludeRouters;
    let lastExecSell: Awaited<ReturnType<typeof executor.executeOrder>> | null = null;

    for (let attempt = 1; attempt <= 2; attempt++) {
      const sellOrder = await executor.requestOrder({
        inputMint: args.mint,
        outputMint: WSOL_MINT,
        amountRaw: sellAmountRaw.toString(),
        taker: signer.publicKey,
        slippageBps: args.slippageBps,
        excludeDexes,
        excludeRouters
      });
      if (sellOrder.status !== 'ok') {
        if (attempt === 1) throw new Error(`SELL order unavailable: ${sellOrder.status}`);
        process.stdout.write(`${JSON.stringify({
          step: 'sell-retry-unavailable',
          attempt,
          status: sellOrder.status,
          excludeDexes,
          excludeRouters
        })}\n`);
        break;
      }
      const signedSell = validateAndSignSwapOrder(sellOrder.order, signer, limits);
      process.stdout.write(`${JSON.stringify({
        step: attempt === 1 ? 'sell-order-inspected' : 'sell-retry-order-inspected',
        attempt,
        router: sellOrder.order.router,
        routeLabels: sellOrder.order.routeLabels ?? [],
        excludeDexes,
        excludeRouters,
        inTokensRaw: sellOrder.order.inAmountRaw,
        expectedOutLamports: sellOrder.order.outAmountRaw,
        priceImpactBps: sellOrder.order.priceImpactBps,
        feeBps: sellOrder.order.feeBps,
        gasless: sellOrder.order.gasless,
        txVersion: signedSell.inspected.version
      })}\n`);

      if (!args.confirm) return;

      const execSell = await executor.executeOrder({
        signedTransactionBase64: signedSell.signedTransactionBase64,
        requestId: sellOrder.order.requestId,
        lastValidBlockHeight: sellOrder.order.lastValidBlockHeight
      });
      lastExecSell = execSell;
      if (execSell.status === 'CONFIRMED') break;
      if (attempt === 1 && isRetryableProgramFailure(execSell)) {
        const nextExclusions = deriveRetryExclusion(sellOrder.order, excludeDexes, excludeRouters);
        if (nextExclusions) {
          process.stdout.write(`${JSON.stringify({
            step: 'sell-attempt-failed-retrying',
            attempt,
            code: execSell.code,
            signature: execSell.signature,
            nextExcludeDexes: nextExclusions.excludeDexes,
            nextExcludeRouters: nextExclusions.excludeRouters
          })}\n`);
          excludeDexes = nextExclusions.excludeDexes;
          excludeRouters = nextExclusions.excludeRouters;
          continue;
        }
      }
      break;
    }

    const solBalanceAfter = await rpc.getBalanceLamports(signer.publicKey);
    process.stdout.write(`${JSON.stringify({
      step: 'sell-executed',
      ...(lastExecSell ?? { status: 'FAILED', signature: null, code: null, reason: 'no_order' }),
      ...(lastExecSell?.signature ? { solscanTxUrl: `https://solscan.io/tx/${encodeURIComponent(lastExecSell.signature)}` } : {}),
      solBalanceAfter: +(Number(solBalanceAfter) / 1_000_000_000).toFixed(6),
      solDeltaLamports: (solBalanceAfter - solBalanceBefore).toString()
    })}\n`);
    if (!lastExecSell || lastExecSell.status !== 'CONFIRMED') process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  const detail = error instanceof Error ? error.message : 'Dust swap failed';
  process.stderr.write(`DUST_SWAP_FAILED: ${detail}\n`);
  process.exitCode = 1;
});
