import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DiscoveryIndex } from '../src/discovery/events.ts';
import { DiscoveryPoller, type DiscoveryRpc, type SignatureInfo } from '../src/discovery/poll.ts';
import { parseDiscoveryTransaction, PUMP_PROGRAM, PUMPSWAP_PROGRAM,
  RAYDIUM_CPMM_PROGRAM } from '../src/discovery/parse-transaction.ts';
import { HttpDiscoveryRpc } from '../src/providers/solana/discovery-rpc.ts';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const OTHER = '11111111111111111111111111111111';
const MINT = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const POOL = 'SysvarRent111111111111111111111111111111111';

function base58(bytes: number[]): string {
  let n = 0n;
  for (const byte of bytes) n = n * 256n + BigInt(byte);
  let out = '';
  while (n > 0n) { out = ALPHABET[Number(n % 58n)] + out; n /= 58n; }
  return '1'.repeat(bytes.findIndex((x) => x !== 0) < 0 ? bytes.length : bytes.findIndex((x) => x !== 0)) + out;
}

function ix(programId: string, discriminator: number[], accounts: string[]) {
  return { programId, data: base58([...discriminator, 1]), accounts };
}
function accounts(length: number, values: Record<number, string>): string[] {
  const result = Array<string>(length).fill(OTHER);
  for (const [index, value] of Object.entries(values)) result[Number(index)] = value;
  return result;
}
function tx(signature: string, slot: number, instructions: unknown[], innerInstructions: unknown[] = []) {
  return { slot, blockTime: 1_700_000_000 + slot, meta: { err: null, innerInstructions },
    transaction: { signatures: [signature], message: { instructions } } };
}

const create = ix(PUMP_PROGRAM, [24, 30, 200, 40, 5, 28, 7, 119], accounts(1, { 0: MINT }));
const createV2 = ix(PUMP_PROGRAM, [214, 144, 76, 236, 95, 139, 49, 180], accounts(1, { 0: MINT }));
const migrate = ix(PUMP_PROGRAM, [155, 234, 231, 146, 236, 158, 162, 30],
  accounts(10, { 2: MINT, 8: PUMPSWAP_PROGRAM, 9: POOL }));
const migrateV2 = ix(PUMP_PROGRAM, [187, 203, 18, 31, 206, 237, 254, 41],
  accounts(11, { 2: MINT, 3: WSOL, 9: PUMPSWAP_PROGRAM, 10: POOL }));
const raydium = ix(RAYDIUM_CPMM_PROGRAM, [175, 175, 109, 31, 13, 152, 155, 237],
  accounts(6, { 3: POOL, 4: WSOL, 5: MINT }));
const raydiumPermission = ix(RAYDIUM_CPMM_PROGRAM, [63, 55, 254, 65, 49, 178, 89, 121],
  accounts(7, { 4: POOL, 5: MINT, 6: USDC }));

const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const MINT2 = 'BS25eQTWCFzaqYGpeAuoDZaceS33zztBHLjKhQ1bpump';
const AUTHORITY = Array(32).fill(7);

function tokenIx(data: number[], accounts: string[]) {
  return { programId: TOKEN, data: base58(data), accounts };
}

test('official discriminators replay Pump create/migration and Raydium CPMM pool events', () => {
  const raw = tx('sig', 42, [create, createV2, migrate, migrateV2, raydium, raydiumPermission]);
  const events = parseDiscoveryTransaction(raw, 'sig');
  assert.deepEqual(events.map((x) => x.kind), [
    'TOKEN_CREATED', 'TOKEN_CREATED', 'PUMPSWAP_MIGRATED',
    'PUMPSWAP_MIGRATED', 'RAYDIUM_POOL_CREATED', 'RAYDIUM_POOL_CREATED'
  ]);
  assert.deepEqual(events.map((x) => x.mint), Array(6).fill(MINT));
  assert.equal(events[2].pool, POOL);
  assert.equal(events[4].sourceId, 'raydium-cpmm');
  assert.equal(new Set(events.map((x) => x.evidenceId)).size, 6);
});

