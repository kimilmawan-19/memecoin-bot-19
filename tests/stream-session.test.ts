import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { DiscoveryBatch } from '../src/discovery/events.ts';
import type { DiscoveryCheckpointV3 } from '../src/discovery/cursor-store.ts';
import { parseDiscoveryTransaction, PUMPSWAP_PROGRAM, PUMP_PROGRAM, RAYDIUM_CPMM_PROGRAM } from '../src/discovery/parse-transaction.ts';
import { DiscoveryStreamSession, type StreamClientPort } from '../src/discovery/stream-session.ts';
import type { ParsedStreamNotification, ParsedStreamsFilter, ProgramDescription } from '../src/providers/solana/parsed-streams.ts';
import { SOLANA_MAINNET_GENESIS_HASH } from '../src/providers/solana/helius-readonly.ts';

const fixture = JSON.parse(await readFile(
  new URL('../fixtures/phase4-onchain.json', import.meta.url), 'utf8'));
const item = fixture.cases[0] as {
  signature: string; slot: number; blockTime: number; outerIndex: number; instruction: unknown;
  expected: { mint: string };
};

function rawTransaction(
  slot: number, instructions: readonly unknown[] = [], signature = item.signature
): unknown {
  return {
    slot,
    blockTime: item.blockTime,
    meta: { err: null, innerInstructions: [] },
    transaction: { signatures: [signature], message: { instructions } }
  };
}

function fixtureInstructions(): unknown[] {
  const instructions: unknown[] = Array.from({ length: item.outerIndex + 1 }, () => ({
    programId: '11111111111111111111111111111111'
  }));
  instructions[item.outerIndex] = item.instruction;
  return instructions;
}

class FakeClient implements StreamClientPort {
  connectCalls = 0;
  connectFailures = 0;
  subscriptions: ParsedStreamsFilter[] = [];
  notificationHandler: ((notification: ParsedStreamNotification) => void) | null = null;
  closeHandler: ((code: number) => void) | null = null;
  faultHandler: ((error: Error) => void) | null = null;

  async connect(): Promise<void> {
    if (this.connectFailures > 0) {
      this.connectFailures--;
      throw new Error('Parsed Streams connection failed');
    }
    this.connectCalls++;
  }

  async subscribe(filter: ParsedStreamsFilter): Promise<number> {
    this.subscriptions.push(filter);
    return this.subscriptions.length;
  }

  onNotification(handler: (notification: ParsedStreamNotification) => void): void {
    this.notificationHandler = handler;
  }

  onClose(handler: (code: number) => void): void {
    this.closeHandler = handler;
  }

  onFault(handler: (error: Error) => void): void {
    this.faultHandler = handler;
  }

  close(): void {}

  async describeProgram(program: string): Promise<ProgramDescription> {
    const pump = program === PUMP_PROGRAM;
    return {
      id: program,
      name: pump ? 'pump' : 'raydium',
      instructions: pump
        ? ['create', 'create_v2', 'migrate', 'migrate_v2']
        : ['initialize', 'initialize_with_permission'],
      events: [],
      roles: [],
      schemaHash: (pump ? 'a' : 'b').repeat(64)
    };
  }

  emit(notification: ParsedStreamNotification): void {
    this.notificationHandler?.(notification);
  }
}

function checkpoint(committedSlot: number, schemaHash = 'a'.repeat(64)): DiscoveryCheckpointV3 {
  return {
    schemaVersion: 3,
    network: 'solana-mainnet',
    genesisHash: SOLANA_MAINNET_GENESIS_HASH,
    updatedAt: '2026-10-19T00:00:00.000Z',
    committedSlot,
    programs: {
      [PUMP_PROGRAM]: { schemaHash, requiredInstructions: ['create', 'create_v2'] }
    },
    legacy: null
  };
}

