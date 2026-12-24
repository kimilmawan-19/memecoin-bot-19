import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { stat } from 'node:fs/promises';
import { runCycle } from './cycle.ts';
import { loadMintFacts, MINT_FACTS_FILENAME, riskFromFacts, type MintFact } from './enrichment/mint-facts.ts';
import {
  readDiscoveryCheckpoint, withDiscoveryCursorLock, writeDiscoveryCheckpointV3,
  type DiscoveryCheckpointV3
} from './discovery/cursor-store.ts';
import { safePollFailureDetail } from './discovery/poll-diagnostics.ts';
import { reconcileSlotRange } from './discovery/reconcile.ts';
import { openEventJournal } from './discovery/event-journal.ts';
import { openCreditBudget } from './discovery/credit-ledger.ts';
import {
  AUDIT_STATE_FILENAME, initialAuditDelayMs, readAuditStateMs, writeAuditStateMs
} from './discovery/audit-state.ts';
import { DiscoveryStreamSession } from './discovery/stream-session.ts';
import { HeliusReadOnlyClient, SOLANA_MAINNET_GENESIS_HASH } from './providers/solana/helius-readonly.ts';
import { HeliusParsedStreamsClient } from './providers/solana/parsed-streams.ts';

const defaultStatePath = fileURLToPath(new URL('../data/helius-discovery-cursors.json', import.meta.url));
const ledgerPath = fileURLToPath(new URL('../data/helius-credit-ledger.json', import.meta.url));

type Arguments = Readonly<{
  maxGapSlots: number;
  maxGapCredits: number;
  pageLimit: number;
  auditIntervalMinutes: number;
  auditSlots: number;
  auditLagSlots: number;
  auditMaxCredits: number;
  statePath: string | null;
  scope: 'all' | 'graduated';
  dailyCreditCap: number;
  maxRuntimeMinutes: number;
  maxConsecutiveDiscards: number;
  statusIntervalSeconds: number;
  journalPath: string | null;
  keepaliveSeconds: number;
  maxReconnectAttempts: number;
  backupConnections: number;
  factsPath: string | null;
  factsMaxAgeHours: number;
  minLiquidityUsd: number;
  auditStatePath: string | null;
  skipProgramCatalog: boolean;
}>;

let failureStage = 'starting';

