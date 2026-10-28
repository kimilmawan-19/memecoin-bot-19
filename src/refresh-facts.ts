// P4′: daily mint-fact refresh from PUBLIC sources only — getMultipleAccounts
// on a public Solana RPC (current mint/freeze authority state) plus
// GeckoTerminal pool details (reserve_in_usd liquidity). Never touches
// Helius: no key is even read by this process. Results append to the
// data/mint-facts.jsonl sidecar that the stream gate consults.
import { appendFile, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { candidatesFromJournal } from './backtest/candles.ts';
import { GeckoTerminalClient, type PoolInfo } from './backtest/gecko.ts';
import {
  loadMintFacts, refreshMintFacts, selectPendingTargets,
  type MintAccountSource, type MintFact, type PoolLiquiditySource
} from './enrichment/mint-facts.ts';
import { PublicRpcClient, type JsonRpcFetcher } from './providers/solana/public-rpc.ts';

const DEFAULT_RPC_URL = 'https://api.mainnet-beta.solana.com';

export type FactsArgs = Readonly<{
  journalPath: string;
  factsPath: string;
  rpcUrl: string;
  requestsPerMinute: number;
  gtRequestsPerMinute: number;
  maxMints: number;
  recheckHours: number;
  windowDays: number;
  dryRun: boolean;
}>;

export function parseFactsArgs(argv: readonly string[]): FactsArgs {
  let journalPath = 'data/discovered-events.jsonl';
  let factsPath = 'data/mint-facts.jsonl';
  let rpcUrl = DEFAULT_RPC_URL;
  let requestsPerMinute = 20;
  let gtRequestsPerMinute = 20;
  let maxMints = 400;
  let recheckHours = 24;
  let windowDays = 14;
  let dryRun = false;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    const value = (name: string): string => {
      const next = argv[++index];
      if (next === undefined) throw new Error(`Missing value for ${name}`);
      return next;
    };
    if (argument === '--journal-path') journalPath = value(argument);
    else if (argument === '--facts-path') factsPath = value(argument);
    else if (argument === '--rpc-url') rpcUrl = value(argument);
    else if (argument === '--requests-per-minute') requestsPerMinute = Number(value(argument));
    else if (argument === '--gt-requests-per-minute') gtRequestsPerMinute = Number(value(argument));
    else if (argument === '--max-mints') maxMints = Number(value(argument));
    else if (argument === '--recheck-hours') recheckHours = Number(value(argument));
    else if (argument === '--window-days') windowDays = Number(value(argument));
    else if (argument === '--dry-run') dryRun = true;
    else throw new Error(`Unknown argument: ${argument}`);
  }
  if (journalPath.trim().length === 0 || factsPath.trim().length === 0) throw new Error('Invalid facts paths');
  if (!Number.isInteger(requestsPerMinute) || requestsPerMinute < 1 || requestsPerMinute > 60) {
    throw new Error('Invalid RPC rate');
  }
  if (!Number.isInteger(gtRequestsPerMinute) || gtRequestsPerMinute < 1 || gtRequestsPerMinute > 30) {
    throw new Error('Invalid GeckoTerminal rate');
  }
  if (!Number.isInteger(maxMints) || maxMints < 1 || maxMints > 5_000) throw new Error('Invalid max mints');
  if (!Number.isInteger(recheckHours) || recheckHours < 1 || recheckHours > 336) throw new Error('Invalid recheck hours');
  if (!Number.isInteger(windowDays) || windowDays < 1 || windowDays > 60) throw new Error('Invalid window days');
  return { journalPath, factsPath, rpcUrl, requestsPerMinute, gtRequestsPerMinute,
    maxMints, recheckHours, windowDays, dryRun };
}