test('recorded on-chain instruction slices replay three verified discovery events offline', async () => {
  const path = fileURLToPath(new URL('../fixtures/phase4-onchain.json', import.meta.url));
  const fixture = JSON.parse(await readFile(path, 'utf8')) as {
    version: number;
    cases: Array<{ signature: string; slot: number; blockTime: number; outerIndex: number;
      instruction: unknown; expected: { kind: string; mint: string; pool: string | null } }>;
  };
  assert.equal(fixture.version, 1);
  assert.equal(fixture.cases.length, 3);
  for (const item of fixture.cases) {
    const instructions = Array.from({ length: item.outerIndex + 1 }, () => ({ programId: OTHER }));
    instructions[item.outerIndex] = item.instruction as { programId: string };
    const raw = tx(item.signature, item.slot, instructions);
    const events = parseDiscoveryTransaction({ ...raw, blockTime: item.blockTime }, item.signature);
    assert.equal(events.length, 1, item.signature);
    assert.deepEqual({ kind: events[0].kind, mint: events[0].mint, pool: events[0].pool },
      item.expected, item.signature);
    assert.equal(events[0].evidenceId, `solana:${item.signature}:outer-${item.outerIndex}`);
  }
});

test('inner instructions are observed; forged logs, failed transactions and invalid payloads fail closed', () => {
  const raw = tx('sig', 42, [{ programId: OTHER, data: create.data, accounts: create.accounts }],
    [{ index: 0, instructions: [create] }]);
  assert.equal(parseDiscoveryTransaction(raw, 'sig').length, 1);
  assert.deepEqual(parseDiscoveryTransaction(tx('sig', 42, [], []), 'sig'), []);
  assert.throws(() => parseDiscoveryTransaction({ ...raw, meta: { err: { InstructionError: [0, 'Bad'] } } }, 'sig'));
  assert.throws(() => parseDiscoveryTransaction(raw, 'different'));
  assert.deepEqual(parseDiscoveryTransaction(tx('sig', 42, [
    { ...raydium, accounts: accounts(6, { 3: POOL, 4: MINT, 5: OTHER }) },
    { ...migrateV2, accounts: accounts(11, { 2: MINT, 3: OTHER, 9: PUMPSWAP_PROGRAM, 10: POOL }) }
  ]), 'sig'), []);
  assert.throws(() => parseDiscoveryTransaction(tx('sig', 42, [
    { ...create, data: 'not-base58' }
  ]), 'sig'));
  assert.throws(() => parseDiscoveryTransaction(tx('sig', 42, [
    { ...migrate, accounts: accounts(10, { 2: MINT, 9: POOL }) }
  ]), 'sig'), /PumpSwap/);
});

test('create transactions attach birth authority facts from inner InitializeMint2', () => {
  const createOn = ix(PUMP_PROGRAM, [24, 30, 200, 40, 5, 28, 7, 119], accounts(1, { 0: MINT2 }));
  const init = tokenIx([20, 6, ...AUTHORITY, 0], [MINT2, OTHER]);
  const events = parseDiscoveryTransaction(
    tx('sigA', 42, [createOn], [{ index: 0, instructions: [init] }]), 'sigA');
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].authorities, { mintAuthorityRevoked: false, freezeAuthorityRevoked: true });
});

test('migration transactions attach revocation facts from inner SetAuthority', () => {
  const migrateOn = ix(PUMP_PROGRAM, [155, 234, 231, 146, 236, 158, 162, 30],
    accounts(10, { 2: MINT2, 8: PUMPSWAP_PROGRAM, 9: POOL }));
  const events = parseDiscoveryTransaction(tx('sigM', 43, [migrateOn], [{
    index: 0,
    instructions: [tokenIx([6, 0, 0], [MINT2, OTHER]), tokenIx([6, 1, 0], [MINT2, OTHER])]
  }]), 'sigM');
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].authorities, { mintAuthorityRevoked: true, freezeAuthorityRevoked: true });
});

