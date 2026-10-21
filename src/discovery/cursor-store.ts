import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { uptime } from 'node:os';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PUMP_PROGRAM, RAYDIUM_CPMM_PROGRAM } from './parse-transaction.ts';
import type { DiscoveryCursorState } from './poll.ts';
import { SOLANA_MAINNET_GENESIS_HASH } from '../providers/solana/helius-readonly.ts';

type StoredCursorDocument = Readonly<{
  schemaVersion: 2;
  network: 'solana-mainnet';
  genesisHash: string;
  updatedAt: string;
  cursors: DiscoveryCursorState;
}>;

export type DiscoveryProgramSchema = Readonly<{
  schemaHash: string;
  requiredInstructions: readonly string[];
}>;

export type AbandonedRange = Readonly<{
  at: string;
  fromSlot: number;
  toSlot: number;
  reason: string;
}>;

export type DiscoveryCheckpointV3 = Readonly<{
  schemaVersion: 3;
  network: 'solana-mainnet';
  genesisHash: string;
  updatedAt: string;
  committedSlot: number;
  programs: Readonly<Record<string, DiscoveryProgramSchema>>;
  legacy: DiscoveryCursorState | null;
  abandonedRanges?: readonly AbandonedRange[];
}>;

export type DiscoveryCheckpointRead =
  | Readonly<{ schemaVersion: 1 | 2; cursors: DiscoveryCursorState }>
  | DiscoveryCheckpointV3;

const PROGRAMS = new Set([PUMP_PROGRAM, RAYDIUM_CPMM_PROGRAM]);
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;
const DOCUMENT_KEYS = ['cursors', 'genesisHash', 'network', 'schemaVersion', 'updatedAt'];
const CHECKPOINT_V3_KEYS = [
  'committedSlot', 'genesisHash', 'legacy', 'network', 'programs', 'schemaVersion', 'updatedAt'
];

export async function readDiscoveryCheckpoint(path: string): Promise<DiscoveryCheckpointRead | null> {
  let source: string;
  try {
    source = await readFile(path, 'utf8');
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null;
    throw new Error('Unable to read local discovery checkpoint');
  }
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new Error('Invalid local discovery checkpoint');
  }
  if (!isRecord(value)) throw new Error('Invalid local discovery checkpoint');

  if (value.schemaVersion === 1 || value.schemaVersion === 2) {
    if (!sameKeys(value, DOCUMENT_KEYS) ||
        value.network !== 'solana-mainnet' || value.genesisHash !== SOLANA_MAINNET_GENESIS_HASH ||
        typeof value.updatedAt !== 'string' || !isExactIsoTime(value.updatedAt) ||
        !isRecord(value.cursors)) {
      throw new Error('Invalid local discovery checkpoint');
    }
    const cursors: Record<string, DiscoveryCursorState[string]> = {};
    if (value.schemaVersion === 1) {
      for (const [program, cursor] of Object.entries(value.cursors)) {
        if (!PROGRAMS.has(program) ||
            (cursor !== null && (typeof cursor !== 'string' || !SIGNATURE.test(cursor)))) {
          throw new Error('Invalid local discovery checkpoint');
        }
        cursors[program] = { cursor, backfill: null };
      }
    } else {
      for (const [program, state] of Object.entries(value.cursors)) {
        if (!PROGRAMS.has(program) || !validStoredProgramCursor(state)) {
          throw new Error('Invalid local discovery checkpoint');
        }
        cursors[program] = state;
      }
    }
    return { schemaVersion: value.schemaVersion, cursors };
  }

  if (value.schemaVersion !== 3) throw new Error('Invalid local discovery checkpoint');
  const hasAbandoned = Object.prototype.hasOwnProperty.call(value, 'abandonedRanges');
  const allowedKeys = hasAbandoned ? [...CHECKPOINT_V3_KEYS, 'abandonedRanges'] : CHECKPOINT_V3_KEYS;
  if (!sameKeys(value, allowedKeys) ||
      value.network !== 'solana-mainnet' || value.genesisHash !== SOLANA_MAINNET_GENESIS_HASH ||
      typeof value.updatedAt !== 'string' || !isExactIsoTime(value.updatedAt) ||
      !Number.isSafeInteger(value.committedSlot) || (value.committedSlot as number) < 0 ||
      !isRecord(value.programs) ||
      (value.legacy !== null && !isRecord(value.legacy)) ||
      (hasAbandoned && !validAbandonedRanges(value.abandonedRanges))) {
    throw new Error('Invalid local discovery checkpoint');
  }
  if (!validProgramSchemas(value.programs)) throw new Error('Invalid local discovery checkpoint');
  let legacy: DiscoveryCursorState | null = null;
  if (value.legacy !== null) {
    const cursors: Record<string, DiscoveryCursorState[string]> = {};
    for (const [program, state] of Object.entries(value.legacy)) {
      if (!PROGRAMS.has(program) || !validStoredProgramCursor(state)) {
        throw new Error('Invalid local discovery checkpoint');
      }
      cursors[program] = state;
    }
    legacy = cursors;
  }
  return {
    schemaVersion: 3,
    network: 'solana-mainnet',
    genesisHash: SOLANA_MAINNET_GENESIS_HASH,
    updatedAt: value.updatedAt,
    committedSlot: value.committedSlot as number,
    programs: value.programs as Record<string, DiscoveryProgramSchema>,
    legacy,
    abandonedRanges: hasAbandoned ? value.abandonedRanges as AbandonedRange[] : []
  };
}

