import { validSolanaAddress } from '../core/address.ts';
import { validateCandles, type Candle } from './candles.ts';

// GeckoTerminal public v2 API. No API key, GET only, documented free tier
// allows ~30 requests/minute; we default lower and pace every call.
export interface GeckoResponse {
  status: number;
  json(): Promise<unknown>;
}

export type GeckoFetcher = (url: string) => Promise<GeckoResponse>;

export type Timeframe = 'minute' | 'hour' | 'day';

export const TIMEFRAME_AGGREGATES: Readonly<Record<Timeframe, readonly number[]>> = {
  minute: [1, 5, 15],
  hour: [1, 4, 12],
  day: [1, 2, 3, 5, 10, 15, 30]
};

export const GECKO_BASE_URL = 'https://api.geckoterminal.com/api/v2';

const GECKO_PATH_SEGMENT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function intervalMs(timeframe: Timeframe, aggregate: number): number {
  if (timeframe === 'minute') return aggregate * 60_000;
  if (timeframe === 'hour') return aggregate * 3_600_000;
  return aggregate * 86_400_000;
}

export type OhlcvQuery = Readonly<{
  beforeTimestampSec?: number;
  limit?: number;
}>;

export type OhlcvResult =
  | Readonly<{ status: 'ok'; candles: readonly Candle[] }>
  | Readonly<{ status: 'missing' }>;

export type GeckoClientOptions = Readonly<{
  fetcher?: GeckoFetcher;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
  requestsPerMinute?: number;
  maxRetries?: number;
  timeoutMs?: number;
}>;

const defaultFetcher: GeckoFetcher = async (url) => {
  const response = await fetch(url, {
    method: 'GET',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(15_000)
  });
  return {
    status: response.status,
    json: () => response.json() as Promise<unknown>
  };
};

export class GeckoTerminalClient {
  private readonly fetcher: GeckoFetcher;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly now: () => number;
  private readonly intervalMsValue: number;
  private readonly maxRetries: number;
  private nextAllowedAt = 0;

  constructor(options: GeckoClientOptions = {}) {
    const rpm = options.requestsPerMinute ?? 25;
    if (!Number.isInteger(rpm) || rpm < 1 || rpm > 30) {
      throw new Error('Invalid harvest rate');
    }
    const maxRetries = options.maxRetries ?? 3;
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 8) {
      throw new Error('Invalid harvest retry count');
    }
    this.fetcher = options.fetcher ?? defaultFetcher;
    this.sleep = options.sleep ?? ((ms: number) =>
      new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? (() => Date.now());
    this.intervalMsValue = Math.ceil(60_000 / rpm);
    this.maxRetries = maxRetries;
  }

  async fetchOhlcv(
    pool: string,
    timeframe: Timeframe,
    aggregate: number,
    query: OhlcvQuery = {}
  ): Promise<OhlcvResult> {
    const url = this.buildUrl(pool, timeframe, aggregate, query);
    for (let attempt = 0; ; attempt++) {
      await this.pace();
      let status = 0;
      let payload: unknown;
      try {
        const response = await this.fetcher(url);
        status = response.status;
        if (status === 404) return { status: 'missing' };
        if (status === 200) payload = await response.json();
      } catch {
        status = 0; // transport error or timeout: retryable
      }
      if (status === 200) {
        return { status: 'ok', candles: parseOhlcvPayload(payload) };
      }
      const retryable = status === 0 || status === 429 || status >= 500;
      if (!retryable || attempt >= this.maxRetries) {
        throw new Error('GeckoTerminal request failed after retries');
      }
      await this.sleep(Math.min(2_000 * 2 ** attempt, 60_000));
    }
  }

