import { validSolanaAddress } from '../../core/address.ts';
import {
  inspectAndPartiallySignTransaction, type InspectedTransaction
} from '../../solana/transaction.ts';
import type { BurnerSigner } from '../../wallet/burner.ts';

export const JUPITER_V2_ORDER_ENDPOINT = 'https://api.jup.ag/swap/v2/order';
export const JUPITER_V2_EXECUTE_ENDPOINT = 'https://api.jup.ag/swap/v2/execute';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
const POSITIVE_INT = /^[1-9][0-9]{0,38}$/;
const UINT_STRING = /^(?:0|[1-9][0-9]{0,38})$/;
const API_KEY_PATTERN = /^[\x21-\x7e]{8,256}$/;
const SIGNATURE_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{64,96}$/;
const DEX_LABEL_PATTERN = /^[A-Za-z0-9 _.-]{1,64}$/;
const ROUTER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

export type LiveSwapOrder = Readonly<{
  requestId: string;
  inputMint: string;
  outputMint: string;
  inAmountRaw: string;
  outAmountRaw: string;
  otherAmountThresholdRaw: string | null;
  priceImpactBps: number | null;
  feeBps: number | null;
  feeMint: string | null;
  router: string;
  transactionBase64: string;
  lastValidBlockHeight: string | null;
  gasless: boolean;
  signatureFeeLamports: number;
  prioritizationFeeLamports: number;
  rentFeeLamports: number;
  signatureFeePayer: string | null;
  routeLabels?: readonly string[];
}>;

export type SwapOrderOutcome =
  | Readonly<{ status: 'ok'; order: LiveSwapOrder }>
  | Readonly<{ status: 'no_route' }>
  | Readonly<{ status: 'cannot_build'; router: string; errorCode: number | null }>;

export type SwapExecutionOutcome =
  | Readonly<{
      status: 'CONFIRMED';
      signature: string;
      slot: string | null;
      totalInputAmountRaw: string;
      totalOutputAmountRaw: string;
      inputAmountResultRaw: string | null;
      outputAmountResultRaw: string | null;
    }>
  | Readonly<{
      status: 'FAILED';
      signature: string | null;
      code: number | null;
      reason: string;
    }>
  | Readonly<{
      status: 'UNKNOWN';
      signature: string | null;
      code: number | null;
      reason: string;
    }>;

// Positive /execute codes represent on-chain program reverts (Jupiter's own
// transport/expiry/unknown codes are negative), so they are safe to re-quote.
export function isRetryableProgramFailure(outcome: SwapExecutionOutcome): boolean {
  return outcome.status === 'FAILED' && outcome.code !== null && outcome.code > 0;
}

export function deriveRetryExclusion(
  order: Pick<LiveSwapOrder, 'router' | 'routeLabels'>,
  prevExcludeDexes: readonly string[] = [],
  prevExcludeRouters: readonly string[] = []
): Readonly<{ excludeDexes: readonly string[]; excludeRouters: readonly string[] }> | null {
  const newLabels = (order.routeLabels ?? []).filter((label) => !prevExcludeDexes.includes(label));
  if (newLabels.length > 0) {
    return {
      excludeDexes: [...prevExcludeDexes, ...newLabels],
      excludeRouters: [...prevExcludeRouters]
    };
  }
  if (order.router && order.router !== 'unknown' && !prevExcludeRouters.includes(order.router)) {
    return {
      excludeDexes: [...prevExcludeDexes],
      excludeRouters: [...prevExcludeRouters, order.router]
    };
  }
  return null;
}

export type SwapGuardLimits = Readonly<{
  maxPriceImpactBps: number;
  maxSlippageBps: number;
  maxFeeLamports: number;
  allowGasless: boolean;
}>;

export interface JupiterExecutionPort {
  requestOrder(params: Readonly<{
    inputMint: string;
    outputMint: string;
    amountRaw: string;
    taker: string;
    slippageBps: number;
    excludeDexes?: readonly string[];
    excludeRouters?: readonly string[];
  }>): Promise<SwapOrderOutcome>;
  executeOrder(params: Readonly<{
    signedTransactionBase64: string;
    requestId: string;
    lastValidBlockHeight: string | null;
  }>): Promise<SwapExecutionOutcome>;
}

export type JupiterExecutorOptions = Readonly<{
  apiKey?: string;
  orderEndpoint?: string;
  executeEndpoint?: string;
  requestsPerMinute?: number;
  fetcher?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}>;

function parsePlainHttpsUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Invalid Jupiter endpoint URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Jupiter endpoint must be a plain HTTPS URL');
  }
  return url;
}

