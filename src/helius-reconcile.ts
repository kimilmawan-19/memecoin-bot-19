import { fileURLToPath } from 'node:url';
import { runCycle } from './cycle.ts';
import { DiscoveryIndex } from './discovery/events.ts';
import {
  readDiscoveryCheckpoint, withDiscoveryCursorLock, writeDiscoveryCheckpointV3,
  type DiscoveryCheckpointV3
} from './discovery/cursor-store.ts';
import type { DiscoveryCursorState } from './discovery/poll.ts';
import { safePollFailureDetail } from './discovery/poll-diagnostics.ts';
import { PUMP_PROGRAM, RAYDIUM_CPMM_PROGRAM } from './discovery/parse-transaction.ts';
import { estimateReconcileCredits, reconcileSlotRange } from './discovery/reconcile.ts';
import { HeliusReadOnlyClient, SOLANA_MAINNET_GENESIS_HASH } from './providers/solana/helius-readonly.ts';

const defaultStatePath = fileURLToPath(new URL('../data/helius-discovery-cursors.json', import.meta.url));
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;

type Arguments = Readonly<{
  dryRun: boolean;
  acceptGap: boolean;
  fromSlot: number | null;
  toSlot: number | null;
  maxSlots: number;
  maxCredits: number;
  pageLimit: number;
  transactionsPerSlot: number;
  statePath: string | null;
}>;

let failureStage = 'starting';

async function main(): Promise<void> {
  failureStage = 'validating command arguments';
  const args = parseArguments(process.argv.slice(2));
  const apiKey = process.env.HELIUS_API_KEY;
  if (!apiKey) {
    process.stderr.write('HELIUS_API_KEY is required for the local read-only reconcile.\n');
    process.exitCode = 2;
    return;
  }
  const client = new HeliusReadOnlyClient(apiKey);
  const statePath = args.statePath ?? defaultStatePath;
  const lockPath = `${statePath}.lock`;
  failureStage = 'acquiring local reconciliation lock';
  await withDiscoveryCursorLock(lockPath, async () => {
    failureStage = 'reading local checkpoint';
    const checkpoint = await readDiscoveryCheckpoint(statePath);
    if (!checkpoint) {
      throw new Error('No local discovery checkpoint; start the stream to bootstrap at head');
    }

    if (args.acceptGap) {
      await runAcceptGap(client, checkpoint, args, statePath);
      return;
    }

    failureStage = 'resolving reconciliation range';
    const range = await resolveRange(client, checkpoint, args);
    const slots = range.toSlot - range.fromSlot + 1;
    if (slots < 1) throw new Error('Invalid reconcile slot range');
    const estimate = estimateReconcileCredits(slots, args.transactionsPerSlot, args.pageLimit);
    if (slots > args.maxSlots || estimate.credits > args.maxCredits) {
      throw new Error('Reconcile range exceeds configured budget; review required');
    }

    if (args.dryRun) {
      await writeOutput({
        mode: 'reconcile',
        dryRun: true,
        network: 'solana-mainnet',
        fromSlot: range.fromSlot,
        toSlot: range.toSlot,
        slots,
        pageLimit: args.pageLimit,
        estimatedPages: estimate.pages,
        estimatedCredits: estimate.credits,
        checkpoint: 'dry-run',
        safety: safety()
      });
      return;
    }

    failureStage = 'reading finalized program history';
    const result = await reconcileSlotRange(client, range.fromSlot, range.toSlot, {
      pageLimit: args.pageLimit,
      maxCredits: args.maxCredits
    });
    failureStage = 'indexing reconciled events';
    const index = new DiscoveryIndex(500_000);
    const batch = index.ingest(result.events);
    const cycleAt = new Date();
    const candidates = batch.candidates.map((candidate) => ({
      mint: candidate.mint,
      observedAt: cycleAt.toISOString(),
      source: 'solana' as const,
      risk: {
        mintAuthorityRevoked: null,
        freezeAuthorityRevoked: null,
        liquidityUsd: null
      }
    }));
    const decisions = runCycle(candidates, cycleAt);
    const gates = { PASS: 0, REJECT: 0, UNKNOWN: 0 };
    for (const decision of decisions) gates[decision.gate.status]++;

    const now = new Date();
    const legacy = checkpoint.schemaVersion === 3 ? checkpoint.legacy : checkpoint.cursors;
    const next: DiscoveryCheckpointV3 = {
      schemaVersion: 3,
      network: 'solana-mainnet',
      genesisHash: SOLANA_MAINNET_GENESIS_HASH,
      updatedAt: now.toISOString(),
      committedSlot: range.toSlot,
      programs: checkpoint.schemaVersion === 3 ? checkpoint.programs : {},
      legacy
    };
    failureStage = 'saving local checkpoint';
    await writeDiscoveryCheckpointV3(statePath, next);

    await writeOutput({
      mode: 'reconcile',
      dryRun: false,
      network: 'solana-mainnet',
      fromSlot: range.fromSlot,
      toSlot: range.toSlot,
      slots,
      pageLimit: args.pageLimit,
      pages: result.pages,
      transactionsRead: result.transactionsRead,
      eventsDiscovered: result.events.length,
      candidates: batch.candidates.length,
      gates,
      estimatedCredits: result.estimatedCredits,
      checkpoint: 'written',
      safety: safety()
    });
  });
}

