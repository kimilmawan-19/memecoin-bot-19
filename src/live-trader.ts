import { existsSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validSolanaAddress } from './core/address.ts';
import { GeckoTerminalClient } from './backtest/gecko.ts';
import { decodeMintAuthorityState } from './enrichment/mint-facts.ts';
import type { AuthorityLookupPort, LiquidityLookupPort } from './shadow/engine.ts';
import { PublicRpcClient } from './providers/solana/public-rpc.ts';
import { SolanaTxRpcClient } from './providers/solana/tx-rpc.ts';
import { JupiterSwapV2Client } from './providers/jupiter/swap-v2.ts';
import { JupiterSwapV2Executor } from './execution/jupiter/swap-v2-exec.ts';
import {
  buildMenuKeyboard, createTelegramNotifierFromEnv, escapeHtml
} from './notifications/telegram.ts';
import { loadBurnerSigner } from './wallet/burner.ts';
import {
  appendLiveTrade, DEFAULT_LIVE_CONFIG, initialLiveState, LiveTraderEngine,
  readLiveState, writeLiveState, type LiveConfig
} from './live/engine.ts';

const defaultJournalPath = fileURLToPath(new URL('../data/discovered-events.jsonl', import.meta.url));
const defaultStatePath = fileURLToPath(new URL('../data/live-state.json', import.meta.url));
const defaultTradesPath = fileURLToPath(new URL('../data/live-trades.jsonl', import.meta.url));
const defaultPauseFlagPath = fileURLToPath(new URL('../data/pause-entries.flag', import.meta.url));
const defaultWalletPath = join(homedir(), '.config', 'memecoin-bot', 'burner-wallet.json');
const DEFAULT_PUBLIC_RPC = 'https://api.mainnet-beta.solana.com';

type CliArgs = Readonly<{
  confirmLive: boolean;
  journalPath: string;
  statePath: string;
  tradesPath: string;
  walletPath: string;
  rpcUrl: string;
  pollSeconds: number;
  statusIntervalSeconds: number;
  positionUsd: number;
  minLiquidityUsd: number;
  maxLiquidityUsd: number;
  minSellsM5: number;
  minSellersM5: number;
  maxBuySellRatio: number;
  ratchetActivatePct: number;
  ratchetFloorPct: number;
  partialExitPct: number;
  runnerFloorPct: number;
  runnerTrailActivatePct: number;
  runnerTrailDropPct: number;
  runnerTp2Pct: number;
  stagnationMinutes: number;
  maxConcurrent: number;
  maxDailyLossUsd: number;
  maxCumulativeLossUsd: number;
}>;

function parsePositiveNumber(raw: string | undefined, flag: string): number {
  if (!raw) throw new Error(`Missing value for ${flag}`);
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`Invalid ${flag} value`);
  return value;
}

function parseNumberInRange(raw: string | undefined, flag: string, min: number, max: number): number {
  if (raw === undefined || raw.trim().length === 0) throw new Error(`Missing value for ${flag}`);
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Invalid ${flag} value (expected ${min}..${max})`);
  }
  return value;
}

function parsePositiveInt(raw: string | undefined, flag: string): number {
  if (!raw || !/^[1-9][0-9]*$/.test(raw)) throw new Error(`Invalid ${flag} value`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid ${flag} value`);
  return value;
}

function parseNonNegInt(raw: string | undefined, flag: string): number {
  if (!raw || !/^(?:0|[1-9][0-9]*)$/.test(raw)) throw new Error(`Invalid ${flag} value`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > 1_000) throw new Error(`Invalid ${flag} value`);
  return value;
}

