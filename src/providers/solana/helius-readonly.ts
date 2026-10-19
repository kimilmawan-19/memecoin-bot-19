import { HttpDiscoveryRpc } from './discovery-rpc.ts';
import type { DiscoveryRpc } from '../../discovery/poll.ts';
import { PUMP_PROGRAM, RAYDIUM_CPMM_PROGRAM } from '../../discovery/parse-transaction.ts';

export const HELIUS_MAINNET_ENDPOINT = 'https://mainnet.helius-rpc.com/';
export const SOLANA_MAINNET_GENESIS_HASH = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const MAX_RESPONSE_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const TRANSACTIONS_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const TRANSACTIONS_TIMEOUT_MS = 30_000;

export type TransactionsForAddressPage = Readonly<{
  data: readonly unknown[];
  paginationToken: string | null;
}>;

export interface TransactionsForAddressPort {
  transactionsForAddress(
    program: string,
    fromSlot: number,
    toSlot: number,
    limit?: number,
    paginationToken?: string | null
  ): Promise<TransactionsForAddressPage>;
}

type CallOptions = Readonly<{
  timeoutMs?: number;
  maxBytes?: number;
  unavailableMessage?: string;
  tooLargeMessage?: string;
}>;

export type HeliusMainnetStatus = Readonly<{
  genesisHash: string;
  finalizedSlot: number;
}>;

export interface HeliusReadOnlyPort {
  readonly discovery: DiscoveryRpc;
  status(): Promise<HeliusMainnetStatus>;
}

function validateApiKey(apiKey: string): void {
  if (typeof apiKey !== 'string' || apiKey.length < 1 || apiKey.length > 512 ||
      !/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new Error('Invalid Helius API key configuration');
  }
}

async function readResult(response: Response, options: CallOptions = {}): Promise<unknown> {
  const unavailable = options.unavailableMessage ?? 'Helius RPC unavailable';
  const tooLarge = options.tooLargeMessage ?? 'Helius RPC response too large';
  if (!response.ok || !response.body ||
      !response.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    await response.body?.cancel().catch(() => {});
    throw new Error(unavailable);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let oversized = false;
  const maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        oversized = true;
        break;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    throw new Error(unavailable);
  } finally {
    if (oversized) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (oversized) throw new Error(tooLarge);
  let document: unknown;
  try {
    document = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error(unavailable);
  }
  if (!document || typeof document !== 'object' || Array.isArray(document) ||
      !('result' in document) || 'error' in document) {
    throw new Error(unavailable);
  }
  return document.result;
}

// The only credentialed URL is created in memory for the outbound request.
// Callers never receive it, and errors deliberately omit response bodies and URLs.
export class HeliusReadOnlyClient implements HeliusReadOnlyPort {
  readonly discovery: HttpDiscoveryRpc;
  private readonly fetcher: typeof fetch;

  constructor(apiKey: string, fetcher: typeof fetch = fetch) {
    validateApiKey(apiKey);
    const keyedFetch: typeof fetch = async (input, init) => {
      let url: URL;
      try {
        url = input instanceof Request ? new URL(input.url) :
          input instanceof URL ? new URL(input.href) : new URL(input);
      } catch {
        throw new Error('Invalid Helius request');
      }
      if (url.origin !== 'https://mainnet.helius-rpc.com' || url.pathname !== '/' ||
          url.username || url.password || url.search || url.hash) {
        throw new Error('Invalid Helius request');
      }
      url.searchParams.set('api-key', apiKey);
      return fetcher(url, init);
    };
    this.fetcher = keyedFetch;
    this.discovery = new HttpDiscoveryRpc(HELIUS_MAINNET_ENDPOINT, keyedFetch);
  }

  private async call(method: string, params: unknown[], options: CallOptions = {}): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetcher(HELIUS_MAINNET_ENDPOINT, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
      });
    } catch {
      throw new Error(options.unavailableMessage ?? 'Helius RPC unavailable');
    }
    return readResult(response, options);
  }

  async finalizedSlot(): Promise<number> {
    const finalizedSlot = await this.call('getSlot', [{ commitment: 'finalized' }]);
    if (!Number.isSafeInteger(finalizedSlot) || (finalizedSlot as number) < 0) {
      throw new Error('Invalid Helius slot response');
    }
    return finalizedSlot as number;
  }

  async status(): Promise<HeliusMainnetStatus> {
    const genesisHash = await this.call('getGenesisHash', []);
    if (typeof genesisHash !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,50}$/.test(genesisHash)) {
      throw new Error('Invalid Helius cluster response');
    }
    return { genesisHash, finalizedSlot: await this.finalizedSlot() };
  }

  async transactionsForAddress(
    program: string,
    fromSlot: number,
    toSlot: number,
    limit = 500,
    paginationToken?: string | null
  ): Promise<TransactionsForAddressPage> {
    if ((program !== PUMP_PROGRAM && program !== RAYDIUM_CPMM_PROGRAM) ||
        !Number.isSafeInteger(fromSlot) || fromSlot < 0 ||
        !Number.isSafeInteger(toSlot) || toSlot < fromSlot ||
        !Number.isInteger(limit) || limit < 1 || limit > 1_000 ||
        (paginationToken !== undefined && paginationToken !== null &&
          (typeof paginationToken !== 'string' || paginationToken.length < 1 ||
            paginationToken.length > 128 || /[\s\x00-\x1f]/.test(paginationToken)))) {
      throw new Error('Invalid transactions-for-address query');
    }
    const result = await this.call('getTransactionsForAddress', [
      program,
      {
        transactionDetails: 'full',
        encoding: 'jsonParsed',
        maxSupportedTransactionVersion: 1,
        commitment: 'finalized',
        sortOrder: 'asc',
        limit,
        filters: {
          slot: { gte: fromSlot, lte: toSlot },
          status: 'succeeded'
        },
        ...(paginationToken ? { paginationToken } : {})
      }
    ], {
      timeoutMs: TRANSACTIONS_TIMEOUT_MS,
      maxBytes: TRANSACTIONS_MAX_RESPONSE_BYTES,
      unavailableMessage: 'Transactions-for-address unavailable',
      tooLargeMessage: 'Transactions-for-address response too large'
    });
    if (!result || typeof result !== 'object' || Array.isArray(result) ||
        !('data' in result) || !Array.isArray(result.data) || result.data.length > limit ||
        !('paginationToken' in result) ||
        !(result.paginationToken === null ||
          (typeof result.paginationToken === 'string' && result.paginationToken.length >= 1 &&
            result.paginationToken.length <= 128 && !/[\s\x00-\x1f]/.test(result.paginationToken))) ||
        result.data.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) {
      throw new Error('Invalid transactions-for-address page');
    }
    return {
      data: result.data,
      paginationToken: result.paginationToken as string | null
    };
  }
}
