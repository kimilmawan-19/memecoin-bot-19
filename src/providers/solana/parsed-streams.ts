import { createHash } from 'node:crypto';
import { validSolanaAddress } from '../../core/address.ts';
import { PUMP_PROGRAM, RAYDIUM_CPMM_PROGRAM } from '../../discovery/parse-transaction.ts';

export const HELIUS_PARSED_STREAMS_ENDPOINT = 'wss://beta.helius-rpc.com/';
export const HELIUS_PROGRAM_CATALOG_ENDPOINT = 'wss://fs-beta.helius-rpc.com/';
const MAX_MESSAGE_BYTES = 1024 * 1024;
const CONNECT_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 10_000;
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;

export type ParsedStreamsFilter = Readonly<{
  programs?: readonly string[];
  instructionNames?: readonly string[];
  accounts?: Readonly<{
    include?: readonly string[];
    roles?: Readonly<Record<string, string>>;
  }>;
  includeFailed?: boolean;
  includeCpi?: boolean;
}>;

export type ProgramDescription = Readonly<{
  id: string;
  name: string;
  instructions: readonly string[];
  events: readonly string[];
  roles: readonly string[];
  schemaHash: string;
}>;

export type ParsedStreamInstruction = Readonly<{
  programId: string;
  instructionName: string;
}>;

export type ParsedStreamNotification = Readonly<{
  subscription: number;
  contextSlot: number;
  signature: string;
  slot: number;
  instructions: readonly ParsedStreamInstruction[];
}>;

export type WebSocketEvent = Readonly<{
  data?: unknown;
  code?: number;
  reason?: string;
}>;

export interface WebSocketLike {
  readonly readyState: number;
  addEventListener(
    type: 'open' | 'message' | 'error' | 'close',
    listener: (event: WebSocketEvent) => void
  ): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

function defaultWebSocketFactory(url: string): WebSocketLike {
  const constructor = (globalThis as {
    WebSocket?: new (target: string) => WebSocketLike;
  }).WebSocket;
  if (!constructor) throw new Error('WebSocket runtime unavailable');
  return new constructor(url);
}

function validateApiKey(apiKey: string): void {
  if (typeof apiKey !== 'string' || apiKey.length < 1 || apiKey.length > 512 ||
      !/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new Error('Invalid Helius API key configuration');
  }
}

function keyedUrl(base: string, expectedHost: string, apiKey: string): string {
  validateApiKey(apiKey);
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new Error('Invalid Parsed Streams endpoint');
  }
  if (url.protocol !== 'wss:' || url.hostname !== expectedHost || url.pathname !== '/' ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid Parsed Streams endpoint');
  }
  url.searchParams.set('api-key', apiKey);
  return url.toString();
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function stringArray(value: unknown, min: number, max: number, pattern: RegExp): value is string[] {
  return Array.isArray(value) && value.length >= min && value.length <= max &&
    value.every((item) => typeof item === 'string' && pattern.test(item));
}

function validateFilter(filter: ParsedStreamsFilter): void {
  const value = record(filter);
  if (!value) throw new Error('Invalid Parsed Streams filter');
  const allowed = new Set(['accounts', 'includeCpi', 'includeFailed', 'instructionNames', 'programs']);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw new Error('Invalid Parsed Streams filter');
  }
  const hasPrograms = value.programs === undefined ||
    stringArray(value.programs, 1, 10, /^[1-9A-HJ-NP-Za-km-z]{32,50}$/);
  const hasInstructions = value.instructionNames === undefined ||
    stringArray(value.instructionNames, 1, 50, /^[A-Za-z0-9_]{1,64}$/);
  const hasAccounts = value.accounts !== undefined && record(value.accounts)?.include !== undefined;
  if (!hasPrograms || !hasInstructions || (!value.programs && !hasAccounts)) {
    throw new Error('Invalid Parsed Streams filter');
  }
  if (value.includeFailed !== undefined && typeof value.includeFailed !== 'boolean') {
    throw new Error('Invalid Parsed Streams filter');
  }
  if (value.includeCpi !== undefined && typeof value.includeCpi !== 'boolean') {
    throw new Error('Invalid Parsed Streams filter');
  }
  if (value.accounts !== undefined) {
    const accounts = record(value.accounts);
    if (!accounts || Object.keys(accounts).some((key) => key !== 'include' && key !== 'roles')) {
      throw new Error('Invalid Parsed Streams filter');
    }
    if (accounts.include !== undefined && !stringArray(accounts.include, 1, 100,
      /^[1-9A-HJ-NP-Za-km-z]{32,50}$/)) {
      throw new Error('Invalid Parsed Streams filter');
    }
    if (accounts.roles !== undefined) {
      const roles = record(accounts.roles);
      if (!roles || Object.keys(roles).length < 1 || Object.keys(roles).length > 20 ||
          Object.entries(roles).some(([name, address]) =>
            !/^[A-Za-z0-9_]{1,64}$/.test(name) ||
            typeof address !== 'string' || !validSolanaAddress(address))) {
        throw new Error('Invalid Parsed Streams filter');
      }
    }
  }
}

