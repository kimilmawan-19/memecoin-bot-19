import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PUMP_PROGRAM } from '../src/discovery/parse-transaction.ts';
import {
  HeliusParsedStreamsClient, type WebSocketEvent, type WebSocketLike
} from '../src/providers/solana/parsed-streams.ts';

const fixture = JSON.parse(await readFile(
  new URL('../fixtures/phase4-onchain.json', import.meta.url), 'utf8'));
const tx = fixture.cases[0] as { signature: string; slot: number };

class FakeWebSocket implements WebSocketLike {
  readyState = 0;
  readonly sent: Record<string, unknown>[] = [];
  onSend: ((request: Record<string, unknown>, socket: FakeWebSocket) => void) | null = null;
  private readonly listeners = new Map<string, Set<(event: WebSocketEvent) => void>>();

  constructor() {
    queueMicrotask(() => {
      if (this.readyState !== 1) {
        this.readyState = 1;
        this.emit('open', {});
      }
    });
  }

  addEventListener(type: 'open' | 'message' | 'error' | 'close',
    listener: (event: WebSocketEvent) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  send(data: string): void {
    const request = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(request);
    this.onSend?.(request, this);
  }

  close(code = 1000): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', { code });
  }

  message(value: unknown): void {
    this.emit('message', { data: JSON.stringify(value) });
  }

  private emit(type: string, event: WebSocketEvent): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

test('describeProgram uses the catalog host and hashes sorted program metadata', async () => {
  const factory = (url: string): FakeWebSocket => {
    assert.equal(new URL(url).hostname, 'fs-beta.helius-rpc.com');
    const socket = new FakeWebSocket();
    socket.onSend = (request) => {
      if (request.method !== 'describeProgram') return;
      queueMicrotask(() => socket.message({
        jsonrpc: '2.0',
        id: request.id,
        result: {
          id: PUMP_PROGRAM,
          name: 'pump',
          instructions: ['create_v2', 'create', 'migrate'],
          events: ['CreateEvent'],
          roles: ['mint', 'creator']
        }
      }));
    };
    return socket;
  };
  const client = new HeliusParsedStreamsClient('local-test-key', factory);
  const description = await client.describeProgram(PUMP_PROGRAM);
  assert.equal(description.id, PUMP_PROGRAM);
  assert.deepEqual(description.instructions, ['create', 'create_v2', 'migrate']);
  assert.match(description.schemaHash, /^[0-9a-f]{64}$/);
});

test('parsed stream subscriptions normalize matched notifications and reject foreign programs', async () => {
  let socket: FakeWebSocket | null = null;
  const factory = (url: string): FakeWebSocket => {
    assert.equal(new URL(url).hostname, 'beta.helius-rpc.com');
    const created = new FakeWebSocket();
    created.onSend = (request) => {
      if (request.method !== 'parsedTransactionSubscribe') return;
      queueMicrotask(() => created.message({
        jsonrpc: '2.0', id: request.id, result: 7
      }));
    };
    socket = created;
    return created;
  };
  const client = new HeliusParsedStreamsClient('local-test-key', factory);
  let notification: unknown = null;
  const faults: Error[] = [];
  client.onNotification((value) => { notification = value; });
  client.onFault((error) => { faults.push(error); });
  await client.connect();
  const subscription = await client.subscribe({
    programs: [PUMP_PROGRAM],
    instructionNames: ['create_v2'],
    includeFailed: false,
    includeCpi: true
  }, PUMP_PROGRAM);
  assert.equal(subscription, 7);

  socket!.message({
    jsonrpc: '2.0',
    method: 'parsedTransactionNotification',
    params: {
      subscription: 7,
      result: {
        context: { slot: tx.slot + 2 },
        value: {
          transaction: { signature: tx.signature, slot: tx.slot, status: 'ok' },
          instructions: [{ programId: PUMP_PROGRAM, instructionName: 'create_v2' }]
        }
      }
    }
  });
  assert.deepEqual(notification, {
    subscription: 7,
    contextSlot: tx.slot + 2,
    signature: tx.signature,
    slot: tx.slot,
    instructions: [{ programId: PUMP_PROGRAM, instructionName: 'create_v2' }]
  });

  socket!.message({
    jsonrpc: '2.0',
    method: 'parsedTransactionNotification',
    params: {
      subscription: 7,
      result: {
        context: { slot: tx.slot + 2 },
        value: {
          transaction: { signature: tx.signature, slot: tx.slot, status: 'ok' },
          instructions: [{
            programId: '11111111111111111111111111111111',
            instructionName: 'create_v2'
          }]
        }
      }
    }
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(faults.length, 1);
  assert.match(faults[0].message, /Invalid Parsed Streams notification/);
  client.close();
});

test('client sends app-level keepalive pings and reports pending when closed', async () => {
  let socket: FakeWebSocket | null = null;
  const factory = (url: string): FakeWebSocket => {
    assert.equal(new URL(url).hostname, 'beta.helius-rpc.com');
    const created = new FakeWebSocket();
    socket = created;
    return created;
  };
  const client = new HeliusParsedStreamsClient('local-test-key', factory, { keepaliveMs: 60 });
  await client.connect();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(socket!.sent.some((message) => message.method === 'ping'));
  assert.equal(client.keepalivePending(), false);
  client.close();
  assert.equal(client.keepalivePending(), true);
});

test('parsed stream filters reject empty instruction lists before sending', async () => {
  const client = new HeliusParsedStreamsClient('local-test-key', () => new FakeWebSocket());
  await client.connect();
  await assert.rejects(client.subscribe({
    programs: [PUMP_PROGRAM],
    instructionNames: [],
    includeFailed: false,
    includeCpi: true
  }, PUMP_PROGRAM), /Invalid Parsed Streams filter/);
  client.close();
});
