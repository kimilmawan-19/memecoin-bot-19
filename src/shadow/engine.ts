import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { validSolanaAddress } from '../core/address.ts';
import type { JupiterQuotePort } from '../providers/jupiter/swap-v2.ts';
import { USDC_MINT, WSOL_MINT } from '../providers/jupiter/swap-v2.ts';
import {
  buildEntryKeyboard, buildExitKeyboard, formatAlertMessage, formatEntryMessage,
  formatExitMessage, formatPartialExitMessage, type NotificationPort, type SendMessageOptions,
  type TradeExitReason
} from '../notifications/telegram.ts';

export type MintAuthorityState = Readonly<{
  mintAuthorityRevoked: boolean;
  freezeAuthorityRevoked: boolean;
}>;

export interface AuthorityLookupPort {
  fetchMintAuthorities(mints: readonly string[]): Promise<ReadonlyMap<string, MintAuthorityState>>;
}

export type QuoteSide = 'WSOL' | 'USDC' | 'OTHER';

export type EntryTelemetry = Readonly<{
  fdvUsd?: number | null;
  marketCapUsd?: number | null;
  volumeM5Usd?: number | null;
  buysM5?: number | null;
  sellsM5?: number | null;
  buyersM5?: number | null;
  sellersM5?: number | null;
  priceChangeM5Pct?: number | null;
  poolAgeSec?: number | null;
  quoteSide?: QuoteSide | null;
  top1HolderPct?: number | null;
  top10ExclMaxPct?: number | null;
  roundTripSpreadBps?: number | null;
  roundTripSellNoRoute?: boolean | null;
}>;

export type HolderConcentration = Readonly<{
  top1HolderPct: number | null;
  top10ExclMaxPct: number | null;
}>;

export interface HolderLookupPort {
  fetchHolderConcentration(mint: string): Promise<HolderConcentration | null>;
}

export type PathTelemetry = Readonly<{
  timeToPeakMs: number;
  timeToTroughMs: number;
  returnAt5mPct?: number | null;
  returnAt15mPct?: number | null;
}>;

const RAW_UINT_RE = /^[0-9]+$/;

export function computeHolderConcentration(
  supplyRaw: unknown,
  largestRaw: unknown
): HolderConcentration | null {
  if (!supplyRaw || typeof supplyRaw !== 'object' || !('value' in supplyRaw)) return null;
  const supplyValue = (supplyRaw as { value?: unknown }).value;
  if (!supplyValue || typeof supplyValue !== 'object' || !('amount' in supplyValue)) return null;
  const supplyStr = (supplyValue as { amount?: unknown }).amount;
  if (typeof supplyStr !== 'string' || !RAW_UINT_RE.test(supplyStr)) return null;
  const supply = BigInt(supplyStr);
  if (supply <= 0n) return null;

  if (!largestRaw || typeof largestRaw !== 'object' || !('value' in largestRaw)) return null;
  const accounts = (largestRaw as { value?: unknown }).value;
  if (!Array.isArray(accounts) || accounts.length === 0) return null;

  const balances: bigint[] = [];
  for (const entry of accounts) {
    if (!entry || typeof entry !== 'object' || !('amount' in entry)) continue;
    const rawAmt = (entry as { amount?: unknown }).amount;
    if (typeof rawAmt !== 'string' || !RAW_UINT_RE.test(rawAmt)) continue;
    balances.push(BigInt(rawAmt));
  }
  if (balances.length === 0) return null;
  balances.sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));

  const toPct = (part: bigint): number => {
    const roundedHundredths = (part * 10_000n + supply / 2n) / supply;
    return Math.min(100, Math.max(0, Number(roundedHundredths) / 100));
  };
  const top1 = balances[0];
  const top10ExclMax = balances.slice(1, 11).reduce((sum, v) => sum + v, 0n);
  return {
    top1HolderPct: toPct(top1),
    top10ExclMaxPct: toPct(top10ExclMax)
  };
}

function classifyQuoteSide(mint: string | null | undefined): QuoteSide | null {
  if (!mint) return null;
  if (mint === WSOL_MINT) return 'WSOL';
  if (mint === USDC_MINT) return 'USDC';
  return 'OTHER';
}

export interface LiquidityLookupPort {
  fetchPoolLiquidityUsd(pool: string): Promise<number | null>;
  fetchPoolEntrySnapshot?(pool: string): Promise<Readonly<{
    liquidityUsd: number | null;
    telemetry: EntryTelemetry;
    poolCreatedAtMs?: number | null;
    quoteTokenMint?: string | null;
  }>>;
}

export type ShadowConfig = Readonly<{
  minLiquidityUsd: number;
  maxLiquidityUsd: number;
  minSellsM5: number;
  minSellersM5: number;
  maxBuySellRatio: number;
  entryDelayMs: number;
  maxEntryAgeMs: number;
  liquidityRetryDelayMs: number;
  maxLiquidityRetries: number;
  positionUsd: number;
  slippageBps: number;
  maxEntryImpactBps: number;
  stopLossFraction: number;
  takeProfitFraction: number;
  ratchetActivateFraction: number;
  ratchetFloorFraction: number;
  partialExitFraction: number;
  runnerStopFloorFraction: number;
  runnerTrailActivateFraction: number;
  runnerTrailDropFraction: number;
  runnerTakeProfitFraction: number;
  stagnationHoldMs: number;
  stagnationMaxPeakFraction: number;
  stagnationMaxReturnFraction: number;
  maxHoldMs: number;
  maxConcurrent: number;
  maxDailyLossUsd: number;
  maxCumulativeLossUsd: number;
  rugNoRouteConfirmPolls: number;
  walletPublicKey: string | null;
}>;

