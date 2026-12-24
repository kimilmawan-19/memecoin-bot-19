import { homedir } from 'node:os';
import { join } from 'node:path';
import { initOrLoadBurnerWallet, loadBurnerSigner, walletMonitorUrls } from './wallet/burner.ts';
import { PublicRpcClient } from './providers/solana/public-rpc.ts';

const DEFAULT_WALLET_PATH = join(homedir(), '.config', 'memecoin-bot', 'burner-wallet.json');
const DEFAULT_RPC_URL = 'https://api.mainnet-beta.solana.com';

type Command = 'init' | 'status';

function parseArgs(argv: readonly string[]): Readonly<{
  command: Command;
  walletPath: string;
  rpcUrl: string;
}> {
  const commandRaw = argv[0] ?? 'status';
  if (commandRaw !== 'init' && commandRaw !== 'status') {
    throw new Error('Usage: node src/burner-wallet.ts [init|status] [--wallet-path PATH] [--rpc-url URL]');
  }
  let walletPath = DEFAULT_WALLET_PATH;
  let rpcUrl = DEFAULT_RPC_URL;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[++i];
    if (!next) throw new Error(`Missing value for ${arg}`);
    if (arg === '--wallet-path') walletPath = next;
    else if (arg === '--rpc-url') rpcUrl = next;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return { command: commandRaw, walletPath, rpcUrl };
}

async function fetchSolBalance(rpcUrl: string, publicKey: string): Promise<number | null> {
  try {
    const rpc = new PublicRpcClient(rpcUrl, { requestsPerMinute: 30, heavyRequestsPerMinute: 6 });
    const raw = await rpc.call('getMultipleAccounts', [[publicKey], { encoding: 'base64' }]);
    if (!raw || typeof raw !== 'object' || !('value' in raw)) return null;
    const list = (raw as { value?: unknown }).value;
    if (!Array.isArray(list)) return null;
    const first = list[0];
    if (first === null) return 0;
    if (!first || typeof first !== 'object' || !('lamports' in first)) return null;
    const lamports = (first as { lamports?: unknown }).lamports;
    return typeof lamports === 'number' && Number.isFinite(lamports) && lamports >= 0
      ? lamports / 1_000_000_000
      : null;
  } catch {
    return null;
  }
}

// Never prints secret key material. Only public address and monitoring URLs are emitted.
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
  const solBalance = await fetchSolBalance(args.rpcUrl, existing.signer.publicKey);
  const urls = walletMonitorUrls(existing.signer.publicKey);
  process.stdout.write(`${JSON.stringify({
    mode: 'burner-wallet',
    status: 'ready',
    createdAt: existing.createdAt,
    publicKey: existing.signer.publicKey,
    solBalance,
    ...urls
  })}\n`);
}

main().catch((error: unknown) => {
  const detail = error instanceof Error ? error.message : 'Burner wallet command failed';
  process.stderr.write(`BURNER_WALLET_FAILED: ${detail}\n`);
  process.exitCode = 1;
});
