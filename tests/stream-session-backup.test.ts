// D' dual-connection tests: the backup link must (1) never double-verify,
// (2) keep the session draining hints while the primary is down so no gap
// scan is triggered, and (3) be strictly best-effort for the session itself.
// Fully offline via the same fakes as tests/stream-session.test.ts.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { DiscoveryBatch } from '../src/discovery/events.ts';
import type { DiscoveryCheckpointV3 } from '../src/discovery/cursor-store.ts';
import { PUMP_PROGRAM } from '../src/discovery/parse-transaction.ts';
import { DiscoveryStreamSession, type StreamClientPort } from '../src/discovery/stream-session.ts';
import type { ParsedStreamNotification, ParsedStreamsFilter, ProgramDescription } from '../src/providers/solana/parsed-streams.ts';
import { SOLANA_MAINNET_GENESIS_HASH } from '../src/providers/solana/helius-readonly.ts';

const fixture = JSON.parse(await readFile(
  new URL('../fixtures/phase4-onchain.json', import.meta.url), 'utf8'));
const createCase = fixture.cases[0] as {
  signature: string; slot: number; blockTime: number; outerIndex: number;
  instruction: unknown; expected: { kind: string; mint: string; pool: string | null };
};
const migrateCase = fixture.cases[1] as typeof createCase;

function instructionsFor(c: typeof createCase): unknown[] {
  const instructions: unknown[] = Array.from({ length: c.outerIndex + 1 },
    () => ({ programId: '11111111111111111111111111111111' }));
  instructions[c.outerIndex] = c.instruction;
  return instructions;
}

function rawFor(c: typeof createCase, slot: number): unknown {
  return {
    slot,
    blockTime: c.blockTime,
    meta: { err: null, innerInstructions: [] },
    transaction: { signatures: [c.signature], message: { instructions: instructionsFor(c) } }
  };
}

function notification(c: typeof createCase, slot: number, instructionName: string): ParsedStreamNotification {
  return {
    subscription: 1,
    contextSlot: slot,
    signature: c.signature,
    slot,
    instructions: [{ programId: PUMP_PROGRAM, instructionName }]
  };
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

function checkpoint(committedSlot: number): DiscoveryCheckpointV3 {
  return {
    schemaVersion: 3,
    network: 'solana-mainnet',
    genesisHash: SOLANA_MAINNET_GENESIS_HASH,
    updatedAt: '2026-10-21T00:00:00.000Z',
    committedSlot,
    programs: {
      [PUMP_PROGRAM]: { schemaHash: 'a'.repeat(64), requiredInstructions: ['create', 'create_v2'] }
    },
    legacy: null
  };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

type HarnessConfig = Readonly<{
  checkpointSlot: number;
  finalizedSlot: number;
  migrateHintSlot: number;
}>;

function harness(config: Partial<HarnessConfig> = {}) {
  const checkpointSlot = config.checkpointSlot ?? createCase.slot;
  const finalizedSlot = config.finalizedSlot ?? checkpointSlot;
  const migrateHintSlot = config.migrateHintSlot ?? checkpointSlot;
  const primary = new FakeClient();
  const backup = new FakeClient();
  let verifies = 0;
  const batches: DiscoveryBatch[] = [];
  const errors: Error[] = [];
  const reconciled: Array<{ from: number; to: number }> = [];
  const session = new DiscoveryStreamSession(primary, {
    checkpoint: checkpoint(checkpointSlot),
    verify: async (signature) => {
      verifies++;
      if (signature === createCase.signature) return rawFor(createCase, createCase.slot);
      if (signature === migrateCase.signature) return rawFor(migrateCase, migrateHintSlot);
      return null;
    },
    finalizedSlot: async () => finalizedSlot,
    reconcile: async (fromSlot, toSlot) => {
      reconciled.push({ from: fromSlot, to: toSlot });
      return { events: [], pages: 0, transactionsRead: 0, estimatedCredits: 0 };
    },
    writeCheckpoint: async () => {},
    onBatch: (batch) => { batches.push(batch); },
    onError: (error) => { errors.push(error); },
    sleep: async () => {},
    autoReconnect: false,
    backupClient: backup,
    backupReconnectDelayMs: 100
  });
  return { session, primary, backup, batches, errors, reconciled, verifyCalls: () => verifies };
}

test('duplicate hints from primary and backup cost exactly one verification', async () => {
  const h = harness();
  await h.session.start();
  assert.equal(h.session.status().backupConnected, true);
  assert.equal(h.backup.subscriptions.length, 3);

  const note = notification(createCase, createCase.slot, 'create_v2');
  h.primary.emit(note);
  h.backup.emit(note);
  await flush();

  assert.equal(h.verifyCalls(), 1);
  assert.equal(h.batches.length, 1);
  assert.deepEqual(h.errors, []);
  await h.session.stop();
});

test('primary rotation with a live backup keeps draining hints and triggers no gap scan', async () => {
  const base = createCase.slot + 250;
  const h = harness({ checkpointSlot: base, finalizedSlot: base, migrateHintSlot: base });
  await h.session.start();
  assert.deepEqual(h.reconciled, []);

  h.primary.closeHandler?.(1001);
  assert.equal(h.session.status().lastCloseCode, 1001);
  assert.equal(h.session.status().backupConnected, true);

  // The backup delivers a fresh migration while the primary is gone: the
  // session must keep verifying and committing, scanning nothing.
  h.backup.emit(notification(migrateCase, base, 'migrate'));
  await flush();

  assert.equal(h.batches.length, 1);
  assert.equal(h.batches[0].events[0].kind, 'PUMPSWAP_MIGRATED');
  assert.equal(h.session.status().committedSlot, base);
  assert.equal(h.session.status().gapScans, 0);
  assert.equal(h.session.status().gapCredits, 0);
  assert.deepEqual(h.errors, []);

  // When the primary returns, the catch-up window is empty: the backup
  // already advanced the watermark, so the expensive scan never runs.
  await h.session.reconnect();
  assert.deepEqual(h.reconciled, []);
  assert.equal(h.session.status().gapScans, 0);
  assert.equal(h.primary.connectCalls, 2);
  assert.equal(h.session.status().backupConnected, true);
  await h.session.stop();
});

test('a backup that is down at start retries alone and never harms the session', async () => {
  const failingBackup = new FakeClient();
  failingBackup.connectFailures = 1;
  const primary = new FakeClient();
  const session = new DiscoveryStreamSession(primary, {
    checkpoint: checkpoint(createCase.slot),
    verify: async (signature) => signature === createCase.signature
      ? rawFor(createCase, createCase.slot) : null,
    finalizedSlot: async () => createCase.slot,
    reconcile: async () => ({ events: [], pages: 0, transactionsRead: 0, estimatedCredits: 0 }),
    writeCheckpoint: async () => {},
    onBatch: () => {},
    onError: () => {},
    sleep: async () => {},
    autoReconnect: false,
    backupClient: failingBackup,
    backupReconnectDelayMs: 100
  });
  await session.start(); // the attach catches the connect failure
  assert.equal(session.status().backupConnected, false);

  await new Promise((resolve) => setTimeout(resolve, 250)); // real retry cycle
  assert.equal(session.status().backupConnected, true);
  assert.equal(session.status().backupReconnects, 1);
  assert.equal(failingBackup.subscriptions.length, 3);
  assert.equal(primary.connectCalls, 1); // the primary was never touched

  // Hints still flow end-to-end on the restored pair.
  primary.emit(notification(createCase, createCase.slot, 'create_v2'));
  await flush();
  assert.equal(session.status().pendingHints, 0);
  await session.stop();
});