test('authority facts follow the newest evidence and zeroed pubkeys count as revoked', () => {
  const migrateOn = ix(PUMP_PROGRAM, [155, 234, 231, 146, 236, 158, 162, 30],
    accounts(10, { 2: MINT2, 8: PUMPSWAP_PROGRAM, 9: POOL }));
  const init = tokenIx([0, 6, ...AUTHORITY, 1, ...AUTHORITY], [MINT2, POOL]);
  const revokeMint = tokenIx([6, 0, 1, ...Array(32).fill(0)], [MINT2, OTHER]);
  const transferFreeze = tokenIx([6, 1, 1, ...AUTHORITY], [MINT2, OTHER]);
  const events = parseDiscoveryTransaction(tx('sigO', 44, [migrateOn], [{
    index: 0,
    instructions: [init, revokeMint, transferFreeze]
  }]), 'sigO');
  assert.deepEqual(events[0].authorities, { mintAuthorityRevoked: true, freezeAuthorityRevoked: false });
});

test('unrelated or foreign-mint token instructions attach no authority facts', () => {
  const createOn = ix(PUMP_PROGRAM, [24, 30, 200, 40, 5, 28, 7, 119], accounts(1, { 0: MINT2 }));
  const transfer = tokenIx([3, 1, 1], [MINT2, POOL]);
  const foreign = tokenIx([6, 0, 0], [POOL, WSOL]);
  const events = parseDiscoveryTransaction(
    tx('sigN', 45, [createOn], [{ index: 0, instructions: [transfer, foreign] }]), 'sigN');
  assert.equal(events.length, 1);
  assert.equal(events[0].authorities, undefined);
});

test('jsonParsed initializeMint2 (production encoding) attaches birth facts', () => {
  const createOn = ix(PUMP_PROGRAM, [24, 30, 200, 40, 5, 28, 7, 119], accounts(1, { 0: MINT2 }));
  const init = {
    program: 'spl-token', programId: TOKEN, accounts: [],
    parsed: { type: 'initializeMint2', info: { decimals: 6, mint: MINT2, mintAuthority: PUMP_PROGRAM } }
  };
  const events = parseDiscoveryTransaction(
    tx('sigP', 46, [createOn], [{ index: 0, instructions: [init] }]), 'sigP');
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].authorities, { mintAuthorityRevoked: false, freezeAuthorityRevoked: true });
});

test('jsonParsed setAuthority revocations attach revoked facts, transfers attach active', () => {
  const migrateOn = ix(PUMP_PROGRAM, [155, 234, 231, 146, 236, 158, 162, 30],
    accounts(10, { 2: MINT2, 8: PUMPSWAP_PROGRAM, 9: POOL }));
  const revokeMint = {
    program: 'spl-token', programId: TOKEN, accounts: [],
    parsed: { type: 'setAuthority', info: { mint: MINT2, authorityType: 'MintTokens', newAuthority: null } }
  };
  const transferFreeze = {
    program: 'spl-token', programId: TOKEN, accounts: [],
    parsed: { type: 'setAuthority', info: { mint: MINT2, authorityType: 'FreezeTokens', newAuthority: PUMP_PROGRAM } }
  };
  const events = parseDiscoveryTransaction(tx('sigQ', 47, [migrateOn], [{
    index: 0, instructions: [revokeMint, transferFreeze]
  }]), 'sigQ');
  assert.deepEqual(events[0].authorities, { mintAuthorityRevoked: true, freezeAuthorityRevoked: false });
});

