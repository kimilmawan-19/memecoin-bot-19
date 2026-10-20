import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  readDiscoveryCheckpoint, readDiscoveryCursorState, writeDiscoveryCheckpointV3,
  writeDiscoveryCursorState
} from '../src/discovery/cursor-store.ts';
import { PUMP_PROGRAM, RAYDIUM_CPMM_PROGRAM } from '../src/discovery/parse-transaction.ts';
import { estimateReconcileCredits, reconcileSlotRange } from '../src/discovery/reconcile.ts';
import { SOLANA_MAINNET_GENESIS_HASH } from '../src/providers/solana/helius-readonly.ts';

const fixture = JSON.parse(await readFile(
  new URL('../fixtures/phase4-onchain.json', import.meta.url), 'utf8'));
const item = fixture.cases[0] as {
  signature: string; slot: number; blockTime: number; outerIndex: number; instruction: unknown;
  expected: { mint: string };
};

function transactionItem(slot = item.slot): unknown {
  const instructions = Array.from({ length: item.outerIndex + 1 }, () => ({
    programId: '11111111111111111111111111111111'
  }));
  instructions[item.outerIndex] = item.instruction as never;
  return {
    slot,
    blockTime: item.blockTime,
    meta: { err: null, innerInstructions: [] },
    transaction: {
      signatures: [item.signature],
      message: { instructions }
    }
  };
}

test('reconcileSlotRange paginates full program transactions and parses finalized evidence', async () => {
  const calls: string[] = [];
  const rpc = {
    async transactionsForAddress(program: string, _from: number, _to: number, _limit?: number) {
      calls.push(program);
      if (program === PUMP_PROGRAM) {
        return calls.filter((value) => value === PUMP_PROGRAM).length === 1
          ? { data: [transactionItem()], paginationToken: 'next' }
          : { data: [], paginationToken: null };
      }
      return { data: [], paginationToken: null };
    }
  };
  const result = await reconcileSlotRange(rpc, item.slot, item.slot, { pageLimit: 500 });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].mint, item.expected.mint);
  assert.equal(result.transactionsRead, 1);
  assert.equal(result.pages, 3);
  assert.equal(result.estimatedCredits, 30);
  assert.deepEqual(calls, [PUMP_PROGRAM, PUMP_PROGRAM, RAYDIUM_CPMM_PROGRAM]);
});

test('reconcileSlotRange fails closed on repeated pagination or descending slots', async () => {
  let pumpCalls = 0;
  const repeated = {
    async transactionsForAddress(program: string) {
      if (program !== PUMP_PROGRAM) return { data: [], paginationToken: null };
      pumpCalls++;
      return { data: [transactionItem()], paginationToken: 'same' };
    }
  };
  await assert.rejects(
    reconcileSlotRange(repeated, item.slot, item.slot, { pageLimit: 500 }),
    /Invalid transactions-for-address pagination/
  );

  let calls = 0;
  const descending = {
    async transactionsForAddress(program: string) {
      if (program !== PUMP_PROGRAM) return { data: [], paginationToken: null };
      calls++;
      return calls === 1
        ? { data: [transactionItem(item.slot + 1)], paginationToken: 'next' }
        : { data: [transactionItem(item.slot)], paginationToken: null };
    }
  };
  await assert.rejects(
    reconcileSlotRange(descending, item.slot, item.slot + 1, { pageLimit: 500 }),
    /Invalid transactions-for-address order/
  );
});

test('reconcileSlotRange forwards the server pagination token', async () => {
  const tokens: Array<string | null | undefined> = [];
  let pumpCalls = 0;
  const rpc = {
    async transactionsForAddress(
      program: string, _from: number, _to: number, _limit?: number, paginationToken?: string | null
    ) {
      tokens.push(paginationToken);
      if (program === PUMP_PROGRAM) {
        pumpCalls++;
        return pumpCalls === 1
          ? { data: [transactionItem()], paginationToken: 'cursor-1' }
          : { data: [], paginationToken: null };
      }
      return { data: [], paginationToken: null };
    }
  };
  await reconcileSlotRange(rpc, item.slot, item.slot);
  assert.deepEqual(tokens, [null, 'cursor-1', null]);
});

