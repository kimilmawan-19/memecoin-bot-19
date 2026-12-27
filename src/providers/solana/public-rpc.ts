// Read-only JSON-RPC transport for PUBLIC Solana endpoints (Option B).
// Deliberately free of any API key: the endpoint must be an https URL without
// credentials or query strings, so no secret can ride along by accident.
// Rate limiting models public-endpoint behavior with two budgets: an overall
// request pace and a stricter "heavy method" pace (getTransaction /
// getSignaturesForAddress are throttled harder upstream). Transport, clock,
// and sleeper are injectable so tests stay fully offline.
export type JsonRpcFetcher = (url: string, body: string) => Promise<{
  status: number;
  text(): Promise<string>;
}>;

export type PublicRpcOptions = Readonly<{
  fetcher?: JsonRpcFetcher;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
  requestsPerMinute?: number;
  heavyRequestsPerMinute?: number;
}>;

const HEAVY_METHODS = new Set(['getTransaction', 'getSignaturesForAddress', 'getTokenLargestAccounts']);
// This client is a scan tool, not a generic RPC proxy: only the read methods
// the gap reconciler, the probe, and the public mint-facts/shadow telemetry need
// are reachable. getMultipleAccounts is a batched pure-read used by P4′.
const ALLOWED_METHODS = new Set([
  'getHealth', 'getSlot', 'getTransaction', 'getSignaturesForAddress',
  'getMultipleAccounts', 'getTokenSupply', 'getTokenLargestAccounts'
]);

const defaultFetcher: JsonRpcFetcher = async (url, body) => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    signal: AbortSignal.timeout(15_000)
  });
  return { status: response.status, text: () => response.text() };
};

function isValidEndpoint(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.protocol === 'https:' && parsed.hostname.length > 0 &&
    parsed.username.length === 0 && parsed.password.length === 0 &&
    parsed.search.length === 0 && parsed.hash.length === 0;
}

export class PublicRpcClient {
  readonly endpoint: string;
  private readonly fetcher: JsonRpcFetcher;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly now: () => number;
  private readonly requestIntervalMs: number;
  private readonly heavyIntervalMs: number;
  private nextAllowedAt = 0;
  private nextHeavyAllowedAt = 0;
  private requestId = 1;

  constructor(endpoint: string, options: PublicRpcOptions = {}) {
    if (!isValidEndpoint(endpoint)) throw new Error('Invalid public RPC endpoint');
    const rpm = options.requestsPerMinute ?? 30;
    const heavyRpm = options.heavyRequestsPerMinute ?? 6;
    if (!Number.isInteger(rpm) || rpm < 1 || rpm > 600 ||
        !Number.isInteger(heavyRpm) || heavyRpm < 1 || heavyRpm > rpm) {
      throw new Error('Invalid public RPC limits');
    }
    this.endpoint = endpoint;
    this.fetcher = options.fetcher ?? defaultFetcher;
    this.sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? (() => Date.now());
    this.requestIntervalMs = Math.ceil(60_000 / rpm);
    this.heavyIntervalMs = Math.ceil(60_000 / heavyRpm);
  }

  // Returns the parsed JSON-RPC `result`, or null when the endpoint reports
  // success with no value (e.g. getTransaction for an unknown signature).
  // Every rejection is a fixed message: response bodies, statuses, and RPC
  // error text are never echoed, so endpoint payloads cannot leak into logs.
  async call(method: string, params: readonly unknown[]): Promise<unknown | null> {
    if (typeof method !== 'string' || !ALLOWED_METHODS.has(method)) {
      throw new Error('Invalid public RPC method');
    }
    await this.pace(HEAVY_METHODS.has(method));
    const id = this.requestId++;
    let text: string;
    try {
      const response = await this.fetcher(this.endpoint,
        JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      if (response.status !== 200) throw new Error('Public RPC request rejected');
      text = await response.text();
    } catch (error) {
      if (error instanceof Error && error.message === 'Public RPC request rejected') throw error;
      throw new Error('Public RPC transport failed');
    }
    if (text.length > 20_000_000) throw new Error('Public RPC response too large');
    let envelope: unknown;
    try {
      envelope = JSON.parse(text);
    } catch {
      throw new Error('Public RPC response malformed');
    }
    return interpretEnvelope(envelope, id, method);
  }

  private async pace(heavy: boolean): Promise<void> {
    const now = this.now();
    let allowed = Math.max(now, this.nextAllowedAt);
    if (heavy) allowed = Math.max(allowed, this.nextHeavyAllowedAt);
    if (allowed > now) await this.sleep(allowed - now);
    this.nextAllowedAt = allowed + this.requestIntervalMs;
    if (heavy) this.nextHeavyAllowedAt = allowed + this.heavyIntervalMs;
  }
}

function interpretEnvelope(envelope: unknown, id: number, method: string): unknown | null {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new Error('Public RPC response malformed');
  }
  const value = envelope as Record<string, unknown>;
  if (value.jsonrpc !== '2.0' || value.id !== id) {
    throw new Error('Public RPC response malformed');
  }
  if (value.error !== undefined && value.error !== null) {
    // -32006/NOT_FOUND-style answers for a single missing transaction are a
    // legitimate null, not a failure. Everything else stops the scan.
    const error = value.error;
    const code = error && typeof error === 'object' && 'code' in error &&
      typeof error.code === 'number' ? error.code : Number.NaN;
    if (method === 'getTransaction' && code === -32006) return null;
    throw new Error('Public RPC request rejected');
  }
  if (!('result' in value)) throw new Error('Public RPC response malformed');
  return value.result ?? null;
}
