import { validSolanaAddress } from '../../core/address.ts';

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
const SIGNATURE_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{64,96}$/;
const UINT_STRING = /^(?:0|[1-9][0-9]{0,38})$/;

export const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

export type SimulationResult = Readonly<{
  ok: boolean;
  err: unknown;
  unitsConsumed: number | null;
}>;

export type SignatureStatusResult = Readonly<{
  found: boolean;
  confirmationStatus: 'processed' | 'confirmed' | 'finalized' | null;
  err: unknown;
}>;

export interface WalletTxRpcPort {
  getBalanceLamports(owner: string): Promise<bigint>;
  getTokenBalanceRaw(owner: string, mint: string): Promise<bigint>;
  getLatestBlockhash(commitment?: 'confirmed' | 'finalized'): Promise<Readonly<{
    blockhash: string;
    lastValidBlockHeight: number;
  }>>;
  simulateTransaction(base64Tx: string): Promise<SimulationResult>;
  sendTransaction(base64Tx: string): Promise<string>;
  getSignatureStatus(signature: string): Promise<SignatureStatusResult>;
}

export type TxRpcClientOptions = Readonly<{
  endpoint: string;
  apiKey?: string;
  fetcher?: typeof fetch;
}>;

function parsePlainHttpsEndpoint(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Invalid Solana RPC endpoint');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Solana RPC endpoint must be a plain HTTPS URL');
  }
  return url;
}

// Focused Solana RPC client for burner wallet balances, token reconciliation,
// withdrawal simulation/broadcast, and confirmation polling. Errors never echo
// credentials, URLs, or raw remote bodies.
export class SolanaTxRpcClient implements WalletTxRpcPort {
  private readonly baseUrl: URL;
  private readonly apiKey: string | null;
  private readonly fetcher: typeof fetch;
  private nextId = 1;

  constructor(options: TxRpcClientOptions) {
    this.baseUrl = parsePlainHttpsEndpoint(options.endpoint);
    const trimmedKey = options.apiKey?.trim();
    if (trimmedKey && trimmedKey.length > 0) {
      if (!/^[\x21-\x7e]{1,512}$/.test(trimmedKey)) {
        throw new Error('Invalid RPC API key configuration');
      }
      this.apiKey = trimmedKey;
    } else {
      this.apiKey = null;
    }
    this.fetcher = options.fetcher ?? fetch;
  }

