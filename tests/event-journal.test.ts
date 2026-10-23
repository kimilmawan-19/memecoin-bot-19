import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openEventJournal } from '../src/discovery/event-journal.ts';
import type { DiscoveryEvent } from '../src/discovery/events.ts';

const event: DiscoveryEvent = {
  kind: 'PUMPSWAP_MIGRATED',
  sourceId: 'pumpfun',
  mint: 'BS25eQTWCFzaqYGpeAuoDZaceS33zztBHLjKhQ1bpump',
  pool: '6qFN7wzuR4W91gsbRQ3C7kgyqCTjAVfHn9dgdMYmRaYR',
  slot: 459097362,
  occurredAt: '2026-10-20T04:00:00.000Z',
  evidenceId: `solana:${'5'.repeat(87)}:outer-2`
};

test('event journal appends JSONL, dedupes by evidenceId, and reloads after reopen', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'helius-journal-'));
  const path = join(directory, 'discovered-events.jsonl');
  try {
    const journal = await openEventJournal(path);
    assert.equal(await journal.append([event, event], '2026-10-20T04:00:01.000Z'), 1);
    assert.equal(await journal.append([event], '2026-10-20T04:00:02.000Z'), 0);

    const reopened = await openEventJournal(path);
    assert.equal(await reopened.append([event], '2026-10-20T04:00:03.000Z'), 0);
    const lines = (await readFile(path, 'utf8')).trim().split('\n');
    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    assert.equal(parsed.v, 1);
    assert.equal(parsed.kind, 'PUMPSWAP_MIGRATED');
    assert.equal(parsed.mint, event.mint);
    assert.equal(parsed.slot, event.slot);
    assert.equal(parsed.loggedAt, '2026-10-20T04:00:01.000Z');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('event journal persists optional authority facts and omits them when unknown', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'helius-journal-'));
  const path = join(directory, 'discovered-events.jsonl');
  try {
    const withFacts: DiscoveryEvent = {
      ...event,
      evidenceId: `solana:${'6'.repeat(87)}:outer-2`,
      authorities: { mintAuthorityRevoked: true, freezeAuthorityRevoked: true }
    };
    const partial: DiscoveryEvent = {
      ...event,
      evidenceId: `solana:${'7'.repeat(87)}:outer-2`,
      authorities: { mintAuthorityRevoked: false }
    };
    const journal = await openEventJournal(path);
    assert.equal(await journal.append([withFacts, partial, event], '2026-10-20T04:00:01.000Z'), 3);
    const lines = (await readFile(path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual([lines[0].mintAuthorityRevoked, lines[0].freezeAuthorityRevoked], [true, true]);
    assert.equal(lines[1].mintAuthorityRevoked, false);
    assert.equal('freezeAuthorityRevoked' in lines[1], false);
    assert.equal('mintAuthorityRevoked' in lines[2], false);

    const bad = { ...event, evidenceId: `solana:${'8'.repeat(87)}:outer-2`, authorities: { mintAuthorityRevoked: 'yes', freezeAuthorityRevoked: true } };
    await assert.rejects(journal.append([bad as unknown as DiscoveryEvent], '2026-10-20T04:00:02.000Z'),
      /Invalid journal event/);
    // The rejected batch must not have written anything.
    assert.equal((await readFile(path, 'utf8')).trim().split('\n').length, 3);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('event journal rejects invalid events and timestamps', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'helius-journal-'));
  const path = join(directory, 'discovered-events.jsonl');
  try {
    const journal = await openEventJournal(path);
    await assert.rejects(journal.append([event], 'not-a-time'), /Invalid journal timestamp/);
    await assert.rejects(
      journal.append([{ ...event, mint: 'nope' }], '2026-10-20T04:00:01.000Z'),
      /Invalid journal event/
    );
    await assert.rejects(
      journal.append([{ ...event, occurredAt: 'yesterday' }], '2026-10-20T04:00:01.000Z'),
      /Invalid journal event time/
    );
    await assert.rejects(
      journal.append([{ ...event, evidenceId: 'solana:xx:outer-1' }], '2026-10-20T04:00:01.000Z'),
      /Invalid journal event/
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('event journal tolerates corrupt trailing lines on reopen', async () => {
  const { writeFile } = await import('node:fs/promises');
  const directory = await mkdtemp(join(tmpdir(), 'helius-journal-'));
  const path = join(directory, 'discovered-events.jsonl');
  try {
    await writeFile(path, `broken-json-line\n${JSON.stringify({ v: 1, evidenceId: event.evidenceId })}\n`, 'utf8');
    const journal = await openEventJournal(path);
    assert.equal(await journal.append([event], '2026-10-20T04:00:01.000Z'), 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
