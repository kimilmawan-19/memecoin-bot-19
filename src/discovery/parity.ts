// Set + field-level comparison between the two gap-reconciliation providers.
// Parity for the same slot range means: identical evidenceId sets AND every
// matched event agrees on kind, source, mint, pool, slot and time. Any
// difference is reported as evidence ids only — never event payloads — so a
// mismatch report can be logged without leaking anything beyond public ids.
import type { DiscoveryEvent } from './events.ts';

export type ParityReport = Readonly<{
  heliusOnly: readonly string[];
  publicOnly: readonly string[];
  matched: number;
  fieldMismatches: readonly string[];
  identical: boolean;
}>;

function indexByEvidence(events: readonly DiscoveryEvent[], side: 'helius' | 'public'):
    Map<string, DiscoveryEvent> {
  const map = new Map<string, DiscoveryEvent>();
  for (const event of events) {
    if (map.has(event.evidenceId)) {
      throw new Error(`Duplicate discovery evidence on ${side} side`);
    }
    map.set(event.evidenceId, event);
  }
  return map;
}

function sameFields(a: DiscoveryEvent, b: DiscoveryEvent): boolean {
  return a.kind === b.kind && a.sourceId === b.sourceId && a.mint === b.mint &&
    a.pool === b.pool && a.slot === b.slot && a.occurredAt === b.occurredAt;
}

export function compareGapEvents(
  helius: readonly DiscoveryEvent[],
  publicEvents: readonly DiscoveryEvent[]
): ParityReport {
  const left = indexByEvidence(helius, 'helius');
  const right = indexByEvidence(publicEvents, 'public');
  const heliusOnly = [...left.keys()].filter((id) => !right.has(id)).sort();
  const publicOnly = [...right.keys()].filter((id) => !left.has(id)).sort();
  const fieldMismatches: string[] = [];
  let matched = 0;
  for (const [id, event] of left) {
    const other = right.get(id);
    if (other === undefined) continue;
    matched++;
    if (!sameFields(event, other)) fieldMismatches.push(id);
  }
  fieldMismatches.sort();
  return {
    heliusOnly,
    publicOnly,
    matched,
    fieldMismatches,
    identical: heliusOnly.length === 0 && publicOnly.length === 0 &&
      fieldMismatches.length === 0
  };
}