  private async call(method: string, params: readonly unknown[]): Promise<unknown> {
    const url = new URL(this.baseUrl.toString());
    if (this.apiKey) url.searchParams.set('api-key', this.apiKey);

    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: this.nextId++, method, params })
      });
    } catch {
      throw new Error('Solana RPC unavailable');
    }
    if (!response.ok || !response.body ||
        !response.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
      await response.body?.cancel().catch(() => {});
      throw new Error('Solana RPC request rejected');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_RESPONSE_BYTES) throw new Error('Solana RPC response too large');
        chunks.push(value);
      }
    } catch {
      await reader.cancel().catch(() => {});
      throw new Error('Solana RPC response unavailable');
    } finally {
      reader.releaseLock();
    }
    let document: unknown;
    try {
      document = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new Error('Invalid Solana RPC response');
    }
    if (!document || typeof document !== 'object' || Array.isArray(document)) {
      throw new Error('Invalid Solana RPC response');
    }
    const envelope = document as Record<string, unknown>;
    if ('error' in envelope) {
      throw new Error(`Solana RPC ${method} returned an error`);
    }
    if (!('result' in envelope)) {
      throw new Error('Invalid Solana RPC response');
    }
    return envelope.result;
  }

  async getBalanceLamports(owner: string): Promise<bigint> {
    if (!validSolanaAddress(owner)) throw new Error('Invalid owner address');
    const result = await this.call('getBalance', [owner, { commitment: 'confirmed' }]);
    if (!result || typeof result !== 'object' || !('value' in result)) {
      throw new Error('Invalid getBalance response');
    }
    const value = (result as { value?: unknown }).value;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new Error('Invalid getBalance amount');
    }
    return BigInt(value);
  }

  async getTokenBalanceRaw(owner: string, mint: string): Promise<bigint> {
    if (!validSolanaAddress(owner) || !validSolanaAddress(mint)) {
      throw new Error('Invalid owner or mint address');
    }
    const result = await this.call('getTokenAccountsByOwner', [
      owner,
      { mint },
      { encoding: 'jsonParsed', commitment: 'confirmed' }
    ]);
    if (!result || typeof result !== 'object' || !('value' in result)) {
      throw new Error('Invalid getTokenAccountsByOwner response');
    }
    const accounts = (result as { value?: unknown }).value;
    if (!Array.isArray(accounts)) throw new Error('Invalid token accounts list');
    let total = 0n;
    for (const item of accounts) {
      if (!item || typeof item !== 'object') continue;
      const account = (item as Record<string, unknown>).account;
      if (!account || typeof account !== 'object') continue;
      const ownerProgram = (account as Record<string, unknown>).owner;
      if (ownerProgram !== SPL_TOKEN_PROGRAM_ID && ownerProgram !== TOKEN_2022_PROGRAM_ID) continue;
      const data = (account as Record<string, unknown>).data;
      if (!data || typeof data !== 'object') continue;
      const parsed = (data as Record<string, unknown>).parsed;
      if (!parsed || typeof parsed !== 'object') continue;
      const info = (parsed as Record<string, unknown>).info;
      if (!info || typeof info !== 'object') continue;
      const tokenAmount = (info as Record<string, unknown>).tokenAmount;
      if (!tokenAmount || typeof tokenAmount !== 'object') continue;
      const amount = (tokenAmount as Record<string, unknown>).amount;
      if (typeof amount === 'string' && UINT_STRING.test(amount)) {
        total += BigInt(amount);
      }
    }
    return total;
  }

  async getLatestBlockhash(commitment: 'confirmed' | 'finalized' = 'confirmed'): Promise<Readonly<{
    blockhash: string;
    lastValidBlockHeight: number;
  }>> {
    const result = await this.call('getLatestBlockhash', [{ commitment }]);
    if (!result || typeof result !== 'object' || !('value' in result)) {
      throw new Error('Invalid getLatestBlockhash response');
    }
    const value = (result as { value?: unknown }).value;
    if (!value || typeof value !== 'object') throw new Error('Invalid getLatestBlockhash value');
    const blockhash = (value as Record<string, unknown>).blockhash;
    const height = (value as Record<string, unknown>).lastValidBlockHeight;
    if (typeof blockhash !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,50}$/.test(blockhash) ||
        typeof height !== 'number' || !Number.isSafeInteger(height) || height < 0) {
      throw new Error('Invalid getLatestBlockhash fields');
    }
    return { blockhash, lastValidBlockHeight: height };
  }

  async simulateTransaction(base64Tx: string): Promise<SimulationResult> {
    if (typeof base64Tx !== 'string' || base64Tx.length === 0) {
      throw new Error('Invalid transaction payload');
    }
    const result = await this.call('simulateTransaction', [
      base64Tx,
      { encoding: 'base64', commitment: 'confirmed', sigVerify: true }
    ]);
    if (!result || typeof result !== 'object' || !('value' in result)) {
      throw new Error('Invalid simulateTransaction response');
    }
    const value = (result as { value?: unknown }).value;
    if (!value || typeof value !== 'object') throw new Error('Invalid simulateTransaction value');
    const err = (value as Record<string, unknown>).err ?? null;
    const units = (value as Record<string, unknown>).unitsConsumed;
    return {
      ok: err === null,
      err,
      unitsConsumed: typeof units === 'number' && Number.isFinite(units) ? units : null
    };
  }

  async sendTransaction(base64Tx: string): Promise<string> {
    if (typeof base64Tx !== 'string' || base64Tx.length === 0) {
      throw new Error('Invalid transaction payload');
    }
    const result = await this.call('sendTransaction', [
      base64Tx,
      { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed' }
    ]);
    if (typeof result !== 'string' || !SIGNATURE_PATTERN.test(result)) {
      throw new Error('Invalid sendTransaction signature response');
    }
    return result;
  }

  async getSignatureStatus(signature: string): Promise<SignatureStatusResult> {
    if (!SIGNATURE_PATTERN.test(signature)) {
      throw new Error('Invalid transaction signature');
    }
    const result = await this.call('getSignatureStatuses', [
      [signature],
      { searchTransactionHistory: true }
    ]);
    if (!result || typeof result !== 'object' || !('value' in result)) {
      throw new Error('Invalid getSignatureStatuses response');
    }
    const list = (result as { value?: unknown }).value;
    if (!Array.isArray(list)) throw new Error('Invalid signature statuses list');
    const first = list[0];
    if (first === null || first === undefined) {
      return { found: false, confirmationStatus: null, err: null };
    }
    if (typeof first !== 'object') throw new Error('Invalid signature status item');
    const record = first as Record<string, unknown>;
    const rawStatus = record.confirmationStatus;
    const confirmationStatus = rawStatus === 'processed' || rawStatus === 'confirmed' || rawStatus === 'finalized'
      ? rawStatus
      : null;
    return {
      found: true,
      confirmationStatus,
      err: record.err ?? null
    };
  }

  async getTokenSupplyAndLargest(mint: string): Promise<Readonly<{ supply: unknown; largest: unknown }>> {
    if (!validSolanaAddress(mint)) throw new Error('Invalid mint address');
    const supply = await this.call('getTokenSupply', [mint, { commitment: 'confirmed' }]);
    const largest = await this.call('getTokenLargestAccounts', [mint, { commitment: 'confirmed' }]);
    return { supply, largest };
  }
}

export async function waitForSignatureConfirmation(
  rpc: WalletTxRpcPort,
  signature: string,
  options: Readonly<{ timeoutMs?: number; pollIntervalMs?: number }> = {}
): Promise<Readonly<{ status: 'CONFIRMED' | 'FAILED' | 'UNKNOWN'; err: unknown }>> {
  const timeoutMs = options.timeoutMs ?? 45_000;
  const pollIntervalMs = options.pollIntervalMs ?? 2_000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    try {
      const check = await rpc.getSignatureStatus(signature);
      if (check.found) {
        if (check.err !== null) return { status: 'FAILED', err: check.err };
        if (check.confirmationStatus === 'confirmed' || check.confirmationStatus === 'finalized') {
          return { status: 'CONFIRMED', err: null };
        }
      }
    } catch {
      // Transient RPC hiccup while polling; keep waiting until deadline.
    }
    if (Date.now() + pollIntervalMs > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
  return { status: 'UNKNOWN', err: null };
}
