import { existsSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { validSolanaAddress } from './core/address.ts';
import { GeckoTerminalClient } from './backtest/gecko.ts';
import { decodeMintAuthorityState } from './enrichment/mint-facts.ts';
import { PublicRpcClient } from './providers/solana/public-rpc.ts';
import { JupiterSwapV2Client } from './providers/jupiter/swap-v2.ts';
import {
  buildMenuKeyboard, createTelegramNotifierFromEnv, escapeHtml
} from './notifications/telegram.ts';
import {
  appendShadowTrade, computeHolderConcentration, DEFAULT_SHADOW_CONFIG, initialShadowState,
  readShadowState, ShadowTraderEngine, writeShadowState, type AuthorityLookupPort,
  type HolderLookupPort, type LiquidityLookupPort, type ShadowConfig
} from './shadow/engine.ts';

const defaultJournalPath = fileURLToPath(new URL('../data/discovered-events.jsonl', import.meta.url));
const defaultStatePath = fileURLToPath(new URL('../data/shadow-state.json', import.meta.url));
const defaultTradesPath = fileURLToPath(new URL('../data/shadow-trades.jsonl', import.meta.url));
const defaultPauseFlagPath = fileURLToPath(new URL('../data/pause-entries.flag', import.meta.url));
const DEFAULT_PUBLIC_RPC = 'https://api.mainnet-beta.solana.com';

type CliArgs = Readonly<{
  journalPath: string;
  statePath: string;
  tradesPath: string;
  rpcUrl: string;
  pollSeconds: number;
  statusIntervalSeconds: number;
  positionUsd: number;
  minLiquidityUsd: number;
  minSellsM5: number;
  maxConcurrent: number;
  maxDailyLossUsd: number;
  maxCumulativeLossUsd: number;
  slippageBps: number;
  walletPublicKey: string | null;
}>;

function parsePositiveNumber(raw: string | undefined, flag: string): number {
  if (!raw) throw new Error(`Missing value for ${flag}`);
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`Invalid ${flag} value`);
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
  let journalPath = defaultJournalPath;
  let statePath = defaultStatePath;
  let tradesPath = defaultTradesPath;
  let rpcUrl = DEFAULT_PUBLIC_RPC;
  let pollSeconds = 4;
  let statusIntervalSeconds = 900;
  let positionUsd = DEFAULT_SHADOW_CONFIG.positionUsd;
  let minLiquidityUsd = DEFAULT_SHADOW_CONFIG.minLiquidityUsd;
  let minSellsM5 = DEFAULT_SHADOW_CONFIG.minSellsM5;
  let maxConcurrent = DEFAULT_SHADOW_CONFIG.maxConcurrent;
  let maxDailyLossUsd = DEFAULT_SHADOW_CONFIG.maxDailyLossUsd;
  let maxCumulativeLossUsd = DEFAULT_SHADOW_CONFIG.maxCumulativeLossUsd;
  let slippageBps = DEFAULT_SHADOW_CONFIG.slippageBps;
  let walletPublicKey = process.env.BURNER_PUBLIC_KEY?.trim() || null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--journal-path') journalPath = argv[++i] ?? '';
    else if (arg === '--state-path') statePath = argv[++i] ?? '';
    else if (arg === '--trades-path') tradesPath = argv[++i] ?? '';
    else if (arg === '--rpc-url') rpcUrl = argv[++i] ?? '';
    else if (arg === '--poll-seconds') pollSeconds = parsePositiveInt(argv[++i], arg);
    else if (arg === '--status-interval-seconds') statusIntervalSeconds = parsePositiveInt(argv[++i], arg);
    else if (arg === '--position-usd') positionUsd = parsePositiveNumber(argv[++i], arg);
    else if (arg === '--min-liquidity-usd') minLiquidityUsd = parsePositiveNumber(argv[++i], arg);
    else if (arg === '--min-sells-m5') minSellsM5 = parseNonNegInt(argv[++i], arg);
    else if (arg === '--max-concurrent') maxConcurrent = parsePositiveInt(argv[++i], arg);
    else if (arg === '--max-daily-loss-usd') maxDailyLossUsd = parsePositiveNumber(argv[++i], arg);
    else if (arg === '--max-cumulative-loss-usd') maxCumulativeLossUsd = parsePositiveNumber(argv[++i], arg);
    else if (arg === '--slippage-bps') slippageBps = parsePositiveInt(argv[++i], arg);
    else if (arg === '--wallet-pubkey') walletPublicKey = argv[++i] ?? null;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!journalPath || !statePath || !tradesPath) throw new Error('Invalid shadow trader paths');
  if (pollSeconds < 2 || pollSeconds > 120) throw new Error('--poll-seconds must be between 2 and 120');
  if (maxConcurrent > 10) throw new Error('--max-concurrent must be <= 10');
  if (positionUsd > 1_000) throw new Error('--position-usd exceeds safety ceiling');
  if (walletPublicKey !== null && !validSolanaAddress(walletPublicKey)) {
    throw new Error('Invalid --wallet-pubkey Solana address');
  }
  return {
    journalPath, statePath, tradesPath, rpcUrl, pollSeconds, statusIntervalSeconds,
    positionUsd, minLiquidityUsd, minSellsM5, maxConcurrent, maxDailyLossUsd, maxCumulativeLossUsd,
    slippageBps, walletPublicKey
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

function makeRpcHolderSource(rpc: PublicRpcClient): HolderLookupPort {
  return {
    async fetchHolderConcentration(mint) {
      const supplyRaw = await rpc.call('getTokenSupply', [mint]);
      if (!supplyRaw) return null;
      const largestRaw = await rpc.call('getTokenLargestAccounts', [mint]);
      return computeHolderConcentration(supplyRaw, largestRaw);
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
        if (typeof obj.mint === 'string' && validSolanaAddress(obj.mint)) {
          seen.add(obj.mint);
        }
      } catch {
        continue;
      }
    }
    return { offsetBytes, seenMints: [...seen].slice(-5_000) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { offsetBytes: 0, seenMints: [] };
    }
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
    // If file was truncated/replaced, reset offset safely to 0.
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
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { lines: [], nextOffset: fromOffset };
    }
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function writeJsonLine(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const rpc = new PublicRpcClient(args.rpcUrl, { requestsPerMinute: 30, heavyRequestsPerMinute: 6 });
  const gecko = new GeckoTerminalClient({ requestsPerMinute: 20 });
  const jupiter = new JupiterSwapV2Client({ apiKey: process.env.JUPITER_API_KEY });
  const notifier = createTelegramNotifierFromEnv(process.env);

  let state = await readShadowState(args.statePath);
  let bootstrapped = false;
  if (!state) {
    const boot = await bootstrapStateFromJournal(args.journalPath);
    state = initialShadowState(Date.now(), boot.offsetBytes, boot.seenMints);
    await writeShadowState(args.statePath, state);
    bootstrapped = true;
  }

  const config: ShadowConfig = {
    ...DEFAULT_SHADOW_CONFIG,
    positionUsd: args.positionUsd,
    minLiquidityUsd: args.minLiquidityUsd,
    minSellsM5: args.minSellsM5,
    maxConcurrent: args.maxConcurrent,
    maxDailyLossUsd: args.maxDailyLossUsd,
    maxCumulativeLossUsd: args.maxCumulativeLossUsd,
    slippageBps: args.slippageBps,
    walletPublicKey: args.walletPublicKey
  };

  const engine = new ShadowTraderEngine({
    config,
    authorities: makeRpcAuthoritySource(rpc),
    liquidity: makeGeckoLiquiditySource(gecko),
    holders: makeRpcHolderSource(rpc),
    jupiter,
    notifier,
    isEntryPaused: () => existsSync(defaultPauseFlagPath),
    persistence: {
      saveState: (next) => writeShadowState(args.statePath, next),
      appendTrade: (trade) => appendShadowTrade(args.tradesPath, trade),
      onEvent: (event) => writeJsonLine({
        ...event,
        ts: new Date().toISOString(),
        safety: { readOnly: true, signingEnabled: false, transactionsSubmitted: 0 }
      })
    }
  }, state);

  const snap = engine.snapshot();
  writeJsonLine({
    mode: 'shadow-ready',
    bootstrapped,
    telegramEnabled: notifier.enabled,
    jupiterKeyConfigured: Boolean(process.env.JUPITER_API_KEY?.trim()),
    positionUsd: config.positionUsd,
    minLiquidityUsd: config.minLiquidityUsd,
    minSellsM5: config.minSellsM5,
    maxConcurrent: config.maxConcurrent,
    pollSeconds: args.pollSeconds,
    openPositions: snap.openPositions.length,
    pendingCandidates: snap.pending.length,
    cumulativePnlUsd: +snap.stats.cumulativePnlUsd.toFixed(2),
    safety: { readOnly: true, signingEnabled: false, transactionsSubmitted: 0 }
  });

  if (notifier.enabled) {
    const sellsRule = config.minSellsM5 > 0 ? ` | sells5m &gt;= ${config.minSellsM5}` : '';
    await notifier.sendHtml([
      '🤖 <b>[SHADOW] Real-Time Trader Started</b>',
      `Rule: <code>liq &gt;= $${Math.round(config.minLiquidityUsd).toLocaleString('en-US')}${sellsRule} | +60s | -35%/+50%/3h</code>`,
      `Size: <b>$${config.positionUsd.toFixed(2)}</b> | Max slots: <b>${config.maxConcurrent}</b> | Poll: <b>${args.pollSeconds}s</b>`,
      `Open: <b>${snap.openPositions.length}</b> | Cum PnL: <b>$${snap.stats.cumulativePnlUsd.toFixed(2)}</b>` +
        (config.walletPublicKey ? `\nWallet: <code>${escapeHtml(config.walletPublicKey)}</code>` : '')
    ].join('\n'), {
      replyMarkup: buildMenuKeyboard('menu', { paused: existsSync(defaultPauseFlagPath) })
    }).catch(() => {});
  }

  let stopping = false;
  let ingestBusy = false;
  let pollBusy = false;

  const ingestTick = async (): Promise<void> => {
    if (stopping || ingestBusy) return;
    ingestBusy = true;
    try {
      const currentOffset = engine.snapshot().journalOffsetBytes;
      const chunk = await readNewJournalLines(args.journalPath, currentOffset);
      if (chunk.lines.length > 0 || chunk.nextOffset !== currentOffset) {
        await engine.ingestJournalChunk(chunk.lines, chunk.nextOffset);
      }
      await engine.processPendingEntries();
    } catch (error) {
      writeJsonLine({
        mode: 'shadow-error',
        stage: 'ingest',
        detail: error instanceof Error ? error.message : 'ingest error'
      });
    } finally {
      ingestBusy = false;
    }
  };

  const pollTick = async (): Promise<void> => {
    if (stopping || pollBusy) return;
    pollBusy = true;
    try {
      await engine.pollOpenPositions();
    } catch (error) {
      writeJsonLine({
        mode: 'shadow-error',
        stage: 'poll',
        detail: error instanceof Error ? error.message : 'poll error'
      });
    } finally {
      pollBusy = false;
    }
  };

  const ingestTimer = setInterval(() => { void ingestTick(); }, 2_000);
  const pollTimer = setInterval(() => { void pollTick(); }, args.pollSeconds * 1_000);
  const statusTimer = setInterval(() => {
    const s = engine.snapshot();
    writeJsonLine({
      mode: 'shadow-status',
      openPositions: s.openPositions.length,
      pendingCandidates: s.pending.length,
      tradesTotal: s.stats.tradesTotal,
      winsTotal: s.stats.winsTotal,
      lossesTotal: s.stats.lossesTotal,
      dailyPnlUsd: +s.stats.dailyPnlUsd.toFixed(2),
      cumulativePnlUsd: +s.stats.cumulativePnlUsd.toFixed(2),
      skippedTotal: s.stats.skippedTotal,
      killSwitch: s.killSwitch.active ? s.killSwitch.reason : null,
      safety: { readOnly: true, signingEnabled: false, transactionsSubmitted: 0 }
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

  const finalSnap = engine.snapshot();
  await writeShadowState(args.statePath, finalSnap);
  writeJsonLine({
    mode: 'shadow-stopped',
    openPositions: finalSnap.openPositions.length,
    tradesTotal: finalSnap.stats.tradesTotal,
    cumulativePnlUsd: +finalSnap.stats.cumulativePnlUsd.toFixed(2),
    safety: { readOnly: true, signingEnabled: false, transactionsSubmitted: 0 }
  });
}

main().catch((error: unknown) => {
  const detail = error instanceof Error ? error.message : 'Shadow trader failed';
  process.stderr.write(`SHADOW_TRADER_FAILED: ${detail}; no transaction was submitted.\n`);
  process.exitCode = 1;
});
