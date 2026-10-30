import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assessRisk } from '../src/risk.ts';
import { runCycle } from '../src/cycle.ts';
import type { CandidateSnapshot } from '../src/domain.ts';
import { parsePoolInfoPayload } from '../src/backtest/gecko.ts';
import {
  decodeMintAuthorityState, loadMintFactHistory, loadMintFacts, nearestFact,
  parseMintFactLine, refreshMintFacts, riskFromFacts, selectPendingTargets,
  type MintFact, type PendingTarget
} from '../src/enrichment/mint-facts.ts';
import { PublicRpcClient, type JsonRpcFetcher } from '../src/providers/solana/public-rpc.ts';
import { createMintAccountSource, createPoolLiquiditySource } from '../src/refresh-facts.ts';

const MINT = 'BS25eQTWCFzaqYGpeAuoDZaceS33zztBHLjKhQ1bpump';
const MINT2 = '7SnjesJnJKzQWwNkLkUSPQfnzoxJ1A6XQn5wvp3mpump';
const MINT3 = 'F7q6cGpDRHewRpbGJ5P6e5pd1KGhv9gMbEYMmHPEpump';
const MINT4 = '2iZops5bYz9LR5gGNdHKQ5GR9uCrqAh4e4DXnXz1pump';
const MINT5 = 'DmChEwBqmDKXZwatHJbRkgoDK8Bo6R9coJejNZomLpnH';
const POOL = '6qFN7wzuR4W91gsbRQ3C7kgyqCTjAVfHn9dgdMYmRaYR';

function mintData(mintAuthorityTag: 0 | 1, freezeTag: 0 | 1, decimals = 6): string {
  const bytes = new Uint8Array(82);
  bytes[0] = mintAuthorityTag;
  if (mintAuthorityTag === 1) for (let i = 4; i < 36; i++) bytes[i] = i;
  bytes.set([0, 0, 0, 0, 0, 0, 2, 0], 36); // supply
  bytes[44] = decimals;
  bytes[45] = 1;
  bytes[46] = freezeTag;
  if (freezeTag === 1) for (let i = 50; i < 82; i++) bytes[i] = 255 - i;
  return Buffer.from(bytes).toString('base64');
}

function fact(overrides: Partial<MintFact> = {}): MintFact {
  return {
    v: 1, mint: MINT, pool: POOL, fetchedAt: '2026-10-28T00:00:00.000Z', source: 'rpc+gt',
    mintAuthorityRevoked: true, freezeAuthorityRevoked: true, liquidityUsd: 5_000, ...overrides
  };
}

test('mint layout decoding covers all four authority states', () => {
  assert.deepEqual(decodeMintAuthorityState(mintData(0, 0)),
    { mintAuthorityRevoked: true, freezeAuthorityRevoked: true });
  assert.deepEqual(decodeMintAuthorityState(mintData(1, 0)),
    { mintAuthorityRevoked: false, freezeAuthorityRevoked: true });
  assert.deepEqual(decodeMintAuthorityState(mintData(1, 1)),
    { mintAuthorityRevoked: false, freezeAuthorityRevoked: false });
  // Token-2022 mints are longer; the 82-byte prefix still decodes.
  assert.deepEqual(decodeMintAuthorityState(Buffer.concat([
    Buffer.from(mintData(1, 0), 'base64'), Buffer.alloc(20)
  ]).toString('base64')), { mintAuthorityRevoked: false, freezeAuthorityRevoked: true });
  assert.equal(decodeMintAuthorityState(Buffer.alloc(80).toString('base64')), null);
  assert.equal(decodeMintAuthorityState(Buffer.from([2, ...new Uint8Array(81)]).toString('base64')), null);
});

test('mint facts line round-trips and rejects corruption', () => {
  const line = JSON.stringify(fact());
  assert.deepEqual(parseMintFactLine(line), fact());
  assert.deepEqual(parseMintFactLine(JSON.stringify(fact({ liquidityError: true }))),
    fact({ liquidityError: true }));
  assert.equal(parseMintFactLine('not json'), null);
  assert.equal(parseMintFactLine(JSON.stringify({ ...fact(), mint: 'bad!' })), null);
  // Impossible liquidity values poison the whole row: a corrupt line must
  // not silently masquerade as "unknown".
  assert.equal(parseMintFactLine(JSON.stringify({ ...fact(), liquidityUsd: -5 })), null);
  assert.equal(parseMintFactLine(JSON.stringify({ ...fact(), liquidityUsd: 'abc' })), null);
  assert.equal(parseMintFactLine(JSON.stringify({ ...fact(), liquidityUsd: null }))?.liquidityUsd, null);
  assert.equal(parseMintFactLine(JSON.stringify({ ...fact(), fetchedAt: 'nonsense' })), null);
});