  // P4′: pool details endpoint — reserve_in_usd only. Same pacing/retry
  // discipline as candles; 404 means "not indexed" and is not an error.
  async fetchPoolInfo(pool: string): Promise<PoolInfo> {
    const url = this.buildPoolInfoUrl(pool);
    for (let attempt = 0; ; attempt++) {
      await this.pace();
      let status = 0;
      let payload: unknown;
      try {
        const response = await this.fetcher(url);
        status = response.status;
        if (status === 404) return { reserveInUsd: null, delisted: null };
        if (status === 200) payload = await response.json();
      } catch {
        status = 0;
      }
      if (status === 200) return parsePoolInfoPayload(payload);
      const retryable = status === 0 || status === 429 || status >= 500;
      if (!retryable || attempt >= this.maxRetries) {
        throw new Error('GeckoTerminal request failed after retries');
      }
      await this.sleep(Math.min(2_000 * 2 ** attempt, 60_000));
    }
  }

  buildPoolInfoUrl(pool: string): string {
    if (!validSolanaAddress(pool) || !GECKO_PATH_SEGMENT.test(pool)) {
      throw new Error('Invalid pool address');
    }
    return `${GECKO_BASE_URL}/networks/solana/pools/${encodeURIComponent(pool)}`;
  }

  buildUrl(pool: string, timeframe: Timeframe, aggregate: number, query: OhlcvQuery): string {
    if (!validSolanaAddress(pool) || !GECKO_PATH_SEGMENT.test(pool)) {
      throw new Error('Invalid pool address');
    }
    const allowed = TIMEFRAME_AGGREGATES[timeframe];
    if (!allowed || !allowed.includes(aggregate)) {
      throw new Error('Invalid candle timeframe or aggregate');
    }
    const limit = query.limit ?? 1_000;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1_000) {
      throw new Error('Invalid candle page size');
    }
    const params = new URLSearchParams({ aggregate: String(aggregate), limit: String(limit) });
    if (query.beforeTimestampSec !== undefined) {
      if (!Number.isSafeInteger(query.beforeTimestampSec) || query.beforeTimestampSec < 0) {
        throw new Error('Invalid candle cursor timestamp');
      }
      params.set('before_timestamp', String(query.beforeTimestampSec));
    }
    // The pool goes through encodeURIComponent; the rest are validated literals,
    // so no crafted segment can escape the fixed path structure.
    return `${GECKO_BASE_URL}/networks/solana/pools/${encodeURIComponent(pool)}` +
      `/ohlcv/${timeframe}?${params.toString()}`;
  }

  private async pace(): Promise<void> {
    const now = this.now();
    const allowed = Math.max(now, this.nextAllowedAt);
    if (allowed > now) await this.sleep(allowed - now);
    this.nextAllowedAt = allowed + this.intervalMsValue;
  }
}

export type PoolInfo = Readonly<{
  reserveInUsd: number | null;
  delisted: boolean | null;
  fdvUsd?: number | null;
  marketCapUsd?: number | null;
  volumeM5Usd?: number | null;
  buysM5?: number | null;
  sellsM5?: number | null;
  buyersM5?: number | null;
  sellersM5?: number | null;
  priceChangeM5Pct?: number | null;
  poolCreatedAtMs?: number | null;
  quoteTokenMint?: string | null;
}>;

function parseOptionalNumber(raw: unknown, allowNegative = false): number | null {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN;
  if (!Number.isFinite(num)) return null;
  if (!allowNegative && num < 0) return null;
  return num;
}

function parseQuoteTokenMint(data: Record<string, unknown> | undefined): string | null {
  const relationships = data?.relationships as Record<string, unknown> | undefined;
  const quoteToken = relationships?.quote_token as Record<string, unknown> | undefined;
  const qtData = quoteToken?.data as Record<string, unknown> | undefined;
  const rawId = qtData?.id;
  if (typeof rawId !== 'string') return null;
  const mint = rawId.startsWith('solana_') ? rawId.slice('solana_'.length) : rawId;
  return validSolanaAddress(mint) ? mint : null;
}

