import { validSolanaAddress } from '../../core/address.ts';

export const JUPITER_SWAP_V2_ORDER_URL = 'https://api.jup.ag/swap/v2/order';
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const MAX_RESPONSE_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const POSITIVE_INT = /^[1-9][0-9]{0,38}$/;
const NON_NEGATIVE_INT = /^(?:0|[1-9][0-9]{0,38})$/;
const API_KEY_PATTERN = /^[\x21-\x7e]{8,256}$/;

export type JupiterOrderQuote = Readonly<{
  inputMint: string;
  outputMint: string;
  inAmountRaw: string;
  outAmountRaw: string;
  inUsdValue: number | null;
  outUsdValue: number | null;
  priceImpactBps: number | null;
  feeBps: number | null;
  router: string;
}>;

export type JupiterQuoteOutcome =
  | Readonly<{ status: 'ok'; quote: JupiterOrderQuote }>
  | Readonly<{ status: 'no_route' }>;

export interface JupiterQuotePort {
  quoteOrder(params: Readonly<{
    inputMint: string;
    outputMint: string;
    amountRaw: string;
    slippageBps?: number;
  }>): Promise<JupiterQuoteOutcome>;
  solPriceUsd(): Promise<number>;
}

export type JupiterClientOptions = Readonly<{
  apiKey?: string;
  endpoint?: string;
  requestsPerMinute?: number;
  solPriceTtlMs?: number;
  fetcher?: typeof fetch;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
}>;

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseImpactBps(record: Record<string, unknown>): number | null {
  // Swap API v2 reports `priceImpact` in percentage points (e.g. -0.25 = -0.25%).
  if (typeof record.priceImpact === 'number' && Number.isFinite(record.priceImpact)) {
    return Math.round(Math.abs(record.priceImpact) * 100);
  }
  if (typeof record.priceImpactPct === 'string' && record.priceImpactPct.trim().length > 0) {
    const parsed = Number(record.priceImpactPct);
    if (Number.isFinite(parsed)) return Math.round(Math.abs(parsed) * 10_000);
  }
  return null;
}

// Read-only Jupiter Swap API v2 quote client (`/swap/v2/order` without `taker`,
// so `transaction` is always null and no execution payload is requested).
// API key is sent strictly via `x-api-key` header and never echoed in errors.
export class JupiterSwapV2Client implements JupiterQuotePort {
  private readonly endpoint: string;
  private readonly apiKey: string | null;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly intervalMs: number;
  private readonly solPriceTtlMs: number;
  private nextAllowedAt = 0;
  private cachedSolPriceUsd: number | null = null;
  private cachedSolPriceAt = 0;