class JsonRpcSocket {
  private readonly socket: WebSocketLike;
  private readonly pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private nextId = 1;
  private opened = false;
  private closed = false;
  private notificationHandler: ((params: unknown) => void) | null = null;
  private closeHandler: ((code: number) => void) | null = null;
  private faultHandler: ((error: Error) => void) | null = null;

  constructor(url: string, factory: WebSocketFactory) {
    this.socket = factory(url);
    this.socket.addEventListener('open', () => { this.opened = true; });
    this.socket.addEventListener('message', (event) => this.onMessage(event));
    this.socket.addEventListener('error', () => {
      if (!this.opened) return;
      this.finish(1006);
      try {
        this.socket.close();
      } catch {
        // The connection is already being discarded.
      }
    });
    this.socket.addEventListener('close', (event) => {
      const code = typeof event.code === 'number' && Number.isInteger(event.code) ? event.code : 1006;
      this.finish(code);
    });
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new Error('Parsed Streams connection failed'));
        return;
      }
      if (this.socket.readyState === 1) {
        this.opened = true;
        resolve();
        return;
      }
      let settled = false;
      let interval: ReturnType<typeof setInterval> | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        if (interval) clearInterval(interval);
        if (timer) clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      timer = setTimeout(() => {
        try {
          this.socket.close();
        } catch {
          // The connection is already being discarded.
        }
        finish(new Error('Parsed Streams connection timeout'));
      }, CONNECT_TIMEOUT_MS);
      interval = setInterval(() => {
        if (this.socket.readyState === 1) finish();
        else if (this.closed) finish(new Error('Parsed Streams connection failed'));
      }, 5);
      this.socket.addEventListener('open', () => finish());
      this.socket.addEventListener('close', () => finish(new Error('Parsed Streams connection failed')));
    });
  }

  onNotification(handler: (params: unknown) => void): void {
    this.notificationHandler = handler;
  }

  onClose(handler: (code: number) => void): void {
    this.closeHandler = handler;
  }

  onFault(handler: (error: Error) => void): void {
    this.faultHandler = handler;
  }

  request(method: string, params: unknown[], timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (!this.opened || this.closed) return Promise.reject(new Error('Parsed Streams unavailable'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Parsed Streams request timeout'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error('Parsed Streams unavailable'));
      }
    });
  }

  // App-level keepalive: Helius documents protocol-level pings as NOT resetting
  // the 10-minute idle timer, so we send an occasional client message instead.
  // The (likely) 'method not found' reply carries an id we never registered as
  // pending, so onMessage ignores it.
  keepalive(): boolean {
    if (!this.opened || this.closed) return false;
    try {
      this.socket.send(JSON.stringify({ jsonrpc: '2.0', id: this.nextId++, method: 'ping' }));
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    if (this.closed) return;
    this.finish(1000);
    try {
      this.socket.close(1000);
    } catch {
      // The connection is already being discarded.
    }
  }

  private onMessage(event: WebSocketEvent): void {
    if (this.closed) return;
    if (typeof event.data !== 'string' || event.data.length > MAX_MESSAGE_BYTES) {
      this.fault(new Error('Invalid Parsed Streams response'));
      return;
    }
    let message: unknown;
    try {
      message = JSON.parse(event.data);
    } catch {
      this.fault(new Error('Invalid Parsed Streams response'));
      return;
    }
    const value = record(message);
    if (!value) {
      this.fault(new Error('Invalid Parsed Streams response'));
      return;
    }
    if (typeof value.id === 'number') {
      const pending = this.pending.get(value.id);
      if (!pending) return;
      this.pending.delete(value.id);
      clearTimeout(pending.timer);
      if ('error' in value) pending.reject(new Error('Parsed Streams request rejected'));
      else pending.resolve(value.result);
      return;
    }
    if (value.method === 'parsedTransactionNotification') {
      this.notificationHandler?.(value.params);
      return;
    }
    if (typeof value.method === 'string') return;
    this.fault(new Error('Invalid Parsed Streams response'));
  }

  private fault(error: Error): void {
    if (this.closed) return;
    this.finish(1002);
    try {
      this.socket.close(1002);
    } catch {
      // The connection is already being discarded.
    }
    this.faultHandler?.(error);
  }

  private finish(code: number): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Parsed Streams unavailable'));
    }
    this.pending.clear();
    this.closeHandler?.(code);
  }
}