export function parsePoolInfoPayload(payload: unknown): PoolInfo {
  const root = payload as Record<string, unknown> | null;
  const data = root?.data as Record<string, unknown> | undefined;
  const attributes = data?.attributes as Record<string, unknown> | undefined;
  if (!attributes) return { reserveInUsd: null, delisted: null };
  const volumeUsd = attributes.volume_usd as Record<string, unknown> | undefined;
  const txns = attributes.transactions as Record<string, unknown> | undefined;
  const txnsM5 = txns?.m5 as Record<string, unknown> | undefined;
  const priceChange = attributes.price_change_percentage as Record<string, unknown> | undefined;
  const fdvUsd = parseOptionalNumber(attributes.fdv_usd);
  const marketCapUsd = parseOptionalNumber(attributes.market_cap_usd);
  const volumeM5Usd = parseOptionalNumber(volumeUsd?.m5);
  const buysM5 = parseOptionalNumber(txnsM5?.buys);
  const sellsM5 = parseOptionalNumber(txnsM5?.sells);
  const buyersM5 = parseOptionalNumber(txnsM5?.buyers);
  const sellersM5 = parseOptionalNumber(txnsM5?.sellers);
  const priceChangeM5Pct = parseOptionalNumber(priceChange?.m5, true);
  const rawCreated = attributes.pool_created_at;
  const createdMs = typeof rawCreated === 'string' ? Date.parse(rawCreated) : Number.NaN;
  const poolCreatedAtMs = Number.isFinite(createdMs) && createdMs > 0 ? createdMs : null;
  const quoteTokenMint = parseQuoteTokenMint(data);
  return {
    reserveInUsd: parseOptionalNumber(attributes.reserve_in_usd),
    delisted: typeof attributes.is_pool_delist === 'boolean' ? attributes.is_pool_delist : null,
    ...(fdvUsd !== null ? { fdvUsd } : {}),
    ...(marketCapUsd !== null ? { marketCapUsd } : {}),
    ...(volumeM5Usd !== null ? { volumeM5Usd } : {}),
    ...(buysM5 !== null ? { buysM5 } : {}),
    ...(sellsM5 !== null ? { sellsM5 } : {}),
    ...(buyersM5 !== null ? { buyersM5 } : {}),
    ...(sellersM5 !== null ? { sellersM5 } : {}),
    ...(priceChangeM5Pct !== null ? { priceChangeM5Pct } : {}),
    ...(poolCreatedAtMs !== null ? { poolCreatedAtMs } : {}),
    ...(quoteTokenMint !== null ? { quoteTokenMint } : {})
  };
}

// GeckoTerminal rows are [unix_seconds, open, high, low, close, volume]. The
// live API returns them numeric under `ohlcv_list` (empirically verified
// 2026-10-21); older docs describe string rows under `ohlcv`, so both keys
// and both value types are accepted. Tolerant on shape, strict on content,
// always returning an ascending, deduplicated, validated series.
export function parseOhlcvPayload(payload: unknown): readonly Candle[] {
  const root = payload as Record<string, unknown> | null;
  const data = root?.data as Record<string, unknown> | undefined;
  const attributes = data?.attributes as Record<string, unknown> | undefined;
  const rows = attributes?.ohlcv_list ?? attributes?.ohlcv;
  if (!Array.isArray(rows)) throw new Error('GeckoTerminal response malformed');
  const byTimestamp = new Map<number, Candle>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 6) {
      throw new Error('GeckoTerminal response malformed');
    }
    const [t, o, h, l, c, v] = row.map(Number) as number[];
    if (![t, o, h, l, c, v].every(Number.isFinite)) {
      throw new Error('GeckoTerminal response malformed');
    }
    if (!Number.isSafeInteger(t)) throw new Error('GeckoTerminal response malformed');
    byTimestamp.set(t, { t: t * 1000, o, h, l, c, v });
  }
  const candles = [...byTimestamp.values()].sort((a, b) => a.t - b.t);
  validateCandles(candles);
  return candles;
}