function parseArgs(argv: readonly string[]): CliArgs {
  let confirmLive = false;
  let journalPath = defaultJournalPath;
  let statePath = defaultStatePath;
  let tradesPath = defaultTradesPath;
  let walletPath = defaultWalletPath;
  let rpcUrl = DEFAULT_PUBLIC_RPC;
  let pollSeconds = 4;
  let statusIntervalSeconds = 900;
  let positionUsd = DEFAULT_LIVE_CONFIG.positionUsd;
  let minLiquidityUsd = DEFAULT_LIVE_CONFIG.minLiquidityUsd;
  let maxLiquidityUsd = DEFAULT_LIVE_CONFIG.maxLiquidityUsd;
  let minSellsM5 = DEFAULT_LIVE_CONFIG.minSellsM5;
  let minSellersM5 = DEFAULT_LIVE_CONFIG.minSellersM5;
  let maxBuySellRatio = DEFAULT_LIVE_CONFIG.maxBuySellRatio;
  let ratchetActivatePct = DEFAULT_LIVE_CONFIG.ratchetActivateFraction * 100;
  let ratchetFloorPct = DEFAULT_LIVE_CONFIG.ratchetFloorFraction * 100;
  let partialExitPct = DEFAULT_LIVE_CONFIG.partialExitFraction * 100;
  let runnerFloorPct = DEFAULT_LIVE_CONFIG.runnerStopFloorFraction * 100;
  let runnerTrailActivatePct = DEFAULT_LIVE_CONFIG.runnerTrailActivateFraction * 100;
  let runnerTrailDropPct = DEFAULT_LIVE_CONFIG.runnerTrailDropFraction * 100;
  let runnerTp2Pct = DEFAULT_LIVE_CONFIG.runnerTakeProfitFraction * 100;
  let stagnationMinutes = DEFAULT_LIVE_CONFIG.stagnationHoldMs / 60_000;
  let maxConcurrent = DEFAULT_LIVE_CONFIG.maxConcurrent;
  let maxDailyLossUsd = DEFAULT_LIVE_CONFIG.maxDailyLossUsd;
  let maxCumulativeLossUsd = DEFAULT_LIVE_CONFIG.maxCumulativeLossUsd;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--confirm-live') { confirmLive = true; continue; }
    const next = argv[++i];
    if (!next) throw new Error(`Missing value for ${arg}`);
    if (arg === '--journal-path') journalPath = next;
    else if (arg === '--state-path') statePath = next;
    else if (arg === '--trades-path') tradesPath = next;
    else if (arg === '--wallet-path') walletPath = next;
    else if (arg === '--rpc-url') rpcUrl = next;
    else if (arg === '--poll-seconds') pollSeconds = parsePositiveInt(next, arg);
    else if (arg === '--status-interval-seconds') statusIntervalSeconds = parsePositiveInt(next, arg);
    else if (arg === '--position-usd') positionUsd = parsePositiveNumber(next, arg);
    else if (arg === '--min-liquidity-usd') minLiquidityUsd = parsePositiveNumber(next, arg);
    else if (arg === '--max-liquidity-usd') maxLiquidityUsd = parseNumberInRange(next, arg, 0, 100_000_000);
    else if (arg === '--min-sells-m5') minSellsM5 = parseNonNegInt(next, arg);
    else if (arg === '--min-sellers-m5') minSellersM5 = parseNonNegInt(next, arg);
    else if (arg === '--max-buy-sell-ratio') maxBuySellRatio = parseNumberInRange(next, arg, 0, 1_000);
    else if (arg === '--ratchet-activate-pct') ratchetActivatePct = parseNumberInRange(next, arg, 0, 100);
    else if (arg === '--ratchet-floor-pct') ratchetFloorPct = parseNumberInRange(next, arg, -50, 50);
    else if (arg === '--partial-exit-pct') partialExitPct = parseNumberInRange(next, arg, 0, 95);
    else if (arg === '--runner-floor-pct') runnerFloorPct = parseNumberInRange(next, arg, -50, 100);
    else if (arg === '--runner-trail-activate-pct') runnerTrailActivatePct = parseNumberInRange(next, arg, 0, 500);
    else if (arg === '--runner-trail-drop-pct') runnerTrailDropPct = parseNumberInRange(next, arg, 0, 90);
    else if (arg === '--runner-tp2-pct') runnerTp2Pct = parseNumberInRange(next, arg, 0, 1_000);
    else if (arg === '--stagnation-minutes') stagnationMinutes = parseNumberInRange(next, arg, 0, 720);
    else if (arg === '--max-concurrent') maxConcurrent = parsePositiveInt(next, arg);
    else if (arg === '--max-daily-loss-usd') maxDailyLossUsd = parsePositiveNumber(next, arg);
    else if (arg === '--max-cumulative-loss-usd') maxCumulativeLossUsd = parsePositiveNumber(next, arg);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (maxLiquidityUsd !== 0 && maxLiquidityUsd <= minLiquidityUsd) {
    throw new Error('--max-liquidity-usd must be 0 or greater than --min-liquidity-usd');
  }
  if (pollSeconds < 2 || pollSeconds > 60) throw new Error('--poll-seconds must be between 2 and 60');
  if (maxConcurrent > 3) throw new Error('--max-concurrent exceeds micro-pilot cap (3)');
  if (positionUsd > DEFAULT_LIVE_CONFIG.maxPositionUsdCeiling) {
    throw new Error(`--position-usd exceeds micro-pilot cap ($${DEFAULT_LIVE_CONFIG.maxPositionUsdCeiling})`);
  }
  return {
    confirmLive, journalPath, statePath, tradesPath, walletPath, rpcUrl,
    pollSeconds, statusIntervalSeconds, positionUsd, minLiquidityUsd, maxLiquidityUsd,
    minSellsM5, minSellersM5, maxBuySellRatio, ratchetActivatePct, ratchetFloorPct,
    partialExitPct, runnerFloorPct, runnerTrailActivatePct, runnerTrailDropPct, runnerTp2Pct,
    stagnationMinutes, maxConcurrent, maxDailyLossUsd, maxCumulativeLossUsd
  };
}