export class HeliusParsedStreamsClient {
  private readonly apiKey: string;
  private readonly factory: WebSocketFactory;
  private readonly keepaliveMs: number;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private socket: JsonRpcSocket | null = null;
  private readonly subscriptions = new Map<number, string>();
  private notificationHandler: ((notification: ParsedStreamNotification) => void) | null = null;
  private closeHandler: ((code: number) => void) | null = null;
  private faultHandler: ((error: Error) => void) | null = null;

  constructor(
    apiKey: string,
    factory: WebSocketFactory = defaultWebSocketFactory,
    options: Readonly<{ keepaliveMs?: number }> = {}
  ) {
    validateApiKey(apiKey);
    const keepaliveMs = options.keepaliveMs ?? 0;
    // Production floor (>=60s) is enforced by the CLI; the client only guards
    // against pathological spam.
    if (keepaliveMs !== 0 && (!Number.isInteger(keepaliveMs) || keepaliveMs < 50 || keepaliveMs > 600_000)) {
      throw new Error('Invalid keepalive interval');
    }
    this.apiKey = apiKey;
    this.factory = factory;
    this.keepaliveMs = keepaliveMs;
  }

  keepalivePending(): boolean {
    return this.keepaliveMs > 0 && this.keepaliveTimer === null;
  }

  private startKeepalive(socket: JsonRpcSocket): void {
    this.stopKeepalive();
    if (this.keepaliveMs === 0) return;
    this.keepaliveTimer = setInterval(() => {
      socket.keepalive();
    }, this.keepaliveMs);
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = null;
  }

