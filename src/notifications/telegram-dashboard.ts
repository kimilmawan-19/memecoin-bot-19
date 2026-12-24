import {
  buildMenuKeyboard, escapeHtml, formatDuration,
  type TelegramBotCommand, type TelegramInlineKeyboardMarkup
} from './telegram.ts';
import type { ClosedShadowTrade, ShadowStateDocument } from '../shadow/engine.ts';
import type { ClosedLiveTrade, LiveStateDocument } from '../live/engine.ts';

export type DashboardView = 'menu' | 'status' | 'pos' | 'pnl' | 'trades' | 'wallet';

export type DiscoveryCheckpointSnapshot = Readonly<{
  committedSlot?: number;
  updatedAt?: string;
}>;

export type DashboardSnapshot = Readonly<{
  discovery: DiscoveryCheckpointSnapshot | null;
  shadowState: ShadowStateDocument | null;
  shadowTrades: readonly ClosedShadowTrade[];
  liveState: LiveStateDocument | null;
  liveTrades: readonly ClosedLiveTrade[];
  walletPublicKey: string | null;
  walletSolBalance: number | null;
  solPriceUsd: number | null;
}>;

export const DASHBOARD_COMMANDS: readonly TelegramBotCommand[] = Object.freeze([
  { command: 'menu', description: 'Panel kontrol interaktif' },
  { command: 'status', description: 'Status discovery, shadow & live' },
  { command: 'pos', description: 'Daftar posisi aktif & progress TP/SL' },
  { command: 'pnl', description: 'Statistik PnL, winrate & PF' },
  { command: 'trades', description: '5 trade tertutup terakhir' },
  { command: 'wallet', description: 'Saldo SOL burner (read-only)' }
]);

const VALID_VIEWS = new Set<DashboardView>(['menu', 'status', 'pos', 'pnl', 'trades', 'wallet']);

export function resolveCallbackView(data: string | undefined): DashboardView | null {
  if (!data) return null;
  const trimmed = data.trim().toLowerCase();
  if (VALID_VIEWS.has(trimmed as DashboardView)) return trimmed as DashboardView;
  return null;
}

export function resolveCommandView(text: string | undefined): DashboardView | null {
  if (!text) return null;
  const firstToken = text.trim().split(/\s+/)[0] ?? '';
  if (!firstToken.startsWith('/')) return null;
  // Strip optional @botname suffix from group commands
  const cmd = firstToken.slice(1).split('@')[0]?.toLowerCase() ?? '';
  if (cmd === 'start' || cmd === 'menu' || cmd === 'help') return 'menu';
  if (cmd === 'status' || cmd === 'stat') return 'status';
  if (cmd === 'pos' || cmd === 'positions' || cmd === 'open') return 'pos';
  if (cmd === 'pnl' || cmd === 'stats' || cmd === 'summary') return 'pnl';
  if (cmd === 'trades' || cmd === 'history') return 'trades';
  if (cmd === 'wallet' || cmd === 'bal' || cmd === 'balance') return 'wallet';
  return null;
}