function parseArguments(argv: readonly string[]): Arguments {
  let dryRun = false;
  let acceptGap = false;
  let fromSlot: number | null = null;
  let toSlot: number | null = null;
  let maxSlots = 10_000;
  let maxCredits = 100_000;
  let pageLimit = 500;
  let transactionsPerSlot = 100;
  let statePath: string | null = null;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--dry-run') {
      dryRun = true;
    } else if (argument === '--accept-gap') {
      acceptGap = true;
    } else if (argument === '--from-slot') {
      fromSlot = parseInteger(argv[++index], '--from-slot');
    } else if (argument === '--to-slot') {
      toSlot = parseInteger(argv[++index], '--to-slot');
    } else if (argument === '--max-slots') {
      maxSlots = parseInteger(argv[++index], '--max-slots');
    } else if (argument === '--max-credits') {
      maxCredits = parseInteger(argv[++index], '--max-credits');
    } else if (argument === '--page-limit') {
      pageLimit = parseInteger(argv[++index], '--page-limit');
    } else if (argument === '--tx-per-slot') {
      transactionsPerSlot = parseInteger(argv[++index], '--tx-per-slot');
    } else if (argument === '--state-path') {
      statePath = parsePath(argv[++index]);
    } else {
      throw new Error('Invalid reconcile command arguments');
    }
  }
  if (maxSlots < 1 || maxSlots > 10_000_000 || maxCredits < 1 || maxCredits > 100_000_000 ||
      pageLimit < 1 || pageLimit > 1_000 || transactionsPerSlot < 1 || transactionsPerSlot > 1_000_000) {
    throw new Error('Invalid reconcile command arguments');
  }
  return {
    dryRun, acceptGap, fromSlot, toSlot, maxSlots, maxCredits, pageLimit, transactionsPerSlot, statePath
  };
}

function parseInteger(value: string | undefined, name: string): number {
  if (!value || !/^[0-9]+$/.test(value)) throw new Error(`Invalid ${name} value`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`Invalid ${name} value`);
  return parsed;
}

function parsePath(value: string | undefined): string {
  if (!value || value.length > 1_024 || /[\x00-\x1f]/.test(value) || !/\.json$/i.test(value)) {
    throw new Error('Invalid --state-path value');
  }
  return value;
}

async function runAcceptGap(
  client: HeliusReadOnlyClient,
  checkpoint: NonNullable<Awaited<ReturnType<typeof readDiscoveryCheckpoint>>>,
  args: Arguments,
  statePath: string
): Promise<void> {
  if (checkpoint.schemaVersion !== 3) {
    throw new Error('Accept-gap requires a v3 discovery checkpoint');
  }
  failureStage = 'verifying Helius mainnet';
  const status = await client.status();
  if (status.genesisHash !== SOLANA_MAINNET_GENESIS_HASH) {
    throw new Error('Helius endpoint is not Solana mainnet');
  }
  const fromSlot = checkpoint.committedSlot + 1;
  const toSlot = status.finalizedSlot;
  if (toSlot < fromSlot) {
    await writeOutput({
      mode: 'accept-gap', dryRun: args.dryRun, network: 'solana-mainnet',
      fromSlot, toSlot: checkpoint.committedSlot, skippedSlots: 0,
      checkpoint: 'already-complete', safety: safety()
    });
    return;
  }
  if (args.dryRun) {
    await writeOutput({
      mode: 'accept-gap', dryRun: true, network: 'solana-mainnet',
      fromSlot, toSlot, skippedSlots: toSlot - checkpoint.committedSlot,
      checkpoint: 'dry-run', safety: safety()
    });
    return;
  }
  failureStage = 'saving local checkpoint';
  const now = new Date();
  const next: DiscoveryCheckpointV3 = {
    schemaVersion: 3,
    network: 'solana-mainnet',
    genesisHash: SOLANA_MAINNET_GENESIS_HASH,
    updatedAt: now.toISOString(),
    committedSlot: toSlot,
    programs: checkpoint.programs,
    legacy: checkpoint.legacy,
    abandonedRanges: [
      ...(checkpoint.abandonedRanges ?? []),
      { at: now.toISOString(), fromSlot, toSlot, reason: 'operator-accepted' }
    ]
  };
  await writeDiscoveryCheckpointV3(statePath, next);
  await writeOutput({
    mode: 'accept-gap', dryRun: false, network: 'solana-mainnet',
    fromSlot, toSlot, skippedSlots: toSlot - checkpoint.committedSlot,
    checkpoint: 'written', safety: safety()
  });
}