test('real pump.fun migrate shape (LP mint init only, no token-mint authority ops) attaches no facts', () => {
  // Verified 28 Okt against a live getTransaction: the ONLY initializeMint2
  // in a pump.fun migrate tx targets the pool's LP mint (parsed.info.mint =
  // pool), never the token mint, and there is no SetAuthority on the token
  // mint at all. The scanner must key strictly on parsed.info.mint matching
  // the event mint and attach NOTHING rather than borrow the LP mint state.
  const migrateOn = ix(PUMP_PROGRAM, [155, 234, 231, 146, 236, 158, 162, 30],
    accounts(10, { 2: MINT2, 8: PUMPSWAP_PROGRAM, 9: POOL }));
  const lpMintInit = {
    program: 'spl-token', programId: TOKEN, accounts: [],
    parsed: { type: 'initializeMint2', info: { decimals: 9, mint: POOL, mintAuthority: PUMPSWAP_PROGRAM } }
  };
  const events = parseDiscoveryTransaction(tx('sigR', 48, [migrateOn], [{
    index: 0, instructions: [lpMintInit]
  }]), 'sigR');
  assert.equal(events[0].authorities, undefined);
});

test('candidate index deduplicates, preserves provenance and accepts migration before creation', () => {
  const index = new DiscoveryIndex();
  const migration = parseDiscoveryTransaction(tx('migration', 12, [migrate]), 'migration')[0];
  const creation = parseDiscoveryTransaction(tx('creation', 10, [create]), 'creation')[0];
  assert.equal(index.ingest([migration]).candidates.length, 1);
  const second = index.ingest([creation, migration]);
  assert.equal(second.events.length, 1);
  assert.equal(second.candidates.length, 1);
  assert.equal(second.candidates[0].id, `solana:${MINT}`);
  assert.equal(second.candidates[0].discoveredAt, creation.occurredAt);
  assert.deepEqual(second.candidates[0].evidenceIds, [migration.evidenceId, creation.evidenceId]);
});

class FakeRpc implements DiscoveryRpc {
  readonly pages = new Map<string, SignatureInfo[]>();
  readonly transactions = new Map<string, unknown>();
  fail = false;
  async signatures(program: string, limit: number, before?: string): Promise<readonly SignatureInfo[]> {
    if (this.fail) throw new Error('secret remote failure body');
    const page = this.pages.get(program) ?? [];
    if (before === undefined) return page.slice(0, limit);
    const index = page.findIndex((item) => item.signature === before);
    return index < 0 ? [] : page.slice(index + 1, index + 1 + limit);
  }
  async transaction(signature: string): Promise<unknown | null> {
    return this.transactions.get(signature) ?? null;
  }
}
const row = (signature: string, slot: number, err: unknown = null): SignatureInfo => ({ signature, slot, err });

test('poller bootstraps, replays oldest first, and resumes after RPC outage without cursor loss', async () => {
  const rpc = new FakeRpc();
  rpc.pages.set(PUMP_PROGRAM, [row('p0', 1)]);
  rpc.pages.set(RAYDIUM_CPMM_PROGRAM, [row('r0', 1)]);
  const poller = new DiscoveryPoller(rpc, 3);
  assert.deepEqual(await poller.poll(), { candidates: [], events: [] });
  rpc.pages.set(PUMP_PROGRAM, [row('p2', 12), row('p1', 10), row('p0', 1)]);
  rpc.pages.set(RAYDIUM_CPMM_PROGRAM, [row('r1', 11), row('r0', 1)]);
  rpc.transactions.set('p1', tx('p1', 10, [create]));
  rpc.transactions.set('p2', tx('p2', 12, [migrate]));
  rpc.transactions.set('r1', tx('r1', 11, [raydium]));
  rpc.fail = true;
  await assert.rejects(poller.poll(), /secret remote failure body/);
  rpc.fail = false;
  const batch = await poller.poll();
  assert.deepEqual(batch.events.map((x) => x.kind),
    ['TOKEN_CREATED', 'RAYDIUM_POOL_CREATED', 'PUMPSWAP_MIGRATED']);
  assert.equal(batch.candidates.length, 1);
  assert.equal(batch.candidates[0].evidenceIds.length, 3);
  assert.deepEqual(await poller.poll(), { candidates: [], events: [] });
});

