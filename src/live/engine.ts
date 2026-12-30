import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { validSolanaAddress } from '../core/address.ts';
import type { AuthorityLookupPort, LiquidityLookupPort } from '../shadow/engine.ts';
import { WSOL_MINT, type JupiterQuotePort } from '../providers/jupiter/swap-v2.ts';
import type { WalletTxRpcPort } from '../providers/solana/tx-rpc.ts';
import type { BurnerSigner } from '../wallet/burner.ts';
import {
  deriveRetryExclusion, isRetryableProgramFailure, validateAndSignSwapOrder,
  type JupiterExecutionPort, type SwapGuardLimits
} from '../execution/jupiter/swap-v2-exec.ts';
import {
  buildEntryKeyboard, buildExitKeyboard, formatAlertMessage, formatEntryMessage,
  formatExitMessage, formatPartialExitMessage, type NotificationPort, type SendMessageOptions,
  type TradeExitReason
} from '../notifications/telegram.ts';

export type LiveConfig = Readonly<{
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
  maxPositionUsdCeiling: number;
  minSolReserveLamports: bigint;
  entrySlippageBps: number;
  exitSlippageBps: number;
  stopExitSlippageBps: number;
  maxEntryImpactBps: number;
  maxExitImpactBps: number;
  maxFeeLamports: number;
  allowGasless: boolean;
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
  maxExecutionFailures: number;
  rugNoRouteConfirmPolls: number;
}>;

export const DEFAULT_LIVE_CONFIG: LiveConfig = Object.freeze({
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
  maxPositionUsdCeiling: 10,
  minSolReserveLamports: 20_000_000n, // 0.02 SOL always kept for gas/rent/exits
  entrySlippageBps: 250,
  exitSlippageBps: 350,
  stopExitSlippageBps: 1_500, // allow wider slippage on STOP to ensure fast exit
  maxEntryImpactBps: 500,
  maxExitImpactBps: 2_500,
  maxFeeLamports: 5_000_000, // 0.005 SOL hard cap per swap
  allowGasless: true,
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
  maxExecutionFailures: 2,
  rugNoRouteConfirmPolls: 3
});