test('loadMintFacts keeps the newest row per mint and survives a missing file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mint-facts-'));
  try {
    const path = join(dir, 'mint-facts.jsonl');
    assert.equal((await loadMintFacts(path)).size, 0);
    const older = fact({ fetchedAt: '2026-10-27T00:00:00.000Z', liquidityUsd: 1 });
    const newer = fact({ fetchedAt: '2026-10-28T06:00:00.000Z', liquidityUsd: 999 });
    await writeFile(path, `${JSON.stringify(older)}\n${JSON.stringify(newer)}\n`, 'utf8');
    const facts = await loadMintFacts(path);
    assert.equal(facts.get(MINT)?.liquidityUsd, 999);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('loadMintFacts carries good fields forward through a later degraded fetch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mint-facts-'));
  try {
    const path = join(dir, 'mint-facts.jsonl');
    const good = fact({ fetchedAt: '2026-10-28T00:00:00.000Z',
      mintAuthorityRevoked: true, freezeAuthorityRevoked: true, liquidityUsd: 1988.36 });
    // Oct 30 daily run: BOTH public surfaces 429'd — must not erase history.
    const degraded = fact({ fetchedAt: '2026-10-30T01:38:00.000Z', source: 'none',
      mintAuthorityRevoked: null, freezeAuthorityRevoked: null, liquidityUsd: null,
      liquidityError: true });
    await writeFile(path, `${JSON.stringify(good)}\n${JSON.stringify(degraded)}\n`, 'utf8');
    const merged = (await loadMintFacts(path)).get(MINT);
    assert.ok(merged);
    assert.equal(merged.mintAuthorityRevoked, true);
    assert.equal(merged.freezeAuthorityRevoked, true);
    assert.equal(merged.liquidityUsd, 1988.36);
    assert.equal(merged.fetchedAt, degraded.fetchedAt); // latest attempt still visible
    assert.equal(merged.liquidityError, true); // and it keeps retrying
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('target selection honors recheck intervals and freezes out-of-window history', () => {
  const nowMs = Date.parse('2026-10-28T12:00:00.000Z');
  const hour = 3_600_000;
  const day = 24 * hour;
  const events: PendingTarget[] = [
    { mint: MINT, pool: POOL, occurredAtMs: nowMs - 2 * hour },      // no fact, in window -> pending
    { mint: MINT2, pool: POOL, occurredAtMs: nowMs - 3 * hour },     // fresh fact -> skipped
    { mint: MINT3, pool: POOL, occurredAtMs: nowMs - 5 * hour },     // stale fact, in window -> recheck
    { mint: MINT4, pool: POOL, occurredAtMs: nowMs - 30 * day },     // outside window -> frozen
    { mint: MINT5, pool: POOL, occurredAtMs: nowMs - 6 * hour }      // fresh BUT liquidityError -> retry
  ];
  const facts = new Map<string, MintFact>([
    [MINT2, fact({ mint: MINT2, fetchedAt: new Date(nowMs - hour).toISOString() })],
    [MINT3, fact({ mint: MINT3, fetchedAt: new Date(nowMs - 30 * hour).toISOString() })],
    [MINT4, fact({ mint: MINT4, fetchedAt: new Date(nowMs - 30 * hour).toISOString() })],
    [MINT5, fact({ mint: MINT5, fetchedAt: new Date(nowMs - hour).toISOString(),
      liquidityUsd: null, liquidityError: true })]
  ]);
  const pending = selectPendingTargets(events, facts, {
    nowMs, recheckMs: 24 * hour, windowMs: 14 * day, maxMints: 10
  });
  assert.deepEqual(pending.map((t) => t.mint).sort(), [MINT, MINT3, MINT5].sort());
});

test('budget priority takes recent cohorts newest-first, then in-window backlog oldest-first', () => {
  const nowMs = Date.parse('2026-10-30T12:00:00.000Z');
  const hour = 3_600_000;
  const day = 24 * hour;
  const pending = selectPendingTargets([
    { mint: MINT2, pool: POOL, occurredAtMs: nowMs - 6 * day },    // in-window backlog
    { mint: MINT3, pool: POOL, occurredAtMs: nowMs - 10 * day },   // in-window backlog, OLDER event
    { mint: MINT4, pool: POOL, occurredAtMs: nowMs - 20 * hour },  // urgent, newest
    { mint: MINT, pool: POOL, occurredAtMs: nowMs - 2 * day }      // urgent, older
  ], new Map(), { nowMs, recheckMs: 24 * hour, windowMs: 14 * day, maxMints: 3 });
  assert.deepEqual(pending.map((t) => t.mint), [MINT4, MINT, MINT3]);
});

test('nearestFact picks the entry-adjacent snapshot and rejects far ones', () => {
  const decision = Date.parse('2026-10-25T12:00:00.000Z');
  const rows = [
    { v: 1 as const, mint: MINT, pool: POOL, source: 'gt', fetchedAt: '2026-10-30T00:00:00.000Z',
      mintAuthorityRevoked: true, freezeAuthorityRevoked: true, liquidityUsd: 9000 },
    { v: 1 as const, mint: MINT, pool: POOL, source: 'rpc+gt', fetchedAt: '2026-10-25T18:00:00.000Z',
      mintAuthorityRevoked: true, freezeAuthorityRevoked: true, liquidityUsd: 120 }
  ];
  const near = nearestFact(rows, decision, 48 * 3_600_000);
  assert.ok(near);
  assert.equal(near.fact.liquidityUsd, 120); // six-hours-later snapshot, not the +5-day one
  assert.equal(near.skewMs, 6 * 3_600_000);
  assert.equal(nearestFact([rows[0]], decision, 48 * 3_600_000), null);
  assert.equal(nearestFact(undefined, decision, 48 * 3_600_000), null);
});

test('loadMintFactHistory groups every row per mint in fetched order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mint-history-'));
  try {
    const path = join(dir, 'mint-facts.jsonl');
    const old = fact({ fetchedAt: '2026-10-29T00:00:00.000Z', liquidityUsd: 1 });
    const recent = fact({ fetchedAt: '2026-10-30T00:00:00.000Z', liquidityUsd: 2 });
    // deliberately unsorted file order
    await writeFile(path, `${JSON.stringify(recent)}\n${JSON.stringify(old)}\n`, 'utf8');
    const history = await loadMintFactHistory(path);
    assert.deepEqual(history.get(MINT)?.map((row) => row.liquidityUsd), [1, 2]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('refresh writes one sidecar row per target with source labels', async () => {
  const rows: MintFact[] = [];
  const written = await refreshMintFacts({
    accounts: {
      async getMintAccounts(mints) {
        return mints.map((mint) => mint === MINT ? mintData(0, 0) : null);
      }
    },
    pools: { async fetchReserveUsd(pool) { return pool === POOL ? 4321.5 : null; } },
    now: () => new Date('2026-10-28T12:00:00.000Z'),
    log: (entry) => { rows.push(entry); }
  }, [
    { mint: MINT, pool: POOL, occurredAtMs: 1 },
    { mint: MINT2, pool: POOL, occurredAtMs: 2 }
  ]);
  assert.equal(written.length, 2);
  assert.deepEqual(
    { source: written[0].source, mintRevoked: written[0].mintAuthorityRevoked,
      freezeRevoked: written[0].freezeAuthorityRevoked, liquidity: written[0].liquidityUsd },
    { source: 'rpc+gt', mintRevoked: true, freezeRevoked: true, liquidity: 4321.5 });
  assert.equal(written[1].source, 'gt');
  assert.equal(written[1].mintAuthorityRevoked, null);
  assert.equal(rows.length, 2);
});

test('refresh records a none-source row when both public surfaces miss', async () => {
  const written = await refreshMintFacts({
    accounts: { async getMintAccounts() { throw new Error('rpc down'); } },
    pools: { async fetchReserveUsd() { return null; } }
  }, [{ mint: MINT, pool: POOL, occurredAtMs: 1 }]);
  assert.equal(written[0].source, 'none');
  assert.equal(written[0].mintAuthorityRevoked, null);
});

test('one failing pool fetch marks liquidityError and never aborts the run', async () => {
  const written = await refreshMintFacts({
    accounts: { async getMintAccounts(mints) { return mints.map(() => mintData(0, 0)); } },
    pools: {
      async fetchReserveUsd(pool) {
        if (pool === POOL) throw new Error('GeckoTerminal request failed after retries');
        return 42;
      }
    }
  }, [
    { mint: MINT, pool: POOL, occurredAtMs: 1 },
    { mint: MINT2, pool: '8NhkT23EwAJDPvr8wb9nafqFJEp1MMi8X3GSd2zdK3qx', occurredAtMs: 2 }
  ]);
  assert.equal(written.length, 2);
  assert.equal(written[0].liquidityError, true);
  assert.equal(written[0].source, 'rpc');
  assert.equal(written[0].mintAuthorityRevoked, true); // authority facts survived the GT failure
  assert.equal(written[1].liquidityError, undefined);
  assert.equal(written[1].liquidityUsd, 42);
});

test('riskFromFacts prefers fresh facts, event evidence otherwise, never guesses', () => {
  const nowMs = Date.parse('2026-10-28T12:00:00.000Z');
  const fresh = fact({ fetchedAt: new Date(nowMs - 3_600_000).toISOString(),
    mintAuthorityRevoked: true, freezeAuthorityRevoked: true, liquidityUsd: 2_000 });
  assert.deepEqual(riskFromFacts(fresh, { mintAuthorityRevoked: false }, nowMs, 48 * 3_600_000),
    { mintAuthorityRevoked: true, freezeAuthorityRevoked: true, liquidityUsd: 2_000,
      factSource: 'rpc+gt' });
  assert.deepEqual(riskFromFacts(fact({ fetchedAt: new Date(nowMs - 100 * 3_600_000).toISOString() }),
    { mintAuthorityRevoked: false }, nowMs, 48 * 3_600_000),
    { mintAuthorityRevoked: false, freezeAuthorityRevoked: null, liquidityUsd: null, factSource: null });
  assert.deepEqual(riskFromFacts(undefined, {}, nowMs, 48 * 3_600_000),
    { mintAuthorityRevoked: null, freezeAuthorityRevoked: null, liquidityUsd: null, factSource: null });
});

function snapshot(liquidityUsd: number | null): CandidateSnapshot {
  return {
    mint: MINT, observedAt: '2026-10-28T12:00:00.000Z', source: 'solana',
    risk: { mintAuthorityRevoked: true, freezeAuthorityRevoked: true, liquidityUsd }
  };
}

test('gate rejects below-minimum liquidity and passes only complete safe facts', () => {
  const now = new Date('2026-10-28T12:00:01.000Z');
  assert.equal(assessRisk(snapshot(10_000), now, { minLiquidityUsd: 1_000 }).status, 'PASS');
  const low = assessRisk(snapshot(50), now, { minLiquidityUsd: 1_000 });
  assert.equal(low.status, 'REJECT');
  assert.ok(low.reasons.includes('LIQUIDITY_BELOW_MINIMUM'));
  assert.equal(assessRisk(snapshot(50), now).status, 'PASS');
  const decisions = runCycle([snapshot(10_000)], now, { minLiquidityUsd: 1_000 });
  assert.equal(decisions[0].gate.status, 'PASS');
});

test('gecko pool payload parses reserves and delist flags tolerantly', () => {
  assert.deepEqual(parsePoolInfoPayload({ data: { attributes: {
    reserve_in_usd: '1234.5', is_pool_delist: false } } }),
  { reserveInUsd: 1234.5, delisted: false });
  assert.deepEqual(parsePoolInfoPayload({ data: { attributes: {} } }),
    { reserveInUsd: null, delisted: null });
  assert.deepEqual(parsePoolInfoPayload({}), { reserveInUsd: null, delisted: null });
});

test('public rpc accepts getMultipleAccounts and the adapters reshape results', async () => {
  const calls: string[] = [];
  const fetcher: JsonRpcFetcher = async (_url, body) => {
    const request = JSON.parse(body) as { method: string; params: [string[]] };
    calls.push(request.method);
    const [mints] = request.params;
    return { status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1,
      result: { value: mints.map((mint) => mint === MINT
        ? { data: [mintData(0, 1), 'base64'] } : null) } }) };
  };
  const rpc = new PublicRpcClient('https://rpc.example.test', { fetcher,
    now: () => 0, sleep: async () => {} });
  const accounts = await createMintAccountSource(rpc).getMintAccounts([MINT, MINT2]);
  assert.equal(calls[0], 'getMultipleAccounts');
  assert.deepEqual(decodeMintAuthorityState(accounts[0] ?? ''),
    { mintAuthorityRevoked: true, freezeAuthorityRevoked: false });
  assert.equal(accounts[1], null);
  await assert.rejects(
    new PublicRpcClient('https://rpc.example.test', { fetcher }).call('requestAirdrop', []),
    /Invalid public RPC method/);
  assert.equal(await createPoolLiquiditySource({
    async fetchPoolInfo() { return { reserveInUsd: 7, delisted: true }; }
  }).fetchReserveUsd(POOL), null);
});