function signedUsd(value: number): string {
  const sign = value >= 0 ? '+' : '-';
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function signedPct(value: number): string {
  const sign = value >= 0 ? '+' : '';
  return `${sign}${value.toFixed(2)}%`;
}

function shortMint(mint: string): string {
  if (mint.length <= 12) return mint;
  return `${mint.slice(0, 6)}...${mint.slice(-4)}`;
}

function formatWibClock(nowMs: number): string {
  const wibMs = nowMs + 7 * 3_600_000;
  const iso = new Date(wibMs).toISOString();
  return `${iso.slice(11, 16)} WIB`;
}

function renderProgressBar(returnPct: number, stopPct = -35, targetPct = 50): string {
  const width = 9;
  const clamped = Math.max(stopPct, Math.min(targetPct, returnPct));
  const ratio = (clamped - stopPct) / (targetPct - stopPct);
  const idx = Math.max(0, Math.min(width - 1, Math.round(ratio * (width - 1))));
  const cells: string[] = [];
  for (let i = 0; i < width; i++) {
    cells.push(i === idx ? '●' : (i === 4 ? '│' : '─'));
  }
  return `[${cells.join('')}]`;
}

function computeTradeStats(trades: readonly (ClosedShadowTrade | ClosedLiveTrade)[]): Readonly<{
  count: number;
  wins: number;
  losses: number;
  winPct: number;
  pnlUsd: number;
  profitFactorLabel: string;
  avgHoldMs: number;
  reasons: Readonly<Record<string, number>>;
}> {
  let wins = 0;
  let losses = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let pnlUsd = 0;
  let holdSum = 0;
  const reasons: Record<string, number> = {};
  for (const t of trades) {
    pnlUsd += t.pnlUsd;
    holdSum += t.holdMs;
    if (t.pnlUsd > 0) {
      wins++;
      grossWin += t.pnlUsd;
    } else {
      losses++;
      grossLoss += Math.abs(t.pnlUsd);
    }
    reasons[t.exitReason] = (reasons[t.exitReason] ?? 0) + 1;
  }
  const count = trades.length;
  const winPct = count > 0 ? (wins / count) * 100 : 0;
  const profitFactorLabel = grossLoss > 0
    ? (grossWin / grossLoss).toFixed(2)
    : grossWin > 0 ? '∞' : '0.00';
  return {
    count,
    wins,
    losses,
    winPct,
    pnlUsd,
    profitFactorLabel,
    avgHoldMs: count > 0 ? holdSum / count : 0,
    reasons
  };
}

function formatSkipReasons(skipReasons: Readonly<Record<string, number>>): string {
  const entries = Object.entries(skipReasons).sort((a, b) => b[1] - a[1]).slice(0, 4);
  if (entries.length === 0) return '-';
  return entries.map(([k, v]) => `${k}: ${v}`).join(', ');
}

export function renderDashboardView(
  view: DashboardView,
  snapshot: DashboardSnapshot,
  nowMs: number
): Readonly<{ html: string; replyMarkup: TelegramInlineKeyboardMarkup }> {
  const stamp = `<i>Update ${escapeHtml(formatWibClock(nowMs))}</i>`;

  if (view === 'menu') {
    const sh = snapshot.shadowState;
    const lv = snapshot.liveState;
    const shOpen = sh?.openPositions.length ?? 0;
    const lvText = lv
      ? `${lv.openPositions.length} open | ${signedUsd(lv.stats.cumulativePnlUsd)}`
      : 'standby';
    const walletLine = snapshot.walletSolBalance !== null
      ? `👛 Burner: <b>${snapshot.walletSolBalance.toFixed(4)} SOL</b>` +
        (snapshot.solPriceUsd !== null ? ` (~$${(snapshot.walletSolBalance * snapshot.solPriceUsd).toFixed(2)})` : '')
      : '👛 Burner: <i>n/a</i>';
    const html = [
      '🤖 <b>Memecoin Bot — Control Panel</b>',
      `🧪 Shadow: <b>${shOpen} open</b> | ${sh?.stats.tradesTotal ?? 0} trades | <b>${signedUsd(sh?.stats.cumulativePnlUsd ?? 0)}</b>`,
      `🟢 Live: <b>${escapeHtml(lvText)}</b>`,
      walletLine,
      '',
      'Pilih menu di bawah untuk update langsung:',
      stamp
    ].join('\n');
    return { html, replyMarkup: buildMenuKeyboard('menu') };
  }

  if (view === 'status') {
    const lines: string[] = ['📊 <b>Status Bot</b>'];
    const cp = snapshot.discovery;
    if (cp && typeof cp.committedSlot === 'number') {
      const ageSec = typeof cp.updatedAt === 'string'
        ? Math.max(0, Math.round((nowMs - Date.parse(cp.updatedAt)) / 1_000))
        : null;
      const ageLabel = ageSec !== null && Number.isFinite(ageSec) ? `${ageSec}s lalu` : 'n/a';
      lines.push(`🛰 <b>Discovery:</b> slot <code>${cp.committedSlot}</code> (${escapeHtml(ageLabel)})`);
    } else {
      lines.push('🛰 <b>Discovery:</b> <i>belum ada checkpoint</i>');
    }

    const sh = snapshot.shadowState;
    lines.push('');
    lines.push('🧪 <b>Shadow Trader</b>');
    if (sh) {
      const ks = sh.killSwitch.active ? `ON (${escapeHtml(sh.killSwitch.reason ?? 'manual')})` : 'off';
      lines.push(`• Posisi: <b>${sh.openPositions.length}</b> | Pending +60s: <b>${sh.pending.length}</b>`);
      lines.push(`• Trades: <b>${sh.stats.tradesTotal}</b> | Today: ${escapeHtml(signedUsd(sh.stats.dailyPnlUsd))} | Total: <b>${escapeHtml(signedUsd(sh.stats.cumulativePnlUsd))}</b>`);
      lines.push(`• Kill-switch: <code>${ks}</code>`);
      lines.push(`• Skip (${sh.stats.skippedTotal}): <code>${escapeHtml(formatSkipReasons(sh.stats.skipReasons))}</code>`);
    } else {
      lines.push('• <i>state belum tersedia</i>');
    }

    const lv = snapshot.liveState;
    lines.push('');
    lines.push('🟢 <b>Live Micro-Pilot</b>');
    if (lv) {
      const ks = lv.killSwitch.active ? `ON (${escapeHtml(lv.killSwitch.reason ?? 'manual')})` : 'off';
      lines.push(`• Posisi: <b>${lv.openPositions.length}</b> | Pending +60s: <b>${lv.pending.length}</b>`);
      lines.push(`• Trades: <b>${lv.stats.tradesTotal}</b> | Today: ${escapeHtml(signedUsd(lv.stats.dailyPnlUsd))} | Total: <b>${escapeHtml(signedUsd(lv.stats.cumulativePnlUsd))}</b>`);
      lines.push(`• Exec failures: <b>${lv.stats.executionFailures}</b> | Kill-switch: <code>${ks}</code>`);
    } else {
      lines.push('• <i>standby (belum diaktifkan)</i>');
    }

    lines.push('', stamp);
    return { html: lines.join('\n'), replyMarkup: buildMenuKeyboard('status') };
  }

  if (view === 'pos') {
    const lines: string[] = ['📂 <b>Posisi Terbuka</b>'];
    const shPos = snapshot.shadowState?.openPositions ?? [];
    const lvPos = snapshot.liveState?.openPositions ?? [];

    if (lvPos.length > 0) {
      lines.push('', '🟢 <b>LIVE</b>');
      for (const p of lvPos) {
        const holdMs = Math.max(0, nowMs - p.openedAtMs);
        const remMs = Math.max(0, p.deadlineMs - nowMs);
        const gmgn = `https://gmgn.ai/sol/token/${encodeURIComponent(p.mint)}`;
        lines.push(
          `• <a href="${escapeHtml(gmgn)}"><code>${escapeHtml(shortMint(p.mint))}</code></a> <b>$${p.entryUsd.toFixed(2)}</b> | <b>${escapeHtml(signedPct(p.lastReturnPct))}</b>`,
          `  <code>${renderProgressBar(p.lastReturnPct)}</code> SL-35 / TP+50`,
          `  Peak ${escapeHtml(signedPct(p.peakReturnPct))} | Hold ${escapeHtml(formatDuration(holdMs))} (sisa ${escapeHtml(formatDuration(remMs))})`
        );
      }
    }

    if (shPos.length > 0) {
      lines.push('', '🧪 <b>SHADOW</b>');
      for (const p of shPos) {
        const holdMs = Math.max(0, nowMs - p.openedAtMs);
        const remMs = Math.max(0, p.deadlineMs - nowMs);
        const gmgn = `https://gmgn.ai/sol/token/${encodeURIComponent(p.mint)}`;
        lines.push(
          `• <a href="${escapeHtml(gmgn)}"><code>${escapeHtml(shortMint(p.mint))}</code></a> <b>$${p.entryUsd.toFixed(2)}</b> | <b>${escapeHtml(signedPct(p.lastReturnPct))}</b>`,
          `  <code>${renderProgressBar(p.lastReturnPct)}</code> SL-35 / TP+50`,
          `  Peak ${escapeHtml(signedPct(p.peakReturnPct))} | Hold ${escapeHtml(formatDuration(holdMs))} (sisa ${escapeHtml(formatDuration(remMs))})`
        );
      }
    }

    if (lvPos.length === 0 && shPos.length === 0) {
      lines.push('', '<i>Tidak ada posisi aktif saat ini.</i>');
    }

    lines.push('', stamp);
    return { html: lines.join('\n'), replyMarkup: buildMenuKeyboard('pos') };
  }

  if (view === 'pnl') {
    const shStats = computeTradeStats(snapshot.shadowTrades);
    const lvStats = computeTradeStats(snapshot.liveTrades);
    const formatSection = (
      title: string,
      stats: ReturnType<typeof computeTradeStats>,
      dailyPnl: number | null,
      cumPnl: number | null
    ): string[] => {
      const rows = [title];
      if (stats.count === 0) {
        rows.push('• <i>Belum ada trade tertutup.</i>');
        return rows;
      }
      const reasonText = Object.entries(stats.reasons).map(([k, v]) => `${k}:${v}`).join(' ');
      rows.push(
        `• Trades: <b>${stats.count}</b> (${stats.wins}W / ${stats.losses}L) | Win: <b>${stats.winPct.toFixed(1)}%</b>`,
        `• Profit Factor: <b>${stats.profitFactorLabel}</b> | Avg hold: ${escapeHtml(formatDuration(stats.avgHoldMs))}`,
        `• Today: <b>${escapeHtml(signedUsd(dailyPnl ?? 0))}</b> | Total: <b>${escapeHtml(signedUsd(cumPnl ?? stats.pnlUsd))}</b>`,
        `• Exit: <code>${escapeHtml(reasonText)}</code>`
      );
      return rows;
    };

    const lines = [
      '📈 <b>Ringkasan PnL & Statistik</b>',
      '',
      ...formatSection(
        '🧪 <b>Shadow Trader</b>',
        shStats,
        snapshot.shadowState?.stats.dailyPnlUsd ?? null,
        snapshot.shadowState?.stats.cumulativePnlUsd ?? null
      ),
      '',
      ...formatSection(
        '🟢 <b>Live Micro-Pilot</b>',
        lvStats,
        snapshot.liveState?.stats.dailyPnlUsd ?? null,
        snapshot.liveState?.stats.cumulativePnlUsd ?? null
      ),
      '',
      stamp
    ];
    return { html: lines.join('\n'), replyMarkup: buildMenuKeyboard('pnl') };
  }

  if (view === 'trades') {
    const combined = [...snapshot.liveTrades, ...snapshot.shadowTrades]
      .sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt))
      .slice(0, 5);
    const lines = ['🧾 <b>5 Trade Tertutup Terakhir</b>'];
    if (combined.length === 0) {
      lines.push('', '<i>Belum ada trade tertutup.</i>');
    } else {
      lines.push('');
      for (const t of combined) {
        const icon = t.exitReason === 'TARGET' ? '🎯'
          : t.exitReason === 'STOP' || t.exitReason === 'RUG_NO_ROUTE' ? '🛑'
            : '⏱️';
        const tag = t.mode === 'LIVE' ? 'LIVE' : 'SHD';
        const gmgn = `https://gmgn.ai/sol/token/${encodeURIComponent(t.mint)}`;
        const txPart = 'exitTxSignature' in t && t.exitTxSignature
          ? ` · <a href="${escapeHtml(`https://solscan.io/tx/${encodeURIComponent(t.exitTxSignature)}`)}">Tx</a>`
          : '';
        lines.push(
          `${icon} <b>[${tag}]</b> <a href="${escapeHtml(gmgn)}"><code>${escapeHtml(shortMint(t.mint))}</code></a> ${escapeHtml(t.exitReason)}`,
          `   <b>${escapeHtml(signedUsd(t.pnlUsd))}</b> (${escapeHtml(signedPct(t.returnPct))}) | ${escapeHtml(formatDuration(t.holdMs))}${txPart}`
        );
      }
    }
    lines.push('', stamp);
    return { html: lines.join('\n'), replyMarkup: buildMenuKeyboard('trades') };
  }

  // wallet view
  const pub = snapshot.walletPublicKey;
  const lines = ['👛 <b>Burner Wallet (Read-Only)</b>'];
  const extraRow = [];
  if (pub) {
    lines.push(`Address: <code>${escapeHtml(pub)}</code>`);
    if (snapshot.walletSolBalance !== null) {
      const usdText = snapshot.solPriceUsd !== null
        ? ` (~<b>$${(snapshot.walletSolBalance * snapshot.solPriceUsd).toFixed(2)}</b> @ $${snapshot.solPriceUsd.toFixed(2)}/SOL)`
        : '';
      lines.push(`Saldo: <b>${snapshot.walletSolBalance.toFixed(6)} SOL</b>${usdText}`);
    } else {
      lines.push('Saldo: <i>gagal dibaca dari RPC</i>');
    }
    extraRow.push(
      { text: '👛 GMGN Wallet', url: `https://gmgn.ai/sol/address/${encodeURIComponent(pub)}` },
      { text: '🔍 Solscan', url: `https://solscan.io/account/${encodeURIComponent(pub)}` }
    );
  } else {
    lines.push('<i>BURNER_PUBLIC_KEY belum dikonfigurasi.</i>');
  }
  lines.push('', stamp);
  const base = buildMenuKeyboard('wallet');
  return {
    html: lines.join('\n'),
    replyMarkup: {
      inline_keyboard: extraRow.length > 0 ? [extraRow, ...base.inline_keyboard] : base.inline_keyboard
    }
  };
}