test('stream session reconciles its startup gap, verifies live hints, and advances the checkpoint', async () => {
  const client = new FakeClient();
  let finalized = item.slot;
  const checkpoints: DiscoveryCheckpointV3[] = [];
  const batches: DiscoveryBatch[] = [];
  const errors: Error[] = [];
  const reconciled: Array<{ from: number; to: number }> = [];
  const session = new DiscoveryStreamSession(client, {
    checkpoint: checkpoint(item.slot - 1),
    verify: async (signature) => signature === item.signature
      ? rawTransaction(item.slot + 1, fixtureInstructions()) : null,
    finalizedSlot: async () => finalized,
    reconcile: async (fromSlot, toSlot) => {
      reconciled.push({ from: fromSlot, to: toSlot });
      return { events: [], pages: 0, transactionsRead: 0, estimatedCredits: 0 };
    },
    writeCheckpoint: async (next) => { checkpoints.push(next); },
    onBatch: (batch) => { batches.push(batch); },
    onError: (error) => { errors.push(error); },
    now: () => new Date('2026-10-19T00:00:00.000Z'),
    sleep: async () => {},
    autoReconnect: false
  });

  await session.start();
  assert.deepEqual(reconciled, [{ from: item.slot, to: item.slot }]);
  assert.equal(checkpoints.at(-1)?.committedSlot, item.slot);
  assert.equal(client.subscriptions.length, 3);

  finalized = item.slot + 1;
  client.emit({
    subscription: 1,
    contextSlot: item.slot + 2,
    signature: item.signature,
    slot: item.slot + 1,
    instructions: [{ programId: PUMP_PROGRAM, instructionName: 'create_v2' }]
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(checkpoints.at(-1)?.committedSlot, item.slot + 1);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].events[0].mint, item.expected.mint);
  assert.deepEqual(errors, []);
  await session.stop();
});

test('stream session fails closed when the startup gap exceeds its budget', async () => {
  const client = new FakeClient();
  let reconciled = false;
  const session = new DiscoveryStreamSession(client, {
    checkpoint: checkpoint(0),
    verify: async () => null,
    finalizedSlot: async () => 5_000,
    reconcile: async () => {
      reconciled = true;
      return { events: [], pages: 0, transactionsRead: 0, estimatedCredits: 0 };
    },
    writeCheckpoint: async () => {},
    onBatch: () => {},
    onError: () => {},
    maxGapSlots: 100,
    maxGapCredits: 1_000_000,
    autoReconnect: false
  });
  await assert.rejects(session.start(), /gap exceeds configured budget/);
  assert.equal(reconciled, false);
  await session.stop();
});

test('stream session rejects a changed program schema before connecting', async () => {
  const client = new FakeClient();
  const session = new DiscoveryStreamSession(client, {
    checkpoint: checkpoint(item.slot, 'c'.repeat(64)),
    verify: async () => null,
    finalizedSlot: async () => item.slot,
    reconcile: async () => ({ events: [], pages: 0, transactionsRead: 0, estimatedCredits: 0 }),
    writeCheckpoint: async () => {},
    onBatch: () => {},
    onError: () => {},
    autoReconnect: false
  });
  await assert.rejects(session.start(), /program schema changed/);
  assert.equal(client.connectCalls, 0);
});