export const DEFAULT_SHADOW_CONFIG: ShadowConfig = Object.freeze({
  minLiquidityUsd: 20_000,
  maxLiquidityUsd: 0,
  minSellsM5: 0,
  minSellersM5: 0,
  maxBuySellRatio: 0,
  entryDelayMs: 60_000,
  maxEntryAgeMs: 10 * 60_000,
  liquidityRetryDelayMs: 60_000,
  maxLiquidityRetries: 5,
  positionUsd: 3,
  slippageBps: 250,
  maxEntryImpactBps: 500,
  stopLossFraction: 0.35,
  takeProfitFraction: 0.50,
  ratchetActivateFraction: 0,
  ratchetFloorFraction: -0.05,
  partialExitFraction: 0,
  runnerStopFloorFraction: 0.05,
  runnerTrailActivateFraction: 0.60,
  runnerTrailDropFraction: 0.20,
  runnerTakeProfitFraction: 1.50,
  stagnationHoldMs: 0,
  stagnationMaxPeakFraction: 0.08,
  stagnationMaxReturnFraction: 0.05,
  maxHoldMs: 3 * 3_600_000,
  maxConcurrent: 3,
  maxDailyLossUsd: 10,
  maxCumulativeLossUsd: 15,
  rugNoRouteConfirmPolls: 3,
  walletPublicKey: null
});

export type PendingCandidate = Readonly<{
  mint: string;
  pool: string;
  sourceId: string;
  kind: string;
  occurredAtMs: number;
  evaluateAtMs: number;
  liquidityRetries: number;
  mintAuthorityRevoked?: boolean;
  freezeAuthorityRevoked?: boolean;
}>;

export type OpenShadowPosition = Readonly<{
  id: string;
  mint: string;
  pool: string;
  router: string;
  openedAtMs: number;
  deadlineMs: number;
  entryLiquidityUsd: number;
  entrySolLamports: string;
  entrySol: number;
  entryUsd: number;
  entrySolPriceUsd: number;
  entryTokensRaw: string;
  entryImpactBps: number | null;
  peakReturnPct: number;
  troughReturnPct: number;
  peakAtMs?: number;
  troughAtMs?: number;
  returnAt5mPct?: number;
  returnAt15mPct?: number;
  lastReturnPct: number;
  lastCheckedAtMs: number;
  consecutiveNoRoute: number;
  entryTelemetry?: EntryTelemetry;
  slRatcheted?: boolean;
  partialExited?: boolean;
  remainingTokensRaw?: string;
  remainingEntrySolLamports?: string;
  realizedSolLamports?: string;
}>;

export type ShadowExitReason = TradeExitReason;

export type ClosedShadowTrade = Readonly<{
  v: 1;
  mode: 'SHADOW';
  id: string;
  mint: string;
  pool: string;
  router: string;
  openedAt: string;
  closedAt: string;
  holdMs: number;
  exitReason: ShadowExitReason;
  entryLiquidityUsd: number;
  entrySolLamports: string;
  exitSolLamports: string;
  entryUsd: number;
  pnlUsd: number;
  returnPct: number;
  peakReturnPct: number;
  troughReturnPct: number;
  entryImpactBps: number | null;
  exitImpactBps: number | null;
  entryTelemetry?: EntryTelemetry;
  pathTelemetry?: PathTelemetry;
  partialExited?: boolean;
  partialRealizedSolLamports?: string;
}>;

export type ShadowStats = Readonly<{
  utcDay: string;
  dailyPnlUsd: number;
  cumulativePnlUsd: number;
  tradesTotal: number;
  winsTotal: number;
  lossesTotal: number;
  skippedTotal: number;
  skipReasons: Readonly<Record<string, number>>;
}>;

export type KillSwitchState = Readonly<{
  active: boolean;
  reason: string | null;
  triggeredAt: string | null;
}>;

export type ShadowStateDocument = Readonly<{
  schemaVersion: 1;
  updatedAt: string;
  journalOffsetBytes: number;
  seenMints: readonly string[];
  pending: readonly PendingCandidate[];
  openPositions: readonly OpenShadowPosition[];
  stats: ShadowStats;
  killSwitch: KillSwitchState;
}>;

export interface ShadowPersistence {
  saveState(state: ShadowStateDocument): Promise<void>;
  appendTrade(trade: ClosedShadowTrade): Promise<void>;
  onEvent?(event: Record<string, unknown>): void | Promise<void>;
}

export type ShadowEngineDeps = Readonly<{
  config: ShadowConfig;
  authorities: AuthorityLookupPort;
  liquidity: LiquidityLookupPort;
  holders?: HolderLookupPort;
  jupiter: JupiterQuotePort;
  notifier: NotificationPort;
  persistence: ShadowPersistence;
  isEntryPaused?: () => boolean;
  now?: () => number;
}>;

const MAX_SEEN_MINTS = 5_000;

function utcDayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function initialShadowState(nowMs: number, journalOffsetBytes = 0, initialSeen: readonly string[] = []): ShadowStateDocument {
  return {
    schemaVersion: 1,
    updatedAt: new Date(nowMs).toISOString(),
    journalOffsetBytes,
    seenMints: initialSeen.slice(-MAX_SEEN_MINTS),
    pending: [],
    openPositions: [],
    stats: {
      utcDay: utcDayOf(nowMs),
      dailyPnlUsd: 0,
      cumulativePnlUsd: 0,
      tradesTotal: 0,
      winsTotal: 0,
      lossesTotal: 0,
      skippedTotal: 0,
      skipReasons: {}
    },
    killSwitch: {
      active: false,
      reason: null,
      triggeredAt: null
    }
  };
}