async function resolveRange(
  client: HeliusReadOnlyClient,
  checkpoint: Awaited<ReturnType<typeof readDiscoveryCheckpoint>>,
  args: Arguments
): Promise<Readonly<{ fromSlot: number; toSlot: number }>> {
  if (!checkpoint) throw new Error('No local discovery checkpoint; start the stream to bootstrap at head');
  const status = await client.status();
  if (status.genesisHash !== SOLANA_MAINNET_GENESIS_HASH) {
    throw new Error('Helius endpoint is not Solana mainnet');
  }
  const finalizedSlot = status.finalizedSlot;
  if (checkpoint.schemaVersion === 3) {
    const minimumFromSlot = checkpoint.committedSlot + 1;
    if (args.fromSlot !== null && args.fromSlot > minimumFromSlot) {
      throw new Error('Reconcile range cannot skip the checkpoint; review required');
    }
    const fromSlot = args.fromSlot ?? minimumFromSlot;
    const toSlot = args.toSlot ?? finalizedSlot;
    if (toSlot > finalizedSlot) throw new Error('Reconcile range exceeds finalized head');
    if (fromSlot > toSlot) throw new Error('Reconcile range is already complete');
    return { fromSlot, toSlot };
  }

  const resolved = await resolveLegacySlots(
    client, checkpoint.cursors, args.toSlot, args.fromSlot, finalizedSlot);
  if (args.fromSlot !== null && resolved.resolvedFromSlot !== null &&
      args.fromSlot > resolved.resolvedFromSlot) {
    throw new Error('Reconcile range cannot skip the checkpoint; review required');
  }
  if (args.toSlot !== null && resolved.resolvedToSlot !== null &&
      args.toSlot < resolved.resolvedToSlot) {
    throw new Error('Reconcile range cannot skip the checkpoint; review required');
  }
  const fromSlot = args.fromSlot ?? resolved.fromSlot;
  const toSlot = args.toSlot ?? resolved.toSlot;
  if (toSlot > finalizedSlot) throw new Error('Reconcile range exceeds finalized head');
  if (fromSlot > toSlot) throw new Error('Reconcile range is already complete');
  return { fromSlot, toSlot };
}

async function resolveLegacySlots(
  client: HeliusReadOnlyClient,
  cursors: DiscoveryCursorState,
  toOverride: number | null,
  fromOverride: number | null,
  finalizedSlot: number
): Promise<{
  fromSlot: number;
  toSlot: number;
  resolvedFromSlot: number | null;
  resolvedToSlot: number | null;
}> {
  let fromSlot: number | null = fromOverride;
  let resolvedFromSlot: number | null = null;
  let resolvedToSlot: number | null = null;
  let toSlot: number | null = null;
  for (const program of [PUMP_PROGRAM, RAYDIUM_CPMM_PROGRAM]) {
    const state = cursors[program];
    if (!state || (state.cursor === null && state.backfill === null)) continue;
    const lowerSignature = state.backfill?.anchor ?? state.cursor;
    const upperSignature = state.backfill?.targetHead ?? null;
    if (lowerSignature === null) {
      if (fromOverride === null) {
        throw new Error('Legacy checkpoint has no anchor; provide --from-slot after review');
      }
    } else {
      const lowerSlot = await signatureSlot(client, lowerSignature);
      resolvedFromSlot = resolvedFromSlot === null ? lowerSlot : Math.min(resolvedFromSlot, lowerSlot);
      fromSlot = fromSlot === null ? lowerSlot : Math.min(fromSlot, lowerSlot);
    }
    const upperSlot = upperSignature === null ? finalizedSlot : await signatureSlot(client, upperSignature);
    resolvedToSlot = resolvedToSlot === null ? upperSlot : Math.max(resolvedToSlot, upperSlot);
    toSlot = toSlot === null ? upperSlot : Math.max(toSlot, upperSlot);
  }
  if (fromSlot === null || toSlot === null) {
    throw new Error('Legacy checkpoint has no resumable range; provide --from-slot and --to-slot');
  }
  return { fromSlot, toSlot: toOverride ?? toSlot, resolvedFromSlot, resolvedToSlot };
}

async function signatureSlot(client: HeliusReadOnlyClient, signature: string): Promise<number> {
  if (!SIGNATURE.test(signature)) throw new Error('Invalid discovery checkpoint signature');
  const raw = await client.discovery.transaction(signature);
  if (raw === null) throw new Error('Discovery anchor unavailable; retry later');
  if (!raw || typeof raw !== 'object' || !('slot' in raw) || !('transaction' in raw) ||
      !Number.isSafeInteger(raw.slot) || (raw.slot as number) < 0) {
    throw new Error('Discovery transaction mismatch');
  }
  const transaction = raw.transaction;
  if (!transaction || typeof transaction !== 'object' || Array.isArray(transaction)) {
    throw new Error('Discovery transaction mismatch');
  }
  const signatures = (transaction as Record<string, unknown>).signatures;
  if (!Array.isArray(signatures) || signatures[0] !== signature) {
    throw new Error('Discovery transaction mismatch');
  }
  return raw.slot as number;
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
  process.stderr.write(`HELIUS_RECONCILE_FAILED at ${failureStage}: ${detail}; no transaction was submitted.\n`);
  process.exitCode = 1;
});