test('poller skips failed signatures with string transaction errors and advances safely', async () => {
  const rpc = new FakeRpc();
  rpc.pages.set(PUMP_PROGRAM, [row('p1', 2, 'AccountInUse'), row('p0', 1)]);
  rpc.pages.set(RAYDIUM_CPMM_PROGRAM, [row('r0', 1)]);
  const poller = new DiscoveryPoller(rpc, 3, {
    [PUMP_PROGRAM]: { cursor: 'p0', backfill: null },
    [RAYDIUM_CPMM_PROGRAM]: { cursor: 'r0', backfill: null }
  });

  assert.deepEqual(await poller.poll(), { candidates: [], events: [] });
  assert.deepEqual(poller.cursorState()[PUMP_PROGRAM], { cursor: 'p1', backfill: null });
});

test('poller restores durable cursors and discovers the first event after an empty bootstrap', async () => {
  const rpc = new FakeRpc();
  const pumpHead = '1'.repeat(88);
  const newPump = '3'.repeat(88);
  const firstRaydium = '4'.repeat(88);
  rpc.pages.set(PUMP_PROGRAM, [row(pumpHead, 1)]);
  rpc.pages.set(RAYDIUM_CPMM_PROGRAM, []);
  const bootstrap = new DiscoveryPoller(rpc, 3);
  assert.deepEqual(await bootstrap.poll(), { candidates: [], events: [] });
  assert.deepEqual(bootstrap.cursorState(), {
    [PUMP_PROGRAM]: { cursor: pumpHead, backfill: null },
    [RAYDIUM_CPMM_PROGRAM]: { cursor: null, backfill: null }
  });

  rpc.pages.set(PUMP_PROGRAM, [row(newPump, 3), row(pumpHead, 1)]);
  rpc.pages.set(RAYDIUM_CPMM_PROGRAM, [row(firstRaydium, 2)]);
  rpc.transactions.set(newPump, tx(newPump, 3, [create]));
  rpc.transactions.set(firstRaydium, tx(firstRaydium, 2, [raydium]));
  const restarted = new DiscoveryPoller(rpc, 3, bootstrap.cursorState());
  const batch = await restarted.poll();
  assert.deepEqual(batch.events.map((event) => event.kind), ['RAYDIUM_POOL_CREATED', 'TOKEN_CREATED']);
  assert.equal(batch.candidates.length, 1);
  assert.deepEqual(restarted.cursorState()[PUMP_PROGRAM], { cursor: newPump, backfill: null });
  assert.deepEqual(restarted.cursorState()[RAYDIUM_CPMM_PROGRAM], { cursor: firstRaydium, backfill: null });
});

test('paginated backfill resumes across runs and failed transactions do not advance cursor', async () => {
  const rpc = new FakeRpc();
  rpc.pages.set(PUMP_PROGRAM, [row('p0', 1)]);
  rpc.pages.set(RAYDIUM_CPMM_PROGRAM, [row('r0', 1)]);
  const poller = new DiscoveryPoller(rpc, 2);
  await poller.poll();
  rpc.pages.set(PUMP_PROGRAM, [row('p4', 5), row('p3', 4), row('p2', 3), row('p1', 2), row('p0', 1)]);
  rpc.pages.set(RAYDIUM_CPMM_PROGRAM, [row('r1', 3), row('r0', 1)]);
  rpc.transactions.set('p0', tx('p0', 1, []));
  rpc.transactions.set('p4', tx('p4', 5, []));
  rpc.transactions.set('p3', tx('p3', 4, []));
  rpc.transactions.set('r1', tx('r1', 3, []));
  assert.deepEqual(await poller.poll(), { candidates: [], events: [] });
  assert.deepEqual(poller.cursorState()[PUMP_PROGRAM], {
    cursor: 'p0', backfill: { anchor: 'p0', targetHead: 'p4', before: 'p3' }
  });

  rpc.transactions.set('p2', tx('p2', 3, [create]));
  rpc.transactions.set('p1', tx('p1', 2, []));
  assert.equal((await poller.poll()).events.length, 1);
  assert.deepEqual(poller.cursorState()[PUMP_PROGRAM], { cursor: 'p4', backfill: null });

  rpc.pages.set(PUMP_PROGRAM, [row('p5', 6), row('p4', 5), row('p3', 4), row('p2', 3), row('p1', 2)]);
  await assert.rejects(poller.poll(), /unavailable/);
  assert.deepEqual(poller.cursorState()[PUMP_PROGRAM], { cursor: 'p4', backfill: null });
  rpc.transactions.set('p5', tx('p5', 7, [create]));
  await assert.rejects(poller.poll(), /mismatch/);
  rpc.transactions.set('p5', tx('p5', 6, [create]));
  assert.equal((await poller.poll()).events.length, 1);
});