export async function readShadowState(path: string): Promise<ShadowStateDocument | null> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error('Unable to read shadow state file');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Invalid shadow state JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid shadow state schema');
  }
  const doc = parsed as Record<string, unknown>;
  if (doc.schemaVersion !== 1 ||
      typeof doc.updatedAt !== 'string' ||
      typeof doc.journalOffsetBytes !== 'number' || doc.journalOffsetBytes < 0 ||
      !Array.isArray(doc.seenMints) ||
      !Array.isArray(doc.pending) ||
      !Array.isArray(doc.openPositions) ||
      !doc.stats || typeof doc.stats !== 'object' ||
      !doc.killSwitch || typeof doc.killSwitch !== 'object') {
    throw new Error('Invalid shadow state schema');
  }
  return parsed as ShadowStateDocument;
}

export async function writeShadowState(path: string, state: ShadowStateDocument): Promise<void> {
  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    await mkdir(dirname(path), { recursive: true });
    handle = await open(tempPath, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(state)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tempPath, path);
  } finally {
    await handle?.close().catch(() => {});
    await rm(tempPath, { force: true }).catch(() => {});
  }
}

export async function appendShadowTrade(path: string, trade: ClosedShadowTrade): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(trade)}\n`, { encoding: 'utf8', mode: 0o600 });
}

export class ShadowTraderEngine {
  private readonly deps: ShadowEngineDeps;
  private readonly now: () => number;
  private seenSet: Set<string>;
  private seenQueue: string[];
  private pending: PendingCandidate[];
  private openPositions: OpenShadowPosition[];
  private journalOffsetBytes: number;
  private stats: {
    utcDay: string;
    dailyPnlUsd: number;
    cumulativePnlUsd: number;
    tradesTotal: number;
    winsTotal: number;
    lossesTotal: number;
    skippedTotal: number;
    skipReasons: Record<string, number>;
  };
  private killSwitch: KillSwitchState;

  constructor(deps: ShadowEngineDeps, restored: ShadowStateDocument) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.journalOffsetBytes = restored.journalOffsetBytes;
    this.seenQueue = [...restored.seenMints].slice(-MAX_SEEN_MINTS);
    this.seenSet = new Set(this.seenQueue);
    this.pending = [...restored.pending];
    this.openPositions = [...restored.openPositions];
    this.stats = {
      utcDay: restored.stats.utcDay,
      dailyPnlUsd: restored.stats.dailyPnlUsd,
      cumulativePnlUsd: restored.stats.cumulativePnlUsd,
      tradesTotal: restored.stats.tradesTotal,
      winsTotal: restored.stats.winsTotal,
      lossesTotal: restored.stats.lossesTotal,
      skippedTotal: restored.stats.skippedTotal,
      skipReasons: { ...restored.stats.skipReasons }
    };
    this.killSwitch = { ...restored.killSwitch };
  }

  snapshot(): ShadowStateDocument {
    const currentMs = this.now();
    this.rollUtcDay(currentMs);
    return {
      schemaVersion: 1,
      updatedAt: new Date(currentMs).toISOString(),
      journalOffsetBytes: this.journalOffsetBytes,
      seenMints: [...this.seenQueue],
      pending: [...this.pending],
      openPositions: [...this.openPositions],
      stats: {
        ...this.stats,
        skipReasons: { ...this.stats.skipReasons }
      },
      killSwitch: { ...this.killSwitch }
    };
  }

  private rollUtcDay(nowMs: number): void {
    const today = utcDayOf(nowMs);
    if (this.stats.utcDay !== today) {
      this.stats.utcDay = today;
      this.stats.dailyPnlUsd = 0;
      if (this.killSwitch.active && this.killSwitch.reason === 'DAILY_LOSS_CAP') {
        this.killSwitch = { active: false, reason: null, triggeredAt: null };
      }
    }
  }

  private markSeen(mint: string): void {
    if (this.seenSet.has(mint)) return;
    this.seenSet.add(mint);
    this.seenQueue.push(mint);
    while (this.seenQueue.length > MAX_SEEN_MINTS) {
      const evicted = this.seenQueue.shift();
      if (evicted) this.seenSet.delete(evicted);
    }
  }

  private recordSkip(reason: string): void {
    this.stats.skippedTotal++;
    this.stats.skipReasons[reason] = (this.stats.skipReasons[reason] ?? 0) + 1;
  }

  private async notifySafe(html: string, options?: SendMessageOptions): Promise<void> {
    if (!this.deps.notifier.enabled) return;
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.deps.notifier.sendHtml(html, options);
        return;
      } catch (error) {
        lastError = error;
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 1_000 : 3_000));
        }
      }
    }
    await this.deps.persistence.onEvent?.({
      mode: 'shadow-warn',
      reason: 'telegram_send_failed',
      detail: lastError instanceof Error ? lastError.message : 'send_failed'
    });
  }

  private async persist(): Promise<void> {
    await this.deps.persistence.saveState(this.snapshot());
  }

  async ingestJournalChunk(lines: readonly string[], nextOffsetBytes: number): Promise<number> {
    const nowMs = this.now();
    this.rollUtcDay(nowMs);
    let queued = 0;
    for (const line of lines) {
      if (line.trim().length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const value = parsed as Record<string, unknown>;
      if (value.v !== 1 || typeof value.mint !== 'string' || !validSolanaAddress(value.mint)) continue;
      if (value.pool === null || value.pool === undefined ||
          typeof value.pool !== 'string' || !validSolanaAddress(value.pool)) {
        continue;
      }
      if (typeof value.occurredAt !== 'string') continue;
      const occurredAtMs = Date.parse(value.occurredAt);
      if (!Number.isSafeInteger(occurredAtMs)) continue;
      if (this.seenSet.has(value.mint)) continue;
      this.markSeen(value.mint);

      if (nowMs - occurredAtMs > this.deps.config.maxEntryAgeMs) {
        this.recordSkip('STALE_DISCOVERY_EVENT');
        continue;
      }
      this.pending.push({
        mint: value.mint,
        pool: value.pool,
        sourceId: typeof value.sourceId === 'string' ? value.sourceId : 'unknown',
        kind: typeof value.kind === 'string' ? value.kind : 'unknown',
        occurredAtMs,
        evaluateAtMs: occurredAtMs + this.deps.config.entryDelayMs,
        liquidityRetries: 0,
        ...(typeof value.mintAuthorityRevoked === 'boolean'
          ? { mintAuthorityRevoked: value.mintAuthorityRevoked } : {}),
        ...(typeof value.freezeAuthorityRevoked === 'boolean'
          ? { freezeAuthorityRevoked: value.freezeAuthorityRevoked } : {})
      });
      queued++;
    }
    if (nextOffsetBytes !== this.journalOffsetBytes || queued > 0) {
      this.journalOffsetBytes = nextOffsetBytes;
      await this.persist();
    }
    return queued;
  }

  async processPendingEntries(): Promise<number> {
    const nowMs = this.now();
    this.rollUtcDay(nowMs);
    if (this.pending.length === 0) return 0;

    const ready: PendingCandidate[] = [];
    const waiting: PendingCandidate[] = [];
    for (const item of this.pending) {
      if (item.evaluateAtMs <= nowMs) ready.push(item);
      else waiting.push(item);
    }
    if (ready.length === 0) return 0;
    this.pending = waiting;

    let opened = 0;
    for (const candidate of ready) {
      const currentMs = this.now();
      this.rollUtcDay(currentMs);
      if (this.killSwitch.active) {
        this.recordSkip(`KILL_SWITCH_${this.killSwitch.reason ?? 'ACTIVE'}`);
        continue;
      }
      if (this.deps.isEntryPaused?.() === true) {
        this.recordSkip('PAUSED_BY_OPERATOR');
        continue;
      }
      if (this.openPositions.length >= this.deps.config.maxConcurrent) {
        this.recordSkip('MAX_CONCURRENT_REACHED');
        continue;
      }
      if (this.openPositions.some((pos) => pos.mint === candidate.mint)) {
        this.recordSkip('ALREADY_OPEN');
        continue;
      }

      // 1. Check Mint + Freeze authority revocation on-chain.
      let mintRevoked = candidate.mintAuthorityRevoked ?? null;
      let freezeRevoked = candidate.freezeAuthorityRevoked ?? null;
      if (mintRevoked === null || freezeRevoked === null) {
        try {
          const map = await this.deps.authorities.fetchMintAuthorities([candidate.mint]);
          const state = map.get(candidate.mint);
          if (state) {
            mintRevoked = mintRevoked ?? state.mintAuthorityRevoked;
            freezeRevoked = freezeRevoked ?? state.freezeAuthorityRevoked;
          }
        } catch {
          this.recordSkip('AUTHORITY_RPC_ERROR');
          continue;
        }
      }
      if (mintRevoked === false) {
        this.recordSkip('MINT_AUTHORITY_ACTIVE');
        continue;
      }
      if (freezeRevoked === false) {
        this.recordSkip('FREEZE_AUTHORITY_ACTIVE');
        continue;
      }
      if (mintRevoked !== true || freezeRevoked !== true) {
        this.recordSkip('AUTHORITY_UNKNOWN');
        continue;
      }

      // 2. Check pool liquidity >= $20,000 (retry briefly if freshly graduated pool is not indexed yet).
      let liquidityUsd: number | null = null;
      let poolTelemetry: EntryTelemetry = {};
      let poolCreatedAtMs: number | null = null;
      let quoteTokenMint: string | null = null;
      try {
        if (this.deps.liquidity.fetchPoolEntrySnapshot) {
          const snap = await this.deps.liquidity.fetchPoolEntrySnapshot(candidate.pool);
          liquidityUsd = snap.liquidityUsd;
          poolTelemetry = snap.telemetry;
          poolCreatedAtMs = snap.poolCreatedAtMs ?? null;
          quoteTokenMint = snap.quoteTokenMint ?? null;
        } else {
          liquidityUsd = await this.deps.liquidity.fetchPoolLiquidityUsd(candidate.pool);
        }
      } catch {
        if (candidate.liquidityRetries < this.deps.config.maxLiquidityRetries) {
          this.pending.push({
            ...candidate,
            liquidityRetries: candidate.liquidityRetries + 1,
            evaluateAtMs: this.now() + this.deps.config.liquidityRetryDelayMs
          });
          continue;
        }
        this.recordSkip('LIQUIDITY_FETCH_ERROR');
        continue;
      }
      if (liquidityUsd === null) {
        if (candidate.liquidityRetries < this.deps.config.maxLiquidityRetries) {
          this.pending.push({
            ...candidate,
            liquidityRetries: candidate.liquidityRetries + 1,
            evaluateAtMs: this.now() + this.deps.config.liquidityRetryDelayMs
          });
          continue;
        }
        this.recordSkip('LIQUIDITY_UNINDEXED');
        continue;
      }
      if (liquidityUsd < this.deps.config.minLiquidityUsd) {
        this.recordSkip('LIQUIDITY_BELOW_MINIMUM');
        continue;
      }
      if (this.deps.config.maxLiquidityUsd > 0 && liquidityUsd > this.deps.config.maxLiquidityUsd) {
        this.recordSkip('LIQUIDITY_ABOVE_MAXIMUM');
        continue;
      }
      if (this.deps.config.minSellsM5 > 0) {
        const sellsM5 = poolTelemetry.sellsM5 ?? null;
        if (sellsM5 === null) {
          if (candidate.liquidityRetries < this.deps.config.maxLiquidityRetries) {
            this.pending.push({
              ...candidate,
              liquidityRetries: candidate.liquidityRetries + 1,
              evaluateAtMs: this.now() + this.deps.config.liquidityRetryDelayMs
            });
            continue;
          }
          this.recordSkip('SELLS_M5_UNAVAILABLE');
          continue;
        }
        if (sellsM5 < this.deps.config.minSellsM5) {
          this.recordSkip('SELLS_M5_BELOW_MINIMUM');
          continue;
        }
      }
      if (this.deps.config.minSellersM5 > 0) {
        const sellersM5 = poolTelemetry.sellersM5 ?? null;
        if (sellersM5 === null) {
          if (candidate.liquidityRetries < this.deps.config.maxLiquidityRetries) {
            this.pending.push({
              ...candidate,
              liquidityRetries: candidate.liquidityRetries + 1,
              evaluateAtMs: this.now() + this.deps.config.liquidityRetryDelayMs
            });
            continue;
          }
          this.recordSkip('SELLERS_M5_UNAVAILABLE');
          continue;
        }
        if (sellersM5 < this.deps.config.minSellersM5) {
          this.recordSkip('SELLERS_M5_BELOW_MINIMUM');
          continue;
        }
      }
      if (this.deps.config.maxBuySellRatio > 0) {
        const buysM5 = poolTelemetry.buysM5 ?? null;
        const sellsM5 = poolTelemetry.sellsM5 ?? null;
        if (buysM5 === null || sellsM5 === null) {
          if (candidate.liquidityRetries < this.deps.config.maxLiquidityRetries) {
            this.pending.push({
              ...candidate,
              liquidityRetries: candidate.liquidityRetries + 1,
              evaluateAtMs: this.now() + this.deps.config.liquidityRetryDelayMs
            });
            continue;
          }
          this.recordSkip('BUY_SELL_RATIO_UNAVAILABLE');
          continue;
        }
        if (sellsM5 <= 0 || buysM5 / sellsM5 >= this.deps.config.maxBuySellRatio) {
          this.recordSkip('BUY_SELL_RATIO_TOO_HIGH');
          continue;
        }
      }

      // 3. Resolve live SOL/USD and obtain real-time Jupiter BUY quote.
      let solPriceUsd: number;
      try {
        solPriceUsd = await this.deps.jupiter.solPriceUsd();
      } catch {
        this.recordSkip('SOL_PRICE_UNAVAILABLE');
        continue;
      }
      const solAmount = this.deps.config.positionUsd / solPriceUsd;
      const lamports = Math.max(10_000, Math.round(solAmount * 1_000_000_000));
      const lamportsRaw = String(lamports);

      let buyOutcome;
      try {
        buyOutcome = await this.deps.jupiter.quoteOrder({
          inputMint: WSOL_MINT,
          outputMint: candidate.mint,
          amountRaw: lamportsRaw,
          slippageBps: this.deps.config.slippageBps
        });
      } catch {
        this.recordSkip('JUPITER_BUY_QUOTE_ERROR');
        continue;
      }
      if (buyOutcome.status !== 'ok') {
        this.recordSkip('JUPITER_NO_BUY_ROUTE');
        continue;
      }
      const quote = buyOutcome.quote;
      if (quote.priceImpactBps !== null && quote.priceImpactBps > this.deps.config.maxEntryImpactBps) {
        this.recordSkip('ENTRY_IMPACT_TOO_HIGH');
        continue;
      }

      // Observe-only round-trip SELL quote (never blocks entry).
      let roundTripSpreadBps: number | null = null;
      let roundTripSellNoRoute: boolean | null = null;
      try {
        const probeOutcome = await this.deps.jupiter.quoteOrder({
          inputMint: candidate.mint,
          outputMint: WSOL_MINT,
          amountRaw: quote.outAmountRaw,
          slippageBps: this.deps.config.slippageBps
        });
        if (probeOutcome.status === 'ok') {
          const inLamports = Number(quote.inAmountRaw);
          const outLamports = Number(probeOutcome.quote.outAmountRaw);
          if (inLamports > 0 && Number.isFinite(outLamports)) {
            roundTripSpreadBps = Math.round(((inLamports - outLamports) / inLamports) * 10_000);
          }
          roundTripSellNoRoute = false;
        } else {
          roundTripSellNoRoute = true;
        }
      } catch {
        // telemetry failure must never affect trading
      }
      // Observe-only holder concentration (never blocks entry; only called after all gates pass).
      let top1HolderPct: number | null = null;
      let top10ExclMaxPct: number | null = null;
      if (this.deps.holders) {
        try {
          const concentration = await this.deps.holders.fetchHolderConcentration(candidate.mint);
          if (concentration) {
            top1HolderPct = concentration.top1HolderPct;
            top10ExclMaxPct = concentration.top10ExclMaxPct;
          }
        } catch {
          // telemetry failure must never affect trading
        }
      }

      const openedAtMs = this.now();
      const poolAgeSec = poolCreatedAtMs !== null && Number.isFinite(poolCreatedAtMs) && poolCreatedAtMs > 0
        ? Math.max(0, Math.round((openedAtMs - poolCreatedAtMs) / 1_000))
        : null;
      const entryTelemetry: EntryTelemetry = {
        ...poolTelemetry,
        poolAgeSec,
        quoteSide: classifyQuoteSide(quoteTokenMint),
        top1HolderPct,
        top10ExclMaxPct,
        roundTripSpreadBps,
        roundTripSellNoRoute
      };

      const entrySol = Number(quote.inAmountRaw) / 1_000_000_000;
      const entryUsd = entrySol * solPriceUsd;
      const position: OpenShadowPosition = {
        id: `shadow:${candidate.mint}:${openedAtMs}`,
        mint: candidate.mint,
        pool: candidate.pool,
        router: quote.router,
        openedAtMs,
        deadlineMs: openedAtMs + this.deps.config.maxHoldMs,
        entryLiquidityUsd: liquidityUsd,
        entrySolLamports: quote.inAmountRaw,
        entrySol,
        entryUsd,
        entrySolPriceUsd: solPriceUsd,
        entryTokensRaw: quote.outAmountRaw,
        entryImpactBps: quote.priceImpactBps,
        peakReturnPct: 0,
        troughReturnPct: 0,
        peakAtMs: openedAtMs,
        troughAtMs: openedAtMs,
        lastReturnPct: 0,
        lastCheckedAtMs: openedAtMs,
        consecutiveNoRoute: 0,
        entryTelemetry
      };
      this.openPositions.push(position);
      opened++;
      await this.persist();
      await this.deps.persistence.onEvent?.({
        mode: 'shadow-entry',
        id: position.id,
        mint: position.mint,
        pool: position.pool,
        router: position.router,
        entryLiquidityUsd: Math.round(liquidityUsd),
        entryUsd: +entryUsd.toFixed(2),
        entrySol: +entrySol.toFixed(5),
        entryTokensRaw: position.entryTokensRaw,
        entryImpactBps: position.entryImpactBps,
        entryTelemetry,
        openPositions: this.openPositions.length
      });
      const entryData = {
        mode: 'SHADOW' as const,
        mint: position.mint,
        pool: position.pool,
        liquidityUsd,
        solAmount: entrySol,
        usdAmount: entryUsd,
        priceImpactBps: position.entryImpactBps,
        router: position.router,
        openCount: this.openPositions.length,
        maxConcurrent: this.deps.config.maxConcurrent,
        walletPublicKey: this.deps.config.walletPublicKey
      };
      await this.notifySafe(formatEntryMessage(entryData), {
        replyMarkup: buildEntryKeyboard(entryData)
      });
    }

    await this.persist();
    return opened;
  }

  async pollOpenPositions(): Promise<number> {
    if (this.openPositions.length === 0) return 0;
    const remaining: OpenShadowPosition[] = [];
    let closedCount = 0;

    const cfg = this.deps.config;
    for (const pos of this.openPositions) {
      const activeTokensRaw = pos.remainingTokensRaw ?? pos.entryTokensRaw;
      let outcome;
      try {
        outcome = await this.deps.jupiter.quoteOrder({
          inputMint: pos.mint,
          outputMint: WSOL_MINT,
          amountRaw: activeTokensRaw,
          slippageBps: cfg.slippageBps
        });
      } catch {
        // Transient network hiccup keeps the position open for the next 4s poll.
        remaining.push(pos);
        continue;
      }

      const checkMs = this.now();
      this.rollUtcDay(checkMs);

      if (outcome.status === 'no_route') {
        const misses = pos.consecutiveNoRoute + 1;
        if (misses >= cfg.rugNoRouteConfirmPolls) {
          closedCount++;
          await this.closePosition(pos, 'RUG_NO_ROUTE', '0', null, checkMs, remaining.length);
          continue;
        }
        remaining.push({ ...pos, consecutiveNoRoute: misses, lastCheckedAtMs: checkMs });
        continue;
      }

      const outLamports = Number(outcome.quote.outAmountRaw);
      const remInLamports = Number(pos.remainingEntrySolLamports ?? pos.entrySolLamports);
      const netFraction = remInLamports > 0 ? (outLamports - remInLamports) / remInLamports : -1;
      const returnPct = netFraction * 100;
      const holdMs = Math.max(0, checkMs - pos.openedAtMs);
      const peakReturnPct = Math.max(pos.peakReturnPct, returnPct);
      const troughReturnPct = Math.min(pos.troughReturnPct, returnPct);
      const peakAtMs = returnPct > pos.peakReturnPct ? checkMs : (pos.peakAtMs ?? pos.openedAtMs);
      const troughAtMs = returnPct < pos.troughReturnPct ? checkMs : (pos.troughAtMs ?? pos.openedAtMs);
      const returnAt5mPct = pos.returnAt5mPct !== undefined
        ? pos.returnAt5mPct
        : (holdMs >= 5 * 60_000 ? +returnPct.toFixed(4) : undefined);
      const returnAt15mPct = pos.returnAt15mPct !== undefined
        ? pos.returnAt15mPct
        : (holdMs >= 15 * 60_000 ? +returnPct.toFixed(4) : undefined);
      const nowRatcheted = pos.partialExited === true ||
        pos.slRatcheted === true ||
        (cfg.ratchetActivateFraction > 0 && (peakReturnPct / 100) >= cfg.ratchetActivateFraction);
      const updatedPos: OpenShadowPosition = {
        ...pos,
        peakReturnPct,
        troughReturnPct,
        peakAtMs,
        troughAtMs,
        ...(returnAt5mPct !== undefined ? { returnAt5mPct } : {}),
        ...(returnAt15mPct !== undefined ? { returnAt15mPct } : {}),
        ...(nowRatcheted ? { slRatcheted: true } : {}),
        lastReturnPct: returnPct,
        lastCheckedAtMs: checkMs
      };

      let exitReason: ShadowExitReason | null = null;
      if (pos.partialExited === true) {
        const peakMult = 1 + peakReturnPct / 100;
        const currMult = 1 + returnPct / 100;
        const dropFromPeak = peakMult > 0 ? (peakMult - currMult) / peakMult : 0;
        if (cfg.runnerTakeProfitFraction > 0 && netFraction >= cfg.runnerTakeProfitFraction) {
          exitReason = 'RUNNER_TP';
        } else if (netFraction <= cfg.runnerStopFloorFraction) {
          exitReason = 'RUNNER_STOP';
        } else if (
          cfg.runnerTrailActivateFraction > 0 &&
          cfg.runnerTrailDropFraction > 0 &&
          (peakReturnPct / 100) >= cfg.runnerTrailActivateFraction &&
          dropFromPeak >= cfg.runnerTrailDropFraction
        ) {
          exitReason = 'RUNNER_TRAIL';
        } else if (checkMs >= pos.deadlineMs) {
          exitReason = 'MAX_HOLD';
        }
      } else {
        if (netFraction <= -cfg.stopLossFraction) {
          exitReason = 'STOP';
        } else if (nowRatcheted && netFraction <= cfg.ratchetFloorFraction) {
          exitReason = 'RATCHET_STOP';
        } else if (netFraction >= cfg.takeProfitFraction) {
          if (cfg.partialExitFraction > 0 && cfg.partialExitFraction < 1) {
            const totalTokens = BigInt(activeTokensRaw);
            const bps = BigInt(Math.round(cfg.partialExitFraction * 10_000));
            const soldTokens = (totalTokens * bps) / 10_000n;
            const leftTokens = totalTokens - soldTokens;
            const totalCost = BigInt(pos.remainingEntrySolLamports ?? pos.entrySolLamports);
            const soldCost = totalTokens > 0n ? (totalCost * soldTokens) / totalTokens : 0n;
            const leftCost = totalCost - soldCost;
            const partialOut = totalTokens > 0n ? (BigInt(outcome.quote.outAmountRaw) * soldTokens) / totalTokens : 0n;
            if (soldTokens > 0n && leftTokens > 0n && leftCost > 0n) {
              const nextRealized = (BigInt(pos.realizedSolLamports ?? '0') + partialOut).toString();
              const lockedPnlSol = Number(partialOut - soldCost) / 1_000_000_000;
              const lockedPnlUsd = lockedPnlSol * pos.entrySolPriceUsd;
              const soldPct = Math.round(cfg.partialExitFraction * 100);
              const runnerPos: OpenShadowPosition = {
                ...updatedPos,
                slRatcheted: true,
                partialExited: true,
                remainingTokensRaw: leftTokens.toString(),
                remainingEntrySolLamports: leftCost.toString(),
                realizedSolLamports: nextRealized,
                consecutiveNoRoute: 0
              };
              remaining.push(runnerPos);
              await this.deps.persistence.onEvent?.({
                mode: 'shadow-partial-exit',
                id: pos.id,
                mint: pos.mint,
                soldPct,
                returnPct: +returnPct.toFixed(2),
                lockedPnlUsd: +lockedPnlUsd.toFixed(2),
                lockedPnlSol: +lockedPnlSol.toFixed(6),
                remainingTokensRaw: leftTokens.toString()
              });
              const openCountNow = Math.max(remaining.length, this.openPositions.length - closedCount);
              await this.notifySafe(formatPartialExitMessage({
                mode: 'SHADOW',
                mint: pos.mint,
                soldPct,
                triggerReturnPct: returnPct,
                lockedPnlUsd,
                lockedPnlSol,
                runnerFloorPct: cfg.runnerStopFloorFraction * 100,
                runnerTrailDropPct: cfg.runnerTrailDropFraction * 100,
                runnerTp2Pct: cfg.runnerTakeProfitFraction * 100,
                openCount: openCountNow,
                maxConcurrent: cfg.maxConcurrent
              }), {
                replyMarkup: buildExitKeyboard({
                  mode: 'SHADOW',
                  reason: 'TARGET',
                  mint: pos.mint,
                  holdMs,
                  returnPct,
                  pnlUsd: lockedPnlUsd,
                  pnlSol: lockedPnlSol,
                  dailyPnlUsd: this.stats.dailyPnlUsd,
                  cumulativePnlUsd: this.stats.cumulativePnlUsd,
                  openCount: openCountNow,
                  maxConcurrent: cfg.maxConcurrent
                })
              });
              continue;
            }
          }
          exitReason = 'TARGET';
        } else if (checkMs >= pos.deadlineMs) {
          exitReason = 'MAX_HOLD';
        } else if (
          cfg.stagnationHoldMs > 0 &&
          holdMs >= cfg.stagnationHoldMs &&
          (peakReturnPct / 100) < cfg.stagnationMaxPeakFraction &&
          netFraction < cfg.stagnationMaxReturnFraction
        ) {
          exitReason = 'TIME_STOP';
        }
      }

      if (exitReason !== null) {
        closedCount++;
        await this.closePosition(
          updatedPos,
          exitReason,
          outcome.quote.outAmountRaw,
          outcome.quote.priceImpactBps,
          checkMs,
          remaining.length
        );
      } else {
        remaining.push({
          ...updatedPos,
          consecutiveNoRoute: 0
        });
      }
    }

    this.openPositions = remaining;
    await this.persist();
    return closedCount;
  }

  private async closePosition(
    pos: OpenShadowPosition,
    reason: ShadowExitReason,
    exitSolLamports: string,
    exitImpactBps: number | null,
    closedAtMs: number,
    remainingOpenGuess: number
  ): Promise<void> {
    const bankedLamports = BigInt(pos.realizedSolLamports ?? '0');
    const totalExitSolLamports = (bankedLamports + BigInt(exitSolLamports)).toString();
    const inLamports = Number(pos.entrySolLamports);
    const outLamports = Number(totalExitSolLamports);
    const netFraction = inLamports > 0 ? (outLamports - inLamports) / inLamports : -1;
    const returnPct = netFraction * 100;
    const pnlUsd = pos.entryUsd * netFraction;
    const holdMs = Math.max(0, closedAtMs - pos.openedAtMs);
    const peakReturnPct = Math.max(pos.peakReturnPct, returnPct);
    const troughReturnPct = Math.min(pos.troughReturnPct, returnPct);
    const peakAtMs = returnPct > pos.peakReturnPct ? closedAtMs : (pos.peakAtMs ?? pos.openedAtMs);
    const troughAtMs = returnPct < pos.troughReturnPct ? closedAtMs : (pos.troughAtMs ?? pos.openedAtMs);
    const returnAt5mPct = pos.returnAt5mPct !== undefined
      ? pos.returnAt5mPct
      : (reason !== 'RUG_NO_ROUTE' && holdMs >= 5 * 60_000 ? +returnPct.toFixed(4) : null);
    const returnAt15mPct = pos.returnAt15mPct !== undefined
      ? pos.returnAt15mPct
      : (reason !== 'RUG_NO_ROUTE' && holdMs >= 15 * 60_000 ? +returnPct.toFixed(4) : null);
    const pathTelemetry: PathTelemetry = {
      timeToPeakMs: Math.max(0, peakAtMs - pos.openedAtMs),
      timeToTroughMs: Math.max(0, troughAtMs - pos.openedAtMs),
      returnAt5mPct,
      returnAt15mPct
    };

    this.rollUtcDay(closedAtMs);
    this.stats.tradesTotal++;
    if (pnlUsd > 0) this.stats.winsTotal++;
    else this.stats.lossesTotal++;
    this.stats.dailyPnlUsd += pnlUsd;
    this.stats.cumulativePnlUsd += pnlUsd;

    const trade: ClosedShadowTrade = {
      v: 1,
      mode: 'SHADOW',
      id: pos.id,
      mint: pos.mint,
      pool: pos.pool,
      router: pos.router,
      openedAt: new Date(pos.openedAtMs).toISOString(),
      closedAt: new Date(closedAtMs).toISOString(),
      holdMs,
      exitReason: reason,
      entryLiquidityUsd: pos.entryLiquidityUsd,
      entrySolLamports: pos.entrySolLamports,
      exitSolLamports: totalExitSolLamports,
      entryUsd: +pos.entryUsd.toFixed(4),
      pnlUsd: +pnlUsd.toFixed(4),
      returnPct: +returnPct.toFixed(4),
      peakReturnPct: +peakReturnPct.toFixed(4),
      troughReturnPct: +troughReturnPct.toFixed(4),
      entryImpactBps: pos.entryImpactBps,
      exitImpactBps,
      ...(pos.entryTelemetry ? { entryTelemetry: pos.entryTelemetry } : {}),
      pathTelemetry,
      ...(pos.partialExited ? {
        partialExited: true,
        partialRealizedSolLamports: bankedLamports.toString()
      } : {})
    };

    const pnlSol = inLamports > 0 ? (outLamports - inLamports) / 1_000_000_000 : -pos.entrySol;
    await this.deps.persistence.appendTrade(trade);
    await this.deps.persistence.onEvent?.({
      mode: 'shadow-exit',
      id: trade.id,
      mint: trade.mint,
      exitReason: trade.exitReason,
      holdMs: trade.holdMs,
      returnPct: +trade.returnPct.toFixed(2),
      pnlUsd: +trade.pnlUsd.toFixed(2),
      pnlSol: +pnlSol.toFixed(6),
      dailyPnlUsd: +this.stats.dailyPnlUsd.toFixed(2),
      cumulativePnlUsd: +this.stats.cumulativePnlUsd.toFixed(2)
    });

    const exitData = {
      mode: 'SHADOW' as const,
      reason: trade.exitReason,
      mint: trade.mint,
      holdMs: trade.holdMs,
      returnPct: trade.returnPct,
      pnlUsd: trade.pnlUsd,
      pnlSol,
      dailyPnlUsd: this.stats.dailyPnlUsd,
      cumulativePnlUsd: this.stats.cumulativePnlUsd,
      openCount: remainingOpenGuess,
      maxConcurrent: this.deps.config.maxConcurrent
    };
    await this.notifySafe(formatExitMessage(exitData), {
      replyMarkup: buildExitKeyboard(exitData)
    });

    // Evaluate hard loss caps after realizing PnL.
    if (!this.killSwitch.active) {
      if (this.stats.cumulativePnlUsd <= -this.deps.config.maxCumulativeLossUsd) {
        this.killSwitch = {
          active: true,
          reason: 'CUMULATIVE_LOSS_CAP',
          triggeredAt: new Date(closedAtMs).toISOString()
        };
        await this.notifySafe(formatAlertMessage('AUTO KILL-SWITCH AKTIF (CUMULATIVE LOSS)', [
          `Total PnL: $${this.stats.cumulativePnlUsd.toFixed(2)} (limit -$${this.deps.config.maxCumulativeLossUsd.toFixed(2)})`,
          'Entry baru dihentikan otomatis sampai ditinjau manusia.'
        ]));
      } else if (this.stats.dailyPnlUsd <= -this.deps.config.maxDailyLossUsd) {
        this.killSwitch = {
          active: true,
          reason: 'DAILY_LOSS_CAP',
          triggeredAt: new Date(closedAtMs).toISOString()
        };
        await this.notifySafe(formatAlertMessage('DAILY LOSS CAP AKTIF', [
          `Today PnL: $${this.stats.dailyPnlUsd.toFixed(2)} (limit -$${this.deps.config.maxDailyLossUsd.toFixed(2)})`,
          'Entry baru dijeda sampai pergantian hari UTC.'
        ]));
      }
    }
  }
}
