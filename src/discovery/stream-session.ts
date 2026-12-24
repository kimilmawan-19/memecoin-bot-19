import { DiscoveryIndex, type DiscoveryBatch, type DiscoveryEvent } from './events.ts';
import { parseDiscoveryTransaction, PUMP_PROGRAM, PUMPSWAP_PROGRAM, RAYDIUM_CPMM_PROGRAM } from './parse-transaction.ts';
import { estimateReconcileCredits, type ReconcileResult } from './reconcile.ts';
import type { AbandonedRange, DiscoveryCheckpointV3, DiscoveryProgramSchema } from './cursor-store.ts';
import type { CreditBudget } from './credit-ledger.ts';
import { SOLANA_MAINNET_GENESIS_HASH } from '../providers/solana/helius-readonly.ts';
import type {
  ParsedStreamNotification, ParsedStreamsFilter, ProgramDescription
} from '../providers/solana/parsed-streams.ts';

export interface StreamClientPort {
  connect(): Promise<void>;
  subscribe(filter: ParsedStreamsFilter, program: string): Promise<number>;
  onNotification(handler: (notification: ParsedStreamNotification) => void): void;
  onClose(handler: (code: number) => void): void;
  onFault(handler: (error: Error) => void): void;
  close(): void;
  describeProgram(program: string): Promise<ProgramDescription>;
  keepalivePending?(): boolean;
}

export type StreamAuditResult = Readonly<{
  fromSlot: number;
  toSlot: number;
  events: number;
  observed: number;
}>;

export interface StreamSessionOptions {
  checkpoint: DiscoveryCheckpointV3 | null;
  verify: (signature: string) => Promise<unknown | null>;
  finalizedSlot: () => Promise<number>;
  reconcile: (fromSlot: number, toSlot: number) => Promise<ReconcileResult>;
  writeCheckpoint: (checkpoint: DiscoveryCheckpointV3) => Promise<void>;
  onBatch: (batch: DiscoveryBatch, context: Readonly<{
    committedSlot: number;
    observedSlot: number;
    source: 'live' | 'reconcile';
  }>) => void | Promise<void>;
  onError: (error: Error) => void;
  auditReconcile?: (fromSlot: number, toSlot: number) => Promise<ReconcileResult>;
  onAudit?: (result: StreamAuditResult) => void | Promise<void>;
  now?: () => Date;
  sleep?: (milliseconds: number) => Promise<void>;
  maxGapSlots?: number;
  maxGapCredits?: number;
  pageLimit?: number;
  indexCapacity?: number;
  maxVerifyAttempts?: number;
  auditSlots?: number;
  auditLagSlots?: number;
  autoReconnect?: boolean;
  maxReconnectAttempts?: number;
  backupClient?: StreamClientPort | null;
  backupReconnectDelayMs?: number;
  scope?: 'all' | 'graduated';
  budget?: CreditBudget;
  maxConsecutiveDiscards?: number;
  skipProgramCatalog?: boolean;
}

type Hint = Readonly<{
  signature: string;
  slot: number;
  program: string;
  instructionName: string;
}>;

const PUMP_REQUIRED = ['create', 'create_v2'] as const;
const RAYDIUM_REQUIRED = ['initialize', 'initialize_with_permission'] as const;
const PUMP_OPTIONAL_MIGRATIONS = ['migrate', 'migrate_v2'] as const;

