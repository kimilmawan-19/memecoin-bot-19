// P4′: daily PUBLIC mint-fact enrichment. Journal events proved that pump.fun
// migrate transactions carry no token-mint authority operations, so current
// authority state and liquidity cannot come from the Helius stream at zero
// cost. This module sources them from public surfaces instead:
//   - getMultipleAccounts (public RPC)  -> live mint authority state
//   - GeckoTerminal pool details        -> reserve_in_usd liquidity
// Facts land in a sidecar JSONL (the v1 journal stays untouched); the stream
// gate consumes fresh entries and falls back to UNKNOWN for stale/absent
// ones. Everything is injectable — tests never touch the network.
import { readFile } from 'node:fs/promises';
import { validSolanaAddress } from '../core/address.ts';

export const MINT_FACTS_FILENAME = 'mint-facts.jsonl';

export type MintFact = Readonly<{
  v: 1;
  mint: string;
  pool: string | null;
  fetchedAt: string;
  source: string;
  mintAuthorityRevoked: boolean | null;
  freezeAuthorityRevoked: boolean | null;
  liquidityUsd: number | null;
  // Set only when the liquidity fetch itself FAILED (transport/rate limit),
  // as opposed to "the pool has no reserve data". A failed row becomes
  // pending again even while fresh; a genuinely empty pool does not, so
  // dead pools never crowd out new mints.
  liquidityError?: boolean;
}>;

export const MINT_FACT_KEYS = ['v', 'mint', 'pool', 'fetchedAt', 'source',
  'mintAuthorityRevoked', 'freezeAuthorityRevoked', 'liquidityUsd'] as const;

export function parseMintFactLine(line: string): MintFact | null {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.v !== 1 || typeof record.mint !== 'string' || !validSolanaAddress(record.mint)) return null;
  if (record.pool !== null && (typeof record.pool !== 'string' || !validSolanaAddress(record.pool))) return null;
  if (typeof record.fetchedAt !== 'string' || Number.isNaN(Date.parse(record.fetchedAt))) return null;
  const optionalBool = (field: unknown): boolean | null =>
    typeof field === 'boolean' ? field : null;
  let liquidityUsd: number | null = null;
  if (record.liquidityUsd !== undefined && record.liquidityUsd !== null) {
    // A present-but-impossible value (negative, non-finite, wrong type) is
    // corruption, not "unknown" — reject the whole row instead of silently
    // degrading it.
    if (typeof record.liquidityUsd !== 'number' || !Number.isFinite(record.liquidityUsd) ||
        record.liquidityUsd < 0) return null;
    liquidityUsd = record.liquidityUsd;
  }
  return {
    v: 1,
    mint: record.mint,
    pool: record.pool as string | null,
    fetchedAt: record.fetchedAt,
    source: typeof record.source === 'string' ? record.source : '',
    mintAuthorityRevoked: optionalBool(record.mintAuthorityRevoked),
    freezeAuthorityRevoked: optionalBool(record.freezeAuthorityRevoked),
    liquidityUsd,
    ...(record.liquidityError === true ? { liquidityError: true } : {})
  };
}

export async function loadMintFacts(path: string): Promise<ReadonlyMap<string, MintFact>> {
  const history = await loadMintFactHistory(path);
  const merged = new Map<string, MintFact>();
  for (const [, rows] of history) {
    let acc: MintFact | null = null;
    for (const row of rows) {
      acc = acc === null ? row : {
        ...row,
        pool: row.pool ?? acc.pool,
        mintAuthorityRevoked: row.mintAuthorityRevoked ?? acc.mintAuthorityRevoked,
        freezeAuthorityRevoked: row.freezeAuthorityRevoked ?? acc.freezeAuthorityRevoked,
        liquidityUsd: row.liquidityUsd ?? acc.liquidityUsd
      };
    }
    if (acc) merged.set(acc.mint, acc);
  }
  return merged;
}

// The sidecar is append-only and the daily task re-fetches every in-window
// mint every 24h — so the file already holds a TIME SERIES per mint. This is
// the raw history, needed by the 'nearest' replay selection.
export async function loadMintFactHistory(path: string): Promise<ReadonlyMap<string, readonly MintFact[]>> {
  const history = new Map<string, MintFact[]>();
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return history;
    throw error;
  }
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue;
    const fact = parseMintFactLine(line);
    if (!fact) continue;
    const rows = history.get(fact.mint) ?? [];
    rows.push(fact);
    history.set(fact.mint, rows);
  }
  for (const rows of history.values()) rows.sort((a, b) => Date.parse(a.fetchedAt) - Date.parse(b.fetchedAt));
  return history;
}