function makeRpcAuthoritySource(rpc: PublicRpcClient): AuthorityLookupPort {
  return {
    async fetchMintAuthorities(mints) {
      const result = new Map<string, Readonly<{ mintAuthorityRevoked: boolean; freezeAuthorityRevoked: boolean }>>();
      if (mints.length === 0) return result;
      const raw = await rpc.call('getMultipleAccounts', [mints, { encoding: 'base64' }]);
      if (!raw || typeof raw !== 'object' || !('value' in raw)) return result;
      const list = (raw as { value?: unknown }).value;
      if (!Array.isArray(list)) return result;
      for (let i = 0; i < mints.length && i < list.length; i++) {
        const entry = list[i];
        if (!entry || typeof entry !== 'object' || !('data' in entry)) continue;
        const data = (entry as { data?: unknown }).data;
        if (!Array.isArray(data) || typeof data[0] !== 'string') continue;
        const decoded = decodeMintAuthorityState(data[0]);
        if (decoded) result.set(mints[i], decoded);
      }
      return result;
    }
  };
}

function makeGeckoLiquiditySource(gecko: GeckoTerminalClient): LiquidityLookupPort {
  return {
    async fetchPoolLiquidityUsd(pool) {
      const info = await gecko.fetchPoolInfo(pool);
      if (info.delisted === true) return null;
      return info.reserveInUsd;
    },
    async fetchPoolEntrySnapshot(pool) {
      const info = await gecko.fetchPoolInfo(pool);
      if (info.delisted === true) return { liquidityUsd: null, telemetry: {} };
      return {
        liquidityUsd: info.reserveInUsd,
        poolCreatedAtMs: info.poolCreatedAtMs ?? null,
        quoteTokenMint: info.quoteTokenMint ?? null,
        telemetry: {
          fdvUsd: info.fdvUsd ?? null,
          marketCapUsd: info.marketCapUsd ?? null,
          volumeM5Usd: info.volumeM5Usd ?? null,
          buysM5: info.buysM5 ?? null,
          sellsM5: info.sellsM5 ?? null,
          buyersM5: info.buyersM5 ?? null,
          sellersM5: info.sellersM5 ?? null,
          priceChangeM5Pct: info.priceChangeM5Pct ?? null
        }
      };
    }
  };
}

async function bootstrapStateFromJournal(journalPath: string): Promise<{
  offsetBytes: number;
  seenMints: string[];
}> {
  try {
    const raw = await readFile(journalPath);
    const lastNewline = raw.lastIndexOf(0x0a);
    const offsetBytes = lastNewline >= 0 ? lastNewline + 1 : 0;
    const text = raw.subarray(0, offsetBytes).toString('utf8');
    const seen = new Set<string>();
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line) as { mint?: unknown };
        if (typeof obj.mint === 'string' && validSolanaAddress(obj.mint)) seen.add(obj.mint);
      } catch {
        continue;
      }
    }
    return { offsetBytes, seenMints: [...seen].slice(-5_000) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { offsetBytes: 0, seenMints: [] };
    throw error;
  }
}

