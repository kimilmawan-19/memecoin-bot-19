import { validSolanaAddress } from '../core/address.ts';

export type Candle = Readonly<{
  t: number; // candle open time, unix ms
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}>;

export type BacktestCandidate = Readonly<{
  mint: string;
  pool: string;
  sourceId: string;
  kind: string;
  occurredAtMs: number;
  // Optional zero-credit authority facts carried from journal v1 lines that
  // include them (added 23 Okt); absence means unknown, not safe.
  mintAuthorityRevoked?: boolean;
  freezeAuthorityRevoked?: boolean;
}>;

// Only events with a concrete DEX pool can be replayed against candle history;
// pre-graduation bonding-curve pricing is explicitly out of scope (see
// docs/backtest-data-sources.md).
export function candidatesFromJournal(lines: readonly string[]): BacktestCandidate[] {
  const seen = new Set<string>();
  const candidates: BacktestCandidate[] = [];
  for (const raw of lines) {
    if (raw.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('Invalid journal line');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid journal line');
    }
    const value = parsed as Record<string, unknown>;
    if (value.v !== 1 || typeof value.mint !== 'string' ||
        typeof value.sourceId !== 'string' || typeof value.kind !== 'string' ||
        typeof value.occurredAt !== 'string') {
      throw new Error('Invalid journal line');
    }
    if (!validSolanaAddress(value.mint)) throw new Error('Invalid journal line');
    if (value.pool === null || value.pool === undefined) continue;
    if (typeof value.pool !== 'string' || !validSolanaAddress(value.pool)) {
      throw new Error('Invalid journal line');
    }
    const occurredAtMs = Date.parse(value.occurredAt);
    if (!Number.isSafeInteger(occurredAtMs)) throw new Error('Invalid journal line');
    const key = `${value.mint}:${value.pool}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({
      mint: value.mint,
      pool: value.pool,
      sourceId: value.sourceId,
      kind: value.kind,
      occurredAtMs,
      ...(typeof value.mintAuthorityRevoked === 'boolean' ? { mintAuthorityRevoked: value.mintAuthorityRevoked } : {}),
      ...(typeof value.freezeAuthorityRevoked === 'boolean' ? { freezeAuthorityRevoked: value.freezeAuthorityRevoked } : {})
    });
  }
  return candidates.sort((a, b) => a.occurredAtMs - b.occurredAtMs ||
    (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
}

export function validateCandles(candles: readonly Candle[]): void {
  let previous = -Infinity;
  for (const candle of candles) {
    if (!Number.isSafeInteger(candle.t) || candle.t < 0 ||
        !Number.isFinite(candle.o) || candle.o <= 0 ||
        !Number.isFinite(candle.h) || candle.h <= 0 ||
        !Number.isFinite(candle.l) || candle.l <= 0 ||
        !Number.isFinite(candle.c) || candle.c <= 0 ||
        !Number.isFinite(candle.v) || candle.v < 0 ||
        candle.h < candle.l || candle.h < candle.o || candle.h < candle.c ||
        candle.l > candle.o || candle.l > candle.c || candle.t <= previous) {
      throw new Error('Invalid candle series');
    }
    previous = candle.t;
  }
}
