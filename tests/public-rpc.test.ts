import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PublicRpcClient } from '../src/providers/solana/public-rpc.ts';
import {
  publicReconcileSlotRange, type PublicRpcPort
} from '../src/discovery/public-reconcile.ts';
import { compareGapEvents } from '../src/discovery/parity.ts';
import type { DiscoveryEvent } from '../src/discovery/events.ts';
import { parseProbeArgs } from '../src/gap-parity-probe.ts';

const PUMP = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const CPMM = 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C';
const MINT = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const POOL = 'SysvarRent111111111111111111111111111111111';
const WSOL = 'So11111111111111111111111111111111111111112';
const OTHER = '11111111111111111111111111111111';
const RPC_URL = 'https://api.mainnet-beta.solana.com';

function sig(n: number): string {
  return 'A'.repeat(75) + Array.from(String(n), (c) => String.fromCharCode(97 + Number(c))).join('');
}

// Mirrors the envelope builders in tests/discovery.test.ts.
function ix(programId: string, discriminator: number[], accounts: string[]) {
  const bytes = [...discriminator, 1];
  let n = 0n;
  for (const byte of bytes) n = n * 256n + BigInt(byte);
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let out = '';
  while (n > 0n) { out = alphabet[Number(n % 58n)] + out; n /= 58n; }
  const data = '1'.repeat(bytes.findIndex((x) => x !== 0) < 0 ? bytes.length
    : bytes.findIndex((x) => x !== 0)) + out;
  return { programId, data, accounts };
}

const raydiumInitialize = ix(CPMM, [175, 175, 109, 31, 13, 152, 155, 237],
  (() => { const a = Array<string>(6).fill(OTHER); a[3] = POOL; a[4] = WSOL; a[5] = MINT; return a; })());

function tx(signature: string, slot: number, instructions: unknown[]): unknown {
  return { slot, blockTime: 1_700_000_000 + slot,
    meta: { err: null, innerInstructions: [] },
    transaction: { signatures: [signature], message: { instructions } } };
}

function entry(signature: string, slot: number, err: unknown = null): unknown {
  return { signature, slot, err };
}

class FakePublicRpc implements PublicRpcPort {
  calls: Array<{ method: string; params: readonly unknown[] }> = [];
  signaturePages = new Map<string, unknown[][]>();
  transactions = new Map<string, unknown | null>();

  async call(method: string, params: readonly unknown[]): Promise<unknown | null> {
    this.calls.push({ method, params });
    if (method === 'getSignaturesForAddress') {
      const pages = this.signaturePages.get(params[0] as string);
      const page = pages?.shift();
      return page ?? [];
    }
    if (method === 'getTransaction') {
      const signature = params[0] as string;
      return this.transactions.has(signature) ? this.transactions.get(signature) : null;
    }
    throw new Error(`unexpected method ${method}`);
  }
}

function scriptedClient(responses: Array<{ status?: number; body?: string; throws?: boolean }>) {
  let clock = 0;
  let index = 0;
  const bodies: string[] = [];
  const sleeps: number[] = [];
  const client = new PublicRpcClient(RPC_URL, {
    fetcher: async (_url, body) => {
      const response = responses[index++];
      if (response.throws) throw new Error('socket hang up containing LEAKED detail');
      bodies.push(body);
      return { status: response.status ?? 200, text: async () => response.body ?? '' };
    },
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    requestsPerMinute: 30,
    heavyRequestsPerMinute: 6
  });
  return { client, bodies, sleeps };
}

test('public RPC client rejects endpoints that could carry credentials', () => {
  assert.throws(() => new PublicRpcClient('http://api.mainnet-beta.solana.com'),
    /Invalid public RPC endpoint/);
  assert.throws(() => new PublicRpcClient('https://user:pass@rpc.example.com'),
    /Invalid public RPC endpoint/);
  assert.throws(() => new PublicRpcClient('https://rpc.example.com/?key=abc'),
    /Invalid public RPC endpoint/);
  assert.ok(new PublicRpcClient(RPC_URL));
  assert.throws(() => new PublicRpcClient(RPC_URL, { requestsPerMinute: 0 }),
    /Invalid public RPC limits/);
  assert.throws(() => new PublicRpcClient(RPC_URL, { requestsPerMinute: 30, heavyRequestsPerMinute: 31 }),
    /Invalid public RPC limits/);
});

test('client paces heavy methods far below the light request rate', async () => {
  const ok = (id: number, result: unknown) => ({ body: JSON.stringify({ jsonrpc: '2.0', id, result }) });
  const { client, sleeps, bodies } = scriptedClient([
    ok(1, 42), ok(2, 43), ok(3, 44), ok(4, 45)
  ]);
  assert.equal(await client.call('getSlot', []), 42);
  assert.equal(await client.call('getTransaction', ['x', {}]), 43);
  assert.equal(await client.call('getSlot', []), 44);
  assert.equal(await client.call('getTransaction', ['y', {}]), 45);
  assert.deepEqual(sleeps, [2_000, 2_000, 8_000]);
  const first = JSON.parse(bodies[0]) as Record<string, unknown>;
  assert.equal(first.jsonrpc, '2.0');
  assert.equal(first.method, 'getSlot');
  assert.equal(first.id, 1);
});