async function readNewJournalLines(journalPath: string, fromOffset: number): Promise<{
  lines: string[];
  nextOffset: number;
}> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(journalPath, 'r');
    const info = await handle.stat();
    const start = info.size < fromOffset ? 0 : fromOffset;
    const length = info.size - start;
    if (length <= 0) return { lines: [], nextOffset: start };
    const buffer = Buffer.alloc(Math.min(length, 4 * 1024 * 1024));
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, start);
    if (bytesRead <= 0) return { lines: [], nextOffset: start };
    const slice = buffer.subarray(0, bytesRead);
    const lastNewline = slice.lastIndexOf(0x0a);
    if (lastNewline < 0) return { lines: [], nextOffset: start };
    const completeChunk = slice.subarray(0, lastNewline).toString('utf8');
    return {
      lines: completeChunk.split('\n').filter((line) => line.trim().length > 0),
      nextOffset: start + lastNewline + 1
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { lines: [], nextOffset: fromOffset };
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function writeJsonLine(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function resolveTxRpc(explicitUrl: string): SolanaTxRpcClient {
  const heliusKey = process.env.HELIUS_API_KEY?.trim();
  if (explicitUrl === DEFAULT_PUBLIC_RPC && heliusKey) {
    return new SolanaTxRpcClient({ endpoint: 'https://mainnet.helius-rpc.com/', apiKey: heliusKey });
  }
  return new SolanaTxRpcClient({ endpoint: explicitUrl });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.confirmLive) {
    process.stderr.write(
      'Refusing to start live trader without explicit --confirm-live flag. Use memecoin-shadow.service for read-only shadow mode.\n'
    );
    process.exitCode = 2;
    return;
  }

  const { signer } = await loadBurnerSigner(args.walletPath);
  const publicRpc = new PublicRpcClient(args.rpcUrl, { requestsPerMinute: 30, heavyRequestsPerMinute: 6 });
  const txRpc = resolveTxRpc(args.rpcUrl);
  const gecko = new GeckoTerminalClient({ requestsPerMinute: 20 });
  const quoteClient = new JupiterSwapV2Client({ apiKey: process.env.JUPITER_API_KEY });
  const executor = new JupiterSwapV2Executor({ apiKey: process.env.JUPITER_API_KEY });
  const notifier = createTelegramNotifierFromEnv(process.env);

  let state = await readLiveState(args.statePath);
  if (!state) {
    const boot = await bootstrapStateFromJournal(args.journalPath);
    state = initialLiveState(Date.now(), boot.offsetBytes, boot.seenMints);
    await writeLiveState(args.statePath, state);
  }

  const config: LiveConfig = {
    ...DEFAULT_LIVE_CONFIG,
    positionUsd: args.positionUsd,
    minLiquidityUsd: args.minLiquidityUsd,
    maxLiquidityUsd: args.maxLiquidityUsd,
    minSellsM5: args.minSellsM5,
    minSellersM5: args.minSellersM5,
    maxBuySellRatio: args.maxBuySellRatio,
    ratchetActivateFraction: args.ratchetActivatePct / 100,
    ratchetFloorFraction: args.ratchetFloorPct / 100,
    partialExitFraction: args.partialExitPct / 100,
    runnerStopFloorFraction: args.runnerFloorPct / 100,
    runnerTrailActivateFraction: args.runnerTrailActivatePct / 100,
    runnerTrailDropFraction: args.runnerTrailDropPct / 100,
    runnerTakeProfitFraction: args.runnerTp2Pct / 100,
    stagnationHoldMs: Math.round(args.stagnationMinutes * 60_000),
    maxConcurrent: args.maxConcurrent,
    maxDailyLossUsd: args.maxDailyLossUsd,
    maxCumulativeLossUsd: args.maxCumulativeLossUsd
  };

  const engine = new LiveTraderEngine({
    config,
    signer,
    authorities: makeRpcAuthoritySource(publicRpc),
    liquidity: makeGeckoLiquiditySource(gecko),
    quoteClient,
    executor,
    rpc: txRpc,
    notifier,
    isEntryPaused: () => existsSync(defaultPauseFlagPath),
    persistence: {
      saveState: (next) => writeLiveState(args.statePath, next),
      appendTrade: (trade) => appendLiveTrade(args.tradesPath, trade),
      onEvent: (event) => writeJsonLine({ ...event, ts: new Date().toISOString() })
    }
  }, state);

  await engine.reconcileOnStartup();
  const solBalance = Number(await txRpc.getBalanceLamports(signer.publicKey)) / 1_000_000_000;
  const snap = engine.snapshot();

  writeJsonLine({
    mode: 'live-ready',
    wallet: signer.publicKey,
    solBalance: +solBalance.toFixed(6),
    positionUsd: config.positionUsd,
    minLiquidityUsd: config.minLiquidityUsd,
    maxLiquidityUsd: config.maxLiquidityUsd,
    minSellsM5: config.minSellsM5,
    minSellersM5: config.minSellersM5,
    maxBuySellRatio: config.maxBuySellRatio,
    ratchetActivateFraction: config.ratchetActivateFraction,
    partialExitFraction: config.partialExitFraction,
    stagnationHoldMs: config.stagnationHoldMs,
    maxConcurrent: config.maxConcurrent,
    maxDailyLossUsd: config.maxDailyLossUsd,
    maxCumulativeLossUsd: config.maxCumulativeLossUsd,
    openPositions: snap.openPositions.length,
    killSwitch: snap.killSwitch.active ? snap.killSwitch.reason : null
  });

  if (notifier.enabled) {
    const liqRule = config.maxLiquidityUsd > 0
      ? `liq $${Math.round(config.minLiquidityUsd / 1000)}k-$${Math.round(config.maxLiquidityUsd / 1000)}k`
      : `liq &gt;= $${Math.round(config.minLiquidityUsd).toLocaleString('en-US')}`;
    const entryParts = [liqRule];
    if (config.minSellsM5 > 0) entryParts.push(`sells5m &gt;= ${config.minSellsM5}`);
    if (config.minSellersM5 > 0) entryParts.push(`sellers5m &gt;= ${config.minSellersM5}`);
    if (config.maxBuySellRatio > 0) entryParts.push(`B/S &lt; ${config.maxBuySellRatio}`);
    const exitRule = config.partialExitFraction > 0
      ? `SL-35% | Ratchet+${Math.round(config.ratchetActivateFraction * 100)}% | TP1+${Math.round(config.takeProfitFraction * 100)}%(${Math.round(config.partialExitFraction * 100)}%) | TP2+${Math.round(config.runnerTakeProfitFraction * 100)}%`
      : '-35%/+50%/3h';
    const stagRule = config.stagnationHoldMs > 0 ? ` | stag ${Math.round(config.stagnationHoldMs / 60_000)}m` : '';
    await notifier.sendHtml([
      '🟢 <b>[LIVE] Micro-Pilot Trader Started</b>',
      `Rule: <code>${entryParts.join(' | ')} | +60s | ${exitRule}${stagRule}</code>`,
      `Size: <b>$${config.positionUsd.toFixed(2)}</b> | Slots: <b>${config.maxConcurrent}</b> | Poll: <b>${args.pollSeconds}s</b>`,
      `Wallet: <code>${escapeHtml(signer.publicKey)}</code> (<b>${solBalance.toFixed(4)} SOL</b>)`,
      `Kill-switch: daily <code>-$${config.maxDailyLossUsd}</code> | total <code>-$${config.maxCumulativeLossUsd}</code>`
    ].join('\n'), {
      replyMarkup: buildMenuKeyboard('menu', { paused: existsSync(defaultPauseFlagPath) })
    }).catch(() => {});
  }

  let stopping = false;
  let ingestBusy = false;
  let pollBusy = false;

  const ingestTimer = setInterval(() => {
    if (stopping || ingestBusy) return;
    ingestBusy = true;
    void (async () => {
      try {
        const currentOffset = engine.snapshot().journalOffsetBytes;
        const chunk = await readNewJournalLines(args.journalPath, currentOffset);
        if (chunk.lines.length > 0 || chunk.nextOffset !== currentOffset) {
          await engine.ingestJournalChunk(chunk.lines, chunk.nextOffset);
        }
        await engine.processPendingEntries();
      } catch (error) {
        writeJsonLine({
          mode: 'live-error',
          stage: 'ingest',
          detail: error instanceof Error ? error.message : 'ingest error'
        });
      } finally {
        ingestBusy = false;
      }
    })();
  }, 2_000);

  const pollTimer = setInterval(() => {
    if (stopping || pollBusy) return;
    pollBusy = true;
    void (async () => {
      try {
        await engine.pollOpenPositions();
      } catch (error) {
        writeJsonLine({
          mode: 'live-error',
          stage: 'poll',
          detail: error instanceof Error ? error.message : 'poll error'
        });
      } finally {
        pollBusy = false;
      }
    })();
  }, args.pollSeconds * 1_000);

  const statusTimer = setInterval(() => {
    const s = engine.snapshot();
    writeJsonLine({
      mode: 'live-status',
      openPositions: s.openPositions.length,
      pendingCandidates: s.pending.length,
      tradesTotal: s.stats.tradesTotal,
      dailyPnlUsd: +s.stats.dailyPnlUsd.toFixed(2),
      cumulativePnlUsd: +s.stats.cumulativePnlUsd.toFixed(2),
      executionFailures: s.stats.executionFailures,
      killSwitch: s.killSwitch.active ? s.killSwitch.reason : null
    });
  }, args.statusIntervalSeconds * 1_000);

  await new Promise<void>((resolve) => {
    const shutdown = (): void => {
      if (stopping) return;
      stopping = true;
      clearInterval(ingestTimer);
      clearInterval(pollTimer);
      clearInterval(statusTimer);
      resolve();
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });

  await writeLiveState(args.statePath, engine.snapshot());
  writeJsonLine({ mode: 'live-stopped' });
}

main().catch((error: unknown) => {
  const detail = error instanceof Error ? error.message : 'Live trader failed';
  process.stderr.write(`LIVE_TRADER_FAILED: ${detail}\n`);
  process.exitCode = 1;
});