test('backfill progress moves to older slots until the anchor slot is reached', async () => {
  const rpc = new FakeRpc();
  rpc.pages.set(PUMP_PROGRAM, [row('p0', 1)]);
  rpc.pages.set(RAYDIUM_CPMM_PROGRAM, [row('r0', 1)]);
  const poller = new DiscoveryPoller(rpc, 2);
  await poller.poll();
  assert.deepEqual(poller.progress()[0], {
    program: PUMP_PROGRAM, backfilling: false, newestSlot: null, oldestSlot: null, anchorSlot: null
  });
  const pump = [row('p6', 7), row('p5', 6), row('p4', 5), row('p3', 4), row('p2', 3), row('p1', 2), row('p0', 1)];
  rpc.pages.set(PUMP_PROGRAM, pump);
  for (const item of pump) rpc.transactions.set(item.signature, tx(item.signature, item.slot, []));
  const pumpProgress = [];
  for (let poll = 0; poll < 3; poll++) {
    await poller.poll();
    pumpProgress.push(poller.progress().find((item) => item.program === PUMP_PROGRAM));
  }
  assert.deepEqual(pumpProgress, [
    { program: PUMP_PROGRAM, backfilling: true, newestSlot: 7, oldestSlot: 6, anchorSlot: 1 },
    { program: PUMP_PROGRAM, backfilling: true, newestSlot: 5, oldestSlot: 4, anchorSlot: 1 },
    { program: PUMP_PROGRAM, backfilling: false, newestSlot: 3, oldestSlot: 2, anchorSlot: 1 }
  ]);
  assert.deepEqual(poller.cursorState()[PUMP_PROGRAM], { cursor: 'p6', backfill: null });
});

test('backfill that passes its anchor fails closed without advancing the checkpoint', async () => {
  const rpc = new FakeRpc();
  rpc.pages.set(PUMP_PROGRAM, [row('p0', 5)]);
  rpc.pages.set(RAYDIUM_CPMM_PROGRAM, [row('r0', 1)]);
  const poller = new DiscoveryPoller(rpc, 2);
  await poller.poll();
  // The provider listing omits the anchor p0 although its slot is still known.
  const pump = [row('p9', 10), row('p8', 9), row('p7', 8), row('p6', 7), row('p4', 4), row('p3', 3)];
  rpc.pages.set(PUMP_PROGRAM, pump);
  for (const item of [...pump, row('p0', 5)]) rpc.transactions.set(item.signature, tx(item.signature, item.slot, []));
  await poller.poll();
  const stuck = { cursor: 'p0', backfill: { anchor: 'p0', targetHead: 'p9', before: 'p8' } };
  assert.deepEqual(poller.cursorState()[PUMP_PROGRAM], stuck);
  for (let poll = 0; poll < 2; poll++) {
    await assert.rejects(poller.poll(), /passed its anchor/);
    assert.deepEqual(poller.cursorState()[PUMP_PROGRAM], stuck);
  }
});