  constructor(options: JupiterClientOptions = {}) {
    const rawKey = options.apiKey?.trim();
    if (rawKey !== undefined && rawKey.length > 0) {
      if (!API_KEY_PATTERN.test(rawKey)) {
        throw new Error('Invalid Jupiter API key configuration');
      }
      this.apiKey = rawKey;
    } else {
      this.apiKey = null;
    }
    const endpoint = options.endpoint ?? JUPITER_SWAP_V2_ORDER_URL;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(endpoint);
    } catch {
      throw new Error('Invalid Jupiter API endpoint');
    }
    if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password ||
        parsedUrl.search || parsedUrl.hash) {
      throw new Error('Invalid Jupiter API endpoint');
    }
    this.endpoint = parsedUrl.toString();
    // Keyless limit is 0.5 RPS (30 RPM); Free API key is 1 RPS (60 RPM).
    const defaultRpm = this.apiKey ? 54 : 25;
    const rpm = options.requestsPerMinute ?? defaultRpm;
    if (!Number.isInteger(rpm) || rpm < 1 || rpm > 600) {
      throw new Error('Invalid Jupiter rate limit');
    }
    this.intervalMs = Math.ceil(60_000 / rpm);
    this.solPriceTtlMs = options.solPriceTtlMs ?? 5 * 60_000;
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private async pace(): Promise<void> {
    const current = this.now();
    const allowed = Math.max(current, this.nextAllowedAt);
    if (allowed > current) await this.sleep(allowed - current);
    this.nextAllowedAt = allowed + this.intervalMs;
  }

  async quoteOrder(params: Readonly<{
    inputMint: string;
    outputMint: string;
    amountRaw: string;
    slippageBps?: number;
  }>): Promise<JupiterQuoteOutcome> {
    if (!validSolanaAddress(params.inputMint) || !validSolanaAddress(params.outputMint) ||
        params.inputMint === params.outputMint || !POSITIVE_INT.test(params.amountRaw)) {
      throw new Error('Invalid Jupiter quote parameters');
    }
    if (params.slippageBps !== undefined &&
        (!Number.isInteger(params.slippageBps) || params.slippageBps < 0 || params.slippageBps > 10_000)) {
      throw new Error('Invalid Jupiter slippageBps');
    }

    await this.pace();
    const url = new URL(this.endpoint);
    url.searchParams.set('inputMint', params.inputMint);
    url.searchParams.set('outputMint', params.outputMint);
    url.searchParams.set('amount', params.amountRaw);
    if (params.slippageBps !== undefined) {
      url.searchParams.set('slippageBps', String(params.slippageBps));
    }

    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.apiKey) headers['x-api-key'] = this.apiKey;

    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers
      });
    } catch {
      throw new Error('Jupiter API unavailable');
    }

    if (response.status === 400 || response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return { status: 'no_route' };
    }
    if (!response.ok || !response.body ||
        !response.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
      await response.body?.cancel().catch(() => {});
      throw new Error('Jupiter API request rejected');
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_RESPONSE_BYTES) throw new Error('Jupiter API response too large');
        chunks.push(value);
      }
    } catch {
      await reader.cancel().catch(() => {});
      throw new Error('Jupiter API response unavailable');
    } finally {
      reader.releaseLock();
    }

    let document: unknown;
    try {
      document = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new Error('Invalid Jupiter API response');
    }
    if (!document || typeof document !== 'object' || Array.isArray(document)) {
      throw new Error('Invalid Jupiter API response');
    }
    const record = document as Record<string, unknown>;
    if (typeof record.error === 'string' && !('outAmount' in record)) {
      return { status: 'no_route' };
    }
    const inAmountRaw = record.inAmount;
    const outAmountRaw = record.outAmount;
    if (typeof inAmountRaw !== 'string' || !NON_NEGATIVE_INT.test(inAmountRaw) ||
        typeof outAmountRaw !== 'string' || !NON_NEGATIVE_INT.test(outAmountRaw)) {
      throw new Error('Invalid Jupiter quote amounts');
    }
    if (outAmountRaw === '0' || inAmountRaw === '0') {
      return { status: 'no_route' };
    }
    const router = typeof record.router === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(record.router)
      ? record.router
      : 'unknown';
    return {
      status: 'ok',
      quote: {
        inputMint: params.inputMint,
        outputMint: params.outputMint,
        inAmountRaw,
        outAmountRaw,
        inUsdValue: finiteOrNull(record.inUsdValue),
        outUsdValue: finiteOrNull(record.outUsdValue),
        priceImpactBps: parseImpactBps(record),
        feeBps: finiteOrNull(record.feeBps),
        router
      }
    };
  }

  async solPriceUsd(): Promise<number> {
    const current = this.now();
    if (this.cachedSolPriceUsd !== null && current - this.cachedSolPriceAt < this.solPriceTtlMs) {
      return this.cachedSolPriceUsd;
    }
    // Quote 0.1 SOL (100_000_000 lamports) -> USDC (6 decimals).
    const probe = await this.quoteOrder({
      inputMint: WSOL_MINT,
      outputMint: USDC_MINT,
      amountRaw: '100000000'
    });
    if (probe.status !== 'ok') {
      throw new Error('Unable to resolve SOL/USDC price from Jupiter');
    }
    const usdcOut = Number(probe.quote.outAmountRaw) / 1_000_000;
    const solUsd = usdcOut * 10;
    if (!Number.isFinite(solUsd) || solUsd <= 1 || solUsd > 100_000) {
      throw new Error('Unreasonable SOL/USDC price from Jupiter');
    }
    this.cachedSolPriceUsd = solUsd;
    this.cachedSolPriceAt = current;
    return solUsd;
  }
}