test('client answers are fail-closed, fixed-message, and never echo bodies', async () => {
  // -32006 for a single getTransaction is a legitimate null result.
  const notFound = scriptedClient([
    { body: JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32006, message: 'LEAKED' } }) }
  ]);
  assert.equal(await notFound.client.call('getTransaction', ['z', {}]), null);

  const rejected = scriptedClient([
    { body: JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'LEAKED' } }) }
  ]);
  await assert.rejects(rejected.client.call('getSlot', []),
    (error: Error) => error.message === 'Public RPC request rejected');

  const badId = scriptedClient([{ body: '{"jsonrpc":"2.0","id":99,"result":1}' }]);
  await assert.rejects(badId.client.call('getSlot', []),
    (error: Error) => error.message === 'Public RPC response malformed');

  const notJson = scriptedClient([{ body: 'LEAKED html error page' }]);
  await assert.rejects(notJson.client.call('getSlot', []),
    (error: Error) => error.message === 'Public RPC response malformed');

  const http500 = scriptedClient([{ status: 500, body: 'LEAKED' }]);
  await assert.rejects(http500.client.call('getSlot', []),
    (error: Error) => error.message === 'Public RPC request rejected');

  const transport = scriptedClient([{ throws: true }]);
  await assert.rejects(transport.client.call('getSlot', []),
    (error: Error) => error.message === 'Public RPC transport failed');

  // Unknown/other methods reject; the client is not a generic RPC proxy.
  const proxy = scriptedClient([{ body: '{"jsonrpc":"2.0","id":1,"result":[]}' }]);
  await assert.rejects(proxy.client.call('requestAirdrop', ['x', 1]),
    /Invalid public RPC method/);

  // Holder telemetry methods are allowed; getTokenLargestAccounts uses heavy pacing.
  const holderRpc = scriptedClient([
    { body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: { amount: '100' } } }) },
    { body: JSON.stringify({ jsonrpc: '2.0', id: 2, result: { value: [{ amount: '40' }] } }) },
    { body: JSON.stringify({ jsonrpc: '2.0', id: 3, result: { value: [{ amount: '40' }] } }) }
  ]);
  await holderRpc.client.call('getTokenSupply', ['mint']);
  await holderRpc.client.call('getTokenLargestAccounts', ['mint']);
  await holderRpc.client.call('getTokenLargestAccounts', ['mint']);
  assert.deepEqual(holderRpc.sleeps, [2_000, 10_000]);
});

test('public reconcile walks the window, filters failures and out-of-range slots', async () => {
  const rpc = new FakePublicRpc();
  const fromSlot = 1_000;
  const toSlot = 1_100;
  rpc.signaturePages.set(PUMP, [[
    entry(sig(0), toSlot + 5),          // head-side noise: skipped, walk continues
    entry(sig(1), toSlot - 1),          // in range
    entry(sig(2), toSlot - 2, { InstructionError: [0, 'bad'] }), // failed: skipped
    entry(sig(3), fromSlot - 1)         // below range: walk ends after this page
  ]]);
  rpc.signaturePages.set(CPMM, [[]]);
  rpc.transactions.set(sig(1), tx(sig(1), toSlot - 1, [raydiumInitialize]));
  const result = await publicReconcileSlotRange(rpc, fromSlot, toSlot, {});
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].kind, 'RAYDIUM_POOL_CREATED');
  assert.equal(result.events[0].evidenceId, `solana:${sig(1)}:outer-0`);
  assert.equal(result.pages, 2);
  assert.equal(result.signaturesRead, 1);
  assert.equal(result.transactionsRead, 1);
  assert.equal(result.estimatedCredits, 0);
  const scan = rpc.calls.find((call) => call.method === 'getSignaturesForAddress');
  assert.ok(scan);
  assert.deepEqual(scan.params[1], { commitment: 'finalized', limit: 1_000 });
  const fetch = rpc.calls.find((call) => call.method === 'getTransaction');
  assert.ok(fetch);
  assert.deepEqual(fetch.params[1],
    { commitment: 'finalized', maxSupportedTransactionVersion: 1, encoding: 'jsonParsed' });
});

test('public reconcile pages with a strict cursor and keeps chronological order', async () => {
  const rpc = new FakePublicRpc();
  const toSlot = 5_000;
  const fromSlot = 1;
  const page1 = Array.from({ length: 1_000 }, (_, i) => entry(sig(i), toSlot - i));
  const page2 = [entry(sig(1_000), toSlot - 1_000)];
  rpc.signaturePages.set(PUMP, [page1, page2]);
  rpc.signaturePages.set(CPMM, [[]]);
  for (const e of [...page1, ...page2]) {
    rpc.transactions.set((e as { signature: string }).signature,
      tx((e as { signature: string }).signature, (e as { slot: number }).slot, []));
  }
  const result = await publicReconcileSlotRange(rpc, fromSlot, toSlot, {});
  assert.equal(result.signaturesRead, 1_001);
  assert.equal(result.transactionsRead, 1_001);
  assert.equal(result.events.length, 0); // empty-instruction envelopes
  const scans = rpc.calls.filter((call) => call.method === 'getSignaturesForAddress');
  assert.equal(scans.length, 3); // pump x2 + one empty cpmm page
  assert.equal((scans[1].params[1] as Record<string, unknown>).before, sig(999));
});