export async function readDiscoveryCursorState(path: string): Promise<DiscoveryCursorState | null> {
  const checkpoint = await readDiscoveryCheckpoint(path);
  if (checkpoint === null) return null;
  if (checkpoint.schemaVersion === 1 || checkpoint.schemaVersion === 2) return checkpoint.cursors;
  throw new Error('Invalid local discovery checkpoint');
}

export async function writeDiscoveryCheckpointV3(
  path: string,
  checkpoint: DiscoveryCheckpointV3
): Promise<void> {
  if (!Number.isFinite(new Date(checkpoint.updatedAt).getTime()) || !isExactIsoTime(checkpoint.updatedAt)) {
    throw new Error('Invalid discovery checkpoint time');
  }
  if (checkpoint.schemaVersion !== 3 || checkpoint.network !== 'solana-mainnet' ||
      checkpoint.genesisHash !== SOLANA_MAINNET_GENESIS_HASH ||
      !Number.isSafeInteger(checkpoint.committedSlot) || checkpoint.committedSlot < 0 ||
      !validProgramSchemas(checkpoint.programs) ||
      (checkpoint.legacy !== null && !validCursorMap(checkpoint.legacy)) ||
      (checkpoint.abandonedRanges !== undefined && !validAbandonedRanges(checkpoint.abandonedRanges))) {
    throw new Error('Invalid discovery checkpoint state');
  }
  const previous = await readDiscoveryCheckpoint(path);
  if (previous && previous.schemaVersion === 3) {
    if (checkpoint.committedSlot < previous.committedSlot) {
      throw new Error('Discovery checkpoint cannot move backwards');
    }
    if ((checkpoint.abandonedRanges?.length ?? 0) < (previous.abandonedRanges?.length ?? 0)) {
      throw new Error('Discovery checkpoint cannot lose abandoned ranges');
    }
  }
  const document = {
    schemaVersion: 3 as const,
    network: 'solana-mainnet' as const,
    genesisHash: SOLANA_MAINNET_GENESIS_HASH,
    updatedAt: checkpoint.updatedAt,
    committedSlot: checkpoint.committedSlot,
    programs: checkpoint.programs,
    legacy: checkpoint.legacy,
    ...(checkpoint.abandonedRanges && checkpoint.abandonedRanges.length > 0
      ? { abandonedRanges: [...checkpoint.abandonedRanges] } : {})
  };
  await writeJsonAtomic(path, document);
}

export async function writeDiscoveryCursorState(
  path: string,
  cursors: DiscoveryCursorState,
  updatedAt = new Date()
): Promise<void> {
  if (!Number.isFinite(updatedAt.getTime())) throw new Error('Invalid discovery checkpoint time');
  for (const [program, state] of Object.entries(cursors)) {
    if (!PROGRAMS.has(program) || !validStoredProgramCursor(state)) {
      throw new Error('Invalid discovery cursor state');
    }
  }
  const previous = await readDiscoveryCheckpoint(path);
  if (previous?.schemaVersion === 3) {
    throw new Error('Discovery checkpoint schema is newer; legacy poller cannot overwrite it');
  }
  const document: StoredCursorDocument = {
    schemaVersion: 2,
    network: 'solana-mainnet',
    genesisHash: SOLANA_MAINNET_GENESIS_HASH,
    updatedAt: updatedAt.toISOString(),
    cursors
  };
  await writeJsonAtomic(path, document);
}

async function writeJsonAtomic(path: string, document: unknown): Promise<void> {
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
    throw new Error('Unable to save local discovery checkpoint');
  } finally {
    await handle?.close().catch(() => {});
    await rm(temporaryPath, { force: true }).catch(() => {});
  }
}

