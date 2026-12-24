const TELEGRAM_API_ORIGIN = 'https://api.telegram.org';
const BOT_TOKEN_PATTERN = /^[0-9]{6,16}:[A-Za-z0-9_-]{20,128}$/;
const CHAT_ID_PATTERN = /^(?:-?[0-9]{1,20}|@[A-Za-z0-9_]{5,64})$/;
const MAX_RESPONSE_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

export interface NotificationPort {
  readonly enabled: boolean;
  sendHtml(html: string): Promise<void>;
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

// Minimal, zero-dependency Telegram Bot API notifier. Errors never echo the
// bot token, chat ID, URL, or remote payload.
export class TelegramNotifier implements NotificationPort {
  readonly enabled = true;
  private readonly endpoint: string;
  private readonly chatId: string;
  private readonly fetcher: typeof fetch;

  constructor(options: TelegramClientOptions) {
    if (typeof options.botToken !== 'string' || !BOT_TOKEN_PATTERN.test(options.botToken)) {
      throw new Error('Invalid Telegram bot token format');
    }
    if (typeof options.chatId !== 'string' || !CHAT_ID_PATTERN.test(options.chatId)) {
      throw new Error('Invalid Telegram chat ID format');
    }
    this.endpoint = `${TELEGRAM_API_ORIGIN}/bot${options.botToken}/sendMessage`;
    this.chatId = options.chatId;
    this.fetcher = options.fetcher ?? fetch;
  }

  async sendHtml(html: string): Promise<void> {
    if (typeof html !== 'string' || html.trim().length === 0 || html.length > 4_096) {
      throw new Error('Invalid Telegram message payload');
    }
    let response: Response;
    try {
      response = await this.fetcher(this.endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: this.chatId,
          text: html,
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true }
        })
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

export type ExitNotificationData = Readonly<{
  mode: 'SHADOW' | 'LIVE';
  reason: 'TARGET' | 'STOP' | 'MAX_HOLD' | 'RUG_NO_ROUTE';
  mint: string;
  holdMs: number;
  returnPct: number;
  pnlUsd: number;
  dailyPnlUsd: number;
  cumulativePnlUsd: number;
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

export function formatExitMessage(data: ExitNotificationData): string {
  const icon = data.reason === 'TARGET' ? '🎯'
    : data.reason === 'STOP' || data.reason === 'RUG_NO_ROUTE' ? '🛑'
      : '⏱️';
  const gmgnToken = `https://gmgn.ai/sol/token/${encodeURIComponent(data.mint)}`;
  const links = [`<a href="${escapeHtml(gmgnToken)}">GMGN Chart</a>`];
  if (data.txSignature) {
    const solscanTx = `https://solscan.io/tx/${encodeURIComponent(data.txSignature)}`;
    links.push(`<a href="${escapeHtml(solscanTx)}">Tx</a>`);
  }
  return [
    `${icon} <b>[${escapeHtml(data.mode)}] SELL (${escapeHtml(data.reason)})</b>`,
    `Mint: <code>${escapeHtml(data.mint)}</code>`,
    `PnL: <b>${escapeHtml(signedUsd(data.pnlUsd))} (${escapeHtml(signedPct(data.returnPct))})</b> | Hold: ${escapeHtml(formatDuration(data.holdMs))}`,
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
