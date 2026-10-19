import { fileURLToPath } from 'node:url';
import { runCycle } from './cycle.ts';
import {
  readDiscoveryCheckpoint, withDiscoveryCursorLock, writeDiscoveryCheckpointV3,
  type DiscoveryCheckpointV3
} from './discovery/cursor-store.ts';
import { safePollFailureDetail } from './discovery/poll-diagnostics.ts';
import { reconcileSlotRange } from './discovery/reconcile.ts';
import { DiscoveryStreamSession } from './discovery/stream-session.ts';
import { HeliusReadOnlyClient, SOLANA_MAINNET_GENESIS_HASH } from './providers/solana/helius-readonly.ts';
import { HeliusParsedStreamsClient } from './providers/solana/parsed-streams.ts';

const statePath = fileURLToPath(new URL('../data/helius-discovery-cursors.json', import.meta.url));
const lockPath = `${statePath}.lock`;

type Arguments = Readonly<{
  maxGapSlots: number;
  maxGapCredits: number;
  pageLimit: number;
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
  const streams = new HeliusParsedStreamsClient(apiKey);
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

    failureStage = 'starting Parsed Streams session';
    session = new DiscoveryStreamSession(streams, {
      checkpoint: previous,
      maxGapSlots: args.maxGapSlots,
      maxGapCredits: args.maxGapCredits,
      pageLimit: args.pageLimit,
      verify: (signature) => rpc.discovery.transaction(signature),
      finalizedSlot: () => rpc.finalizedSlot(),
      reconcile: (fromSlot, toSlot) => reconcileSlotRange(rpc, fromSlot, toSlot, {
        pageLimit: args.pageLimit,
        maxCredits: args.maxGapCredits
      }),
      writeCheckpoint: (next) => writeDiscoveryCheckpointV3(statePath, next),
      onBatch: async (batch, context) => {
        const now = new Date();
        const candidates = batch.candidates.map((candidate) => ({
          mint: candidate.mint,
          observedAt: now.toISOString(),
          source: 'solana' as const,
          risk: {
            mintAuthorityRevoked: null,
            freezeAuthorityRevoked: null,
            liquidityUsd: null
          }
        }));
        const decisions = runCycle(candidates, now);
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

    const health = setInterval(() => {
      session?.healthCheck().catch((error: unknown) => {
        void session?.stop();
        rejectDone(error instanceof Error ? error : new Error('Discovery stream health check failed'));
      });
    }, 5 * 60_000);

    try {
      await session.start();
      await done;
    } finally {
      clearInterval(health);
      await session.stop();
    }
  });
}

function parseArguments(argv: readonly string[]): Arguments {
  let maxGapSlots = 1_800;
  let maxGapCredits = 20_000;
  let pageLimit = 500;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--max-gap-slots') {
      maxGapSlots = parseInteger(argv[++index], '--max-gap-slots');
    } else if (argument === '--max-gap-credits') {
      maxGapCredits = parseInteger(argv[++index], '--max-gap-credits');
    } else if (argument === '--page-limit') {
      pageLimit = parseInteger(argv[++index], '--page-limit');
    } else {
      throw new Error('Invalid stream command arguments');
    }
  }
  if (maxGapSlots < 1 || maxGapSlots > 10_000_000 ||
      maxGapCredits < 1 || maxGapCredits > 100_000_000 ||
      pageLimit < 1 || pageLimit > 1_000) {
    throw new Error('Invalid stream command arguments');
  }
  return { maxGapSlots, maxGapCredits, pageLimit };
}

function parseInteger(value: string | undefined, name: string): number {
  if (!value || !/^[0-9]+$/.test(value)) throw new Error(`Invalid ${name} value`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`Invalid ${name} value`);
  return parsed;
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