// Nearest-to-decision snapshot within maxSkewMs; null when no row is close
// enough — old cohorts genuinely lack entry-time data and must read as
// UNKNOWN, not as a week-later survivorship-biased snapshot.
export function nearestFact(
  rows: readonly MintFact[] | undefined, decisionTimeMs: number, maxSkewMs: number
): Readonly<{ fact: MintFact; skewMs: number }> | null {
  let best: Readonly<{ fact: MintFact; skewMs: number }> | null = null;
  for (const row of rows ?? []) {
    const skew = Math.abs(Date.parse(row.fetchedAt) - decisionTimeMs);
    if (skew <= maxSkewMs && (best === null || skew < best.skewMs)) best = { fact: row, skewMs: skew };
  }
  return best;
}

// SPL Token Mint layout (82 bytes):
// [0..3] COption tag mint (1 = Some), [4..35] authority, [36..43] supply,
// [44] decimals, [45] isInitialized, [46..49] COption tag freeze,
// [50..81] authority. Token-2022 mints are longer — the prefix is identical.
export function decodeMintAuthorityState(
  base64Data: string
): Readonly<{ mintAuthorityRevoked: boolean; freezeAuthorityRevoked: boolean }> | null {
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(Buffer.from(base64Data, 'base64'));
  } catch {
    return null;
  }
  if (bytes.length < 82) return null;
  // COption tag is a 4-byte little-endian discriminator (0 or 1).
  const mintTag = bytes[0];
  const freezeTag = bytes[46];
  if (mintTag !== 0 && mintTag !== 1) return null;
  if (freezeTag !== 0 && freezeTag !== 1) return null;
  if (bytes[1] !== 0 || bytes[2] !== 0 || bytes[3] !== 0) return null;
  if (bytes[47] !== 0 || bytes[48] !== 0 || bytes[49] !== 0) return null;
  return {
    mintAuthorityRevoked: mintTag === 0,
    freezeAuthorityRevoked: freezeTag === 0
  };
}

export type PendingTarget = Readonly<{ mint: string; pool: string | null; occurredAtMs: number }>;

// Which (mint,pool) pairs still need facts. Public-API budget rules: events
// outside the observation window are frozen history (never re-fetched, with
// or without a fact); inside the window a mint is pending when it has no
// fact yet, or its fact is older than the recheck interval.
export function selectPendingTargets(
  events: readonly PendingTarget[],
  facts: ReadonlyMap<string, MintFact>,
  options: Readonly<{
    nowMs: number;
    recheckMs: number;
    windowMs: number;
    maxMints: number;
  }>
): readonly PendingTarget[] {
  const byMint = new Map<string, PendingTarget>();
  for (const event of events) {
    const prior = byMint.get(event.mint);
    byMint.set(event.mint, {
      mint: event.mint,
      pool: event.pool ?? prior?.pool ?? null,
      occurredAtMs: Math.min(event.occurredAtMs, prior?.occurredAtMs ?? event.occurredAtMs)
    });
  }
  const pending: PendingTarget[] = [];
  for (const target of byMint.values()) {
    const fact = facts.get(target.mint);
    const inWindow = options.nowMs - target.occurredAtMs <= options.windowMs;
    if (fact === undefined) {
      if (!inWindow) continue;
    } else {
      const fetchedMs = Date.parse(fact.fetchedAt);
      const fresh = !Number.isNaN(fetchedMs) && options.nowMs - fetchedMs < options.recheckMs;
      // A fresh fact counts as done only if its liquidity fetch actually
      // completed (success OR genuine no-data); a failed liquidity attempt is
      // retried even while fresh. Out-of-window history stays frozen either
      // way — old cohorts must never crowd the daily budget.
      if (fresh && fact.liquidityError !== true) continue;
      if (!inWindow) continue;
    }
    pending.push(target);
  }
  pending.sort((a, b) => a.occurredAtMs - b.occurredAtMs || (a.mint < b.mint ? -1 : 1));
  // Budget priority: entry-adjacent cohorts (<=4 days) are fetched newest-
  // first so the 'nearest' replay keeps getting same/next-day snapshots;
  // older backlog drains oldest-first with whatever budget remains (retro
  // facts are still valuable for 'latest'-mode authority statistics).
  const URGENT_MS = 4 * 86_400_000;
  const urgent = pending.filter((t) => options.nowMs - t.occurredAtMs <= URGENT_MS)
    .sort((a, b) => b.occurredAtMs - a.occurredAtMs || (a.mint < b.mint ? -1 : 1));
  const backlog = pending.filter((t) => options.nowMs - t.occurredAtMs > URGENT_MS);
  return [...urgent, ...backlog].slice(0, options.maxMints);
}

