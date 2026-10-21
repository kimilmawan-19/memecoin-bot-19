import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validSolanaAddress } from '../core/address.ts';
import { validateCandles, type Candle } from './candles.ts';
import type { CandleProvider } from './replay.ts';
import { intervalMs, TIMEFRAME_AGGREGATES, type Timeframe } from './gecko.ts';

export type PoolHarvestMeta = Readonly<{
  pool: string;
  timeframe: Timeframe;
  aggregate: number;
  oldestT: number | null;
  newestT: number | null;
  missing: boolean;
  exhausted: boolean;
  lastHarvestAt: string;
}>;

export type StoreResolution = Readonly<{ timeframe: Timeframe; aggregate: number }>;

const FILE_SUFFIX = 'candles.jsonl';
const META_SUFFIX = 'harvest-meta.json';

export class FileCandleStore {
  readonly directory: string;
  readonly resolution: StoreResolution;

  constructor(directory: string, resolution: StoreResolution) {
    if (directory.trim().length === 0) throw new Error('Invalid candle directory');
    if (!TIMEFRAME_AGGREGATES[resolution.timeframe] ||
        !TIMEFRAME_AGGREGATES[resolution.timeframe].includes(resolution.aggregate)) {
      throw new Error('Invalid candle timeframe or aggregate');
    }
    this.directory = directory;
    this.resolution = resolution;
  }

  get intervalMs(): number {
    return intervalMs(this.resolution.timeframe, this.resolution.aggregate);
  }

  private poolDir(pool: string): string {
    if (!validSolanaAddress(pool)) throw new Error('Invalid pool address');
    return join(this.directory, pool);
  }

  private candlePath(pool: string): string {
    return join(this.poolDir(pool), `${this.resolution.timeframe}${this.resolution.aggregate}-${FILE_SUFFIX}`);
  }

  private metaPath(pool: string): string {
    return join(this.poolDir(pool), META_SUFFIX);
  }

  async load(pool: string): Promise<Candle[]> {
    let text: string;
    try {
      text = await readFile(this.candlePath(pool), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const candles = text.split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => parseCandleLine(line));
    candles.sort((a, b) => a.t - b.t);
    const deduped = new Map<number, Candle>();
    for (const candle of candles) deduped.set(candle.t, candle);
    const sorted = [...deduped.values()];
    validateCandles(sorted);
    return sorted;
  }

  // Merges incoming candles over the stored series (incoming wins per
  // timestamp), validates, then writes atomically via tmp+rename.
  async merge(pool: string, incoming: readonly Candle[]): Promise<readonly Candle[]> {
    const existing = await this.load(pool);
    const byTimestamp = new Map<number, Candle>();
    for (const candle of existing) byTimestamp.set(candle.t, candle);
    for (const candle of incoming) byTimestamp.set(candle.t, candle);
    const merged = [...byTimestamp.values()].sort((a, b) => a.t - b.t);
    validateCandles(merged);
    await mkdir(this.poolDir(pool), { recursive: true });
    const payload = merged.map((candle) => JSON.stringify(candle)).join('\n') + '\n';
    const path = this.candlePath(pool);
    const tmpPath = `${path}.${process.pid}.tmp`;
    try {
      await writeFile(tmpPath, payload, 'utf8');
      await rename(tmpPath, path);
    } catch (error) {
      await unlink(tmpPath).catch(() => undefined);
      throw error;
    }
    return merged;
  }

  async readMeta(pool: string): Promise<PoolHarvestMeta | null> {
    try {
      const raw = JSON.parse(await readFile(this.metaPath(pool), 'utf8')) as Record<string, unknown>;
      if (raw.pool !== pool ||
          raw.timeframe !== this.resolution.timeframe ||
          raw.aggregate !== this.resolution.aggregate ||
          typeof raw.lastHarvestAt !== 'string' ||
          typeof raw.missing !== 'boolean' ||
          !(raw.exhausted === undefined || raw.exhausted === true || raw.exhausted === false) ||
          !((raw.oldestT === null && raw.newestT === null) ||
            (typeof raw.oldestT === 'number' && typeof raw.newestT === 'number'))) {
        throw new Error('Invalid harvest meta');
      }
      return { ...(raw as unknown as PoolHarvestMeta), exhausted: raw.exhausted === true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async writeMeta(meta: PoolHarvestMeta): Promise<void> {
    if (meta.timeframe !== this.resolution.timeframe ||
        meta.aggregate !== this.resolution.aggregate) {
      throw new Error('Invalid harvest meta');
    }
    await mkdir(this.poolDir(meta.pool), { recursive: true });
    const path = this.metaPath(meta.pool);
    const tmpPath = `${path}.${process.pid}.tmp`;
    try {
      await writeFile(tmpPath, `${JSON.stringify(meta)}\n`, 'utf8');
      await rename(tmpPath, path);
    } catch (error) {
      await unlink(tmpPath).catch(() => undefined);
      throw error;
    }
  }

  provider(): CandleProvider {
    const self = this;
    return {
      async candles(pool: string, fromMs: number, toMs: number): Promise<readonly Candle[]> {
        try {
          const series = await self.load(pool);
          return series.filter((candle) => candle.t >= fromMs && candle.t <= toMs);
        } catch {
          // A corrupt or unreadable cache entry must surface as NO_DATA in the
          // backtest output, never as a silent partial series.
          return [];
        }
      }
    };
  }
}

function parseCandleLine(line: string): Candle {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error('Invalid candle series');
  }
  const value = parsed as Record<string, unknown> | null;
  if (!value || typeof value !== 'object') throw new Error('Invalid candle series');
  const candle: Candle = {
    t: Number(value.t),
    o: Number(value.o),
    h: Number(value.h),
    l: Number(value.l),
    c: Number(value.c),
    v: Number(value.v)
  };
  if (!Number.isSafeInteger(candle.t)) throw new Error('Invalid candle series');
  return candle;
}
