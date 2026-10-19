import type { DiscoveryEvent } from './events.ts';
import { parseDiscoveryTransaction, PUMP_PROGRAM, RAYDIUM_CPMM_PROGRAM } from './parse-transaction.ts';

export type TransactionsForAddressPage = Readonly<{
  data: readonly unknown[];
  paginationToken: string | null;
}>;

export interface TransactionsForAddressRpc {
  transactionsForAddress(
    program: string,
    fromSlot: number,
    toSlot: number,
    limit?: number
  ): Promise<TransactionsForAddressPage>;
}

export type ReconcileOptions = Readonly<{
  pageLimit?: number;
  maxPages?: number;
  maxTransactions?: number;
  maxCredits?: number;
}>;

export type ReconcileResult = Readonly<{
  events: readonly DiscoveryEvent[];
  pages: number;
  transactionsRead: number;
  estimatedCredits: number;
}>;

const PROGRAMS = [PUMP_PROGRAM, RAYDIUM_CPMM_PROGRAM] as const;

// Bulk, bounded reconciliation over finalized program history. This scans all
// successful program transactions in the slot range; parseDiscoveryTransaction
// remains the only source of discovery evidence.
export async function reconcileSlotRange(
  rpc: TransactionsForAddressRpc,
  fromSlot: number,
  toSlot: number,
  options: ReconcileOptions = {}
): Promise<ReconcileResult> {
  if (!Number.isSafeInteger(fromSlot) || fromSlot < 0 ||
      !Number.isSafeInteger(toSlot) || toSlot < fromSlot) {
    throw new Error('Invalid reconcile slot range');
  }
  const pageLimit = options.pageLimit ?? 500;
  const maxPages = options.maxPages ?? 10_000;
  const maxTransactions = options.maxTransactions ?? 2_000_000;
  const maxCredits = options.maxCredits ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isInteger(pageLimit) || pageLimit < 1 || pageLimit > 1_000 ||
      !Number.isInteger(maxPages) || maxPages < 1 ||
      !Number.isInteger(maxTransactions) || maxTransactions < 1 ||
      !Number.isSafeInteger(maxCredits) || maxCredits < 1) {
    throw new Error('Invalid reconcile limits');
  }

  const events: DiscoveryEvent[] = [];
  const seen = new Set<string>();
  let pages = 0;
  let transactionsRead = 0;
  let estimatedCredits = 0;

  for (const program of PROGRAMS) {
    let paginationToken: string | null = null;
    let lastSlot = fromSlot;
    let programPages = 0;
    const seenTokens = new Set<string>();
    do {
      if (programPages >= maxPages) throw new Error('Reconcile page limit reached');
      const requestedToken: string | null = paginationToken;
      const page = await rpc.transactionsForAddress(program, fromSlot, toSlot, pageLimit);
      validatePage(page, pageLimit);
      if (page.data.length === 0 && page.paginationToken !== null) {
        throw new Error('Invalid transactions-for-address page');
      }
      if (page.paginationToken !== null &&
          (page.paginationToken === requestedToken || seenTokens.has(page.paginationToken))) {
        throw new Error('Invalid transactions-for-address pagination');
      }
      if (page.paginationToken !== null) seenTokens.add(page.paginationToken);
      programPages++;
      pages++;
      estimatedCredits += Math.max(10, Math.ceil(page.data.length / 100) * 10);
      if (estimatedCredits > maxCredits) throw new Error('Reconcile credit limit reached');

      for (const item of page.data) {
        const slot = itemSlot(item);
        if (slot < fromSlot || slot > toSlot || slot < lastSlot) {
          throw new Error('Invalid transactions-for-address order');
        }
        lastSlot = slot;
        const signature = itemSignature(item);
        for (const event of parseDiscoveryTransaction(item, signature)) {
          if (seen.has(event.evidenceId)) continue;
          seen.add(event.evidenceId);
          events.push(event);
        }
        transactionsRead++;
        if (transactionsRead > maxTransactions) {
          throw new Error('Reconcile transaction limit reached');
        }
      }
      paginationToken = page.paginationToken;
    } while (paginationToken !== null);
  }

  return { events, pages, transactionsRead, estimatedCredits };
}

export function estimateReconcileCredits(
  slots: number,
  transactionsPerSlot: number,
  pageLimit = 500
): Readonly<{ pages: number; credits: number }> {
  if (!Number.isSafeInteger(slots) || slots < 0 ||
      !Number.isSafeInteger(transactionsPerSlot) || transactionsPerSlot < 0 ||
      !Number.isInteger(pageLimit) || pageLimit < 1 || pageLimit > 1_000) {
    throw new Error('Invalid reconcile estimate');
  }
  const pages = Math.ceil((slots * transactionsPerSlot) / pageLimit);
  const creditsPerPage = Math.max(10, Math.ceil(pageLimit / 100) * 10);
  return { pages, credits: pages * creditsPerPage };
}

function validatePage(page: unknown, limit: number): asserts page is TransactionsForAddressPage {
  if (!page || typeof page !== 'object' || Array.isArray(page) ||
      !('data' in page) || !Array.isArray(page.data) || page.data.length > limit ||
      !('paginationToken' in page) ||
      !(page.paginationToken === null ||
        (typeof page.paginationToken === 'string' && page.paginationToken.length >= 1 &&
          page.paginationToken.length <= 128 && !/[\s\x00-\x1f]/.test(page.paginationToken)))) {
    throw new Error('Invalid transactions-for-address page');
  }
  for (const item of page.data) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Invalid transactions-for-address page');
    }
  }
}

function itemSlot(item: unknown): number {
  const value = item as Record<string, unknown>;
  if (!Number.isSafeInteger(value.slot) || (value.slot as number) < 0) {
    throw new Error('Invalid transactions-for-address page');
  }
  return value.slot as number;
}

function itemSignature(item: unknown): string {
  const value = item as Record<string, unknown>;
  const transaction = value.transaction;
  if (!transaction || typeof transaction !== 'object' || Array.isArray(transaction)) {
    throw new Error('Invalid transactions-for-address page');
  }
  const signatures = (transaction as Record<string, unknown>).signatures;
  if (!Array.isArray(signatures) || typeof signatures[0] !== 'string') {
    throw new Error('Invalid transactions-for-address page');
  }
  return signatures[0];
}
