import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openCreditBudget } from '../src/discovery/credit-ledger.ts';

test('credit ledger accumulates per UTC day, survives reopen, and rolls over', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'helius-ledger-'));
  const path = join(directory, 'ledger.json');
  try {
    let now = new Date('2026-10-20T05:00:00.000Z');
    const budget = await openCreditBudget(path, 100, () => now);
    await budget.add(30);
    assert.equal(budget.used(), 30);

    const reopened = await openCreditBudget(path, 100, () => now);
    assert.equal(reopened.used(), 30);
    await reopened.add(5);
    assert.equal(reopened.used(), 35);

    now = new Date('2026-10-21T00:00:00.000Z');
    await reopened.add(5);
    assert.equal(reopened.used(), 5);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('credit ledger rejects invalid caps and amounts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'helius-ledger-'));
  const path = join(directory, 'ledger.json');
  try {
    await assert.rejects(openCreditBudget(path, 0), /Invalid credit budget cap/);
    const budget = await openCreditBudget(path, 100);
    await assert.rejects(budget.add(-1), /Invalid credit amount/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
