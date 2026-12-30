const TELEGRAM_API_ORIGIN = 'https://api.telegram.org';
const BOT_TOKEN_PATTERN = /^[0-9]{6,16}:[A-Za-z0-9_-]{20,128}$/;
const CHAT_ID_PATTERN = /^(?:-?[0-9]{1,20}|@[A-Za-z0-9_]{5,64})$/;
const MAX_RESPONSE_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

export type TelegramInlineButton =
  | Readonly<{ text: string; url: string }>
  | Readonly<{ text: string; callback_data: string }>;

export type TelegramInlineKeyboardMarkup = Readonly<{
  inline_keyboard: readonly (readonly TelegramInlineButton[])[];
}>;

export type SendMessageOptions = Readonly<{
  replyMarkup?: TelegramInlineKeyboardMarkup;
}>;

export type TelegramBotCommand = Readonly<{
  command: string;
  description: string;
}>;

export type TelegramUpdate = Readonly<{
  update_id: number;
  message?: Readonly<{
    message_id: number;
    chat: Readonly<{ id: number | string }>;
    text?: string;
  }>;
  callback_query?: Readonly<{
    id: string;
    data?: string;
    from: Readonly<{ id: number | string }>;
    message?: Readonly<{
      message_id: number;
      chat: Readonly<{ id: number | string }>;
    }>;
  }>;
}>;

export interface NotificationPort {
  readonly enabled: boolean;
  sendHtml(html: string, options?: SendMessageOptions): Promise<void>;
}

export type TelegramClientOptions = Readonly<{
  botToken: string;
  chatId: string;
  fetcher?: typeof fetch;
}>;

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function noopNotifier(): NotificationPort {
  return {
    enabled: false,
    async sendHtml(): Promise<void> {}
  };
}

// Minimal, zero-dependency Telegram Bot API notifier + interactive polling client.
// Errors never echo the bot token, chat ID, URL, or remote payload.
export class TelegramNotifier implements NotificationPort {
  readonly enabled = true;
  readonly chatId: string;
  private readonly baseUrl: string;
  private readonly fetcher: typeof fetch;

  constructor(options: TelegramClientOptions) {
    if (typeof options.botToken !== 'string' || !BOT_TOKEN_PATTERN.test(options.botToken)) {
      throw new Error('Invalid Telegram bot token format');
    }
    if (typeof options.chatId !== 'string' || !CHAT_ID_PATTERN.test(options.chatId)) {
      throw new Error('Invalid Telegram chat ID format');
    }
    this.baseUrl = `${TELEGRAM_API_ORIGIN}/bot${options.botToken}`;
    this.chatId = options.chatId;
    this.fetcher = options.fetcher ?? fetch;
  }

  private async callApi(
    method: string,
    payload: Record<string, unknown>,
    timeoutMs = REQUEST_TIMEOUT_MS,
    signal?: AbortSignal
  ): Promise<unknown> {
    const combinedSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await this.fetcher(`${this.baseUrl}/${method}`, {
        method: 'POST',
        redirect: 'error',
        signal: combinedSignal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
    } catch {
      throw new Error('Telegram API unavailable');
    }
    if (!response.ok || !response.body ||
        !response.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
      await response.body?.cancel().catch(() => {});
      throw new Error('Telegram API request rejected');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_RESPONSE_BYTES) throw new Error('Telegram API response too large');
        chunks.push(value);
      }
    } catch {
      await reader.cancel().catch(() => {});
      throw new Error('Telegram API response unavailable');
    } finally {
      reader.releaseLock();
    }
    let document: unknown;
    try {
      document = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new Error('Invalid Telegram API response');
    }
    if (!document || typeof document !== 'object' || Array.isArray(document) ||
        (document as Record<string, unknown>).ok !== true) {
      throw new Error('Telegram API request rejected');
    }
    return (document as Record<string, unknown>).result;
  }

  async sendHtml(html: string, options: SendMessageOptions = {}): Promise<void> {
    if (typeof html !== 'string' || html.trim().length === 0 || html.length > 4_096) {
      throw new Error('Invalid Telegram message payload');
    }
    const payload: Record<string, unknown> = {
      chat_id: this.chatId,
      text: html,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true }
    };
    if (options.replyMarkup) payload.reply_markup = options.replyMarkup;
    await this.callApi('sendMessage', payload);
  }

  async editMessageHtml(
    messageId: number,
    html: string,
    options: SendMessageOptions = {}
  ): Promise<void> {
    if (!Number.isSafeInteger(messageId) || messageId <= 0) {
      throw new Error('Invalid Telegram message ID');
    }
    if (typeof html !== 'string' || html.trim().length === 0 || html.length > 4_096) {
      throw new Error('Invalid Telegram message payload');
    }
    const payload: Record<string, unknown> = {
      chat_id: this.chatId,
      message_id: messageId,
      text: html,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true }
    };
    if (options.replyMarkup) payload.reply_markup = options.replyMarkup;
    await this.callApi('editMessageText', payload);
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    if (typeof callbackQueryId !== 'string' || callbackQueryId.length === 0 || callbackQueryId.length > 128) {
      return;
    }
    const payload: Record<string, unknown> = { callback_query_id: callbackQueryId };
    if (text && text.length <= 180) payload.text = text;
    await this.callApi('answerCallbackQuery', payload);
  }

  async setMyCommands(commands: readonly TelegramBotCommand[]): Promise<void> {
    await this.callApi('setMyCommands', { commands });
  }

  async getUpdates(
    offset: number,
    timeoutSeconds = 25,
    signal?: AbortSignal
  ): Promise<readonly TelegramUpdate[]> {
    const clampedTimeout = Math.max(0, Math.min(50, Math.floor(timeoutSeconds)));
    const result = await this.callApi('getUpdates', {
      offset,
      timeout: clampedTimeout,
      allowed_updates: ['message', 'callback_query']
    }, (clampedTimeout + 10) * 1_000, signal);
    return Array.isArray(result) ? result as TelegramUpdate[] : [];
  }
}