  async connect(): Promise<void> {
    if (this.socket) throw new Error('Parsed Streams already connected');
    const url = keyedUrl(HELIUS_PARSED_STREAMS_ENDPOINT, 'beta.helius-rpc.com', this.apiKey);
    const socket = new JsonRpcSocket(url, this.factory);
    this.socket = socket;
    socket.onNotification((params) => {
      try {
        const notification = parseNotification(params);
        const expectedProgram = this.subscriptions.get(notification.subscription);
        if (!expectedProgram ||
            notification.instructions.some((instruction) => instruction.programId !== expectedProgram)) {
          throw new Error('Invalid Parsed Streams notification');
        }
        this.notificationHandler?.(notification);
      } catch {
        socket.close();
        this.faultHandler?.(new Error('Invalid Parsed Streams notification'));
      }
    });
    socket.onClose((code) => {
      this.stopKeepalive();
      this.socket = null;
      this.subscriptions.clear();
      this.closeHandler?.(code);
    });
    socket.onFault((error) => this.faultHandler?.(error));
    await socket.connect();
    this.startKeepalive(socket);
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

  async subscribe(filter: ParsedStreamsFilter, program: string): Promise<number> {
    validateFilter(filter);
    if (!this.socket) throw new Error('Parsed Streams unavailable');
    const result = await this.socket.request('parsedTransactionSubscribe', [
      filter,
      { commitment: 'confirmed', details: 'matched' }
    ]);
    if (!Number.isSafeInteger(result) || (result as number) < 0) {
      throw new Error('Invalid Parsed Streams subscription');
    }
    this.subscriptions.set(result as number, program);
    return result as number;
  }

  close(): void {
    this.stopKeepalive();
    this.socket?.close();
    this.socket = null;
    this.subscriptions.clear();
  }

  async describeProgram(program: string): Promise<ProgramDescription> {
    if (!validSolanaAddress(program)) throw new Error('Invalid program description query');
    const url = keyedUrl(HELIUS_PROGRAM_CATALOG_ENDPOINT, 'fs-beta.helius-rpc.com', this.apiKey);
    const socket = new JsonRpcSocket(url, this.factory);
    try {
      await socket.connect();
      const raw = await socket.request('describeProgram', [{ program }]);
      const value = record(raw);
      if (!value || value.id !== program || typeof value.name !== 'string' ||
          !stringArray(value.instructions, 1, 1_000, /^[A-Za-z0-9_]{1,64}$/) ||
          !stringArray(value.events, 0, 1_000, /^[A-Za-z0-9_]{1,64}$/) ||
          !stringArray(value.roles, 0, 1_000, /^[A-Za-z0-9_]{1,64}$/)) {
        throw new Error('Invalid program description response');
      }
      return {
        id: value.id,
        name: value.name,
        instructions: [...value.instructions].sort(),
        events: [...value.events].sort(),
        roles: [...value.roles].sort(),
        schemaHash: createHash('sha256').update(JSON.stringify({
          id: value.id,
          instructions: [...value.instructions].sort(),
          events: [...value.events].sort(),
          roles: [...value.roles].sort()
        })).digest('hex')
      };
    } finally {
      socket.close();
    }
  }
}

function parseNotification(params: unknown): ParsedStreamNotification {
  const paramsRecord = record(params);
  const result = record(paramsRecord?.result);
  const context = record(result?.context);
  const value = record(result?.value);
  const transaction = record(value?.transaction);
  if (!paramsRecord || !result || !context || !value || !transaction ||
      !Number.isSafeInteger(paramsRecord.subscription) || (paramsRecord.subscription as number) < 0 ||
      !Number.isSafeInteger(context.slot) || (context.slot as number) < 0 ||
      typeof transaction.signature !== 'string' || !SIGNATURE.test(transaction.signature) ||
      !Number.isSafeInteger(transaction.slot) || (transaction.slot as number) < 0 ||
      (transaction.slot as number) > (context.slot as number) ||
      transaction.status !== 'ok' ||
      !Array.isArray(value.instructions) || value.instructions.length < 1 ||
      value.instructions.length > 128) {
    throw new Error('Invalid Parsed Streams notification');
  }
  const instructions: ParsedStreamInstruction[] = [];
  for (const raw of value.instructions) {
    const instruction = record(raw);
    if (!instruction || typeof instruction.programId !== 'string' ||
        !validSolanaAddress(instruction.programId) ||
        typeof instruction.instructionName !== 'string' ||
        !/^[A-Za-z0-9_]{1,64}$/.test(instruction.instructionName)) {
      throw new Error('Invalid Parsed Streams notification');
    }
    if (instruction.programId !== PUMP_PROGRAM && instruction.programId !== RAYDIUM_CPMM_PROGRAM) {
      throw new Error('Invalid Parsed Streams notification');
    }
    instructions.push({
      programId: instruction.programId,
      instructionName: instruction.instructionName
    });
  }
  return {
    subscription: paramsRecord.subscription as number,
    contextSlot: context.slot as number,
    signature: transaction.signature,
    slot: transaction.slot as number,
    instructions
  };
}