export async function withDiscoveryCursorLock<T>(path: string, action: () => Promise<T>): Promise<T> {
  try {
    await mkdir(dirname(path), { recursive: true });
  } catch {
    throw new Error('Unable to create local discovery lock');
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      handle = await open(path, 'wx', 0o600);
      break;
    } catch (error) {
      if (!error || typeof error !== 'object' || (error as { code?: string }).code !== 'EEXIST') {
        throw new Error('Unable to create local discovery lock');
      }
      // One recovery attempt: steal the lock only when its holder is provably
      // dead (created before the current boot, or recorded PID gone).
      if (attempt === 1 || !(await tryStealStaleLock(path))) {
        throw new Error('Discovery poll is already running or a stale local lock needs review');
      }
    }
  }
  if (!handle) throw new Error('Unable to create local discovery lock');
  try {
    await handle.writeFile(`${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`);
    return await action();
  } finally {
    await handle.close().catch(() => {});
    await rm(path, { force: true }).catch(() => {});
  }
}

const MIN_STEAL_AGE_MS = 120_000;

async function tryStealStaleLock(path: string): Promise<boolean> {
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(path)).mtimeMs;
  } catch {
    return false;
  }
  // Anything created before the current boot cannot have a live holder:
  // the reboot killed it. Unattended machines must recover from hard power loss.
  const bootMs = Date.now() - Math.max(0, Math.floor(uptime() * 1000));
  if (mtimeMs < bootMs) {
    await rm(path, { force: true });
    return true;
  }
  let info: Record<string, unknown>;
  try {
    info = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  } catch {
    return false; // Unreadable lock: keep the manual-review rule.
  }
  if (typeof info.pid !== 'number' || typeof info.startedAt !== 'string') return false;
  const startedMs = Date.parse(info.startedAt);
  if (!Number.isSafeInteger(startedMs)) return false;
  if (Date.now() - startedMs < MIN_STEAL_AGE_MS) return false; // young lock: race-safe
  if (processAlive(info.pid)) return false;
  await rm(path, { force: true });
  return true;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function sameKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  return actual.length === sortedExpected.length && actual.every((key, index) => key === sortedExpected[index]);
}

function validStoredProgramCursor(value: unknown): value is DiscoveryCursorState[string] {
  if (!isRecord(value) || !sameKeys(value, ['cursor', 'backfill']) ||
      (value.cursor !== null && (typeof value.cursor !== 'string' || !SIGNATURE.test(value.cursor)))) return false;
  if (value.backfill === null) return true;
  if (!isRecord(value.backfill) || !sameKeys(value.backfill, ['anchor', 'before', 'targetHead'])) return false;
  return (value.backfill.anchor === null ||
      (typeof value.backfill.anchor === 'string' && SIGNATURE.test(value.backfill.anchor))) &&
    typeof value.backfill.before === 'string' && SIGNATURE.test(value.backfill.before) &&
    typeof value.backfill.targetHead === 'string' && SIGNATURE.test(value.backfill.targetHead);
}

function validCursorMap(value: unknown): value is DiscoveryCursorState {
  if (!isRecord(value)) return false;
  return Object.entries(value).every(([program, state]) =>
    PROGRAMS.has(program) && validStoredProgramCursor(state));
}

function validAbandonedRanges(value: unknown): value is readonly AbandonedRange[] {
  return Array.isArray(value) && value.length <= 100 &&
    value.every((entry) => validAbandonedRange(entry));
}

function validAbandonedRange(value: unknown): value is AbandonedRange {
  if (!isRecord(value) || !sameKeys(value, ['at', 'fromSlot', 'reason', 'toSlot']) ||
      typeof value.at !== 'string' || !isExactIsoTime(value.at) ||
      typeof value.reason !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value.reason) ||
      !Number.isSafeInteger(value.fromSlot) || (value.fromSlot as number) < 0 ||
      !Number.isSafeInteger(value.toSlot) || (value.toSlot as number) < (value.fromSlot as number)) {
    return false;
  }
  return true;
}

function validProgramSchemas(value: Record<string, unknown>): boolean {
  return Object.entries(value).every(([program, schema]) =>
    PROGRAMS.has(program) && validProgramSchema(schema));
}

function validProgramSchema(value: unknown): value is DiscoveryProgramSchema {
  if (!isRecord(value) || !sameKeys(value, ['requiredInstructions', 'schemaHash']) ||
      typeof value.schemaHash !== 'string' || !/^[0-9a-f]{64}$/.test(value.schemaHash) ||
      !Array.isArray(value.requiredInstructions) ||
      value.requiredInstructions.length < 1 || value.requiredInstructions.length > 50) return false;
  return value.requiredInstructions.every((name) =>
    typeof name === 'string' && name.length >= 1 && name.length <= 64 &&
    /^[A-Za-z0-9_]+$/.test(name));
}

function isExactIsoTime(value: string): boolean {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}
