import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { validSolanaAddress } from '../core/address.ts';
import type { DiscoveryEvent } from './events.ts';

export interface EventJournal {
  readonly path: string;
  append(events: readonly DiscoveryEvent[], loggedAt: string): Promise<number>;
}

const KINDS = new Set(['TOKEN_CREATED', 'PUMPSWAP_MIGRATED', 'RAYDIUM_POOL_CREATED']);
const SOURCES = new Set(['pumpfun', 'raydium-cpmm']);
const EVIDENCE = /^solana:[1-9A-HJ-NP-Za-km-z]{80,90}:(outer-[0-9]+|inner-[0-9]+-[0-9]+)$/;
const ISO = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;

type JournalLine = Readonly<{
  v: 1;
  kind: DiscoveryEvent['kind'];
  sourceId: DiscoveryEvent['sourceId'];
  mint: string;
  pool: string | null;
  slot: number;
  occurredAt: string;
  evidenceId: string;
  loggedAt: string;
  // Optional authority facts (zero-credit, only from SPL Token evidence in
  // the verified transaction). Old lines never carry them; readers must
  // treat absence as unknown.
  mintAuthorityRevoked?: boolean;
  freezeAuthorityRevoked?: boolean;
}>;

// Append-only JSONL corpus of verified discovery events. Deduplication is by
// evidenceId across restarts (crash replay must not double-count candidates).
// A failed append aborts the batch before the checkpoint advances, so lines
// are at-least-once in storage and exactly-once after dedupe.
export async function openEventJournal(path: string): Promise<EventJournal> {
  const seen = new Set<string>();
  try {
    const existing = await readFile(path, 'utf8');
    for (const line of existing.split('\n')) {
      if (line.trim().length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const evidenceId = (parsed as Record<string, unknown>).evidenceId;
        if (typeof evidenceId === 'string') seen.add(evidenceId);
      }
    }
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) {
      throw new Error('Unable to read event journal');
    }
  }
  return {
    path,
    async append(events: readonly DiscoveryEvent[], loggedAt: string): Promise<number> {
      if (!ISO.test(loggedAt)) throw new Error('Invalid journal timestamp');
      const lines: string[] = [];
      const pending: string[] = [];
      for (const event of events) {
        if (seen.has(event.evidenceId)) continue;
        validateEvent(event);
        if (!ISO.test(event.occurredAt)) throw new Error('Invalid journal event time');
        seen.add(event.evidenceId);
        const line: JournalLine = {
          v: 1,
          kind: event.kind,
          sourceId: event.sourceId,
          mint: event.mint,
          pool: event.pool,
          slot: event.slot,
          occurredAt: event.occurredAt,
          evidenceId: event.evidenceId,
          loggedAt,
          ...(typeof event.authorities?.mintAuthorityRevoked === 'boolean'
            ? { mintAuthorityRevoked: event.authorities.mintAuthorityRevoked } : {}),
          ...(typeof event.authorities?.freezeAuthorityRevoked === 'boolean'
            ? { freezeAuthorityRevoked: event.authorities.freezeAuthorityRevoked } : {})
        };
        lines.push(JSON.stringify(line));
        pending.push(event.evidenceId);
      }
      if (lines.length === 0) return 0;
      try {
        await mkdir(dirname(path), { recursive: true });
        await appendFile(path, `${lines.join('\n')}\n`, 'utf8');
      } catch {
        for (const evidenceId of pending) seen.delete(evidenceId);
        throw new Error('Unable to append event journal');
      }
      return lines.length;
    }
  };
}

function validateEvent(event: DiscoveryEvent): void {
  if (!KINDS.has(event.kind) || !SOURCES.has(event.sourceId) ||
      !validSolanaAddress(event.mint) ||
      (event.pool !== null && !validSolanaAddress(event.pool)) ||
      !Number.isSafeInteger(event.slot) || event.slot < 0 ||
      typeof event.evidenceId !== 'string' || !EVIDENCE.test(event.evidenceId)) {
    throw new Error('Invalid journal event');
  }
  if (event.authorities !== undefined) {
    const mintKnown = event.authorities.mintAuthorityRevoked === undefined ||
      typeof event.authorities.mintAuthorityRevoked === 'boolean';
    const freezeKnown = event.authorities.freezeAuthorityRevoked === undefined ||
      typeof event.authorities.freezeAuthorityRevoked === 'boolean';
    const anyKnown = typeof event.authorities.mintAuthorityRevoked === 'boolean' ||
      typeof event.authorities.freezeAuthorityRevoked === 'boolean';
    if (!mintKnown || !freezeKnown || !anyKnown) throw new Error('Invalid journal event');
  }
}