export interface MintAccountSource {
  // null entries mean the account does not exist.
  getMintAccounts(mints: readonly string[]): Promise<(string | null)[]>;
}

export interface PoolLiquiditySource {
  // null means "not indexed / no reserve data".
  fetchReserveUsd(pool: string): Promise<number | null>;
}

export type FactDeps = Readonly<{
  accounts: MintAccountSource;
  pools: PoolLiquiditySource;
  now?: () => Date;
  log?: (entry: MintFact) => void | Promise<void>;
}>;

export async function refreshMintFacts(
  deps: FactDeps,
  targets: readonly PendingTarget[],
  options: Readonly<{ accountBatchSize?: number }> = {}
): Promise<readonly MintFact[]> {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => undefined);
  const batchSize = options.accountBatchSize ?? 50;
  const written: MintFact[] = [];
  const accountByMint = new Map<string, string | null>();
  for (let index = 0; index < targets.length; index += batchSize) {
    const chunk = targets.slice(index, index + batchSize).map((target) => target.mint);
    let fetched: (string | null)[];
    try {
      fetched = await deps.accounts.getMintAccounts(chunk);
    } catch {
      fetched = chunk.map(() => null);
    }
    chunk.forEach((mint, position) => accountByMint.set(mint, fetched[position] ?? null));
  }
  for (const target of targets) {
    const authority = (() => {
      const data = accountByMint.get(target.mint);
      return data === undefined || data === null ? null : decodeMintAuthorityState(data);
    })();
    // One failing pool call must never abort the daily run: the row records
    // the failure and becomes pending again, everything else still gets its
    // facts written.
    let liquidity: number | null = null;
    let liquidityError = false;
    if (target.pool !== null) {
      try {
        liquidity = await deps.pools.fetchReserveUsd(target.pool);
      } catch {
        liquidityError = true;
      }
    }
    const fact: MintFact = {
      v: 1,
      mint: target.mint,
      pool: target.pool,
      fetchedAt: now().toISOString(),
      source: authority && liquidity !== null ? 'rpc+gt' : authority ? 'rpc' : liquidity !== null ? 'gt' : 'none',
      mintAuthorityRevoked: authority?.mintAuthorityRevoked ?? null,
      freezeAuthorityRevoked: authority?.freezeAuthorityRevoked ?? null,
      liquidityUsd: liquidity,
      ...(liquidityError ? { liquidityError: true } : {})
    };
    written.push(fact);
    await log(fact);
  }
  return written;
}

export type EnrichedRisk = Readonly<{
  mintAuthorityRevoked: boolean | null;
  freezeAuthorityRevoked: boolean | null;
  liquidityUsd: number | null;
  factSource: string | null;
}>;

// Gate mapping: fresh facts override event-level (and absent event)
// authority; stale facts (> maxAge) or missing rows stay UNKNOWN — never a
// guess. Event authority (present only where the transaction itself carried
// evidence) wins when both exist and they agree; a fresh fact is the CURRENT
// state so it wins on disagreement too — the transaction fact is history.
export function riskFromFacts(
  fact: MintFact | undefined,
  eventAuthorities: Readonly<{ mintAuthorityRevoked?: boolean; freezeAuthorityRevoked?: boolean }>,
  nowMs: number,
  maxAgeMs: number
): EnrichedRisk {
  const fresh = fact !== undefined && nowMs - Date.parse(fact.fetchedAt) <= maxAgeMs;
  return {
    mintAuthorityRevoked: fresh ? fact.mintAuthorityRevoked : eventAuthorities.mintAuthorityRevoked ?? null,
    freezeAuthorityRevoked: fresh ? fact.freezeAuthorityRevoked : eventAuthorities.freezeAuthorityRevoked ?? null,
    liquidityUsd: fresh ? fact.liquidityUsd : null,
    factSource: fresh ? fact.source : null
  };
}