export function createTelegramNotifierFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  fetcher?: typeof fetch
): NotificationPort {
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = env.TELEGRAM_CHAT_ID?.trim();
  if (!botToken && !chatId) return noopNotifier();
  if (!botToken || !chatId) {
    throw new Error('Both TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set together');
  }
  return new TelegramNotifier({ botToken, chatId, fetcher });
}

export function createTelegramClientFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  fetcher?: typeof fetch
): TelegramNotifier | null {
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = env.TELEGRAM_CHAT_ID?.trim();
  if (!botToken && !chatId) return null;
  if (!botToken || !chatId) {
    throw new Error('Both TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set together');
  }
  return new TelegramNotifier({ botToken, chatId, fetcher });
}

export type EntryNotificationData = Readonly<{
  mode: 'SHADOW' | 'LIVE';
  mint: string;
  pool: string;
  liquidityUsd: number;
  solAmount: number;
  usdAmount: number;
  priceImpactBps: number | null;
  router: string;
  openCount: number;
  maxConcurrent: number;
  walletPublicKey?: string | null;
  txSignature?: string | null;
}>;

export type TradeExitReason =
  | 'TARGET'
  | 'RUNNER_TP'
  | 'RUNNER_TRAIL'
  | 'RUNNER_STOP'
  | 'RATCHET_STOP'
  | 'TIME_STOP'
  | 'STOP'
  | 'MAX_HOLD'
  | 'RUG_NO_ROUTE';

export type ExitNotificationData = Readonly<{
  mode: 'SHADOW' | 'LIVE';
  reason: TradeExitReason;
  mint: string;
  holdMs: number;
  returnPct: number;
  pnlUsd: number;
  pnlSol?: number;
  dailyPnlUsd: number;
  cumulativePnlUsd: number;
  openCount: number;
  maxConcurrent: number;
  txSignature?: string | null;
}>;

export type PartialExitNotificationData = Readonly<{
  mode: 'SHADOW' | 'LIVE';
  mint: string;
  soldPct: number;
  triggerReturnPct: number;
  lockedPnlUsd: number;
  lockedPnlSol: number;
  runnerFloorPct: number;
  runnerTrailDropPct: number;
  runnerTp2Pct: number;
  openCount: number;
  maxConcurrent: number;
  txSignature?: string | null;
}>;