export type LivePendingCandidate = Readonly<{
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

export type OpenLivePosition = Readonly<{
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
  entryTxSignature: string;
  peakReturnPct: number;
  troughReturnPct: number;
  lastReturnPct: number;
  lastCheckedAtMs: number;
  consecutiveNoRoute: number;
  slRatcheted?: boolean;
  partialExited?: boolean;
  remainingTokensRaw?: string;
  remainingEntrySolLamports?: string;
  realizedSolLamports?: string;
  partialExitTxSignature?: string;
}>;

export type LiveExitReason = TradeExitReason;

export type ClosedLiveTrade = Readonly<{
  v: 1;
  mode: 'LIVE';
  id: string;
  mint: string;
  pool: string;
  router: string;
  openedAt: string;
  closedAt: string;
  holdMs: number;
  exitReason: LiveExitReason;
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
  entryTxSignature: string;
  exitTxSignature: string | null;
  unresolved: boolean;
  partialExited?: boolean;
  partialRealizedSolLamports?: string;
  partialExitTxSignature?: string;
}>;

export type LiveStats = Readonly<{
  utcDay: string;
  dailyPnlUsd: number;
  cumulativePnlUsd: number;
  tradesTotal: number;
  winsTotal: number;
  lossesTotal: number;
  executionFailures: number;
  skippedTotal: number;
  skipReasons: Readonly<Record<string, number>>;
}>;

export type LiveKillSwitch = Readonly<{
  active: boolean;
  reason: string | null;
  triggeredAt: string | null;
}>;

export type LiveStateDocument = Readonly<{
  schemaVersion: 1;
  updatedAt: string;
  journalOffsetBytes: number;
  seenMints: readonly string[];
  pending: readonly LivePendingCandidate[];
  openPositions: readonly OpenLivePosition[];
  unresolvedOrder: Readonly<{
    side: 'BUY' | 'SELL';
    mint: string;
    at: string;
    reason: string;
  }> | null;
  stats: LiveStats;
  killSwitch: LiveKillSwitch;
}>;

export interface LivePersistence {
  saveState(state: LiveStateDocument): Promise<void>;
  appendTrade(trade: ClosedLiveTrade): Promise<void>;
  onEvent?(event: Record<string, unknown>): void | Promise<void>;
}

export type LiveEngineDeps = Readonly<{
  config: LiveConfig;
  signer: BurnerSigner;
  authorities: AuthorityLookupPort;
  liquidity: LiquidityLookupPort;
  quoteClient: JupiterQuotePort;
  executor: JupiterExecutionPort;
  rpc: WalletTxRpcPort;
  notifier: NotificationPort;
  persistence: LivePersistence;
  isEntryPaused?: () => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}>;

const MAX_SEEN_MINTS = 5_000;

function utcDayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function initialLiveState(
  nowMs: number,
  journalOffsetBytes = 0,
  initialSeen: readonly string[] = []
): LiveStateDocument {
  return {
    schemaVersion: 1,
    updatedAt: new Date(nowMs).toISOString(),
    journalOffsetBytes,
    seenMints: initialSeen.slice(-MAX_SEEN_MINTS),
    pending: [],
    openPositions: [],
    unresolvedOrder: null,
    stats: {
      utcDay: utcDayOf(nowMs),
      dailyPnlUsd: 0,
      cumulativePnlUsd: 0,
      tradesTotal: 0,
      winsTotal: 0,
      lossesTotal: 0,
      executionFailures: 0,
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

export async function readLiveState(path: string): Promise<LiveStateDocument | null> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error('Unable to read live state file');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Invalid live state JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid live state schema');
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
    throw new Error('Invalid live state schema');
  }
  return parsed as LiveStateDocument;
}

export async function writeLiveState(path: string, state: LiveStateDocument): Promise<void> {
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

export async function appendLiveTrade(path: string, trade: ClosedLiveTrade): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(trade)}\n`, { encoding: 'utf8', mode: 0o600 });
}

export class LiveTraderEngine {
  private readonly deps: LiveEngineDeps;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private seenSet: Set<string>;
  private seenQueue: string[];
  private pending: LivePendingCandidate[];
  private openPositions: OpenLivePosition[];
  private unresolvedOrder: LiveStateDocument['unresolvedOrder'];
  private journalOffsetBytes: number;
  private stats: {
    utcDay: string;
    dailyPnlUsd: number;
    cumulativePnlUsd: number;
    tradesTotal: number;
    winsTotal: number;
    lossesTotal: number;
    executionFailures: number;
    skippedTotal: number;
    skipReasons: Record<string, number>;
  };
  private killSwitch: LiveKillSwitch;

  constructor(deps: LiveEngineDeps, restored: LiveStateDocument) {
    if (deps.config.positionUsd <= 0 || deps.config.positionUsd > deps.config.maxPositionUsdCeiling) {
      throw new Error(`Live positionUsd exceeds safety ceiling ($${deps.config.maxPositionUsdCeiling})`);
    }
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.journalOffsetBytes = restored.journalOffsetBytes;
    this.seenQueue = [...restored.seenMints].slice(-MAX_SEEN_MINTS);
    this.seenSet = new Set(this.seenQueue);
    this.pending = [...restored.pending];
    this.openPositions = [...restored.openPositions];
    this.unresolvedOrder = restored.unresolvedOrder ? { ...restored.unresolvedOrder } : null;
    this.stats = {
      utcDay: restored.stats.utcDay,
      dailyPnlUsd: restored.stats.dailyPnlUsd,
      cumulativePnlUsd: restored.stats.cumulativePnlUsd,
      tradesTotal: restored.stats.tradesTotal,
      winsTotal: restored.stats.winsTotal,
      lossesTotal: restored.stats.lossesTotal,
      executionFailures: restored.stats.executionFailures,
      skippedTotal: restored.stats.skippedTotal,
      skipReasons: { ...restored.stats.skipReasons }
    };
    this.killSwitch = { ...restored.killSwitch };
  }

  snapshot(): LiveStateDocument {
    const currentMs = this.now();
    this.rollUtcDay(currentMs);
    return {
      schemaVersion: 1,
      updatedAt: new Date(currentMs).toISOString(),
      journalOffsetBytes: this.journalOffsetBytes,
      seenMints: [...this.seenQueue],
      pending: [...this.pending],
      openPositions: [...this.openPositions],
      unresolvedOrder: this.unresolvedOrder ? { ...this.unresolvedOrder } : null,
      stats: { ...this.stats, skipReasons: { ...this.stats.skipReasons } },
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
          await this.sleep(attempt === 0 ? 1_000 : 3_000);
        }
      }
    }
    await this.deps.persistence.onEvent?.({
      mode: 'live-warn',
      reason: 'telegram_send_failed',
      detail: lastError instanceof Error ? lastError.message : 'send_failed'
    });
  }

  private async persist(): Promise<void> {
    await this.deps.persistence.saveState(this.snapshot());
  }

  private async tripKillSwitch(reason: string, details: readonly string[]): Promise<void> {
    const at = new Date(this.now()).toISOString();
    this.killSwitch = { active: true, reason, triggeredAt: at };
    await this.persist();
    await this.notifySafe(formatAlertMessage(`KILL-SWITCH LIVE (${reason})`, details));
  }

  private async recordExecutionFailure(side: 'BUY' | 'SELL', mint: string, reason: string): Promise<void> {
    this.stats.executionFailures++;
    await this.deps.persistence.onEvent?.({
      mode: 'live-exec-failure',
      side,
      mint,
      reason,
      executionFailures: this.stats.executionFailures
    });
    if (!this.killSwitch.active && this.stats.executionFailures >= this.deps.config.maxExecutionFailures) {
      await this.tripKillSwitch('EXECUTION_FAILURES', [
        `Failure count: ${this.stats.executionFailures} (limit ${this.deps.config.maxExecutionFailures})`,
        `Last: ${side} ${mint} (${reason})`,
        'Entry baru dihentikan otomatis sampai ditinjau manusia.'
      ]);
    }
  }

  // Reconciles restored state against on-chain balances before resuming trading.
  async reconcileOnStartup(): Promise<void> {
    if (this.unresolvedOrder && !this.killSwitch.active) {
      await this.tripKillSwitch('UNRESOLVED_ORDER', [
        `Pending unresolved ${this.unresolvedOrder.side} for ${this.unresolvedOrder.mint}`,
        `Reason: ${this.unresolvedOrder.reason}`,
        'Periksa Solscan & saldo burner sebelum menghapus unresolvedOrder.'
      ]);
      return;
    }
    const updated: OpenLivePosition[] = [];
    for (const pos of this.openPositions) {
      try {
        const onChainRaw = await this.deps.rpc.getTokenBalanceRaw(this.deps.signer.publicKey, pos.mint);
        if (onChainRaw <= 0n) {
          await this.deps.persistence.onEvent?.({
            mode: 'live-reconcile-drop',
            mint: pos.mint,
            reason: 'zero_onchain_balance'
          });
          await this.notifySafe(formatAlertMessage('RECONCILE: POSISI KOSONG ON-CHAIN', [
            `Mint: ${pos.mint}`,
            'Saldo token di burner = 0; dihapus dari daftar posisi aktif.'
          ]));
          continue;
        }
        updated.push({ ...pos, entryTokensRaw: onChainRaw.toString() });
      } catch {
        // Keep the position untouched if RPC is temporarily unavailable.
        updated.push(pos);
      }
    }
    this.openPositions = updated;
    await this.persist();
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
          typeof value.pool !== 'string' || !validSolanaAddress(value.pool)) continue;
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

  private async fetchConfirmedTokenBalance(mint: string, fallbackRaw: string): Promise<string> {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const bal = await this.deps.rpc.getTokenBalanceRaw(this.deps.signer.publicKey, mint);
        if (bal > 0n) return bal.toString();
      } catch {
        // retry shortly
      }
      if (attempt < 3) await this.sleep(1_500);
    }
    return fallbackRaw;
  }

  async processPendingEntries(): Promise<number> {
    const nowMs = this.now();
    this.rollUtcDay(nowMs);
    if (this.pending.length === 0) return 0;

    const ready: LivePendingCandidate[] = [];
    const waiting: LivePendingCandidate[] = [];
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
      if (this.killSwitch.active || this.unresolvedOrder !== null) {
        this.recordSkip(`KILL_SWITCH_${this.killSwitch.reason ?? 'UNRESOLVED'}`);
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

      // 1. Mint & freeze authority revocation check.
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
      if (mintRevoked === false) { this.recordSkip('MINT_AUTHORITY_ACTIVE'); continue; }
      if (freezeRevoked === false) { this.recordSkip('FREEZE_AUTHORITY_ACTIVE'); continue; }
      if (mintRevoked !== true || freezeRevoked !== true) {
        this.recordSkip('AUTHORITY_UNKNOWN');
        continue;
      }

      // 2. Pool liquidity & organic m5 sell-activity check.
      let liquidityUsd: number | null = null;
      let buysM5: number | null = null;
      let sellsM5: number | null = null;
      let sellersM5: number | null = null;
      try {
        if (this.deps.liquidity.fetchPoolEntrySnapshot) {
          const snap = await this.deps.liquidity.fetchPoolEntrySnapshot(candidate.pool);
          liquidityUsd = snap.liquidityUsd;
          buysM5 = snap.telemetry.buysM5 ?? null;
          sellsM5 = snap.telemetry.sellsM5 ?? null;
          sellersM5 = snap.telemetry.sellersM5 ?? null;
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

      // 3. Resolve SOL price and check wallet SOL reserve BEFORE requesting order.
      let solPriceUsd: number;
      try {
        solPriceUsd = await this.deps.quoteClient.solPriceUsd();
      } catch {
        this.recordSkip('SOL_PRICE_UNAVAILABLE');
        continue;
      }
      const lamportsIn = BigInt(Math.max(100_000, Math.round((this.deps.config.positionUsd / solPriceUsd) * 1_000_000_000)));
      let balanceLamports: bigint;
      try {
        balanceLamports = await this.deps.rpc.getBalanceLamports(this.deps.signer.publicKey);
      } catch {
        this.recordSkip('BALANCE_RPC_ERROR');
        continue;
      }
      if (balanceLamports < lamportsIn + this.deps.config.minSolReserveLamports) {
        this.recordSkip('INSUFFICIENT_SOL_RESERVE');
        continue;
      }

      // 4. Request executable Jupiter /swap/v2/order, inspect & sign.
      let orderOutcome;
      try {
        orderOutcome = await this.deps.executor.requestOrder({
          inputMint: WSOL_MINT,
          outputMint: candidate.mint,
          amountRaw: lamportsIn.toString(),
          taker: this.deps.signer.publicKey,
          slippageBps: this.deps.config.entrySlippageBps
        });
      } catch {
        this.recordSkip('JUPITER_BUY_ORDER_ERROR');
        continue;
      }
      if (orderOutcome.status !== 'ok') {
        this.recordSkip(orderOutcome.status === 'no_route' ? 'JUPITER_NO_BUY_ROUTE' : 'JUPITER_CANNOT_BUILD_BUY');
        continue;
      }

      const buyLimits: SwapGuardLimits = {
        maxPriceImpactBps: this.deps.config.maxEntryImpactBps,
        maxSlippageBps: this.deps.config.entrySlippageBps,
        maxFeeLamports: this.deps.config.maxFeeLamports,
        allowGasless: this.deps.config.allowGasless
      };
      let signed;
      try {
        signed = validateAndSignSwapOrder(orderOutcome.order, this.deps.signer, buyLimits);
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'guard_rejected';
        this.recordSkip(msg.includes('price impact') ? 'ENTRY_IMPACT_TOO_HIGH' : 'BUY_GUARD_REJECTED');
        continue;
      }

      // 5. Execute on-chain via Jupiter /swap/v2/execute.
      const exec = await this.deps.executor.executeOrder({
        signedTransactionBase64: signed.signedTransactionBase64,
        requestId: orderOutcome.order.requestId,
        lastValidBlockHeight: orderOutcome.order.lastValidBlockHeight
      });
      if (exec.status === 'UNKNOWN') {
        this.unresolvedOrder = {
          side: 'BUY',
          mint: candidate.mint,
          at: new Date(this.now()).toISOString(),
          reason: exec.reason
        };
        await this.recordExecutionFailure('BUY', candidate.mint, exec.reason);
        await this.tripKillSwitch('UNRESOLVED_ORDER', [
          `BUY ${candidate.mint} status UNKNOWN (${exec.reason})`,
          'Periksa Solscan & saldo burner sebelum restart.'
        ]);
        break;
      }
      if (exec.status === 'FAILED') {
        await this.recordExecutionFailure('BUY', candidate.mint, exec.reason);
        continue;
      }

      const actualInLamports = exec.totalInputAmountRaw !== '0'
        ? exec.totalInputAmountRaw
        : orderOutcome.order.inAmountRaw;
      const fallbackOutRaw = exec.totalOutputAmountRaw !== '0'
        ? exec.totalOutputAmountRaw
        : orderOutcome.order.outAmountRaw;
      const entryTokensRaw = await this.fetchConfirmedTokenBalance(candidate.mint, fallbackOutRaw);
      const openedAtMs = this.now();
      const entrySol = Number(actualInLamports) / 1_000_000_000;
      const entryUsd = entrySol * solPriceUsd;

      const position: OpenLivePosition = {
        id: `live:${candidate.mint}:${openedAtMs}`,
        mint: candidate.mint,
        pool: candidate.pool,
        router: orderOutcome.order.router,
        openedAtMs,
        deadlineMs: openedAtMs + this.deps.config.maxHoldMs,
        entryLiquidityUsd: liquidityUsd,
        entrySolLamports: actualInLamports,
        entrySol,
        entryUsd,
        entrySolPriceUsd: solPriceUsd,
        entryTokensRaw,
        entryImpactBps: orderOutcome.order.priceImpactBps,
        entryTxSignature: exec.signature,
        peakReturnPct: 0,
        troughReturnPct: 0,
        lastReturnPct: 0,
        lastCheckedAtMs: openedAtMs,
        consecutiveNoRoute: 0
      };
      this.openPositions.push(position);
      opened++;
      await this.persist();
      await this.deps.persistence.onEvent?.({
        mode: 'live-entry',
        id: position.id,
        mint: position.mint,
        tx: exec.signature,
        entryLiquidityUsd: Math.round(liquidityUsd),
        entryUsd: +entryUsd.toFixed(2),
        entrySol: +entrySol.toFixed(5),
        entryTokensRaw
      });
      const entryData = {
        mode: 'LIVE' as const,
        mint: position.mint,
        pool: position.pool,
        liquidityUsd,
        solAmount: entrySol,
        usdAmount: entryUsd,
        priceImpactBps: position.entryImpactBps,
        router: position.router,
        openCount: this.openPositions.length,
        maxConcurrent: this.deps.config.maxConcurrent,
        walletPublicKey: this.deps.signer.publicKey,
        txSignature: exec.signature
      };
      await this.notifySafe(formatEntryMessage(entryData), {
        replyMarkup: buildEntryKeyboard(entryData)
      });
    }

    await this.persist();
    return opened;
  }

  private async executeLiveSellSwap(
    pos: OpenLivePosition,
    sellTokensRaw: string,
    sellSlippageBps: number
  ): Promise<
    | Readonly<{ status: 'confirmed'; priceImpactBps: number | null; outAmountRaw: string; signature: string; totalOutputAmountRaw: string }>
    | Readonly<{ status: 'unknown' }>
    | Readonly<{ status: 'failed'; reason: string }>
  > {
    const sellLimits: SwapGuardLimits = {
      maxPriceImpactBps: this.deps.config.maxExitImpactBps,
      maxSlippageBps: sellSlippageBps,
      maxFeeLamports: this.deps.config.maxFeeLamports,
      allowGasless: this.deps.config.allowGasless
    };

    let excludeDexes: readonly string[] = [];
    let excludeRouters: readonly string[] = [];
    let sellFailureReason = 'sell_failed';

    for (let attempt = 1; attempt <= 2; attempt++) {
      let sellOrder;
      try {
        sellOrder = await this.deps.executor.requestOrder({
          inputMint: pos.mint,
          outputMint: WSOL_MINT,
          amountRaw: sellTokensRaw,
          taker: this.deps.signer.publicKey,
          slippageBps: sellSlippageBps,
          ...(excludeDexes.length > 0 ? { excludeDexes } : {}),
          ...(excludeRouters.length > 0 ? { excludeRouters } : {})
        });
      } catch {
        if (attempt === 1) sellFailureReason = 'order_transport_error';
        break;
      }
      if (sellOrder.status !== 'ok') {
        if (attempt === 1) sellFailureReason = sellOrder.status;
        break;
      }

      let signedSell;
      try {
        signedSell = validateAndSignSwapOrder(sellOrder.order, this.deps.signer, sellLimits);
      } catch (error) {
        sellFailureReason = error instanceof Error ? error.message : 'sell_guard_rejected';
        break;
      }

      const execSell = await this.deps.executor.executeOrder({
        signedTransactionBase64: signedSell.signedTransactionBase64,
        requestId: sellOrder.order.requestId,
        lastValidBlockHeight: sellOrder.order.lastValidBlockHeight
      });

      if (execSell.status === 'UNKNOWN') {
        this.unresolvedOrder = {
          side: 'SELL',
          mint: pos.mint,
          at: new Date(this.now()).toISOString(),
          reason: execSell.reason
        };
        await this.recordExecutionFailure('SELL', pos.mint, execSell.reason);
        await this.tripKillSwitch('UNRESOLVED_ORDER', [
          `SELL ${pos.mint} status UNKNOWN (${execSell.reason})`,
          'Periksa Solscan & saldo burner sebelum restart.'
        ]);
        return { status: 'unknown' };
      }
      if (execSell.status === 'CONFIRMED') {
        return {
          status: 'confirmed',
          priceImpactBps: sellOrder.order.priceImpactBps,
          outAmountRaw: sellOrder.order.outAmountRaw,
          signature: execSell.signature,
          totalOutputAmountRaw: execSell.totalOutputAmountRaw
        };
      }

      sellFailureReason = execSell.reason;
      if (attempt === 1 && isRetryableProgramFailure(execSell)) {
        const nextExclusions = deriveRetryExclusion(sellOrder.order, excludeDexes, excludeRouters);
        if (nextExclusions) {
          excludeDexes = nextExclusions.excludeDexes;
          excludeRouters = nextExclusions.excludeRouters;
          await this.deps.persistence.onEvent?.({
            mode: 'live-sell-retry',
            mint: pos.mint,
            code: execSell.code,
            excludeDexes,
            excludeRouters
          });
          continue;
        }
      }
      break;
    }

    return { status: 'failed', reason: sellFailureReason };
  }

  async pollOpenPositions(): Promise<number> {
    if (this.openPositions.length === 0) return 0;
    const remaining: OpenLivePosition[] = [];
    let closedCount = 0;

    const cfg = this.deps.config;
    for (const pos of this.openPositions) {
      const activeTokensRaw = pos.remainingTokensRaw ?? pos.entryTokensRaw;
      let quoteOutcome;
      try {
        quoteOutcome = await this.deps.quoteClient.quoteOrder({
          inputMint: pos.mint,
          outputMint: WSOL_MINT,
          amountRaw: activeTokensRaw,
          slippageBps: cfg.exitSlippageBps
        });
      } catch {
        remaining.push(pos);
        continue;
      }

      const checkMs = this.now();
      this.rollUtcDay(checkMs);

      if (quoteOutcome.status === 'no_route') {
        const misses = pos.consecutiveNoRoute + 1;
        if (misses >= cfg.rugNoRouteConfirmPolls) {
          closedCount++;
          await this.recordClosedTrade(pos, 'RUG_NO_ROUTE', '0', null, null, true, checkMs, remaining.length);
          continue;
        }
        remaining.push({ ...pos, consecutiveNoRoute: misses, lastCheckedAtMs: checkMs });
        continue;
      }

      const outLamports = Number(quoteOutcome.quote.outAmountRaw);
      const remInLamports = Number(pos.remainingEntrySolLamports ?? pos.entrySolLamports);
      const netFraction = remInLamports > 0 ? (outLamports - remInLamports) / remInLamports : -1;
      const returnPct = netFraction * 100;
      const holdMs = Math.max(0, checkMs - pos.openedAtMs);
      const peakReturnPct = Math.max(pos.peakReturnPct, returnPct);
      const troughReturnPct = Math.min(pos.troughReturnPct, returnPct);
      const nowRatcheted = pos.partialExited === true ||
        pos.slRatcheted === true ||
        (cfg.ratchetActivateFraction > 0 && (peakReturnPct / 100) >= cfg.ratchetActivateFraction);
      const updatedPos: OpenLivePosition = {
        ...pos,
        peakReturnPct,
        troughReturnPct,
        ...(nowRatcheted ? { slRatcheted: true } : {}),
        lastReturnPct: returnPct,
        lastCheckedAtMs: checkMs
      };

      let exitReason: LiveExitReason | null = null;
      let wantsPartialExit = false;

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
            wantsPartialExit = true;
          } else {
            exitReason = 'TARGET';
          }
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

      if (wantsPartialExit) {
        let actualBal = BigInt(activeTokensRaw);
        try {
          const bal = await this.deps.rpc.getTokenBalanceRaw(this.deps.signer.publicKey, pos.mint);
          if (bal > 0n) actualBal = bal;
        } catch {
          // fallback to tracked activeTokensRaw
        }
        const bps = BigInt(Math.round(cfg.partialExitFraction * 10_000));
        const soldTokens = (actualBal * bps) / 10_000n;
        const estLeftTokens = actualBal - soldTokens;
        const totalCost = BigInt(pos.remainingEntrySolLamports ?? pos.entrySolLamports);
        const soldCost = actualBal > 0n ? (totalCost * soldTokens) / actualBal : 0n;
        const leftCost = totalCost - soldCost;
        if (soldTokens > 0n && estLeftTokens > 0n && leftCost > 0n) {
          const swap = await this.executeLiveSellSwap(pos, soldTokens.toString(), cfg.exitSlippageBps);
          if (swap.status === 'unknown') {
            remaining.push(pos);
            continue;
          }
          if (swap.status === 'failed') {
            await this.recordExecutionFailure('SELL', pos.mint, swap.reason);
            remaining.push(updatedPos);
            continue;
          }
          const partialOutStr = swap.totalOutputAmountRaw !== '0' ? swap.totalOutputAmountRaw : swap.outAmountRaw;
          const partialOut = BigInt(partialOutStr);
          let leftTokens = estLeftTokens;
          try {
            const postBal = await this.deps.rpc.getTokenBalanceRaw(this.deps.signer.publicKey, pos.mint);
            if (postBal > 0n) leftTokens = postBal;
          } catch {
            // fallback to estLeftTokens
          }
          if (leftTokens > 0n) {
            const nextRealized = (BigInt(pos.realizedSolLamports ?? '0') + partialOut).toString();
            const lockedPnlSol = Number(partialOut - soldCost) / 1_000_000_000;
            const lockedPnlUsd = lockedPnlSol * pos.entrySolPriceUsd;
            const soldPct = Math.round(cfg.partialExitFraction * 100);
            remaining.push({
              ...updatedPos,
              slRatcheted: true,
              partialExited: true,
              remainingTokensRaw: leftTokens.toString(),
              remainingEntrySolLamports: leftCost.toString(),
              realizedSolLamports: nextRealized,
              partialExitTxSignature: swap.signature,
              consecutiveNoRoute: 0
            });
            await this.deps.persistence.onEvent?.({
              mode: 'live-partial-exit',
              id: pos.id,
              mint: pos.mint,
              tx: swap.signature,
              soldPct,
              returnPct: +returnPct.toFixed(2),
              lockedPnlUsd: +lockedPnlUsd.toFixed(2),
              lockedPnlSol: +lockedPnlSol.toFixed(6),
              remainingTokensRaw: leftTokens.toString()
            });
            const openCountNow = Math.max(remaining.length, this.openPositions.length - closedCount);
            await this.notifySafe(formatPartialExitMessage({
              mode: 'LIVE',
              mint: pos.mint,
              soldPct,
              triggerReturnPct: returnPct,
              lockedPnlUsd,
              lockedPnlSol,
              runnerFloorPct: cfg.runnerStopFloorFraction * 100,
              runnerTrailDropPct: cfg.runnerTrailDropFraction * 100,
              runnerTp2Pct: cfg.runnerTakeProfitFraction * 100,
              openCount: openCountNow,
              maxConcurrent: cfg.maxConcurrent,
              txSignature: swap.signature
            }), {
              replyMarkup: buildExitKeyboard({
                mode: 'LIVE',
                reason: 'TARGET',
                mint: pos.mint,
                holdMs,
                returnPct,
                pnlUsd: lockedPnlUsd,
                pnlSol: lockedPnlSol,
                dailyPnlUsd: this.stats.dailyPnlUsd,
                cumulativePnlUsd: this.stats.cumulativePnlUsd,
                openCount: openCountNow,
                maxConcurrent: cfg.maxConcurrent,
                txSignature: swap.signature
              })
            });
            continue;
          }
          closedCount++;
          await this.recordClosedTrade(
            updatedPos,
            'TARGET',
            partialOutStr,
            swap.priceImpactBps,
            swap.signature,
            false,
            this.now(),
            remaining.length
          );
          continue;
        }
        exitReason = 'TARGET';
      }

      if (exitReason === null) {
        remaining.push({
          ...updatedPos,
          consecutiveNoRoute: 0
        });
        continue;
      }

      const sellSlippage = exitReason === 'STOP' || exitReason === 'RATCHET_STOP' || exitReason === 'RUNNER_STOP'
        ? cfg.stopExitSlippageBps
        : cfg.exitSlippageBps;

      // Refresh exact remaining on-chain balance before selling when possible.
      let sellTokensRaw = activeTokensRaw;
      try {
        const bal = await this.deps.rpc.getTokenBalanceRaw(this.deps.signer.publicKey, pos.mint);
        if (bal > 0n) sellTokensRaw = bal.toString();
      } catch {
        // fallback to tracked activeTokensRaw
      }

      const swap = await this.executeLiveSellSwap(pos, sellTokensRaw, sellSlippage);
      if (swap.status === 'unknown') {
        remaining.push(updatedPos);
        continue;
      }
      if (swap.status === 'failed') {
        await this.recordExecutionFailure('SELL', pos.mint, swap.reason);
        remaining.push(updatedPos);
        continue;
      }

      const exitLamports = swap.totalOutputAmountRaw !== '0'
        ? swap.totalOutputAmountRaw
        : swap.outAmountRaw;
      closedCount++;
      await this.recordClosedTrade(
        updatedPos,
        exitReason,
        exitLamports,
        swap.priceImpactBps,
        swap.signature,
        false,
        this.now(),
        remaining.length
      );
    }

    this.openPositions = remaining;
    await this.persist();
    return closedCount;
  }

  private async recordClosedTrade(
    pos: OpenLivePosition,
    reason: LiveExitReason,
    exitSolLamports: string,
    exitImpactBps: number | null,
    exitTxSignature: string | null,
    unresolved: boolean,
    closedAtMs: number,
    remainingOpenCount: number
  ): Promise<void> {
    const bankedLamports = BigInt(pos.realizedSolLamports ?? '0');
    const totalExitSolLamports = (bankedLamports + BigInt(exitSolLamports)).toString();
    const inLamports = Number(pos.entrySolLamports);
    const outLamports = Number(totalExitSolLamports);
    const netFraction = inLamports > 0 ? (outLamports - inLamports) / inLamports : -1;
    const returnPct = netFraction * 100;
    const pnlUsd = pos.entryUsd * netFraction;

    this.rollUtcDay(closedAtMs);
    this.stats.tradesTotal++;
    if (pnlUsd > 0) this.stats.winsTotal++;
    else this.stats.lossesTotal++;
    this.stats.dailyPnlUsd += pnlUsd;
    this.stats.cumulativePnlUsd += pnlUsd;

    const trade: ClosedLiveTrade = {
      v: 1,
      mode: 'LIVE',
      id: pos.id,
      mint: pos.mint,
      pool: pos.pool,
      router: pos.router,
      openedAt: new Date(pos.openedAtMs).toISOString(),
      closedAt: new Date(closedAtMs).toISOString(),
      holdMs: Math.max(0, closedAtMs - pos.openedAtMs),
      exitReason: reason,
      entryLiquidityUsd: pos.entryLiquidityUsd,
      entrySolLamports: pos.entrySolLamports,
      exitSolLamports: totalExitSolLamports,
      entryUsd: +pos.entryUsd.toFixed(4),
      pnlUsd: +pnlUsd.toFixed(4),
      returnPct: +returnPct.toFixed(4),
      peakReturnPct: +Math.max(pos.peakReturnPct, returnPct).toFixed(4),
      troughReturnPct: +Math.min(pos.troughReturnPct, returnPct).toFixed(4),
      entryImpactBps: pos.entryImpactBps,
      exitImpactBps,
      entryTxSignature: pos.entryTxSignature,
      exitTxSignature,
      unresolved,
      ...(pos.partialExited ? {
        partialExited: true,
        partialRealizedSolLamports: bankedLamports.toString(),
        ...(pos.partialExitTxSignature ? { partialExitTxSignature: pos.partialExitTxSignature } : {})
      } : {})
    };

    const pnlSol = inLamports > 0 ? (outLamports - inLamports) / 1_000_000_000 : -pos.entrySol;
    await this.deps.persistence.appendTrade(trade);
    await this.deps.persistence.onEvent?.({
      mode: 'live-exit',
      id: trade.id,
      mint: trade.mint,
      exitReason: trade.exitReason,
      tx: exitTxSignature,
      returnPct: +trade.returnPct.toFixed(2),
      pnlUsd: +trade.pnlUsd.toFixed(2),
      pnlSol: +pnlSol.toFixed(6),
      unresolved
    });
    const exitData = {
      mode: 'LIVE' as const,
      reason: trade.exitReason,
      mint: trade.mint,
      holdMs: trade.holdMs,
      returnPct: trade.returnPct,
      pnlUsd: trade.pnlUsd,
      pnlSol,
      dailyPnlUsd: this.stats.dailyPnlUsd,
      cumulativePnlUsd: this.stats.cumulativePnlUsd,
      openCount: remainingOpenCount,
      maxConcurrent: this.deps.config.maxConcurrent,
      txSignature: exitTxSignature
    };
    await this.notifySafe(formatExitMessage(exitData), {
      replyMarkup: buildExitKeyboard(exitData)
    });

    if (!this.killSwitch.active) {
      if (this.stats.cumulativePnlUsd <= -this.deps.config.maxCumulativeLossUsd) {
        await this.tripKillSwitch('CUMULATIVE_LOSS_CAP', [
          `Total PnL: $${this.stats.cumulativePnlUsd.toFixed(2)} (limit -$${this.deps.config.maxCumulativeLossUsd.toFixed(2)})`,
          'Entry baru dihentikan otomatis sampai ditinjau manusia.'
        ]);
      } else if (this.stats.dailyPnlUsd <= -this.deps.config.maxDailyLossUsd) {
        await this.tripKillSwitch('DAILY_LOSS_CAP', [
          `Today PnL: $${this.stats.dailyPnlUsd.toFixed(2)} (limit -$${this.deps.config.maxDailyLossUsd.toFixed(2)})`,
          'Entry baru dijeda sampai pergantian hari UTC.'
        ]);
      }
    }
  }
}