test('reconcileSlotRange continues across empty pages while the cursor advances', async () => {
  let pumpCalls = 0;
  const rpc = {
    async transactionsForAddress(program: string) {
      if (program !== PUMP_PROGRAM) return { data: [], paginationToken: null };
      pumpCalls++;
      if (pumpCalls === 1) return { data: [transactionItem()], paginationToken: 'a' };
      if (pumpCalls === 2) return { data: [], paginationToken: 'b' };
      return { data: [], paginationToken: null };
    }
  };
  const result = await reconcileSlotRange(rpc, item.slot, item.slot);
  assert.equal(result.events.length, 1);
  assert.equal(result.pages, 4);
});

test('reconcileSlotRange shrinks page size when a response is too large', async () => {
  const limits: number[] = [];
  let pumpCalls = 0;
  const rpc = {
    async transactionsForAddress(program: string, _f: number, _t: number, limit?: number) {
      if (program !== PUMP_PROGRAM) return { data: [], paginationToken: null };
      limits.push(limit ?? -1);
      pumpCalls++;
      if (pumpCalls === 1) throw new Error('Transactions-for-address response too large');
      if (pumpCalls === 2) return { data: [transactionItem()], paginationToken: null };
      throw new Error('unreachable');
    }
  };
  const result = await reconcileSlotRange(rpc, item.slot, item.slot, { pageLimit: 500 });
  assert.deepEqual(limits, [500, 250]);
  assert.equal(result.events.length, 1);
});

test('reconcile estimates are bounded and deterministic', () => {
  assert.deepEqual(estimateReconcileCredits(5_600, 100, 500), { pages: 1_120, credits: 56_000 });
  assert.deepEqual(estimateReconcileCredits(0, 100, 500), { pages: 0, credits: 0 });
});

test('checkpoint v3 migrates legacy state, protects monotonicity, and never overwrites v3 with the legacy writer', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'helius-checkpoint-'));
  const path = join(directory, 'cursors.json');
  const legacy = {
    [PUMP_PROGRAM]: { cursor: '1'.repeat(88), backfill: null },
    [RAYDIUM_CPMM_PROGRAM]: { cursor: null, backfill: null }
  } as const;
  try {
    await writeDiscoveryCursorState(path, legacy, new Date('2026-10-19T00:00:00.000Z'));
    const readLegacy = await readDiscoveryCheckpoint(path);
    assert.equal(readLegacy?.schemaVersion, 2);
    assert.deepEqual(await readDiscoveryCursorState(path), legacy);

    const v3 = {
      schemaVersion: 3 as const,
      network: 'solana-mainnet' as const,
      genesisHash: SOLANA_MAINNET_GENESIS_HASH,
      updatedAt: '2026-10-19T00:01:00.000Z',
      committedSlot: 100,
      programs: {
        [PUMP_PROGRAM]: { schemaHash: 'a'.repeat(64), requiredInstructions: ['create'] }
      },
      legacy,
      abandonedRanges: [
        { at: '2026-10-19T00:00:30.000Z', fromSlot: 50, toSlot: 99, reason: 'operator-accepted' }
      ]
    };
    await writeDiscoveryCheckpointV3(path, v3);
    assert.deepEqual(await readDiscoveryCheckpoint(path), v3);
    assert.ok(!(await readFile(path, 'utf8')).includes('api-key'));

    await assert.rejects(
      writeDiscoveryCheckpointV3(path, { ...v3, committedSlot: 99 }),
      /cannot move backwards/
    );
    await assert.rejects(
      writeDiscoveryCheckpointV3(path, { ...v3, abandonedRanges: [] }),
      /cannot lose abandoned ranges/
    );
    await assert.rejects(
      writeDiscoveryCursorState(path, legacy),
      /schema is newer/
    );
    assert.equal((await readDiscoveryCheckpoint(path))?.schemaVersion, 3);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
