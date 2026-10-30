// Wall-clock persistence for the discovery-audit timer. Helius beta churns
// connections every 11-30 minutes, and the audit interval is hours long: a
// purely session-local setInterval would reset on every restart and could
// silently never fire (exactly what happened on Oct 30 — six restarts, zero
// audits). Storing the last SUCCESSFUL audit timestamp lets a new session
// schedule its first audit based on real elapsed wall-clock time instead.
import { readFile, writeFile } from 'node:fs/promises';

export const AUDIT_STATE_FILENAME = 'audit-state.json';

// First-fire delay for a new session. With persisted state: the remaining
// interval since the last successful audit, clamped to [floorMs, intervalMs].
// Without state (bootstrap, or corrupt/future stamps): audit after
// bootstrapMs instead of waiting a full multi-hour interval — otherwise
// connection churn (11-30 min) could starve the very first audit that is
// supposed to create the anchor. One cheap early audit fixes that forever.
export function initialAuditDelayMs(
  intervalMs: number, lastAuditAtMs: number | null, nowMs: number,
  floorMs = 60_000, bootstrapMs = 20 * 60_000
): number {
  if (lastAuditAtMs === null || !Number.isFinite(lastAuditAtMs)) {
    return Math.min(intervalMs, bootstrapMs);
  }
  const elapsed = nowMs - lastAuditAtMs;
  if (!Number.isFinite(elapsed) || elapsed <= 0) return Math.min(intervalMs, bootstrapMs);
  return Math.min(intervalMs, Math.max(floorMs, intervalMs - elapsed));
}

export async function readAuditStateMs(path: string): Promise<number | null> {
  try {
    const raw = JSON.parse(await readFile(path, 'utf8')) as { lastAuditAtMs?: unknown };
    return typeof raw.lastAuditAtMs === 'number' && Number.isFinite(raw.lastAuditAtMs)
      ? raw.lastAuditAtMs
      : null;
  } catch {
    return null;
  }
}

export async function writeAuditStateMs(path: string, lastAuditAtMs: number): Promise<void> {
  await writeFile(path, `${JSON.stringify({ v: 1, lastAuditAtMs })}\n`, 'utf8');
}