export class DiscoveryStreamSession {
  private readonly client: StreamClientPort;
  private readonly options: StreamSessionOptions;
  private readonly index: DiscoveryIndex;
  private readonly now: () => Date;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly hints = new Map<string, Hint>();
  private readonly descriptions = new Map<string, ProgramDescription>();
  private readonly observedEvents = new Map<string, Readonly<{ slot: number; kind: DiscoveryEvent['kind'] }>>();
  private readonly auditSlots: number;
  private readonly auditLagSlots: number;
  private committedSlot: number;
  private auditFloorSlot: number;
  private observedSlot: number;
  private lastWrittenSlot: number;
  private connected = false;
  private paused = true;
  private draining = false;
  private stopped = false;
  private reconnecting = false;
  private reconnectAttempt = 0;
  private gapBudgetExceeded = false;
  private lastCloseCode: number | null = null;
  private readonly closeCounts = new Map<string, number>();
  private gapScans = 0;
  private gapCredits = 0;
  private readonly maxReconnectAttempts: number;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly backup: StreamClientPort | null;
  private readonly backupReconnectDelayMs: number;
  private backupConnected = false;
  private backupReconnects = 0;
  private backupTimer: ReturnType<typeof setTimeout> | null = null;
  private legacy: DiscoveryCheckpointV3['legacy'];
  private abandonedRanges: AbandonedRange[];
  private lastCommitAt = 0;
  private discardedTotal = 0;
  private consecutiveDiscards = 0;
  private readonly discardCounts = new Map<string, number>();
  private readonly maxConsecutiveDiscards: number;

  constructor(client: StreamClientPort, options: StreamSessionOptions) {
    this.client = client;
    this.backup = options.backupClient ?? null;
    this.backupReconnectDelayMs = options.backupReconnectDelayMs ?? 5_000;
    if (!Number.isInteger(this.backupReconnectDelayMs) ||
        this.backupReconnectDelayMs < 100 || this.backupReconnectDelayMs > 600_000) {
      throw new Error('Invalid backup reconnect delay');
    }
    this.options = options;
    this.index = new DiscoveryIndex(options.indexCapacity ?? 250_000);
    this.now = options.now ?? (() => new Date());
    this.sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.auditSlots = options.auditSlots ?? 100;
    this.auditLagSlots = options.auditLagSlots ?? 32;
    if (!Number.isInteger(this.auditSlots) || this.auditSlots < 1 || this.auditSlots > 10_000 ||
        !Number.isInteger(this.auditLagSlots) || this.auditLagSlots < 0 || this.auditLagSlots > 10_000) {
      throw new Error('Invalid discovery audit range');
    }
    this.maxConsecutiveDiscards = options.maxConsecutiveDiscards ?? 25;
    if (!Number.isInteger(this.maxConsecutiveDiscards) || this.maxConsecutiveDiscards < 1) {
      throw new Error('Invalid discovery discard limit');
    }
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 10;
    if (!Number.isInteger(this.maxReconnectAttempts) || this.maxReconnectAttempts < 1 ||
        this.maxReconnectAttempts > 50) {
      throw new Error('Invalid discovery reconnect attempts');
    }
    this.committedSlot = options.checkpoint?.committedSlot ?? 0;
    this.auditFloorSlot = this.committedSlot;
    this.lastWrittenSlot = this.committedSlot;
    this.observedSlot = this.committedSlot;
    this.legacy = options.checkpoint?.legacy ?? null;
    this.abandonedRanges = options.checkpoint?.abandonedRanges ? [...options.checkpoint.abandonedRanges] : [];
  }