function parseImpactBps(record: Record<string, unknown>): number | null {
  if (typeof record.priceImpact === 'number' && Number.isFinite(record.priceImpact)) {
    return Math.round(Math.abs(record.priceImpact) * 100);
  }
  if (typeof record.priceImpactPct === 'string' && record.priceImpactPct.trim().length > 0) {
    const parsed = Number(record.priceImpactPct);
    if (Number.isFinite(parsed)) return Math.round(Math.abs(parsed) * 10_000);
  }
  return null;
}

function nonNegNum(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function sanitizeFilterList(
  values: readonly string[] | undefined,
  pattern: RegExp,
  field: string
): string[] {
  if (!values || values.length === 0) return [];
  const seen = new Set<string>();
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!pattern.test(trimmed)) {
      throw new Error(`Invalid ${field} entry`);
    }
    seen.add(trimmed);
  }
  return [...seen];
}

function parseRouteLabels(routePlan: unknown): string[] {
  if (!Array.isArray(routePlan)) return [];
  const labels = new Set<string>();
  for (const hop of routePlan) {
    if (!hop || typeof hop !== 'object' || Array.isArray(hop)) continue;
    const swapInfo = (hop as Record<string, unknown>).swapInfo;
    if (!swapInfo || typeof swapInfo !== 'object' || Array.isArray(swapInfo)) continue;
    const label = (swapInfo as Record<string, unknown>).label;
    if (typeof label === 'string') {
      const trimmed = label.trim();
      if (DEX_LABEL_PATTERN.test(trimmed)) labels.add(trimmed);
    }
  }
  return [...labels];
}

async function readBoundedJson(response: Response, label: string): Promise<Record<string, unknown>> {
  if (!response.body ||
      !response.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`${label} invalid content-type`);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error(`${label} response too large`);
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    throw new Error(`${label} response unavailable`);
  } finally {
    reader.releaseLock();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error(`${label} invalid JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} invalid response object`);
  }
  return parsed as Record<string, unknown>;
}

// Live execution adapter for Jupiter Swap API v2 (`/order` + `/execute`).
// Deliberately separate from the read-only quote client and never logs API keys,
// private keys, or raw transaction payloads.
export class JupiterSwapV2Executor implements JupiterExecutionPort {
  private readonly orderEndpoint: URL;
  private readonly executeEndpoint: URL;
  private readonly apiKey: string | null;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly intervalMs: number;
  private nextAllowedAt = 0;

