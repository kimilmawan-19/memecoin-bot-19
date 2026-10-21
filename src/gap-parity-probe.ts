// D1 gap-parity probe: reconcile ONE operator-chosen slot range through the
// public RPC and (optionally) the Helius path, then compare event sets.
// Nothing here runs at import time; nothing prints response bodies, event
// payloads, or API keys. This is a measurement tool, not part of the stream.
import { pathToFileURL } from 'node:url';
import { HeliusReadOnlyClient } from './providers/solana/helius-readonly.ts';
import { PublicRpcClient } from './providers/solana/public-rpc.ts';
import { safePollFailureDetail } from './discovery/poll-diagnostics.ts';
import { reconcileSlotRange } from './discovery/reconcile.ts';
import { publicReconcileSlotRange } from './discovery/public-reconcile.ts';
import { compareGapEvents } from './discovery/parity.ts';

export const DEFAULT_PUBLIC_RPC = 'https://api.mainnet-beta.solana.com';

export type ProbeArgs = Readonly<{
  fromSlot: number;
  toSlot: number;
  endpoint: string;
  requestsPerMinute: number;
  heavyRequestsPerMinute: number;
  maxSignatures: number;
  deadlineMs: number;
  maxCredits: number;
  publicOnly: boolean;
}>;

function parseInteger(value: string | undefined, name: string): number {
  if (value === undefined || !/^\d+$/.test(value)) throw new Error(`Missing value for ${name}`);
  return Number(value);
}

export function parseProbeArgs(argv: readonly string[]): ProbeArgs {
  let fromSlot = -1;
  let toSlot = -1;
  let endpoint = DEFAULT_PUBLIC_RPC;
  let requestsPerMinute = 30;
  let heavyRequestsPerMinute = 6;
  let maxSignatures = 25_000;
  let deadlineMs = 1_800_000;
  let maxCredits = 2_000;
  let publicOnly = false;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--from-slot') fromSlot = parseInteger(argv[++index], argument);
    else if (argument === '--to-slot') toSlot = parseInteger(argv[++index], argument);
    else if (argument === '--rpc-url') endpoint = argv[++index] ?? '';
    else if (argument === '--requests-per-minute') requestsPerMinute = parseInteger(argv[++index], argument);
    else if (argument === '--heavy-requests-per-minute') heavyRequestsPerMinute = parseInteger(argv[++index], argument);
    else if (argument === '--max-signatures') maxSignatures = parseInteger(argv[++index], argument);
    else if (argument === '--deadline-ms') deadlineMs = parseInteger(argv[++index], argument);
    else if (argument === '--max-credits') maxCredits = parseInteger(argv[++index], argument);
    else if (argument === '--public-only') publicOnly = true;
    else throw new Error(`Unknown argument ${argument}`);
  }
  if (!Number.isSafeInteger(fromSlot) || fromSlot < 0 ||
      !Number.isSafeInteger(toSlot) || toSlot < fromSlot ||
      requestsPerMinute < 1 || requestsPerMinute > 600 ||
      heavyRequestsPerMinute < 1 || heavyRequestsPerMinute > requestsPerMinute ||
      maxSignatures < 1 || maxSignatures > 200_000 ||
      deadlineMs < 1_000 || deadlineMs > 21_600_000 ||
      maxCredits < 1 || maxCredits > 100_000) {
    throw new Error('Invalid gap parity arguments');
  }
  return { fromSlot, toSlot, endpoint, requestsPerMinute, heavyRequestsPerMinute,
    maxSignatures, deadlineMs, maxCredits, publicOnly };
}

function emit(value: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

export async function main(argv: readonly string[]): Promise<number> {
  let args: ProbeArgs;
  try {
    args = parseProbeArgs(argv);
  } catch {
    emit({ mode: 'probe-error', reason: 'invalid gap parity arguments' });
    return 2;
  }
  const publicStart = Date.now();
  let publicResult;
  try {
    const publicRpc = new PublicRpcClient(args.endpoint, {
      requestsPerMinute: args.requestsPerMinute,
      heavyRequestsPerMinute: args.heavyRequestsPerMinute
    });
    publicResult = await publicReconcileSlotRange(publicRpc, args.fromSlot, args.toSlot, {
      maxSignatures: args.maxSignatures, deadlineMs: args.deadlineMs
    });
  } catch (error) {
    emit({ mode: 'probe-public-failed', reason: safePollFailureDetail(error) });
    return 1;
  }
  emit({
    mode: 'probe-public', endpoint: args.endpoint,
    fromSlot: args.fromSlot, toSlot: args.toSlot,
    pages: publicResult.pages, signaturesRead: publicResult.signaturesRead,
    transactionsRead: publicResult.transactionsRead, events: publicResult.events.length,
    elapsedMs: Date.now() - publicStart
  });
  if (args.publicOnly) {
    emit({ mode: 'probe-done', publicOnly: true });
    return 0;
  }
  const apiKey = process.env.HELIUS_API_KEY ?? '';
  if (apiKey.length === 0) {
    emit({ mode: 'probe-error', reason: 'helius api key unavailable' });
    return 2;
  }
  const helius = new HeliusReadOnlyClient(apiKey);
  const heliusStart = Date.now();
  let heliusResult;
  try {
    heliusResult = await reconcileSlotRange(helius, args.fromSlot, args.toSlot, {
      maxCredits: args.maxCredits
    });
  } catch (error) {
    emit({ mode: 'probe-helius-failed', reason: safePollFailureDetail(error, apiKey) });
    return 1;
  }
  emit({
    mode: 'probe-helius', fromSlot: args.fromSlot, toSlot: args.toSlot,
    pages: heliusResult.pages, transactionsRead: heliusResult.transactionsRead,
    estimatedCredits: heliusResult.estimatedCredits, events: heliusResult.events.length,
    elapsedMs: Date.now() - heliusStart
  });
  const report = compareGapEvents(heliusResult.events, publicResult.events);
  emit({ mode: 'probe-parity', ...report });
  emit({ mode: 'probe-done', identical: report.identical });
  return report.identical ? 0 : 3;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch(() => {
      emit({ mode: 'probe-error', reason: 'probe aborted' });
      process.exitCode = 1;
    });
}