test('backfill start fails closed when the anchor transaction is unavailable', async () => {
  const rpc = new FakeRpc();
  rpc.pages.set(PUMP_PROGRAM, [row('p0', 1)]);
  rpc.pages.set(RAYDIUM_CPMM_PROGRAM, [row('r0', 1)]);
  const poller = new DiscoveryPoller(rpc, 1);
  await poller.poll();
  rpc.pages.set(PUMP_PROGRAM, [row('p3', 4), row('p2', 3), row('p1', 2), row('p0', 1)]);
  await assert.rejects(poller.poll(), /anchor unavailable/);
  assert.deepEqual(poller.cursorState()[PUMP_PROGRAM], { cursor: 'p0', backfill: null });
  rpc.transactions.set('p0', { slot: 1, meta: { err: 'Err' }, transaction: { signatures: ['other'] } });
  await assert.rejects(poller.poll(), /mismatch/);
  // A failed anchor transaction is still a valid anchor.
  rpc.transactions.set('p0', { slot: 1, meta: { err: 'Err' }, transaction: { signatures: ['p0'] } });
  rpc.transactions.set('p3', tx('p3', 4, []));
  await poller.poll();
  assert.deepEqual(poller.cursorState()[PUMP_PROGRAM], {
    cursor: 'p0', backfill: { anchor: 'p0', targetHead: 'p3', before: 'p3' }
  });
});

test('one transaction seen by both program scans is fetched and indexed once', async () => {
  const rpc = new FakeRpc();
  rpc.pages.set(PUMP_PROGRAM, [row('p0', 1)]);
  rpc.pages.set(RAYDIUM_CPMM_PROGRAM, [row('r0', 1)]);
  const poller = new DiscoveryPoller(rpc, 1);
  await poller.poll();
  rpc.pages.set(PUMP_PROGRAM, [row('shared', 2), row('p0', 1)]);
  rpc.pages.set(RAYDIUM_CPMM_PROGRAM, [row('shared', 2), row('r0', 1)]);
  rpc.transactions.set('shared', tx('shared', 2, [create, raydium]));
  const batch = await poller.poll();
  assert.equal(batch.events.length, 2);
  assert.equal(batch.candidates.length, 1);
});

test('HTTP RPC boundary rejects credential URLs and makes only finalized read calls', async () => {
  assert.throws(() => new HttpDiscoveryRpc('http://example.com'));
  assert.throws(() => new HttpDiscoveryRpc('https://user:pass@example.com'));
  const seen: unknown[] = [];
  const fetcher = (async (_url: string, init: RequestInit) => {
    seen.push(JSON.parse(init.body as string));
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: [] }),
      { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const rpc = new HttpDiscoveryRpc('https://rpc.example.com', fetcher);
  assert.deepEqual(await rpc.signatures(PUMP_PROGRAM, 2), []);
  assert.deepEqual(await rpc.signatures(PUMP_PROGRAM, 2, '2'.repeat(88)), []);
  assert.deepEqual(await rpc.transaction('2'.repeat(88)), []);
  assert.deepEqual(seen, [{ jsonrpc: '2.0', id: 1, method: 'getSignaturesForAddress',
    params: [PUMP_PROGRAM, { commitment: 'finalized', limit: 2 }] },
  { jsonrpc: '2.0', id: 1, method: 'getSignaturesForAddress',
    params: [PUMP_PROGRAM, { commitment: 'finalized', limit: 2, before: '2'.repeat(88) }] },
  { jsonrpc: '2.0', id: 1, method: 'getTransaction', params: ['2'.repeat(88),
    { commitment: 'finalized', encoding: 'jsonParsed', maxSupportedTransactionVersion: 1 }] }]);
  const leaking = new HttpDiscoveryRpc('https://rpc.example.com/private-path',
    (async () => { throw new Error('private-path: key material'); }) as typeof fetch);
  await assert.rejects(leaking.signatures(PUMP_PROGRAM, 1), (error: Error) =>
    error.message === 'Discovery RPC unavailable');
});
