import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  AUDIT_STATE_FILENAME, initialAuditDelayMs, readAuditStateMs, writeAuditStateMs
} from '../src/discovery/audit-state.ts';

test('audit delay catches up to wall clock across restarts', () => {
  const interval = 180 * 60_000;
  const now = Date.UTC(2026, 9, 30, 12, 0, 0);
  // bootstrap (no state yet): early first audit establishes the anchor
  assert.equal(initialAuditDelayMs(interval, null, now), 20 * 60_000);
  // restarted 30 minutes after a successful audit -> next fire in 150 minutes
  assert.equal(initialAuditDelayMs(interval, now - 30 * 60_000, now), 150 * 60_000);
  // full interval elapsed -> fire at the connection-setup floor, never negative
  assert.equal(initialAuditDelayMs(interval, now - 200 * 60_000, now), 60_000);
  // clock skew (future state) re-bootstraps early rather than trusting the clock
  assert.equal(initialAuditDelayMs(interval, now + 60_000, now), 20 * 60_000);
  // a short interval never exceeds its own length at bootstrap
  assert.equal(initialAuditDelayMs(10 * 60_000, null, now), 10 * 60_000);
});

test('audit state file round-trips and degrades to null, never throws', async () => {
  assert.equal(AUDIT_STATE_FILENAME, 'audit-state.json');
  const dir = await mkdtemp(join(tmpdir(), 'audit-state-'));
  try {
    assert.equal(await readAuditStateMs(join(dir, 'missing.json')), null);
    const path = join(dir, 'audit-state.json');
    const stamp = Date.UTC(2026, 9, 30, 6, 0, 0);
    await writeAuditStateMs(path, stamp);
    assert.equal(await readAuditStateMs(path), stamp);
    await writeFile(path, 'not json{{', 'utf8');
    assert.equal(await readAuditStateMs(path), null);
    await writeFile(path, JSON.stringify({ v: 1, lastAuditAtMs: 'oops' }), 'utf8');
    assert.equal(await readAuditStateMs(path), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