test('public reconcile refuses looping providers and vanishing transactions', async () => {
  // Pages must be page-sized for the walk to continue onto the bad page.
  const fullPage = Array.from({ length: 1_000 }, (_, i) => entry(sig(i), 900_000 - i));
  const echo = new FakePublicRpc();
  echo.signaturePages.set(PUMP, [fullPage, [entry(sig(999), 899_001)]]); // first sig === cursor
  echo.signaturePages.set(CPMM, [[]]);
  await assert.rejects(publicReconcileSlotRange(echo, 1, 900_000, {}),
    /Public RPC response malformed/);

  const timeTravel = new FakePublicRpc();
  timeTravel.signaturePages.set(PUMP, [fullPage, [entry(sig(5_000), 950_000)]]); // newer page
  timeTravel.signaturePages.set(CPMM, [[]]);
  await assert.rejects(publicReconcileSlotRange(timeTravel, 1, 900_000, {}),
    /Public RPC response malformed/);

  const vanished = new FakePublicRpc();
  vanished.signaturePages.set(PUMP, [[entry(sig(1), 100)]]);
  vanished.signaturePages.set(CPMM, [[]]);
  vanished.transactions.set(sig(1), null); // finalized history missing => never silent
  await assert.rejects(publicReconcileSlotRange(vanished, 1, 100, {}),
    /Public reconcile transaction unavailable/);
});

test('public reconcile budgets are hard stops, never truncated successes', async () => {
  const many = new FakePublicRpc();
  many.signaturePages.set(PUMP, [[
    entry(sig(1), 100), entry(sig(2), 99), entry(sig(3), 98)
  ]]);
  many.signaturePages.set(CPMM, [[]]);
  await assert.rejects(publicReconcileSlotRange(many, 1, 100, { maxSignatures: 2 }),
    /Public reconcile exceeded budget/);

  let clock = 0;
  const slow = new FakePublicRpc();
  slow.signaturePages.set(PUMP, [[entry(sig(1), 100)], [entry(sig(2), 99)]]);
  slow.signaturePages.set(CPMM, [[]]);
  await assert.rejects(publicReconcileSlotRange(slow, 1, 100, {
    maxSignatures: 10, deadlineMs: 1_000, now: () => (clock += 900)
  }), /Public reconcile exceeded budget/);

  await assert.rejects(publicReconcileSlotRange(new FakePublicRpc(), 10, 9, {}),
    /Invalid public reconcile range/);
  await assert.rejects(publicReconcileSlotRange(new FakePublicRpc(), 10, 20, { deadlineMs: 10 }),
    /Invalid public reconcile options/);
});

test('parity reports compare evidence sets and field payloads', () => {
  const event = (evidenceId: string, overrides: Partial<DiscoveryEvent> = {}): DiscoveryEvent => ({
    kind: 'RAYDIUM_POOL_CREATED', sourceId: 'raydium-cpmm', mint: MINT, pool: POOL,
    slot: 10, occurredAt: '2026-10-21T00:00:00.000Z', evidenceId, ...overrides
  });
  const identical = compareGapEvents(
    [event('a'), event('b')], [event('b'), event('a')]);
  assert.equal(identical.identical, true);
  assert.equal(identical.matched, 2);

  const diff = compareGapEvents(
    [event('a'), event('only-helius')],
    [event('a', { pool: WSOL }), event('only-public')]);
  assert.equal(diff.identical, false);
  assert.deepEqual([...diff.heliusOnly], ['only-helius']);
  assert.deepEqual([...diff.publicOnly], ['only-public']);
  assert.deepEqual([...diff.fieldMismatches], ['a']);

  assert.throws(() => compareGapEvents([event('a'), event('a')], []),
    /Duplicate discovery evidence on helius side/);
});

test('probe CLI requires a bounded slot range and stays explicit', () => {
  const args = parseProbeArgs(['--from-slot', '10', '--to-slot', '20', '--public-only']);
  assert.equal(args.fromSlot, 10);
  assert.equal(args.publicOnly, true);
  assert.throws(() => parseProbeArgs(['--from-slot', '20', '--to-slot', '10']),
    /Invalid gap parity arguments/);
  assert.throws(() => parseProbeArgs([]), /Invalid gap parity arguments/);
  assert.throws(() => parseProbeArgs(['--from-slot', '1', '--to-slot', '2', '--heavy-requests-per-minute', '99']),
    /Invalid gap parity arguments/);
});
