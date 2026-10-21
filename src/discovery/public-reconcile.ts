// Public-RPC implementation of the gap-reconciliation contract used by the
// stream session and the reconcile CLI. Same slot range in, same verified
// DiscoveryEvents out — parseDiscoveryTransaction stays the single source of
// evidence, so results are directly comparable (parity) with the Helius
// getTransactionsForAddress path. Estimated credits are always 0 here: the
// public endpoint is free; its cost is wall-clock time, which the deadline
// budget bounds. Every failure throws; a truncated scan never returns.
import type { PublicRpcClient } from '../providers/solana/public-rpc.ts';
import type { DiscoveryEvent } from './events.ts';
import { PUMP_PROGRAM, RAYDIUM_CPMM_PROGRAM, parseDiscoveryTransaction } from './parse-transaction.ts';

export type PublicRpcPort = Pick<PublicRpcClient, 'call'>;

export type PublicReconcileOptions = Readonly<{
  maxSignatures?: number;
  deadlineMs?: number;
  now?: () => number;
}>;

export type PublicReconcileResult = Readonly<{
  events: readonly DiscoveryEvent[];
  pages: number;
  signaturesRead: number;
  transactionsRead: number;
  estimatedCredits: number;
}>;

const SIGNATURE_PAGE_LIMIT = 1_000;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,120}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function publicReconcileSlotRange(
  rpc: PublicRpcPort,
  fromSlot: number,
  toSlot: number,
  options: PublicReconcileOptions = {}
): Promise<PublicReconcileResult> {
  if (!Number.isSafeInteger(fromSlot) || !Number.isSafeInteger(toSlot) ||
      fromSlot < 0 || toSlot < fromSlot) {
    throw new Error('Invalid public reconcile range');
  }
  const maxSignatures = options.maxSignatures ?? 25_000;
  const deadlineMs = options.deadlineMs ?? 30 * 60_000;
  const now = options.now ?? (() => Date.now());
  if (!Number.isInteger(maxSignatures) || maxSignatures < 1 || maxSignatures > 1_000_000 ||
      !Number.isInteger(deadlineMs) || deadlineMs < 1_000 || deadlineMs > 6 * 3_600_000) {
    throw new Error('Invalid public reconcile options');
  }
  const startedAt = now();
  const events: DiscoveryEvent[] = [];
  const seen = new Set<string>();
  let pages = 0;
  let signaturesRead = 0;
  let transactionsRead = 0;

  for (const program of [PUMP_PROGRAM, RAYDIUM_CPMM_PROGRAM]) {
    const found: Array<{ signature: string; slot: number }> = [];
    let before: string | undefined;
    let previousOldest = Number.POSITIVE_INFINITY;
    for (;;) {
      if (now() - startedAt > deadlineMs) {
        throw new Error('Public reconcile exceeded budget; review required');
      }
      const params: Record<string, unknown> =
        { commitment: 'finalized', limit: SIGNATURE_PAGE_LIMIT };
      if (before !== undefined) params.before = before;
      const page = await rpc.call('getSignaturesForAddress', [program, params]);
      pages++;
      if (!Array.isArray(page) || page.length > SIGNATURE_PAGE_LIMIT) {
        throw new Error('Public RPC response malformed');
      }
      if (page.length === 0) break; // no (more) history for this program
      let oldest = Number.POSITIVE_INFINITY;
      let belowRange = false;
      let firstSignature = '';
      for (const entry of page) {
        if (!isRecord(entry) || typeof entry.signature !== 'string' ||
            !BASE58.test(entry.signature) ||
            !Number.isSafeInteger(entry.slot) || (entry.slot as number) < 0) {
          throw new Error('Public RPC response malformed');
        }
        if (firstSignature.length === 0) firstSignature = entry.signature;
        const slot = entry.slot as number;
        oldest = Math.min(oldest, slot);
        if (slot < fromSlot) { belowRange = true; continue; }
        if (slot > toSlot) continue;               // head-side noise before the walk starts
        if (entry.err !== null && entry.err !== undefined) continue; // failures are not evidence
        if (seen.has(entry.signature)) continue;   // same tx touching both programs
        seen.add(entry.signature);
        found.push({ signature: entry.signature, slot });
        signaturesRead++;
        if (found.length > maxSignatures) {
          throw new Error('Public reconcile exceeded budget; review required');
        }
      }
      // A provider that echoes the cursor back, or whose pages get newer than
      // the previous page, is looping or restarting: never trust it. Equal
      // oldest slots across pages are legitimate (a page can split a slot).
      if ((before !== undefined && firstSignature === before) ||
          oldest > previousOldest) {
        throw new Error('Public RPC response malformed');
      }
      previousOldest = oldest;
      if (belowRange || page.length < SIGNATURE_PAGE_LIMIT) break;
      const last = page[page.length - 1];
      if (!isRecord(last) || typeof last.signature !== 'string') {
        throw new Error('Public RPC response malformed');
      }
      before = last.signature;
    }

    // Chronological order keeps event streams deterministic across providers.
    found.sort((a, b) => a.slot - b.slot || (a.signature < b.signature ? -1 : a.signature > b.signature ? 1 : 0));
    for (const entry of found) {
      if (now() - startedAt > deadlineMs) {
        throw new Error('Public reconcile exceeded budget; review required');
      }
      const raw = await rpc.call('getTransaction', [entry.signature, {
        // D1 measured 2026-10-21: real pump traffic includes version-1 (ALT)
        // transactions; maxSupportedTransactionVersion 0 makes mainnet-beta
        // answer -32015 for them. 'all' accepts every version, parser stays gate.
        commitment: 'finalized', maxSupportedTransactionVersion: 'all', encoding: 'jsonParsed'
      }]);
      transactionsRead++;
      if (raw === null) {
        // Finalized history that vanished is a provider problem, not a license
        // to silently skip evidence.
        throw new Error('Public reconcile transaction unavailable; review required');
      }
      for (const event of parseDiscoveryTransaction(raw, entry.signature)) {
        if (event.slot < fromSlot || event.slot > toSlot) {
          throw new Error('Public reconcile slot mismatch; review required');
        }
        events.push(event);
      }
    }
  }
  return { events, pages, signaturesRead, transactionsRead, estimatedCredits: 0 };
}