// Public RPC getMultipleAccounts adapter: base64 account data per mint.
export function createMintAccountSource(rpc: PublicRpcClient): MintAccountSource {
  return {
    async getMintAccounts(mints) {
      const result = await rpc.call('getMultipleAccounts', [
        [...mints], { encoding: 'base64', commitment: 'confirmed' }
      ]);
      const value = (result as { value?: unknown } | null)?.value;
      if (!Array.isArray(value) || value.length !== mints.length) {
        throw new Error('Public RPC getMultipleAccounts shape unexpected');
      }
      return value.map((entry) => {
        if (!entry || typeof entry !== 'object') return null;
        const data = (entry as { data?: unknown }).data;
        return Array.isArray(data) && typeof data[0] === 'string' ? data[0] : null;
      });
    }
  };
}

export function createPoolLiquiditySource(gecko: {
  fetchPoolInfo(pool: string): Promise<PoolInfo>;
}): PoolLiquiditySource {
  return {
    async fetchReserveUsd(pool) {
      const info = await gecko.fetchPoolInfo(pool);
      if (info.delisted === true) return null;
      return info.reserveInUsd;
    }
  };
}

function emit(value: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function safety(): Readonly<{
  readOnly: true; signingEnabled: false; transactionsSubmitted: 0; heliusRequests: 0;
}> {
  return { readOnly: true, signingEnabled: false, transactionsSubmitted: 0, heliusRequests: 0 };
}

export async function runRefreshFacts(
  args: FactsArgs,
  fetcher?: JsonRpcFetcher
): Promise<{ pending: number; written: number }> {
  const text = await readFile(args.journalPath, 'utf8').catch(() => {
    throw new Error('Journal file not found');
  });
  const events = candidatesFromJournal(text.split('\n').filter((line) => line.trim().length > 0))
    .map((candidate) => ({
      mint: candidate.mint, pool: candidate.pool, occurredAtMs: candidate.occurredAtMs
    }));
  const facts = await loadMintFacts(args.factsPath);
  const pending = selectPendingTargets(events, facts, {
    nowMs: Date.now(),
    recheckMs: args.recheckHours * 3_600_000,
    windowMs: args.windowDays * 86_400_000,
    maxMints: args.maxMints
  });
  emit({
    mode: 'facts-start', journalEvents: events.length, distinctMints: events.length,
    pending: pending.length, rpcUrl: args.rpcUrl, dryRun: args.dryRun, safety: safety()
  });
  if (args.dryRun || pending.length === 0) return { pending: pending.length, written: 0 };

  const rpc = new PublicRpcClient(args.rpcUrl, {
    requestsPerMinute: args.requestsPerMinute,
    heavyRequestsPerMinute: Math.min(args.requestsPerMinute, 12),
    ...(fetcher ? { fetcher } : {})
  });
  const gecko = new GeckoTerminalClient({ requestsPerMinute: args.gtRequestsPerMinute });
  let written = 0;
  const writtenFacts = await refreshMintFacts({
    accounts: createMintAccountSource(rpc),
    pools: createPoolLiquiditySource(gecko),
    log: async (fact) => {
      await appendFile(args.factsPath, `${JSON.stringify(fact)}\n`, 'utf8');
      written++;
      emit({ mode: 'fact', mint: fact.mint, source: fact.source,
        mintAuthorityRevoked: fact.mintAuthorityRevoked,
        freezeAuthorityRevoked: fact.freezeAuthorityRevoked,
        liquidityUsd: fact.liquidityUsd });
    }
  }, pending);
  const withAuthority = writtenFacts.filter((fact: MintFact) => fact.mintAuthorityRevoked !== null).length;
  const withLiquidity = writtenFacts.filter((fact: MintFact) => fact.liquidityUsd !== null).length;
  emit({ mode: 'facts-done', pending: pending.length, written, withAuthority, withLiquidity,
    safety: safety() });
  return { pending: pending.length, written };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await runRefreshFacts(parseFactsArgs(process.argv.slice(2)));
  } catch (error) {
    emit({ mode: 'facts-failed', error: error instanceof Error ? error.message : 'Unknown error' });
    process.exitCode = 1;
  }
}
