import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validSolanaAddress } from './core/address.ts';
import { PublicRpcClient } from './providers/solana/public-rpc.ts';
import { JupiterSwapV2Client } from './providers/jupiter/swap-v2.ts';
import { readShadowState, type ClosedShadowTrade } from './shadow/engine.ts';
import { readLiveState, type ClosedLiveTrade } from './live/engine.ts';
import {
  createTelegramClientFromEnv, type TelegramNotifier, type TelegramUpdate
} from './notifications/telegram.ts';
import {
  DASHBOARD_COMMANDS, DEFAULT_WATCHDOG_CONFIG, evaluateShadowMilestone,
  evaluateWatchdogAlerts, renderDailyDigest, renderDashboardView,
  resolveCallbackView, resolveCommandView, resolveControlAction, shouldSendDailyDigest,
  type DashboardSnapshot, type DiscoveryCheckpointSnapshot, type WatchdogState
} from './notifications/telegram-dashboard.ts';

const defaultShadowStatePath = fileURLToPath(new URL('../data/shadow-state.json', import.meta.url));
const defaultShadowTradesPath = fileURLToPath(new URL('../data/shadow-trades.jsonl', import.meta.url));
const defaultLiveStatePath = fileURLToPath(new URL('../data/live-state.json', import.meta.url));
const defaultLiveTradesPath = fileURLToPath(new URL('../data/live-trades.jsonl', import.meta.url));
const defaultCheckpointPath = fileURLToPath(new URL('../data/helius-discovery-cursors-stream.json', import.meta.url));
const defaultPauseFlagPath = fileURLToPath(new URL('../data/pause-entries.flag', import.meta.url));
const defaultBotStatePath = fileURLToPath(new URL('../data/tg-bot-state.json', import.meta.url));
const DEFAULT_PUBLIC_RPC = 'https://api.mainnet-beta.solana.com';
const MAX_JSONL_BYTES = 2 * 1024 * 1024;

type CliArgs = Readonly<{
  shadowStatePath: string;
  shadowTradesPath: string;
  liveStatePath: string;
  liveTradesPath: string;
  checkpointPath: string;
  pauseFlagPath: string;
  rpcUrl: string;
  walletPublicKey: string | null;
  welcome: boolean;
}>;

function parseArgs(argv: readonly string[]): CliArgs {
  let shadowStatePath = defaultShadowStatePath;
  let shadowTradesPath = defaultShadowTradesPath;
  let liveStatePath = defaultLiveStatePath;
  let liveTradesPath = defaultLiveTradesPath;
  let checkpointPath = defaultCheckpointPath;
  let pauseFlagPath = defaultPauseFlagPath;
  let rpcUrl = DEFAULT_PUBLIC_RPC;
  let walletPublicKey = process.env.BURNER_PUBLIC_KEY?.trim() || null;
  let welcome = true;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--no-welcome') { welcome = false; continue; }
    const next = argv[++i];
    if (!next) throw new Error(`Missing value for ${arg}`);
    if (arg === '--shadow-state-path') shadowStatePath = next;
    else if (arg === '--shadow-trades-path') shadowTradesPath = next;
    else if (arg === '--live-state-path') liveStatePath = next;
    else if (arg === '--live-trades-path') liveTradesPath = next;
    else if (arg === '--checkpoint-path') checkpointPath = next;
    else if (arg === '--pause-flag-path') pauseFlagPath = next;
    else if (arg === '--rpc-url') rpcUrl = next;
    else if (arg === '--wallet-pubkey') walletPublicKey = next;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (walletPublicKey !== null && !validSolanaAddress(walletPublicKey)) {
    throw new Error('Invalid --wallet-pubkey Solana address');
  }
  return {
    shadowStatePath, shadowTradesPath, liveStatePath, liveTradesPath,
    checkpointPath, pauseFlagPath, rpcUrl, walletPublicKey, welcome
  };
}

async function readJsonSafe<T>(path: string): Promise<T | null> {
  try {
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed as T : null;
  } catch {
    return null;
  }
}