  constructor(options: JupiterExecutorOptions = {}) {
    this.orderEndpoint = parsePlainHttpsUrl(options.orderEndpoint ?? JUPITER_V2_ORDER_ENDPOINT);
    this.executeEndpoint = parsePlainHttpsUrl(options.executeEndpoint ?? JUPITER_V2_EXECUTE_ENDPOINT);
    const trimmedKey = options.apiKey?.trim();
    if (trimmedKey && trimmedKey.length > 0) {
      if (!API_KEY_PATTERN.test(trimmedKey)) {
        throw new Error('Invalid Jupiter API key configuration');
      }
      this.apiKey = trimmedKey;
    } else {
      this.apiKey = null;
    }
    const rpm = options.requestsPerMinute ?? (this.apiKey ? 54 : 25);
    if (!Number.isInteger(rpm) || rpm < 1 || rpm > 600) {
      throw new Error('Invalid Jupiter executor rate limit');
    }
    this.intervalMs = Math.ceil(60_000 / rpm);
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

  private headers(includeJsonContentType = false): Record<string, string> {
    const h: Record<string, string> = { accept: 'application/json' };
    if (includeJsonContentType) h['content-type'] = 'application/json';
    if (this.apiKey) h['x-api-key'] = this.apiKey;
    return h;
  }

  async requestOrder(params: Readonly<{
    inputMint: string;
    outputMint: string;
    amountRaw: string;
    taker: string;
    slippageBps: number;
    excludeDexes?: readonly string[];
    excludeRouters?: readonly string[];
  }>): Promise<SwapOrderOutcome> {
    if (!validSolanaAddress(params.inputMint) || !validSolanaAddress(params.outputMint) ||
        params.inputMint === params.outputMint || !validSolanaAddress(params.taker) ||
        !POSITIVE_INT.test(params.amountRaw) ||
        !Number.isInteger(params.slippageBps) || params.slippageBps < 0 || params.slippageBps > 5_000) {
      throw new Error('Invalid Jupiter order parameters');
    }

    const excludeDexes = sanitizeFilterList(params.excludeDexes, DEX_LABEL_PATTERN, 'excludeDexes');
    const excludeRouters = sanitizeFilterList(params.excludeRouters, ROUTER_NAME_PATTERN, 'excludeRouters');

    await this.pace();
    const url = new URL(this.orderEndpoint.toString());
    url.searchParams.set('inputMint', params.inputMint);
    url.searchParams.set('outputMint', params.outputMint);
    url.searchParams.set('amount', params.amountRaw);
    url.searchParams.set('taker', params.taker);
    url.searchParams.set('slippageBps', String(params.slippageBps));
    url.searchParams.set('maxSupportedTransactionVersion', '0');
    if (excludeDexes.length > 0) {
      url.searchParams.set('excludeDexes', excludeDexes.join(','));
    }
    if (excludeRouters.length > 0) {
      url.searchParams.set('excludeRouters', excludeRouters.join(','));
    }

    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: this.headers()
      });
    } catch {
      throw new Error('Jupiter order API unavailable');
    }

    if (response.status === 400 || response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return { status: 'no_route' };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error('Jupiter order API request rejected');
    }

    const record = await readBoundedJson(response, 'Jupiter order');
    if (typeof record.error === 'string' && !('outAmount' in record)) {
      return { status: 'no_route' };
    }

    const router = typeof record.router === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(record.router)
      ? record.router
      : 'unknown';
    const rawTx = record.transaction;
    if (rawTx === '' || rawTx === null || rawTx === undefined) {
      const errorCode = typeof record.errorCode === 'number' && Number.isFinite(record.errorCode)
        ? record.errorCode
        : null;
      return { status: 'cannot_build', router, errorCode };
    }
    if (typeof rawTx !== 'string') throw new Error('Invalid Jupiter order transaction');
    if (typeof record.requestId !== 'string' || record.requestId.trim().length === 0) {
      throw new Error('Missing Jupiter order requestId');
    }
    if (record.taker !== params.taker) {
      throw new Error('Jupiter order taker mismatch');
    }
    if (record.inputMint !== params.inputMint || record.outputMint !== params.outputMint) {
      throw new Error('Jupiter order mint mismatch');
    }
    if (typeof record.inAmount !== 'string' || !UINT_STRING.test(record.inAmount) ||
        typeof record.outAmount !== 'string' || !UINT_STRING.test(record.outAmount)) {
      throw new Error('Invalid Jupiter order amounts');
    }
    if (record.inAmount !== params.amountRaw) {
      throw new Error('Jupiter order input amount mismatch');
    }
    if (record.outAmount === '0') return { status: 'no_route' };

    const routeLabels = parseRouteLabels(record.routePlan);

    return {
      status: 'ok',
      order: {
        requestId: record.requestId,
        inputMint: params.inputMint,
        outputMint: params.outputMint,
        inAmountRaw: record.inAmount,
        outAmountRaw: record.outAmount,
        otherAmountThresholdRaw: typeof record.otherAmountThreshold === 'string' &&
          UINT_STRING.test(record.otherAmountThreshold) ? record.otherAmountThreshold : null,
        priceImpactBps: parseImpactBps(record),
        feeBps: typeof record.feeBps === 'number' && Number.isFinite(record.feeBps) ? record.feeBps : null,
        feeMint: typeof record.feeMint === 'string' ? record.feeMint : null,
        router,
        transactionBase64: rawTx,
        lastValidBlockHeight: typeof record.lastValidBlockHeight === 'string' &&
          UINT_STRING.test(record.lastValidBlockHeight) ? record.lastValidBlockHeight : null,
        gasless: record.gasless === true,
        signatureFeeLamports: nonNegNum(record.signatureFeeLamports),
        prioritizationFeeLamports: nonNegNum(record.prioritizationFeeLamports),
        rentFeeLamports: nonNegNum(record.rentFeeLamports),
        signatureFeePayer: typeof record.signatureFeePayer === 'string' ? record.signatureFeePayer : null,
        routeLabels
      }
    };
  }

  async executeOrder(params: Readonly<{
    signedTransactionBase64: string;
    requestId: string;
    lastValidBlockHeight: string | null;
  }>): Promise<SwapExecutionOutcome> {
    if (!params.signedTransactionBase64 || !params.requestId) {
      throw new Error('Invalid Jupiter execute parameters');
    }
    const body: Record<string, string> = {
      signedTransaction: params.signedTransactionBase64,
      requestId: params.requestId
    };
    if (params.lastValidBlockHeight !== null) {
      body.lastValidBlockHeight = params.lastValidBlockHeight;
    }

    let response: Response;
    try {
      response = await this.fetcher(this.executeEndpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(45_000),
        headers: this.headers(true),
        body: JSON.stringify(body)
      });
    } catch {
      // Transport failure after POST could mean the tx landed upstream.
      return { status: 'UNKNOWN', signature: null, code: null, reason: 'execute_transport_error' };
    }

    let record: Record<string, unknown>;
    try {
      record = await readBoundedJson(response, 'Jupiter execute');
    } catch {
      return {
        status: response.status >= 400 && response.status < 500 ? 'FAILED' : 'UNKNOWN',
        signature: null,
        code: null,
        reason: `execute_http_${response.status}`
      };
    }

    const signature = typeof record.signature === 'string' && SIGNATURE_PATTERN.test(record.signature)
      ? record.signature
      : null;
    const code = typeof record.code === 'number' && Number.isFinite(record.code) ? record.code : null;

    if (!response.ok) {
      // 4xx without signature = rejected before landing; 5xx or signature present = UNKNOWN.
      const isUnknown = response.status >= 500 || signature !== null;
      return {
        status: isUnknown ? 'UNKNOWN' : 'FAILED',
        signature,
        code,
        reason: `execute_http_${response.status}`
      };
    }

    if (record.status === 'Success' && signature !== null) {
      const totalIn = typeof record.totalInputAmount === 'string' && UINT_STRING.test(record.totalInputAmount)
        ? record.totalInputAmount
        : (typeof record.inputAmountResult === 'string' && UINT_STRING.test(record.inputAmountResult)
          ? record.inputAmountResult : '0');
      const totalOut = typeof record.totalOutputAmount === 'string' && UINT_STRING.test(record.totalOutputAmount)
        ? record.totalOutputAmount
        : (typeof record.outputAmountResult === 'string' && UINT_STRING.test(record.outputAmountResult)
          ? record.outputAmountResult : '0');
      return {
        status: 'CONFIRMED',
        signature,
        slot: typeof record.slot === 'string' ? record.slot : null,
        totalInputAmountRaw: totalIn,
        totalOutputAmountRaw: totalOut,
        inputAmountResultRaw: typeof record.inputAmountResult === 'string' &&
          UINT_STRING.test(record.inputAmountResult) ? record.inputAmountResult : null,
        outputAmountResultRaw: typeof record.outputAmountResult === 'string' &&
          UINT_STRING.test(record.outputAmountResult) ? record.outputAmountResult : null
      };
    }

    // Jupiter codes -1001 (Aggregator unknown) and -2001 (RFQ unknown) must not blind-retry.
    if (code === -1001 || code === -2001) {
      return {
        status: 'UNKNOWN',
        signature,
        code,
        reason: `execute_unknown_code_${code}`
      };
    }

    return {
      status: 'FAILED',
      signature,
      code,
      reason: code !== null ? `execute_code_${code}` : 'execute_failed'
    };
  }
}