  async start(): Promise<void> {
    if (this.stopped) throw new Error('Discovery stream already stopped');
    const checkpoint = this.options.checkpoint;
    if (!this.options.skipProgramCatalog) {
      await this.loadProgramDescriptions();
      if (checkpoint) {
        this.assertSchemaCompatibility(checkpoint);
      }
    }

    this.client.onNotification((notification) => this.onNotification(notification));
    this.client.onClose((code) => this.onClose(code));
    this.client.onFault((error) => this.fail(error));
    await this.client.connect();
    this.connected = true;
    await this.subscribeAll();

    const head = await this.finalizedSlot();
    if (!checkpoint) {
      if (head < this.committedSlot) throw new Error('Invalid finalized slot');
      this.committedSlot = head;
      this.observedSlot = head;
      this.dropHintsThrough(head);
      // Nothing below this jump was observed by this session; the audit must
      // not compare territory the previous session (or nobody) covered.
      this.auditFloorSlot = head;
      await this.commit(true);
    } else {
      if (head < this.committedSlot) throw new Error('Invalid finalized slot');
      if (this.options.scope === 'graduated' && this.hadPumpCreatePrior(checkpoint) && head > this.committedSlot) {
        // Switching an existing create-tracking cursor to graduated coverage
        // must be a recorded decision, never a silent skip of the backlog.
        this.abandonedRanges.push({
          at: this.now().toISOString(),
          fromSlot: this.committedSlot + 1,
          toSlot: head,
          reason: 'scope-change-graduated'
        });
        this.committedSlot = head;
        this.observedSlot = Math.max(this.observedSlot, head);
        this.dropHintsThrough(head);
        this.auditFloorSlot = head;
      } else {
        await this.reconcileGap(this.committedSlot + 1, head);
      }
    }
    await this.commit(true);
    this.paused = false;
    await this.attachBackup();
    await this.drain();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.backupTimer) clearTimeout(this.backupTimer);
    this.backupTimer = null;
    this.backupConnected = false;
    this.backup?.close();
    this.client.close();
  }

  async healthCheck(): Promise<void> {
    if (this.stopped || this.paused || !this.connected) return;
    const head = await this.finalizedSlot();
    if (head < this.committedSlot) throw new Error('Invalid finalized slot');
    const observed = Math.min(head, this.observedSlot);
    if (this.hints.size === 0 && observed > this.committedSlot) {
      this.committedSlot = observed;
      await this.commit(true);
    }
  }

  private inScopeKind(kind: DiscoveryEvent['kind']): boolean {
    return this.options.scope !== 'graduated' || kind !== 'TOKEN_CREATED';
  }

  async auditRecent(): Promise<StreamAuditResult | null> {
    if (this.stopped || this.paused || !this.connected) return null;
    const head = await this.finalizedSlot();
    if (head < this.committedSlot) return null;
    // Anchor the window to the session watermark, never to the head: in the
    // graduated scope hints only arrive for in-scope events, so committedSlot
    // legitimately trails the head by hundreds of slots, and a head-anchored
    // guard starved the audit forever. The window keeps auditLagSlots of
    // finalization margin behind the watermark and stops at auditFloorSlot,
    // the watermark this session began covering, so only territory observed
    // through live hints or full gap scans is ever compared.
    const toSlot = Math.min(head, this.committedSlot) - this.auditLagSlots;
    const fromSlot = Math.max(this.auditFloorSlot + 1, toSlot - this.auditSlots + 1);
    if (toSlot <= 0 || fromSlot > toSlot) return null;
    const result = await (this.options.auditReconcile ?? this.options.reconcile)(fromSlot, toSlot);
    await this.chargeCredits(result.estimatedCredits);
    const expected = new Set(result.events
      .filter((event) => this.inScopeKind(event.kind))
      .map((event) => event.evidenceId));
    const observed = new Set<string>();
    for (const [evidenceId, event] of this.observedEvents) {
      if (event.slot >= fromSlot && event.slot <= toSlot && this.inScopeKind(event.kind)) {
        observed.add(evidenceId);
      }
    }
    for (const evidenceId of expected) {
      if (!observed.has(evidenceId)) {
        throw new Error('Parsed Streams audit mismatch; review required');
      }
    }
    for (const evidenceId of observed) {
      if (!expected.has(evidenceId)) {
        throw new Error('Parsed Streams audit mismatch; review required');
      }
    }
    const audit: StreamAuditResult = {
      fromSlot,
      toSlot,
      events: expected.size,
      observed: observed.size
    };
    await this.options.onAudit?.(audit);
    return audit;
  }

  async reconnect(): Promise<void> {
    if (this.stopped || this.reconnecting) return;
    this.reconnecting = true;
    this.paused = !this.backupConnected;
    this.gapBudgetExceeded = false;
    let lastError: unknown = null;
    try {
      for (let attempt = 0; attempt < this.maxReconnectAttempts; attempt++) {
        try {
          await this.client.connect();
          this.connected = true;
          this.reconnectAttempt = 0;
          await this.subscribeAll();
          const head = await this.finalizedSlot();
          if (head < this.committedSlot) throw new Error('Invalid finalized slot');
          await this.reconcileGap(this.committedSlot + 1, head);
          this.paused = false;
          await this.drain();
          return;
        } catch (error) {
          lastError = error;
          this.connected = false;
          try {
            this.client.close();
          } catch {
            // The connection is already being discarded.
          }
          const message = error instanceof Error ? error.message : '';
          // Terminal conditions that a retry cannot fix.
          if (this.gapBudgetExceeded ||
              message === 'Invalid finalized slot' ||
              message === 'Discovery credit cap reached; review required') {
            throw error;
          }
          if (attempt + 1 < this.maxReconnectAttempts) {
            await this.sleep(Math.min(1_000 * 2 ** attempt, 30_000));
          }
        }
      }
      throw lastError instanceof Error ? lastError : new Error('Parsed Streams connection failed');
    } finally {
      this.reconnecting = false;
    }
  }

  private async loadProgramDescriptions(): Promise<void> {
    for (const program of [PUMP_PROGRAM, RAYDIUM_CPMM_PROGRAM]) {
      const description = await this.client.describeProgram(program);
      if (description.id !== program) throw new Error('Program description mismatch');
      this.descriptions.set(program, description);
    }
    const pump = this.descriptions.get(PUMP_PROGRAM);
    const raydium = this.descriptions.get(RAYDIUM_CPMM_PROGRAM);
    if (!pump || !raydium) throw new Error('Program description missing');
    for (const name of PUMP_REQUIRED) {
      if (!pump.instructions.includes(name)) {
        throw new Error('Parsed Streams filter missing required Pump instruction');
      }
    }
    for (const name of RAYDIUM_REQUIRED) {
      if (!raydium.instructions.includes(name)) {
        throw new Error('Parsed Streams filter missing required Raydium instruction');
      }
    }
  }

  private assertSchemaCompatibility(checkpoint: DiscoveryCheckpointV3): void {
    for (const [program, description] of this.descriptions) {
      const previous = checkpoint.programs[program];
      if (previous && previous.schemaHash !== description.schemaHash) {
        throw new Error('Parsed Streams program schema changed; review required');
      }
    }
  }

  private programSchemas(): Record<string, DiscoveryProgramSchema> {
    if (this.options.skipProgramCatalog) {
      return this.options.checkpoint ? { ...this.options.checkpoint.programs } : {};
    }
    const result: Record<string, DiscoveryProgramSchema> = {};
    for (const [program, description] of this.descriptions) {
      result[program] = {
        schemaHash: description.schemaHash,
        requiredInstructions: program !== PUMP_PROGRAM
          ? [...RAYDIUM_REQUIRED]
          : this.options.scope === 'graduated'
            ? [...PUMP_OPTIONAL_MIGRATIONS]
            : [...PUMP_REQUIRED]
      };
    }
    return result;
  }

  private hadPumpCreatePrior(checkpoint: DiscoveryCheckpointV3): boolean {
    const required = checkpoint.programs[PUMP_PROGRAM]?.requiredInstructions;
    if (required && required.length > 0) {
      return required.some((name) => name === 'create' || name === 'create_v2');
    }
    const legacy = checkpoint.legacy?.[PUMP_PROGRAM];
    return legacy ? legacy.cursor !== null || legacy.backfill !== null : true;
  }

  status(): Readonly<{
    committedSlot: number;
    observedSlot: number;
    pendingHints: number;
    creditsUsed: number;
    discarded: number;
    discardCounts: Readonly<Record<string, number>>;
    lastCloseCode: number | null;
    closeCounts: Readonly<Record<string, number>>;
    gapScans: number;
    gapCredits: number;
    keepalivePending: boolean;
    backupConnected: boolean;
    backupReconnects: number;
  }> {
    return {
      committedSlot: this.committedSlot,
      observedSlot: this.observedSlot,
      pendingHints: this.hints.size,
      creditsUsed: this.options.budget?.used() ?? 0,
      discarded: this.discardedTotal,
      discardCounts: Object.fromEntries(this.discardCounts),
      lastCloseCode: this.lastCloseCode,
      closeCounts: Object.fromEntries(this.closeCounts),
      gapScans: this.gapScans,
      gapCredits: this.gapCredits,
      keepalivePending: this.client.keepalivePending?.() ?? false,
      backupConnected: this.backupConnected,
      backupReconnects: this.backupReconnects
    };
  }

  private async subscribeAll(): Promise<void> {
    await this.subscribeWith(this.client);
  }

  private async subscribeWith(client: StreamClientPort): Promise<void> {
    let migrations: readonly string[];
    if (this.options.skipProgramCatalog) {
      migrations = PUMP_OPTIONAL_MIGRATIONS;
    } else {
      const pump = this.descriptions.get(PUMP_PROGRAM);
      const raydium = this.descriptions.get(RAYDIUM_CPMM_PROGRAM);
      if (!pump || !raydium) throw new Error('Program description missing');
      migrations = PUMP_OPTIONAL_MIGRATIONS.filter((name) => pump.instructions.includes(name));
    }
    if (this.options.scope !== 'graduated') {
      await client.subscribe({
        programs: [PUMP_PROGRAM],
        instructionNames: [...PUMP_REQUIRED, ...migrations],
        includeFailed: false,
        includeCpi: true
      }, PUMP_PROGRAM);
    }
    await client.subscribe({
      programs: [PUMP_PROGRAM],
      accounts: { include: [PUMPSWAP_PROGRAM] },
      includeFailed: false,
      includeCpi: true
    }, PUMP_PROGRAM);
    await client.subscribe({
      programs: [RAYDIUM_CPMM_PROGRAM],
      instructionNames: [...RAYDIUM_REQUIRED],
      includeFailed: false,
      includeCpi: true
    }, RAYDIUM_CPMM_PROGRAM);
  }

  private onNotification(notification: ParsedStreamNotification): void {
    if (this.stopped) return;
    this.observedSlot = Math.max(this.observedSlot, notification.slot);
    for (const instruction of notification.instructions) {
      if (instruction.programId !== PUMP_PROGRAM &&
          instruction.programId !== RAYDIUM_CPMM_PROGRAM) continue;
      const existing = this.hints.get(notification.signature);
      if (existing) {
        if (existing.slot !== notification.slot) {
          this.fail(new Error('Discovery stream slot mismatch; review required'));
          return;
        }
        continue;
      }
      this.hints.set(notification.signature, {
        signature: notification.signature,
        slot: notification.slot,
        program: instruction.programId,
        instructionName: instruction.instructionName
      });
    }
    if (this.hints.size > 5_000) {
      this.fail(new Error('Discovery stream buffer limit reached; review required'));
      return;
    }
    if (!this.paused) void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.draining || this.stopped || this.paused) return;
    this.draining = true;
    try {
      while (!this.stopped && !this.paused && this.hints.size > 0) {
        const hint = this.nextHint();
        if (!hint) break;
        const raw = await this.verify(hint.signature);
        if (raw === null) {
          throw new Error('Discovery transaction unavailable; retry later');
        }
        if (!raw || typeof raw !== 'object' || !('slot' in raw) || raw.slot !== hint.slot) {
          throw new Error('Discovery stream slot mismatch; review required');
        }
        const events = parseDiscoveryTransaction(raw, hint.signature);
        if (events.length > 0) {
          this.consecutiveDiscards = 0;
          this.recordObserved(events);
          const batch = this.index.ingest(events);
          if (batch.events.length > 0 || batch.candidates.length > 0) {
            await this.options.onBatch(batch, {
              committedSlot: this.committedSlot,
              observedSlot: this.observedSlot,
              source: 'live'
            });
          }
        } else {
          // The filter matched but the event is out of parser scope (e.g. a
          // Raydium pool quoted in neither WSOL nor USDC, or a Pump account
          // touching PumpSwap without being a migration). That is a valid
          // outcome; only sustained discarding signals parser/catalog drift.
          this.discardedTotal++;
          this.consecutiveDiscards++;
          const source = hint.program === PUMP_PROGRAM ? 'pumpfun' : 'raydium-cpmm';
          const key = `${source}:${hint.instructionName}`;
          this.discardCounts.set(key, (this.discardCounts.get(key) ?? 0) + 1);
          if (this.consecutiveDiscards > this.maxConsecutiveDiscards) {
            throw new Error('Discovery stream discard limit reached; review required');
          }
        }
        this.hints.delete(hint.signature);
        const pending = this.nextHint();
        if (!pending || pending.slot > hint.slot) {
          this.committedSlot = Math.max(this.committedSlot, hint.slot);
        }
        await this.commit(false);
        await this.chargeCredits(2);
      }
      if (this.hints.size === 0) await this.commit(true);
    } catch (error) {
      this.fail(error);
    } finally {
      this.draining = false;
    }
  }

  private async verify(signature: string): Promise<unknown | null> {
    const attempts = this.options.maxVerifyAttempts ?? 5;
    const delays = [15_000, 30_000, 60_000, 120_000, 300_000];
    let lastError: unknown = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const raw = await this.options.verify(signature);
        if (raw) return raw;
      } catch (error) {
        lastError = error;
      }
      if (attempt + 1 < attempts) await this.sleep(delays[Math.min(attempt, delays.length - 1)]);
    }
    if (lastError) throw lastError;
    return null;
  }

  private async reconcileGap(fromSlot: number, toSlot: number): Promise<void> {
    if (fromSlot > toSlot) return;
    const slots = toSlot - fromSlot + 1;
    const maxSlots = this.options.maxGapSlots ?? 1_800;
    const maxCredits = this.options.maxGapCredits ?? 20_000;
    const estimate = estimateReconcileCredits(slots, 100, this.options.pageLimit ?? 500);
    if (slots > maxSlots || estimate.credits > maxCredits) {
      this.gapBudgetExceeded = true;
      throw new Error('Discovery gap exceeds configured budget; review required');
    }
    const result = await this.options.reconcile(fromSlot, toSlot);
    this.gapScans++;
    this.gapCredits += result.estimatedCredits;
    await this.chargeCredits(result.estimatedCredits);
    this.recordObserved(result.events);
    if (result.events.length > 0) {
      const batch = this.index.ingest(result.events);
      await this.options.onBatch(batch, {
        committedSlot: toSlot,
        observedSlot: this.observedSlot,
        source: 'reconcile'
      });
    }
    this.committedSlot = toSlot;
    this.observedSlot = Math.max(this.observedSlot, toSlot);
    this.dropHintsThrough(toSlot);
    await this.commit(true);
  }

  private dropHintsThrough(slot: number): void {
    for (const [signature, hint] of this.hints) {
      if (hint.slot <= slot) this.hints.delete(signature);
    }
  }

  private nextHint(): Hint | null {
    let next: Hint | null = null;
    for (const hint of this.hints.values()) {
      if (!next || hint.slot < next.slot ||
          (hint.slot === next.slot && hint.signature < next.signature)) {
        next = hint;
      }
    }
    return next;
  }

  private recordObserved(events: readonly DiscoveryEvent[]): void {
    for (const event of events) {
      this.observedEvents.set(event.evidenceId, { slot: event.slot, kind: event.kind });
    }
    const retention = Math.max(10_000, this.auditSlots * 4);
    const cutoff = Math.max(0, this.observedSlot - retention);
    for (const [evidenceId, event] of this.observedEvents) {
      if (event.slot < cutoff) this.observedEvents.delete(evidenceId);
    }
  }

  private async chargeCredits(amount: number): Promise<void> {
    const budget = this.options.budget;
    if (!budget) return;
    await budget.add(amount);
    if (budget.used() > budget.cap) {
      throw new Error('Discovery credit cap reached; review required');
    }
  }

  private async commit(force: boolean): Promise<void> {
    if (this.stopped) return;
    if (!force && this.committedSlot <= this.lastWrittenSlot) return;
    const timestamp = this.now().getTime();
    if (!force && timestamp - this.lastCommitAt < 1_000) return;
    const checkpoint: DiscoveryCheckpointV3 = {
      schemaVersion: 3,
      network: 'solana-mainnet',
      genesisHash: SOLANA_MAINNET_GENESIS_HASH,
      updatedAt: this.now().toISOString(),
      committedSlot: this.committedSlot,
      programs: this.programSchemas(),
      legacy: this.legacy,
      ...(this.abandonedRanges.length > 0
        ? { abandonedRanges: [...this.abandonedRanges] }
        : {})
    };
    await this.options.writeCheckpoint(checkpoint);
    this.lastWrittenSlot = this.committedSlot;
    this.lastCommitAt = timestamp;
  }

  private async finalizedSlot(): Promise<number> {
    const slot = await this.options.finalizedSlot();
    if (!Number.isSafeInteger(slot) || slot < 0) throw new Error('Invalid finalized slot');
    return slot;
  }

  private onClose(code: number): void {
    this.lastCloseCode = code;
    const key = String(code);
    this.closeCounts.set(key, (this.closeCounts.get(key) ?? 0) + 1);
    if (this.stopped) return;
    this.connected = false;
    // With a live backup link the session must keep consuming verified hints:
    // pausing here is what turns every server-side connection rotation into
    // an expensive gap scan. Without a backup, behave exactly as before.
    if (!this.backupConnected) {
      this.paused = true;
      if (this.options.autoReconnect === false) {
        this.fail(new Error('Parsed Streams disconnected'));
        return;
      }
    }
    this.scheduleReconnect();
  }

  private async attachBackup(): Promise<void> {
    const backup = this.backup;
    if (!backup || this.stopped) return;
    backup.onNotification((notification) => this.onNotification(notification));
    backup.onClose(() => this.onBackupClose());
    backup.onFault(() => this.onBackupClose());
    try {
      await backup.connect();
      await this.subscribeWith(backup);
      this.backupConnected = true;
    } catch {
      // The shadow link is best-effort: losing it only re-enables gap
      // scanning; it must never take the session down with it.
      this.backupConnected = false;
      this.scheduleBackupReconnect();
    }
  }

  private onBackupClose(): void {
    if (this.stopped) return;
    this.backupConnected = false;
    this.scheduleBackupReconnect();
  }

  private scheduleBackupReconnect(): void {
    if (this.stopped || this.backupTimer || this.backupConnected || !this.backup) return;
    this.backupTimer = setTimeout(() => {
      this.backupTimer = null;
      this.reconnectBackup().catch(() => this.scheduleBackupReconnect());
    }, this.backupReconnectDelayMs);
  }

  private async reconnectBackup(): Promise<void> {
    const backup = this.backup;
    if (!backup || this.stopped || this.backupConnected) return;
    try {
      backup.close();
    } catch {
      // Already gone; a fresh connect follows.
    }
    await backup.connect();
    await this.subscribeWith(backup);
    this.backupConnected = true;
    this.backupReconnects++;
    await this.drain();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(1_000 * 2 ** this.reconnectAttempt, 30_000);
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.reconnect().catch((error: unknown) => this.fail(error));
    }, delay);
  }

  private fail(error: unknown): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.client.close();
    this.options.onError(error instanceof Error ? error : new Error('Discovery stream failed'));
  }
}