async function readJsonlSafe<T>(path: string): Promise<T[]> {
  try {
    const raw = await readFile(path);
    const slice = raw.byteLength > MAX_JSONL_BYTES
      ? raw.subarray(raw.byteLength - MAX_JSONL_BYTES)
      : raw;
    const text = slice.toString('utf8');
    const rows: T[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line) as T);
      } catch {
        continue;
      }
    }
    return rows;
  } catch {
    return [];
  }
}

function writeJsonLine(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ ...payload, ts: new Date().toISOString() })}\n`);
}

export type BotHandlerDeps = Readonly<{
  tg: TelegramNotifier;
  loadSnapshot: (includeWallet: boolean) => Promise<DashboardSnapshot>;
  setPaused?: (paused: boolean) => Promise<void>;
  now?: () => number;
  onLog?: (event: Record<string, unknown>) => void;
}>;

// Handles a single Telegram update with strict chat_id allowlisting.
export async function handleTelegramUpdate(
  update: TelegramUpdate,
  deps: BotHandlerDeps
): Promise<boolean> {
  const nowMs = (deps.now ?? (() => Date.now()))();

  if (update.callback_query) {
    const cb = update.callback_query;
    const chatId = cb.message ? String(cb.message.chat.id) : null;
    if (chatId !== deps.tg.chatId || !cb.message) {
      deps.onLog?.({ mode: 'tg-bot-ignored', kind: 'callback_query' });
      return false;
    }
    const control = resolveControlAction('callback', cb.data);
    if (control === 'toggle_pause') {
      if (!deps.setPaused) {
        await deps.tg.answerCallbackQuery(cb.id, 'Kontrol pause tidak tersedia').catch(() => {});
        return false;
      }
      const before = await deps.loadSnapshot(false);
      const nextPaused = before.paused !== true;
      await deps.setPaused(nextPaused);
      await deps.tg.answerCallbackQuery(
        cb.id,
        nextPaused ? 'Entry dijeda (exit tetap aktif)' : 'Entry dilanjutkan'
      ).catch(() => {});
      const after = await deps.loadSnapshot(true);
      const rendered = renderDashboardView('status', after, nowMs);
      try {
        await deps.tg.editMessageHtml(cb.message.message_id, rendered.html, {
          replyMarkup: rendered.replyMarkup
        });
      } catch {
        await deps.tg.sendHtml(rendered.html, { replyMarkup: rendered.replyMarkup }).catch(() => {});
      }
      deps.onLog?.({ mode: 'tg-bot-handled', kind: 'control', paused: nextPaused });
      return true;
    }
    const view = resolveCallbackView(cb.data);
    if (!view) {
      await deps.tg.answerCallbackQuery(cb.id, 'Menu tidak dikenal').catch(() => {});
      return false;
    }
    await deps.tg.answerCallbackQuery(cb.id).catch(() => {});
    const snapshot = await deps.loadSnapshot(view === 'wallet' || view === 'menu');
    const rendered = renderDashboardView(view, snapshot, nowMs);
    try {
      await deps.tg.editMessageHtml(cb.message.message_id, rendered.html, {
        replyMarkup: rendered.replyMarkup
      });
    } catch {
      // Fallback to a fresh message if the original message is too old or unchanged.
      await deps.tg.sendHtml(rendered.html, { replyMarkup: rendered.replyMarkup }).catch(() => {});
    }
    deps.onLog?.({ mode: 'tg-bot-handled', kind: 'callback', view });
    return true;
  }

  if (update.message) {
    const msg = update.message;
    if (String(msg.chat.id) !== deps.tg.chatId) {
      deps.onLog?.({ mode: 'tg-bot-ignored', kind: 'message' });
      return false;
    }
    const control = resolveControlAction('command', msg.text);
    if (control === 'pause' || control === 'resume') {
      if (!deps.setPaused) return false;
      const nextPaused = control === 'pause';
      await deps.setPaused(nextPaused);
      const snapshot = await deps.loadSnapshot(false);
      const rendered = renderDashboardView('status', snapshot, nowMs);
      await deps.tg.sendHtml(rendered.html, { replyMarkup: rendered.replyMarkup }).catch(() => {});
      deps.onLog?.({ mode: 'tg-bot-handled', kind: 'command-control', paused: nextPaused });
      return true;
    }
    const view = resolveCommandView(msg.text);
    if (!view) return false;
    const snapshot = await deps.loadSnapshot(view === 'wallet' || view === 'menu');
    const rendered = renderDashboardView(view, snapshot, nowMs);
    await deps.tg.sendHtml(rendered.html, { replyMarkup: rendered.replyMarkup }).catch(() => {});
    deps.onLog?.({ mode: 'tg-bot-handled', kind: 'command', view });
    return true;
  }

  return false;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const tg = createTelegramClientFromEnv(process.env);
  if (!tg) {
    throw new Error('TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are required');
  }
  const rpc = new PublicRpcClient(args.rpcUrl, { requestsPerMinute: 20, heavyRequestsPerMinute: 4 });
  const jupiter = new JupiterSwapV2Client({ apiKey: process.env.JUPITER_API_KEY });

  let cachedSolBalance: { value: number; atMs: number } | null = null;
  let cachedSolPrice: { value: number; atMs: number } | null = null;

  const setPaused = async (paused: boolean): Promise<void> => {
    if (paused) {
      await mkdir(dirname(args.pauseFlagPath), { recursive: true });
      await writeFile(args.pauseFlagPath, `${new Date().toISOString()}\n`, { encoding: 'utf8', mode: 0o600 });
    } else {
      await rm(args.pauseFlagPath, { force: true });
    }
  };

  const loadSnapshot = async (includeWallet: boolean): Promise<DashboardSnapshot> => {
    const [discovery, shadowState, shadowTrades, liveState, liveTrades] = await Promise.all([
      readJsonSafe<DiscoveryCheckpointSnapshot>(args.checkpointPath),
      readShadowState(args.shadowStatePath).catch(() => null),
      readJsonlSafe<ClosedShadowTrade>(args.shadowTradesPath),
      readLiveState(args.liveStatePath).catch(() => null),
      readJsonlSafe<ClosedLiveTrade>(args.liveTradesPath)
    ]);

    let walletSolBalance: number | null = cachedSolBalance?.value ?? null;
    let solPriceUsd: number | null = cachedSolPrice?.value ?? null;
    const nowMs = Date.now();

    if (includeWallet && args.walletPublicKey) {
      if (!cachedSolBalance || nowMs - cachedSolBalance.atMs > 15_000) {
        try {
          const raw = await rpc.call('getBalance', [args.walletPublicKey, { commitment: 'confirmed' }]);
          const lamports = (raw as { value?: unknown } | null)?.value;
          if (typeof lamports === 'number' && Number.isFinite(lamports) && lamports >= 0) {
            walletSolBalance = lamports / 1_000_000_000;
            cachedSolBalance = { value: walletSolBalance, atMs: nowMs };
          }
        } catch {
          // keep stale balance if available
        }
      }
      if (!cachedSolPrice || nowMs - cachedSolPrice.atMs > 60_000) {
        try {
          solPriceUsd = await jupiter.solPriceUsd();
          cachedSolPrice = { value: solPriceUsd, atMs: nowMs };
        } catch {
          // keep stale price if available
        }
      }
    }

    return {
      discovery,
      shadowState,
      shadowTrades,
      liveState,
      liveTrades,
      walletPublicKey: args.walletPublicKey,
      walletSolBalance,
      solPriceUsd,
      paused: existsSync(args.pauseFlagPath)
    };
  };

  await tg.setMyCommands(DASHBOARD_COMMANDS).catch(() => {});
  writeJsonLine({
    mode: 'tg-bot-ready',
    walletConfigured: Boolean(args.walletPublicKey),
    paused: existsSync(args.pauseFlagPath),
    safety: { readOnly: true, signingEnabled: false, transactionsSubmitted: 0 }
  });

  if (args.welcome) {
    const snap = await loadSnapshot(true);
    const rendered = renderDashboardView('menu', snap, Date.now());
    await tg.sendHtml(rendered.html, { replyMarkup: rendered.replyMarkup }).catch(() => {});
  }

  type PersistedBotState = {
    lastDigestWibDay: string | null;
    notifiedMilestones: number[];
  };
  const loadedState = await readJsonSafe<Partial<PersistedBotState>>(defaultBotStatePath);
  let lastDigestWibDay: string | null =
    typeof loadedState?.lastDigestWibDay === 'string' ? loadedState.lastDigestWibDay : null;
  let notifiedMilestones: number[] = Array.isArray(loadedState?.notifiedMilestones)
    ? loadedState.notifiedMilestones.filter((m): m is number => typeof m === 'number' && Number.isFinite(m))
    : [];
  const saveBotState = async (): Promise<void> => {
    await mkdir(dirname(defaultBotStatePath), { recursive: true });
    await writeFile(
      defaultBotStatePath,
      `${JSON.stringify({ lastDigestWibDay, notifiedMilestones })}\n`,
      { encoding: 'utf8', mode: 0o600 }
    );
  };

  let watchdogState: WatchdogState = {
    staleAlertActive: false,
    lowSolAlertActive: false,
    lowSolLastSentAtMs: 0
  };
  let monitorBusy = false;

  const monitorTimer = setInterval(() => {
    if (monitorBusy) return;
    monitorBusy = true;
    void (async () => {
      try {
        const nowMs = Date.now();
        const snap = await loadSnapshot(true);
        const wd = evaluateWatchdogAlerts(snap, watchdogState, DEFAULT_WATCHDOG_CONFIG, nowMs);
        watchdogState = wd.next;
        for (const alertHtml of wd.alerts) {
          await tg.sendHtml(alertHtml).catch(() => {});
        }
        const milestoneHit = evaluateShadowMilestone(snap, notifiedMilestones, nowMs);
        if (milestoneHit) {
          notifiedMilestones = [...new Set([...notifiedMilestones, milestoneHit.milestone])];
          await saveBotState().catch(() => {});
          await tg.sendHtml(milestoneHit.html, { replyMarkup: milestoneHit.replyMarkup }).catch(() => {});
          writeJsonLine({ mode: 'tg-bot-milestone', milestone: milestoneHit.milestone, trades: snap.shadowTrades.length });
        }
        const digestCheck = shouldSendDailyDigest(lastDigestWibDay, nowMs, 8);
        if (digestCheck.send) {
          lastDigestWibDay = digestCheck.wibDay;
          await saveBotState().catch(() => {});
          const digest = renderDailyDigest(snap, nowMs);
          await tg.sendHtml(digest.html, { replyMarkup: digest.replyMarkup }).catch(() => {});
        }
      } catch {
        // non-fatal monitor tick
      } finally {
        monitorBusy = false;
      }
    })();
  }, 60_000);

  const abortController = new AbortController();
  const stop = (): void => {
    clearInterval(monitorTimer);
    abortController.abort();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  let offset = 0;
  let errorStreak = 0;
  while (!abortController.signal.aborted) {
    try {
      const updates = await tg.getUpdates(offset, 25, abortController.signal);
      errorStreak = 0;
      for (const update of updates) {
        if (typeof update.update_id === 'number' && update.update_id >= offset) {
          offset = update.update_id + 1;
        }
        await handleTelegramUpdate(update, {
          tg,
          loadSnapshot,
          setPaused,
          onLog: writeJsonLine
        });
      }
    } catch {
      if (abortController.signal.aborted) break;
      errorStreak++;
      const delayMs = Math.min(2_000 * 2 ** Math.min(errorStreak, 5), 30_000);
      writeJsonLine({ mode: 'tg-bot-retry', errorStreak, delayMs });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  clearInterval(monitorTimer);
  writeJsonLine({ mode: 'tg-bot-stopped' });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main().catch((error: unknown) => {
    const detail = error instanceof Error ? error.message : 'Telegram bot failed';
    process.stderr.write(`TELEGRAM_BOT_FAILED: ${detail}\n`);
    process.exitCode = 1;
  });
}