async function main(): Promise<void> {
  failureStage = 'validating command arguments';
  const args = parseArguments(process.argv.slice(2));
  const apiKey = process.env.HELIUS_API_KEY;
  if (!apiKey) {
    process.stderr.write('HELIUS_API_KEY is required for the local read-only stream.\n');
    process.exitCode = 2;
    return;
  }

  const rpc = new HeliusReadOnlyClient(apiKey);
  const streams = new HeliusParsedStreamsClient(apiKey, undefined, {
    keepaliveMs: args.keepaliveSeconds > 0 ? args.keepaliveSeconds * 1_000 : 0
  });
  const backupStreams = args.backupConnections > 0
    ? new HeliusParsedStreamsClient(apiKey, undefined, {
        keepaliveMs: args.keepaliveSeconds > 0 ? args.keepaliveSeconds * 1_000 : 0
      })
    : null;
  const statePath = args.statePath ?? defaultStatePath;
  const lockPath = `${statePath}.lock`;
  let session: DiscoveryStreamSession | null = null;
  let stopRequested = false;
  let resolveDone!: () => void;
  let rejectDone!: (error: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const stop = (): void => {
    if (stopRequested) return;
    stopRequested = true;
    void session?.stop();
    resolveDone();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  failureStage = 'acquiring local stream lock';
  await withDiscoveryCursorLock(lockPath, async () => {
    if (stopRequested) return;
    failureStage = 'reading local checkpoint';
    const checkpoint = await readDiscoveryCheckpoint(statePath);
    let previous: DiscoveryCheckpointV3 | null = null;
    if (checkpoint) {
      if (checkpoint.schemaVersion !== 3) {
        throw new Error('Legacy checkpoint requires helius:reconcile before streaming');
      }
      previous = checkpoint;
    }

    failureStage = 'verifying Helius mainnet';
    const status = await rpc.status();
    if (status.genesisHash !== SOLANA_MAINNET_GENESIS_HASH) {
      throw new Error('Helius endpoint is not Solana mainnet');
    }

    failureStage = 'opening local credit budget';
    const budget = await openCreditBudget(ledgerPath, args.dailyCreditCap);
    failureStage = 'opening local event journal';
    const journal = await openEventJournal(
      args.journalPath ?? join(dirname(statePath), 'discovered-events.jsonl'));
    // P4′ sidecar: facts written by scripts/run-refresh-facts.ps1 (public
    // RPC + GeckoTerminal only). Reloaded lazily at most once a minute when
    // the file's mtime changes; fresh facts (< maxAge) override event-level
    // authority evidence, stale/missing facts keep the gate UNKNOWN.
    failureStage = 'loading mint facts';
    const factsPath = args.factsPath ?? join(dirname(statePath), MINT_FACTS_FILENAME);
    // Audit timer state lives next to the checkpoint so every restart can
    // resume the wall-clock schedule instead of resetting a multi-hour timer.
    const auditStatePath = args.auditStatePath ?? join(dirname(statePath), AUDIT_STATE_FILENAME);
    let facts = await loadMintFacts(factsPath);
    let factsMtimeMs = Number.NaN;
    let factsCheckedAtMs = 0;
    const factsByMint = (): ReadonlyMap<string, MintFact> => facts;
    const maybeReloadFacts = async (): Promise<void> => {
      const nowMs = Date.now();
      if (nowMs - factsCheckedAtMs < 60_000) return;
      factsCheckedAtMs = nowMs;
      try {
        const info = await stat(factsPath);
        if (info.mtimeMs !== factsMtimeMs) {
          factsMtimeMs = info.mtimeMs;
          facts = await loadMintFacts(factsPath);
        }
      } catch {
        // Transient stat/read failure keeps the previous facts; freshness is
        // enforced by fetchedAt regardless, so stale data can never pass.
        factsMtimeMs = Number.NaN;
      }
    };
    failureStage = 'starting Parsed Streams session';
    session = new DiscoveryStreamSession(streams, {
      checkpoint: previous,
      maxGapSlots: args.maxGapSlots,
      maxGapCredits: args.maxGapCredits,
      pageLimit: args.pageLimit,
      scope: args.scope,
      budget,
      maxConsecutiveDiscards: args.maxConsecutiveDiscards,
      maxReconnectAttempts: args.maxReconnectAttempts,
      ...(args.skipProgramCatalog ? { skipProgramCatalog: true } : {}),
      ...(backupStreams ? { backupClient: backupStreams } : {}),
      auditSlots: args.auditSlots,
      auditLagSlots: args.auditLagSlots,
      auditReconcile: (fromSlot, toSlot) => reconcileSlotRange(rpc, fromSlot, toSlot, {
        pageLimit: args.pageLimit,
        maxCredits: args.auditMaxCredits
      }),
      onAudit: async (audit) => {
        await writeOutput({
          mode: 'audit',
          network: 'solana-mainnet',
          fromSlot: audit.fromSlot,
          toSlot: audit.toSlot,
          events: audit.events,
          observed: audit.observed,
          safety: safety()
        });
        // Only a completed audit advances the wall-clock schedule; write
        // failures are advisory (a lost stamp just delays the next audit by
        // one interval, never skips it).
        try {
          await writeAuditStateMs(auditStatePath, Date.now());
        } catch {
          /* advisory persistence */
        }
      },
      verify: (signature) => rpc.discovery.transaction(signature),
      finalizedSlot: () => rpc.finalizedSlot(),
      reconcile: (fromSlot, toSlot) => reconcileSlotRange(rpc, fromSlot, toSlot, {
        pageLimit: args.pageLimit,
        maxCredits: args.maxGapCredits
      }),
      writeCheckpoint: (next) => writeDiscoveryCheckpointV3(statePath, next),
      onBatch: async (batch, context) => {
        const now = new Date();
        const journalLogged = await journal.append(batch.events, now.toISOString());
        await maybeReloadFacts();
        const authorityFacts = new Map<string, Readonly<{
          mintAuthorityRevoked?: boolean; freezeAuthorityRevoked?: boolean;
        }>>();
        for (const event of batch.events) {
          if (!event.authorities) continue;
          const prior = authorityFacts.get(event.mint);
          authorityFacts.set(event.mint, prior ? { ...prior, ...event.authorities } : event.authorities);
        }
        const factsByMintMap = factsByMint();
        const maxAgeMs = args.factsMaxAgeHours * 3_600_000;
        const candidates = batch.candidates.map((candidate) => {
          const enriched = riskFromFacts(
            factsByMintMap.get(candidate.mint),
            authorityFacts.get(candidate.mint) ?? {},
            now.getTime(),
            maxAgeMs
          );
          return {
            mint: candidate.mint,
            observedAt: now.toISOString(),
            source: 'solana' as const,
            risk: {
              mintAuthorityRevoked: enriched.mintAuthorityRevoked,
              freezeAuthorityRevoked: enriched.freezeAuthorityRevoked,
              liquidityUsd: enriched.liquidityUsd
            }
          };
        });
        const decisions = runCycle(candidates, now, { minLiquidityUsd: args.minLiquidityUsd });
        const sample = decisions.slice(0, 100).map((decision) => ({
          mint: decision.mint,
          gate: decision.gate.status,
          reasons: decision.gate.reasons,
          action: decision.decision.action,
          reason: decision.decision.reason
        }));
        await writeOutput({
          mode: 'stream',
          network: 'solana-mainnet',
          source: context.source,
          committedSlot: context.committedSlot,
          observedSlot: context.observedSlot,
          eventsDiscovered: batch.events.length,
          candidates: batch.candidates.length,
          journalLogged,
          decisions: sample,
          decisionsOmitted: Math.max(0, decisions.length - sample.length),
          safety: safety()
        });
      },
      onError: (error) => {
        void session?.stop();
        rejectDone(error);
      }
    });

    let runtimeTimer: ReturnType<typeof setTimeout> | null = null;
    const health = setInterval(() => {
      session?.healthCheck().catch((error: unknown) => {
        void session?.stop();
        rejectDone(error instanceof Error ? error : new Error('Discovery stream health check failed'));
      });
    }, 5 * 60_000);
    // Wall-clock audit schedule: the first fire happens after the interval
    // MINUS time already elapsed since the last successful audit (floor 60s
    // for stream setup), so connection churn every ~11-30 minutes can no
    // longer reset the timer forever — on Oct 30 six restarts produced zero
    // audits with the old session-local setInterval.
    const auditIntervalMs = args.auditIntervalMinutes * 60_000;
    let auditTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleAudit = (delayMs: number): void => {
      auditTimer = setTimeout(() => {
        session?.auditRecent().catch((error: unknown) => {
          void session?.stop();
          rejectDone(error instanceof Error ? error : new Error('Discovery stream audit failed'));
        });
        // Chain the next slot regardless: failures reject `done` (the session
        // ends and a fresh one recomputes from persisted state); successes
        // were stamped inside onAudit.
        scheduleAudit(auditIntervalMs);
      }, delayMs);
    };

    let statusTimer: ReturnType<typeof setInterval> | null = null;
    try {
      const activeSession = session;
      await activeSession.start();
      await writeOutput({
        mode: 'stream-ready',
        network: 'solana-mainnet',
        scope: args.scope,
        ...activeSession.status(),
        dailyCreditCap: args.dailyCreditCap,
        safety: safety()
      });
      // Seed the audit timer only AFTER the session started successfully:
      // booting over an overnight gap (Nov 3 iter33) the old +60s floor fired
      // mid-startup where auditRecent() silently no-ops, and the +3h chain
      // then outran the session's life. A ready session audits within a
      // minute when the wall clock says it is overdue (proven by iter34).
      scheduleAudit(initialAuditDelayMs(
        auditIntervalMs, await readAuditStateMs(auditStatePath), Date.now()
      ));
      statusTimer = setInterval(() => {
        writeOutput({
          mode: 'stream-status',
          network: 'solana-mainnet',
          ...activeSession.status(),
          dailyCreditCap: args.dailyCreditCap,
          safety: safety()
        }).catch((error: unknown) => {
          void activeSession.stop();
          rejectDone(error instanceof Error ? error : new Error('Discovery stream status write failed'));
        });
      }, args.statusIntervalSeconds * 1_000);
      if (args.maxRuntimeMinutes > 0) {
        runtimeTimer = setTimeout(stop, args.maxRuntimeMinutes * 60_000);
      }
      await done;
      await writeOutput({
        mode: 'stream-stopped',
        network: 'solana-mainnet',
        ...activeSession.status(),
        safety: safety()
      });
    } finally {
      if (statusTimer) clearInterval(statusTimer);
      if (runtimeTimer) clearTimeout(runtimeTimer);
      clearInterval(health);
      if (auditTimer) clearTimeout(auditTimer);
      await session.stop();
    }
  });
}

function parseArguments(argv: readonly string[]): Arguments {
  let maxGapSlots = 1_800;
  let maxGapCredits = 20_000;
  let pageLimit = 500;
  let auditIntervalMinutes = 1_440;
  let auditSlots = 100;
  let auditLagSlots = 32;
  let auditMaxCredits = 5_000;
  let statePath: string | null = null;
  let scope: 'all' | 'graduated' = 'all';
  let dailyCreditCap = 50_000;
  let maxRuntimeMinutes = 0;
  let maxConsecutiveDiscards = 25;
  let statusIntervalSeconds = 300;
  let journalPath: string | null = null;
  let keepaliveSeconds = 240;
  let maxReconnectAttempts = 10;
  let backupConnections = 1;
  let factsPath: string | null = null;
  let factsMaxAgeHours = 48;
  let minLiquidityUsd = 1_000;
  let auditStatePath: string | null = null;
  let skipProgramCatalog = false;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--max-gap-slots') {
      maxGapSlots = parseInteger(argv[++index], '--max-gap-slots');
    } else if (argument === '--max-gap-credits') {
      maxGapCredits = parseInteger(argv[++index], '--max-gap-credits');
    } else if (argument === '--page-limit') {
      pageLimit = parseInteger(argv[++index], '--page-limit');
    } else if (argument === '--audit-interval-minutes') {
      auditIntervalMinutes = parseInteger(argv[++index], '--audit-interval-minutes');
    } else if (argument === '--audit-slots') {
      auditSlots = parseInteger(argv[++index], '--audit-slots');
    } else if (argument === '--audit-lag-slots') {
      auditLagSlots = parseInteger(argv[++index], '--audit-lag-slots');
    } else if (argument === '--audit-max-credits') {
      auditMaxCredits = parseInteger(argv[++index], '--audit-max-credits');
    } else if (argument === '--state-path') {
      statePath = parsePath(argv[++index]);
    } else if (argument === '--scope') {
      const value = argv[++index];
      if (value !== 'all' && value !== 'graduated') throw new Error('Invalid --scope value');
      scope = value;
    } else if (argument === '--daily-credit-cap') {
      dailyCreditCap = parseInteger(argv[++index], '--daily-credit-cap');
    } else if (argument === '--max-runtime-minutes') {
      maxRuntimeMinutes = parseInteger(argv[++index], '--max-runtime-minutes');
    } else if (argument === '--max-consecutive-discards') {
      maxConsecutiveDiscards = parseInteger(argv[++index], '--max-consecutive-discards');
    } else if (argument === '--status-interval-seconds') {
      statusIntervalSeconds = parseInteger(argv[++index], '--status-interval-seconds');
    } else if (argument === '--journal-path') {
      journalPath = parsePath(argv[++index], '--journal-path');
    } else if (argument === '--keepalive-seconds') {
      keepaliveSeconds = parseInteger(argv[++index], '--keepalive-seconds');
    } else if (argument === '--max-reconnect-attempts') {
      maxReconnectAttempts = parseInteger(argv[++index], '--max-reconnect-attempts');
    } else if (argument === '--backup-connections') {
      backupConnections = parseInteger(argv[++index], '--backup-connections');
    } else if (argument === '--facts-path') {
      factsPath = parsePath(argv[++index], '--facts-path');
    } else if (argument === '--audit-state-path') {
      auditStatePath = parsePath(argv[++index], '--audit-state-path');
    } else if (argument === '--facts-max-age-hours') {
      factsMaxAgeHours = parseInteger(argv[++index], '--facts-max-age-hours');
    } else if (argument === '--min-liquidity-usd') {
      minLiquidityUsd = parseInteger(argv[++index], '--min-liquidity-usd');
    } else if (argument === '--skip-program-catalog') {
      skipProgramCatalog = true;
    } else {
      throw new Error('Invalid stream command arguments');
    }
  }
  if (maxGapSlots < 1 || maxGapSlots > 10_000_000 ||
      maxGapCredits < 1 || maxGapCredits > 100_000_000 ||
      pageLimit < 1 || pageLimit > 1_000 ||
      auditIntervalMinutes < 1 || auditIntervalMinutes > 10_080 ||
      auditSlots < 1 || auditSlots > 10_000 ||
      auditLagSlots < 0 || auditLagSlots > 10_000 ||
      auditMaxCredits < 1 || auditMaxCredits > 1_000_000 ||
      dailyCreditCap < 1 || dailyCreditCap > 1_000_000_000 ||
      maxRuntimeMinutes < 0 || maxRuntimeMinutes > 1_440 ||
      maxConsecutiveDiscards < 1 || maxConsecutiveDiscards > 10_000 ||
      statusIntervalSeconds < 15 || statusIntervalSeconds > 7_200 ||
      (keepaliveSeconds !== 0 && (keepaliveSeconds < 60 || keepaliveSeconds > 600)) ||
      maxReconnectAttempts < 1 || maxReconnectAttempts > 50 ||
      backupConnections < 0 || backupConnections > 1 ||
      factsMaxAgeHours < 1 || factsMaxAgeHours > 168 ||
      minLiquidityUsd > 100_000_000) {
    throw new Error('Invalid stream command arguments');
  }
  return {
    maxGapSlots, maxGapCredits, pageLimit,
    auditIntervalMinutes, auditSlots, auditLagSlots, auditMaxCredits,
    statePath, scope, dailyCreditCap, maxRuntimeMinutes, maxConsecutiveDiscards,
    statusIntervalSeconds, journalPath, keepaliveSeconds, maxReconnectAttempts,
    backupConnections, factsPath, factsMaxAgeHours, minLiquidityUsd, auditStatePath,
    skipProgramCatalog
  };
}

function parseInteger(value: string | undefined, name: string): number {
  if (!value || !/^[0-9]+$/.test(value)) throw new Error(`Invalid ${name} value`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`Invalid ${name} value`);
  return parsed;
}

function parsePath(value: string | undefined, name = '--state-path'): string {
  if (!value || value.length > 1_024 || /[\x00-\x1f]/.test(value) || !/\.jsonl?$/i.test(value)) {
    throw new Error(`Invalid ${name} value`);
  }
  return value;
}

function safety(): Readonly<{ readOnly: true; signingEnabled: false; transactionsSubmitted: 0 }> {
  return { readOnly: true, signingEnabled: false, transactionsSubmitted: 0 };
}

async function writeOutput(value: unknown): Promise<void> {
  const serialized = `${JSON.stringify(value)}\n`;
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(serialized, (error?: Error | null) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

main().catch((error: unknown) => {
  const detail = safePollFailureDetail(error, process.env.HELIUS_API_KEY);
  process.stderr.write(`HELIUS_STREAM_FAILED at ${failureStage}: ${detail}; no transaction was submitted.\n`);
  process.exitCode = 1;
});
