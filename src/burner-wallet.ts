import { homedir } from 'node:os';
import { join } from 'node:path';
import { validSolanaAddress } from './core/address.ts';
import { initOrLoadBurnerWallet, loadBurnerSigner, walletMonitorUrls } from './wallet/burner.ts';
import { buildSystemTransferTransaction } from './solana/transaction.ts';
import {
  SolanaTxRpcClient, waitForSignatureConfirmation
} from './providers/solana/tx-rpc.ts';

const DEFAULT_WALLET_PATH = join(homedir(), '.config', 'memecoin-bot', 'burner-wallet.json');
const DEFAULT_RPC_URL = 'https://api.mainnet-beta.solana.com';
const LAMPORTS_PER_SOL = 1_000_000_000n;
const SYSTEM_TRANSFER_FEE_LAMPORTS = 5_000n;

type Command = 'init' | 'status' | 'withdraw';

type ParsedArgs = Readonly<{
  command: Command;
  walletPath: string;
  rpcUrl: string;
  to: string | null;
  amountSol: string | null;
  withdrawAll: boolean;
  confirm: boolean;
}>;

function parseArgs(argv: readonly string[]): ParsedArgs {
  const commandRaw = argv[0] ?? 'status';
  if (commandRaw !== 'init' && commandRaw !== 'status' && commandRaw !== 'withdraw') {
    throw new Error(
      'Usage: node src/burner-wallet.ts [init|status|withdraw] [--wallet-path PATH] [--rpc-url URL] [--to PUBKEY (--amount-sol SOL | --all) [--dry-run | --confirm]]'
    );
  }
  let walletPath = DEFAULT_WALLET_PATH;
  let rpcUrl = DEFAULT_RPC_URL;
  let to: string | null = null;
  let amountSol: string | null = null;
  let withdrawAll = false;
  let confirm = false;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--all') {
      withdrawAll = true;
      continue;
    }
    if (arg === '--confirm') {
      confirm = true;
      continue;
    }
    if (arg === '--dry-run') {
      confirm = false;
      continue;
    }
    const next = argv[++i];
    if (!next) throw new Error(`Missing value for ${arg}`);
    if (arg === '--wallet-path') walletPath = next;
    else if (arg === '--rpc-url') rpcUrl = next;
    else if (arg === '--to') to = next;
    else if (arg === '--amount-sol') amountSol = next;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (commandRaw === 'withdraw') {
    if (!to || !validSolanaAddress(to)) {
      throw new Error('Withdraw requires a valid Solana destination via --to <PUBKEY>');
    }
    if ((withdrawAll && amountSol !== null) || (!withdrawAll && amountSol === null)) {
      throw new Error('Specify exactly one of --amount-sol <SOL> or --all');
    }
  }
  return { command: commandRaw, walletPath, rpcUrl, to, amountSol, withdrawAll, confirm };
}

export function parseSolToLamports(raw: string): bigint {
  const trimmed = raw.trim();
  if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,9})?$/.test(trimmed)) {
    throw new Error('Invalid --amount-sol format (up to 9 decimal places)');
  }
  const [whole, frac = ''] = trimmed.split('.');
  const paddedFrac = frac.padEnd(9, '0');
  const lamports = BigInt(whole) * LAMPORTS_PER_SOL + BigInt(paddedFrac);
  if (lamports <= 0n) throw new Error('--amount-sol must be greater than zero');
  return lamports;
}

function formatSol(lamports: bigint): string {
  const whole = lamports / LAMPORTS_PER_SOL;
  const frac = (lamports % LAMPORTS_PER_SOL).toString().padStart(9, '0').replace(/0+$/, '');
  return frac.length > 0 ? `${whole}.${frac}` : `${whole}`;
}

function resolveRpcEndpoint(explicitUrl: string): { endpoint: string; apiKey?: string } {
  const heliusKey = process.env.HELIUS_API_KEY?.trim();
  if (explicitUrl === DEFAULT_RPC_URL && heliusKey) {
    return { endpoint: 'https://mainnet.helius-rpc.com/', apiKey: heliusKey };
  }
  return { endpoint: explicitUrl };
}

