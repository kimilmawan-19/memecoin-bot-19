import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export interface CreditBudget {
  readonly cap: number;
  used(): number;
  add(amount: number): Promise<void>;
}

type LedgerDocument = Readonly<{
  schemaVersion: 1;
  date: string;
  used: number;
}>;

const DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

function utcDate(now: () => Date): string {
  return now().toISOString().slice(0, 10);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

// Local, best-effort daily credit accounting. It mirrors Helius metering
// (1 credit per delivered stream event, 1 per getTransaction, GTFA pages by
// returned size) so a run cannot silently exceed a Free-plan budget. A failed
// ledger write is fatal: without the counter the cap cannot be enforced.
export async function openCreditBudget(
  path: string,
  cap: number,
  now: () => Date = () => new Date()
): Promise<CreditBudget> {
  if (!Number.isSafeInteger(cap) || cap < 1 || cap > 1_000_000_000) {
    throw new Error('Invalid credit budget cap');
  }
  let used = 0;
  let date = utcDate(now);
  try {
    const source = await readFile(path, 'utf8');
    const value: unknown = JSON.parse(source);
    if (isRecord(value) && value.schemaVersion === 1 &&
        typeof value.date === 'string' && DATE.test(value.date) &&
        Number.isSafeInteger(value.used) && (value.used as number) >= 0) {
      if (value.date === date) used = value.used as number;
    }
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) {
      throw new Error('Invalid credit ledger state');
    }
  }
  return {
    cap,
    used: () => used,
    async add(amount: number): Promise<void> {
      if (!Number.isSafeInteger(amount) || amount < 0) throw new Error('Invalid credit amount');
      const currentDate = utcDate(now);
      if (currentDate !== date) {
        date = currentDate;
        used = 0;
      }
      used += amount;
      const document: LedgerDocument = { schemaVersion: 1, date, used };
      const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
      let handle: Awaited<ReturnType<typeof open>> | undefined;
      try {
        await mkdir(dirname(path), { recursive: true });
        handle = await open(temporaryPath, 'wx', 0o600);
        await handle.writeFile(`${JSON.stringify(document)}\n`, 'utf8');
        await handle.sync();
        await handle.close();
        handle = undefined;
        await rename(temporaryPath, path);
      } catch {
        throw new Error('Unable to save credit ledger');
      } finally {
        await handle?.close().catch(() => {});
        await rm(temporaryPath, { force: true }).catch(() => {});
      }
    }
  };
}