export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1_000));
  const hours = Math.floor(totalSec / 3_600);
  const mins = Math.floor((totalSec % 3_600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

function signedUsd(value: number): string {
  const sign = value >= 0 ? '+' : '-';
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function signedSol(value: number): string {
  const sign = value >= 0 ? '+' : '-';
  return `${sign}${Math.abs(value).toFixed(4)} SOL`;
}

function signedPct(value: number): string {
  const sign = value >= 0 ? '+' : '';
  return `${sign}${value.toFixed(2)}%`;
}

export function formatEntryMessage(data: EntryNotificationData): string {
  const tag = data.mode === 'LIVE' ? '🟢 <b>[LIVE] BUY</b>' : '🧪 <b>[SHADOW] BUY</b>';
  const impact = data.priceImpactBps === null ? 'n/a' : `${(data.priceImpactBps / 100).toFixed(2)}%`;
  const gmgnToken = `https://gmgn.ai/sol/token/${encodeURIComponent(data.mint)}`;
  const solscanToken = `https://solscan.io/token/${encodeURIComponent(data.mint)}`;
  const links = [
    `<a href="${escapeHtml(gmgnToken)}">GMGN Chart</a>`,
    `<a href="${escapeHtml(solscanToken)}">Solscan</a>`
  ];
  if (data.txSignature) {
    const solscanTx = `https://solscan.io/tx/${encodeURIComponent(data.txSignature)}`;
    links.push(`<a href="${escapeHtml(solscanTx)}">Tx</a>`);
  }
  if (data.walletPublicKey) {
    const gmgnWallet = `https://gmgn.ai/sol/address/${encodeURIComponent(data.walletPublicKey)}`;
    links.push(`<a href="${escapeHtml(gmgnWallet)}">GMGN Wallet</a>`);
  }
  return [
    tag,
    `Mint: <code>${escapeHtml(data.mint)}</code>`,
    `Liq: <b>$${Math.round(data.liquidityUsd).toLocaleString('en-US')}</b> | Router: <code>${escapeHtml(data.router)}</code>`,
    `Size: <b>$${data.usdAmount.toFixed(2)}</b> (${data.solAmount.toFixed(4)} SOL) | Impact: ${escapeHtml(impact)}`,
    `Slots: <b>${data.openCount}/${data.maxConcurrent}</b>`,
    links.join(' · ')
  ].join('\n');
}

export function formatPartialExitMessage(data: PartialExitNotificationData): string {
  const gmgnToken = `https://gmgn.ai/sol/token/${encodeURIComponent(data.mint)}`;
  const links = [`<a href="${escapeHtml(gmgnToken)}">GMGN Chart</a>`];
  if (data.txSignature) {
    const solscanTx = `https://solscan.io/tx/${encodeURIComponent(data.txSignature)}`;
    links.push(`<a href="${escapeHtml(solscanTx)}">Tx</a>`);
  }
  const runnerPct = Math.max(0, 100 - data.soldPct);
  const signedFloor = `${data.runnerFloorPct >= 0 ? '+' : ''}${Math.round(data.runnerFloorPct)}`;
  const trail = Math.round(data.runnerTrailDropPct);
  const tp2 = Math.round(data.runnerTp2Pct);
  return [
    `💰 <b>[${escapeHtml(data.mode)}] PARTIAL TP1 (${Math.round(data.soldPct)}% SOLD)</b>`,
    `Mint: <code>${escapeHtml(data.mint)}</code>`,
    `Locked PnL: <b>${escapeHtml(signedUsd(data.lockedPnlUsd))} (${escapeHtml(signedPct(data.triggerReturnPct))})</b> | <b>${escapeHtml(signedSol(data.lockedPnlSol))}</b>`,
    `Runner ${runnerPct}%: <code>SL ${escapeHtml(signedFloor)}% | Trail -${trail}% | TP2 +${tp2}%</code>`,
    `Slots: <b>${data.openCount}/${data.maxConcurrent}</b> · ${links.join(' · ')}`
  ].join('\n');
}

export function formatExitMessage(data: ExitNotificationData): string {
  const isRug = data.reason === 'RUG_NO_ROUTE' || (data.reason === 'STOP' && data.returnPct <= -60);
  const icon = data.reason === 'TARGET' || data.reason === 'RUNNER_TP' ? '🎯'
    : data.reason === 'RUNNER_TRAIL' || data.reason === 'RUNNER_STOP' ? '💰'
      : data.reason === 'RATCHET_STOP' ? '🛡️'
        : isRug ? '🚨'
          : data.reason === 'STOP' ? '🛑'
            : '⏱️';
  const reasonLabel = data.reason === 'STOP' && data.returnPct <= -60 ? 'STOP / RUG' : data.reason;
  const gmgnToken = `https://gmgn.ai/sol/token/${encodeURIComponent(data.mint)}`;
  const links = [`<a href="${escapeHtml(gmgnToken)}">GMGN Chart</a>`];
  if (data.txSignature) {
    const solscanTx = `https://solscan.io/tx/${encodeURIComponent(data.txSignature)}`;
    links.push(`<a href="${escapeHtml(solscanTx)}">Tx</a>`);
  }
  const solPart = typeof data.pnlSol === 'number' && Number.isFinite(data.pnlSol)
    ? ` | <b>${escapeHtml(signedSol(data.pnlSol))}</b>`
    : '';
  return [
    `${icon} <b>[${escapeHtml(data.mode)}] SELL (${escapeHtml(reasonLabel)})</b>`,
    `Mint: <code>${escapeHtml(data.mint)}</code>`,
    `PnL: <b>${escapeHtml(signedUsd(data.pnlUsd))} (${escapeHtml(signedPct(data.returnPct))})</b>${solPart} | Hold: ${escapeHtml(formatDuration(data.holdMs))}`,
    `Today: ${escapeHtml(signedUsd(data.dailyPnlUsd))} | Total: <b>${escapeHtml(signedUsd(data.cumulativePnlUsd))}</b>`,
    `Slots: <b>${data.openCount}/${data.maxConcurrent}</b> · ${links.join(' · ')}`
  ].join('\n');
}

export function formatAlertMessage(title: string, lines: readonly string[]): string {
  return [
    `🚨 <b>${escapeHtml(title)}</b>`,
    ...lines.map((line) => escapeHtml(line))
  ].join('\n');
}

export function buildEntryKeyboard(data: EntryNotificationData): TelegramInlineKeyboardMarkup {
  const row1: TelegramInlineButton[] = [
    { text: '📈 GMGN Chart', url: `https://gmgn.ai/sol/token/${encodeURIComponent(data.mint)}` },
    { text: '🔍 Solscan', url: `https://solscan.io/token/${encodeURIComponent(data.mint)}` }
  ];
  if (data.txSignature) {
    row1.push({ text: '🧾 Tx', url: `https://solscan.io/tx/${encodeURIComponent(data.txSignature)}` });
  }
  const row2: TelegramInlineButton[] = [];
  if (data.walletPublicKey) {
    row2.push({ text: '👛 Wallet', url: `https://gmgn.ai/sol/address/${encodeURIComponent(data.walletPublicKey)}` });
  }
  row2.push({ text: '📂 Posisi', callback_data: 'pos' });
  row2.push({ text: '📊 Status', callback_data: 'status' });
  return { inline_keyboard: [row1, row2] };
}

export function buildExitKeyboard(data: ExitNotificationData): TelegramInlineKeyboardMarkup {
  const row1: TelegramInlineButton[] = [
    { text: '📈 GMGN Chart', url: `https://gmgn.ai/sol/token/${encodeURIComponent(data.mint)}` }
  ];
  if (data.txSignature) {
    row1.push({ text: '🧾 Tx', url: `https://solscan.io/tx/${encodeURIComponent(data.txSignature)}` });
  }
  const row2: TelegramInlineButton[] = [
    { text: '📊 PnL', callback_data: 'pnl' },
    { text: '📂 Posisi', callback_data: 'pos' },
    { text: '📋 Menu', callback_data: 'menu' }
  ];
  return { inline_keyboard: [row1, row2] };
}

export function buildMenuKeyboard(
  activeView = 'menu',
  options: Readonly<{ paused?: boolean }> = {}
): TelegramInlineKeyboardMarkup {
  const mark = (key: string, label: string): string => (activeView === key ? `• ${label}` : label);
  const pauseBtn: TelegramInlineButton = options.paused
    ? { text: '▶️ Resume Entry', callback_data: 'toggle_pause' }
    : { text: '⏸ Pause Entry', callback_data: 'toggle_pause' };
  return {
    inline_keyboard: [
      [
        { text: mark('status', '📊 Status'), callback_data: 'status' },
        { text: mark('pos', '📂 Posisi'), callback_data: 'pos' }
      ],
      [
        { text: mark('pnl', '📈 PnL'), callback_data: 'pnl' },
        { text: mark('trades', '🧾 Trades'), callback_data: 'trades' }
      ],
      [
        { text: mark('eval', '🧪 Eval'), callback_data: 'eval' },
        { text: mark('wallet', '👛 Wallet'), callback_data: 'wallet' }
      ],
      [
        pauseBtn,
        { text: '🔄 Refresh', callback_data: activeView === 'menu' ? 'menu' : activeView }
      ]
    ]
  };
}