test('stream session audit compares recent stream evidence with a finalized full scan', async () => {
  const client = new FakeClient();
  let finalized = item.slot;
  const audits: unknown[] = [];
  const expected = parseDiscoveryTransaction(
    rawTransaction(item.slot + 1, fixtureInstructions()), item.signature);
  const session = new DiscoveryStreamSession(client, {
    checkpoint: checkpoint(item.slot),
    verify: async () => rawTransaction(item.slot + 1, fixtureInstructions()),
    finalizedSlot: async () => finalized,
    reconcile: async () => ({ events: [], pages: 0, transactionsRead: 0, estimatedCredits: 0 }),
    auditReconcile: async () => ({
      events: expected, pages: 1, transactionsRead: 1, estimatedCredits: 10
    }),
    writeCheckpoint: async () => {},
    onBatch: () => {},
    onAudit: (audit) => { audits.push(audit); },
    onError: () => {},
    now: () => new Date('2026-10-19T00:00:00.000Z'),
    sleep: async () => {},
    auditSlots: 5,
    auditLagSlots: 0,
    autoReconnect: false
  });
  await session.start();
  client.emit({
    subscription: 1,
    contextSlot: item.slot + 2,
    signature: item.signature,
    slot: item.slot + 1,
    instructions: [{ programId: PUMP_PROGRAM, instructionName: 'create_v2' }]
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  finalized = item.slot + 1;
  const result = await session.auditRecent();
  assert.deepEqual(result, {
    // Window clamps to the session floor: only slot+1 is covered by hints.
    fromSlot: item.slot + 1,
    toSlot: item.slot + 1,
    events: 1,
    observed: 1
  });
  assert.deepEqual(audits, [result]);
  await session.stop();
});

test('stream session audit fails closed when the full scan sees an event the stream missed', async () => {
  const client = new FakeClient();
  const expected = parseDiscoveryTransaction(
    rawTransaction(item.slot + 1, fixtureInstructions()), item.signature);
  const session = new DiscoveryStreamSession(client, {
    checkpoint: checkpoint(item.slot),
    verify: async () => rawTransaction(item.slot + 1, fixtureInstructions()),
    finalizedSlot: async () => item.slot + 3,
    // The startup gap scan comes back empty: the missed event was inside the
    // territory this session covered, so the audit window is allowed and the
    // full-scan finding must fail closed.
    reconcile: async () => ({ events: [], pages: 1, transactionsRead: 3, estimatedCredits: 10 }),
    auditReconcile: async () => ({
      events: expected, pages: 1, transactionsRead: 3, estimatedCredits: 10
    }),
    writeCheckpoint: async () => {},
    onBatch: () => {},
    onError: () => {},
    now: () => new Date('2026-10-19T00:00:00.000Z'),
    sleep: async () => {},
    auditSlots: 5,
    auditLagSlots: 0,
    autoReconnect: false
  });
  await session.start();
  await assert.rejects(session.auditRecent(), /audit mismatch/);
  await session.stop();
});

test('stream session audit never scans territory below the session floor', async () => {
  const client = new FakeClient();
  let scanCalls = 0;
  const session = new DiscoveryStreamSession(client, {
    checkpoint: checkpoint(item.slot + 1),
    verify: async () => null,
    finalizedSlot: async () => item.slot + 1,
    reconcile: async () => ({ events: [], pages: 0, transactionsRead: 0, estimatedCredits: 0 }),
    auditReconcile: async () => {
      scanCalls++;
      return { events: [], pages: 1, transactionsRead: 1, estimatedCredits: 10 };
    },
    writeCheckpoint: async () => {},
    onBatch: () => {},
    onError: () => {},
    now: () => new Date('2026-10-19T00:00:00.000Z'),
    sleep: async () => {},
    scope: 'graduated',
    auditSlots: 5,
    auditLagSlots: 0,
    autoReconnect: false
  });
  await session.start();
  // Fresh resume: committed == head == floor, no hints processed yet. The
  // evidence below the watermark belongs to the previous session, so the
  // audit must decline instead of comparing against an empty observed set.
  assert.equal(await session.auditRecent(), null);
  assert.equal(scanCalls, 0);
  await session.stop();
});

test('audit still runs while the watermark trails the head by hundreds of slots', async () => {
  const client = new FakeClient();
  let finalized = item.slot;
  const live = parseDiscoveryTransaction(
    rawTransaction(item.slot + 10, fixtureInstructions()), item.signature);
  const session = new DiscoveryStreamSession(client, {
    checkpoint: checkpoint(item.slot),
    verify: async () => rawTransaction(item.slot + 10, fixtureInstructions()),
    finalizedSlot: async () => finalized,
    reconcile: async () => ({ events: [], pages: 0, transactionsRead: 0, estimatedCredits: 0 }),
    auditReconcile: async () => ({ events: live, pages: 1, transactionsRead: 10, estimatedCredits: 10 }),
    writeCheckpoint: async () => {},
    onBatch: () => {},
    onError: () => {},
    now: () => new Date('2026-10-19T00:00:00.000Z'),
    sleep: async () => {},
    auditSlots: 5,
    auditLagSlots: 0,
    autoReconnect: false
  });
  await session.start();
  client.emit({
    subscription: 1,
    contextSlot: item.slot + 11,
    signature: item.signature,
    slot: item.slot + 10,
    instructions: [{ programId: PUMP_PROGRAM, instructionName: 'create_v2' }]
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  // The chain raced 2000 slots ahead while only one in-scope hint arrived —
  // exactly the graduated production pattern that starved the head-anchored
  // guard. The watermark-anchored audit must still run.
  finalized = item.slot + 2000;
  const result = await session.auditRecent();
  assert.deepEqual(result, {
    fromSlot: item.slot + 6,
    toSlot: item.slot + 10,
    events: 1,
    observed: 1
  });
  await session.stop();
});

test('graduated scope records an abandoned backlog instead of paying a day of scans', async () => {
  const client = new FakeClient();
  let reconciled = false;
  const checkpoints: DiscoveryCheckpointV3[] = [];
  const session = new DiscoveryStreamSession(client, {
    checkpoint: checkpoint(item.slot),
    verify: async () => null,
    finalizedSlot: async () => item.slot + 10,
    reconcile: async () => {
      reconciled = true;
      return { events: [], pages: 0, transactionsRead: 0, estimatedCredits: 0 };
    },
    writeCheckpoint: async (cp) => { checkpoints.push(cp); },
    onBatch: () => {},
    onError: () => {},
    now: () => new Date('2026-10-19T00:00:00.000Z'),
    sleep: async () => {},
    scope: 'graduated',
    autoReconnect: false
  });
  await session.start();
  assert.equal(reconciled, false);
  assert.equal(client.subscriptions.length, 2);
  assert.equal(client.subscriptions[0]?.instructionNames, undefined);
  assert.deepEqual(client.subscriptions[0]?.accounts?.include, [PUMPSWAP_PROGRAM]);
  const last = checkpoints.at(-1);
  assert.equal(last?.committedSlot, item.slot + 10);
  assert.equal(last?.abandonedRanges?.length, 1);
  assert.equal(last?.abandonedRanges?.[0]?.reason, 'scope-change-graduated');
  assert.equal(last?.abandonedRanges?.[0]?.fromSlot, item.slot + 1);
  assert.equal(last?.abandonedRanges?.[0]?.toSlot, item.slot + 10);
  await session.stop();
});

test('stream session stops when the daily credit cap is reached', async () => {
  const client = new FakeClient();
  const errors: Error[] = [];
  let used = 0;
  const session = new DiscoveryStreamSession(client, {
    checkpoint: checkpoint(item.slot),
    verify: async () => rawTransaction(item.slot + 1, fixtureInstructions()),
    finalizedSlot: async () => item.slot,
    reconcile: async () => ({ events: [], pages: 0, transactionsRead: 0, estimatedCredits: 0 }),
    writeCheckpoint: async () => {},
    onBatch: () => {},
    onError: (error) => { errors.push(error); },
    now: () => new Date('2026-10-19T00:00:00.000Z'),
    sleep: async () => {},
    budget: { cap: 1, used: () => used, add: async (amount) => { used += amount; } },
    autoReconnect: false
  });
  await session.start();
  client.emit({
    subscription: 1,
    contextSlot: item.slot + 2,
    signature: item.signature,
    slot: item.slot + 1,
    instructions: [{ programId: PUMP_PROGRAM, instructionName: 'create_v2' }]
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(used, 2);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /credit cap reached/);
  await session.stop();
});

test('session records close codes and counts for churn diagnostics', async () => {
  const client = new FakeClient();
  const errors: Error[] = [];
  const session = new DiscoveryStreamSession(client, {
    checkpoint: checkpoint(item.slot),
    verify: async () => null,
    finalizedSlot: async () => item.slot,
    reconcile: async () => ({ events: [], pages: 0, transactionsRead: 0, estimatedCredits: 0 }),
    writeCheckpoint: async () => {},
    onBatch: () => {},
    onError: (error) => { errors.push(error); },
    now: () => new Date('2026-10-19T00:00:00.000Z'),
    sleep: async () => {},
    autoReconnect: false
  });
  await session.start();
  client.closeHandler?.(1000);
  client.closeHandler?.(1000);
  const status = session.status();
  assert.equal(status.lastCloseCode, 1000);
  assert.deepEqual(status.closeCounts, { '1000': 2 });
  assert.match(errors[0]?.message ?? '', /disconnected/);
});

test('reconnect retries transient connect failures before resuming', async () => {
  const client = new FakeClient();
  const errors: Error[] = [];
  const session = new DiscoveryStreamSession(client, {
    checkpoint: checkpoint(item.slot),
    verify: async () => null,
    finalizedSlot: async () => item.slot,
    reconcile: async () => ({ events: [], pages: 0, transactionsRead: 0, estimatedCredits: 0 }),
    writeCheckpoint: async () => {},
    onBatch: () => {},
    onError: (error) => { errors.push(error); },
    now: () => new Date('2026-10-19T00:00:00.000Z'),
    sleep: async () => {},
    maxReconnectAttempts: 3,
    autoReconnect: false
  });
  await session.start();
  client.connectFailures = 2;
  await session.reconnect();
  assert.equal(client.connectCalls, 2);
  assert.equal(client.subscriptions.length, 6);
  assert.deepEqual(errors, []);
  await session.stop();
});

test('reconnect eventually fails after exhausting its attempts', async () => {
  const client = new FakeClient();
  const session = new DiscoveryStreamSession(client, {
    checkpoint: checkpoint(item.slot),
    verify: async () => null,
    finalizedSlot: async () => item.slot,
    reconcile: async () => ({ events: [], pages: 0, transactionsRead: 0, estimatedCredits: 0 }),
    writeCheckpoint: async () => {},
    onBatch: () => {},
    onError: () => {},
    now: () => new Date('2026-10-19T00:00:00.000Z'),
    sleep: async () => {},
    maxReconnectAttempts: 3,
    autoReconnect: false
  });
  await session.start();
  client.connectFailures = 999;
  await assert.rejects(session.reconnect(), /connection failed/);
  await session.stop();
});

test('graduated audit ignores TOKEN_CREATED events from the scan window', async () => {
  const client = new FakeClient();
  const errors: Error[] = [];
  const created = parseDiscoveryTransaction(
    rawTransaction(item.slot + 1, fixtureInstructions()), item.signature);
  // A checkpoint already on migrate-only coverage keeps start() on the
  // reconcile path (no scope-change skip), so slot+1 is covered by the
  // startup scan and the audit window is allowed to include it.
  const cp: DiscoveryCheckpointV3 = {
    ...checkpoint(item.slot),
    programs: {
      [PUMP_PROGRAM]: { schemaHash: 'a'.repeat(64), requiredInstructions: ['migrate', 'migrate_v2'] }
    }
  };
  const session = new DiscoveryStreamSession(client, {
    checkpoint: cp,
    verify: async () => null,
    finalizedSlot: async () => item.slot + 1,
    reconcile: async () => ({ events: [], pages: 0, transactionsRead: 0, estimatedCredits: 0 }),
    auditReconcile: async () => ({ events: created, pages: 1, transactionsRead: 1, estimatedCredits: 10 }),
    writeCheckpoint: async () => {},
    onBatch: () => {},
    onError: (error) => { errors.push(error); },
    now: () => new Date('2026-10-19T00:00:00.000Z'),
    sleep: async () => {},
    scope: 'graduated',
    auditSlots: 5,
    auditLagSlots: 0,
    autoReconnect: false
  });
  await session.start();
  const result = await session.auditRecent();
  assert.equal(result?.events, 0);
  assert.deepEqual(errors, []);
  await session.stop();
});

test('stream session discards out-of-scope hints and keeps advancing', async () => {
  const client = new FakeClient();
  const errors: Error[] = [];
  const checkpoints: DiscoveryCheckpointV3[] = [];
  const session = new DiscoveryStreamSession(client, {
    checkpoint: checkpoint(item.slot),
    verify: async () => rawTransaction(item.slot + 1),
    finalizedSlot: async () => item.slot,
    reconcile: async () => ({ events: [], pages: 0, transactionsRead: 0, estimatedCredits: 0 }),
    writeCheckpoint: async (next) => { checkpoints.push(next); },
    onBatch: () => {},
    onError: (error) => { errors.push(error); },
    now: () => new Date('2026-10-19T00:00:00.000Z'),
    sleep: async () => {},
    autoReconnect: false
  });
  await session.start();
  client.emit({
    subscription: 1,
    contextSlot: item.slot + 2,
    signature: item.signature,
    slot: item.slot + 1,
    instructions: [{ programId: PUMP_PROGRAM, instructionName: 'migrate' }]
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(errors, []);
  assert.equal(checkpoints.at(-1)?.committedSlot, item.slot + 1);
  assert.equal(session.status().discarded, 1);
  assert.deepEqual(session.status().discardCounts, { 'pumpfun:migrate': 1 });
  await session.stop();
});

test('stream session stops when consecutive discards suggest parser drift', async () => {
  const client = new FakeClient();
  const errors: Error[] = [];
  const sigFor = (offset: number) => '9'.repeat(80) + String(offset);
  const session = new DiscoveryStreamSession(client, {
    checkpoint: checkpoint(item.slot),
    verify: async (signature) => rawTransaction(item.slot + Number(signature.slice(-1)), [], signature),
    finalizedSlot: async () => item.slot,
    reconcile: async () => ({ events: [], pages: 0, transactionsRead: 0, estimatedCredits: 0 }),
    writeCheckpoint: async () => {},
    onBatch: () => {},
    onError: (error) => { errors.push(error); },
    now: () => new Date('2026-10-19T00:00:00.000Z'),
    sleep: async () => {},
    maxConsecutiveDiscards: 2,
    autoReconnect: false
  });
  await session.start();
  for (let offset = 1; offset <= 3; offset++) {
    client.emit({
      subscription: 1,
      contextSlot: item.slot + 4,
      signature: sigFor(offset),
      slot: item.slot + offset,
      instructions: [{ programId: PUMP_PROGRAM, instructionName: 'migrate' }]
    });
  }
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /discard limit reached/);
  await session.stop();
});

test('stream session skips program catalog when explicitly requested and preserves checkpoint schemas', async () => {
  const client = new FakeClient();
  let describeCalls = 0;
  client.describeProgram = async () => {
    describeCalls++;
    throw new Error('Parsed Streams connection failed');
  };
  const checkpoints: DiscoveryCheckpointV3[] = [];
  const batches: DiscoveryBatch[] = [];
  const errors: Error[] = [];
  const prior = checkpoint(item.slot - 1, 'd'.repeat(64));
  const session = new DiscoveryStreamSession(client, {
    checkpoint: prior,
    verify: async (signature) => signature === item.signature
      ? rawTransaction(item.slot + 1, fixtureInstructions()) : null,
    finalizedSlot: async () => item.slot,
    reconcile: async () => ({ events: [], pages: 0, transactionsRead: 0, estimatedCredits: 0 }),
    writeCheckpoint: async (next) => { checkpoints.push(next); },
    onBatch: (batch) => { batches.push(batch); },
    onError: (error) => { errors.push(error); },
    now: () => new Date('2026-10-19T00:00:00.000Z'),
    sleep: async () => {},
    skipProgramCatalog: true,
    scope: 'graduated',
    autoReconnect: false
  });

  await session.start();
  assert.equal(describeCalls, 0);
  assert.equal(client.connectCalls, 1);
  assert.equal(client.subscriptions.length, 2);
  assert.deepEqual(checkpoints.at(-1)?.programs, prior.programs);

  client.emit({
    subscription: 1,
    contextSlot: item.slot + 2,
    signature: item.signature,
    slot: item.slot + 1,
    instructions: [{ programId: PUMP_PROGRAM, instructionName: 'create_v2' }]
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(batches.length, 1);
  assert.equal(batches[0].events[0].mint, item.expected.mint);
  assert.deepEqual(checkpoints.at(-1)?.programs, prior.programs);
  assert.deepEqual(errors, []);
  await session.stop();
});
