import { homedir } from 'node:os';
import { join } from 'node:path';
import { validSolanaAddress } from './core/address.ts';
import { loadBurnerSigner } from './wallet/burner.ts';
import { JupiterSwapV2Client, USDC_MINT, WSOL_MINT } from './providers/jupiter/swap-v2.ts';
import { SolanaTxRpcClient } from './providers/solana/tx-rpc.ts';
import {
  JupiterSwapV2Executor, validateAndSignSwapOrder, type SwapGuardLimits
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
  confirm: boolean;
  walletPath: string;
  rpcUrl: string;
}>;

function parseArgs(argv: readonly string[]): CliArgs {
  const modeRaw = argv[0] ?? 'roundtrip';
  if (modeRaw !== 'buy' && modeRaw !== 'sell' && modeRaw !== 'roundtrip') {
    throw new Error(
      'Usage: node src/dust-swap.ts [buy|sell|roundtrip] [--mint MINT] [--usd 1.5] [--slippage-bps 250] [--dry-run | --confirm]'
    );
  }
  let mint = USDC_MINT;
  let usd = 1.5;
  let slippageBps = 250;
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
  return { mode: modeRaw, mint, usd, slippageBps, confirm, walletPath, rpcUrl };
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
      slippageBps: args.slippageBps
    });
    if (orderOutcome.status !== 'ok') {
      throw new Error(`BUY order unavailable: ${orderOutcome.status}`);
    }
    const signed = validateAndSignSwapOrder(orderOutcome.order, signer, limits);
    process.stdout.write(`${JSON.stringify({
      step: 'buy-order-inspected',
      router: orderOutcome.order.router,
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

    const sellOrder = await executor.requestOrder({
      inputMint: args.mint,
      outputMint: WSOL_MINT,
      amountRaw: tokenBalance.toString(),
      taker: signer.publicKey,
      slippageBps: args.slippageBps
    });
    if (sellOrder.status !== 'ok') {
      throw new Error(`SELL order unavailable: ${sellOrder.status}`);
    }
    const signedSell = validateAndSignSwapOrder(sellOrder.order, signer, limits);
    process.stdout.write(`${JSON.stringify({
      step: 'sell-order-inspected',
      router: sellOrder.order.router,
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
    const solBalanceAfter = await rpc.getBalanceLamports(signer.publicKey);
    process.stdout.write(`${JSON.stringify({
      step: 'sell-executed',
      ...execSell,
      ...(execSell.signature ? { solscanTxUrl: `https://solscan.io/tx/${encodeURIComponent(execSell.signature)}` } : {}),
      solBalanceAfter: +(Number(solBalanceAfter) / 1_000_000_000).toFixed(6),
      solDeltaLamports: (solBalanceAfter - solBalanceBefore).toString()
    })}\n`);
    if (execSell.status !== 'CONFIRMED') process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  const detail = error instanceof Error ? error.message : 'Dust swap failed';
  process.stderr.write(`DUST_SWAP_FAILED: ${detail}\n`);
  process.exitCode = 1;
});