export function validateAndSignSwapOrder(
  order: LiveSwapOrder,
  signer: BurnerSigner,
  limits: SwapGuardLimits
): Readonly<{
  signedTransactionBase64: string;
  signatureBase58: string;
  inspected: InspectedTransaction;
}> {
  if (limits.maxSlippageBps < 0 || limits.maxSlippageBps > 5_000) {
    throw new Error('Invalid maxSlippageBps guard limit');
  }
  if (order.priceImpactBps !== null && order.priceImpactBps > limits.maxPriceImpactBps) {
    throw new Error(`Order price impact ${order.priceImpactBps}bps exceeds limit ${limits.maxPriceImpactBps}bps`);
  }
  if (order.gasless && !limits.allowGasless) {
    throw new Error('Gasless order rejected by swap guard');
  }
  const takerPaysFees = !order.gasless || order.signatureFeePayer === signer.publicKey;
  if (takerPaysFees) {
    const totalFeeLamports = order.signatureFeeLamports + order.prioritizationFeeLamports + order.rentFeeLamports;
    if (totalFeeLamports > limits.maxFeeLamports) {
      throw new Error(`Order fee ${totalFeeLamports} lamports exceeds limit ${limits.maxFeeLamports}`);
    }
  }
  const allowCoSigner = order.router === 'jupiterz' || order.gasless;
  return inspectAndPartiallySignTransaction(order.transactionBase64, signer, {
    maxRequiredSignatures: allowCoSigner ? 2 : 1,
    allowGaslessCoSigner: allowCoSigner
  });
}