// Never prints secret key material. Only public address, balance, and tx links are emitted.
async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === 'init') {
    const wallet = await initOrLoadBurnerWallet(args.walletPath);
    const urls = walletMonitorUrls(wallet.publicKey);
    process.stdout.write(`${JSON.stringify({
      mode: 'burner-wallet',
      status: wallet.status,
      createdAt: wallet.createdAt,
      publicKey: wallet.publicKey,
      ...urls
    })}\n`);
    return;
  }

  const existing = await loadBurnerSigner(args.walletPath);
  const rpcCfg = resolveRpcEndpoint(args.rpcUrl);
  const rpc = new SolanaTxRpcClient(rpcCfg);

  if (args.command === 'status') {
    let solBalance: number | null = null;
    try {
      const lamports = await rpc.getBalanceLamports(existing.signer.publicKey);
      solBalance = Number(lamports) / 1_000_000_000;
    } catch {
      solBalance = null;
    }
    const urls = walletMonitorUrls(existing.signer.publicKey);
    process.stdout.write(`${JSON.stringify({
      mode: 'burner-wallet',
      status: 'ready',
      createdAt: existing.createdAt,
      publicKey: existing.signer.publicKey,
      solBalance,
      ...urls
    })}\n`);
    return;
  }

  // withdraw
  const destination = args.to!;
  if (destination === existing.signer.publicKey) {
    throw new Error('Destination address must differ from burner wallet');
  }
  const balanceLamports = await rpc.getBalanceLamports(existing.signer.publicKey);
  if (balanceLamports <= SYSTEM_TRANSFER_FEE_LAMPORTS) {
    throw new Error(`Insufficient balance (${formatSol(balanceLamports)} SOL) to cover network fee`);
  }
  const amountLamports = args.withdrawAll
    ? balanceLamports - SYSTEM_TRANSFER_FEE_LAMPORTS
    : parseSolToLamports(args.amountSol!);

  if (amountLamports + SYSTEM_TRANSFER_FEE_LAMPORTS > balanceLamports) {
    throw new Error(
      `Insufficient balance: have ${formatSol(balanceLamports)} SOL, need ${formatSol(amountLamports + SYSTEM_TRANSFER_FEE_LAMPORTS)} SOL (incl. 0.000005 SOL fee)`
    );
  }

  const { blockhash } = await rpc.getLatestBlockhash('confirmed');
  const built = buildSystemTransferTransaction({
    signer: existing.signer,
    to: destination,
    lamports: amountLamports,
    recentBlockhash: blockhash
  });
  const simulation = await rpc.simulateTransaction(built.transactionBase64);
  if (!simulation.ok) {
    throw new Error('Withdrawal transaction simulation failed; nothing was sent');
  }

  if (!args.confirm) {
    process.stdout.write(`${JSON.stringify({
      mode: 'burner-withdraw',
      dryRun: true,
      from: existing.signer.publicKey,
      to: destination,
      amountSol: formatSol(amountLamports),
      feeSol: formatSol(SYSTEM_TRANSFER_FEE_LAMPORTS),
      remainingSol: formatSol(balanceLamports - amountLamports - SYSTEM_TRANSFER_FEE_LAMPORTS),
      simulatedOk: simulation.ok,
      unitsConsumed: simulation.unitsConsumed,
      note: 'Re-run with --confirm to broadcast this withdrawal'
    })}\n`);
    return;
  }

  const signature = await rpc.sendTransaction(built.transactionBase64);
  const confirmation = await waitForSignatureConfirmation(rpc, signature, {
    timeoutMs: 45_000,
    pollIntervalMs: 2_000
  });
  process.stdout.write(`${JSON.stringify({
    mode: 'burner-withdraw',
    dryRun: false,
    from: existing.signer.publicKey,
    to: destination,
    amountSol: formatSol(amountLamports),
    feeSol: formatSol(SYSTEM_TRANSFER_FEE_LAMPORTS),
    signature,
    solscanTxUrl: `https://solscan.io/tx/${encodeURIComponent(signature)}`,
    status: confirmation.status
  })}\n`);
  if (confirmation.status === 'FAILED') {
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  const detail = error instanceof Error ? error.message : 'Burner wallet command failed';
  process.stderr.write(`BURNER_WALLET_FAILED: ${detail}\n`);
  process.exitCode = 1;
});
