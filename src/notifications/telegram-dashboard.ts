import {
  buildMenuKeyboard, escapeHtml, formatDuration,
  type TelegramBotCommand, type TelegramInlineKeyboardMarkup
} from './telegram.ts';
import type { ClosedShadowTrade, ShadowStateDocument } from '../shadow/engine.ts';
import type { ClosedLiveTrade, LiveStateDocument } from '../live/engine.ts';

export type DashboardView = 'menu' | 'status' | 'pos' | 'pnl' | 'trades' | 'eval' | 'wallet';

export type ControlAction = 'pause' | 'resume' | 'toggle_pause';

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
  paused?: boolean;
}>;

export const OOS_BASELINE = Object.freeze({
  trades: 73,
  winPct: 42.5,
  profitFactor: 1.78,
  minGoLivePf: 1.2
});

export const DASHBOARD_COMMANDS: readonly TelegramBotCommand[] = Object.freeze([
  { command: 'menu', description: 'Panel kontrol interaktif' },
  { command: 'status', description: 'Status discovery, shadow & live' },
  { command: 'pos', description: 'Daftar posisi aktif & progress TP/SL' },
  { command: 'pnl', description: 'Statistik PnL, winrate & PF' },
  { command: 'eval', description: 'Bandingkan Shadow vs Backtest OOS' },
  { command: 'trades', description: '5 trade tertutup terakhir' },
  { command: 'wallet', description: 'Saldo SOL burner (read-only)' },
  { command: 'pause', description: 'Jeda entry baru (exit tetap aktif)' },
  { command: 'resume', description: 'Lanjutkan entry baru' }
]);

const VALID_VIEWS = new Set<DashboardView>(['menu', 'status', 'pos', 'pnl', 'trades', 'eval', 'wallet']);

export function resolveCallbackView(data: string | undefined): DashboardView | null {
  if (!data) return null;
  const trimmed = data.trim().toLowerCase();
  if (VALID_VIEWS.has(trimmed as DashboardView)) return trimmed as DashboardView;
  return null;
}

export function resolveControlAction(
  kind: 'command' | 'callback',
  raw: string | undefined
): ControlAction | null {
  if (!raw) return null;
  if (kind === 'callback') {
    return raw.trim().toLowerCase() === 'toggle_pause' ? 'toggle_pause' : null;
  }
  const firstToken = raw.trim().split(/\s+/)[0] ?? '';
  if (!firstToken.startsWith('/')) return null;
  const cmd = firstToken.slice(1).split('@')[0]?.toLowerCase() ?? '';
  if (cmd === 'pause') return 'pause';
  if (cmd === 'resume' || cmd === 'unpause') return 'resume';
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
  if (cmd === 'eval' || cmd === 'oos' || cmd === 'compare') return 'eval';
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

function signedSol(value: number): string {
  const sign = value >= 0 ? '+' : '-';
  return `${sign}${Math.abs(value).toFixed(4)} SOL`;
}

function tradePnlSol(trade: ClosedShadowTrade | ClosedLiveTrade): number {
  const inLamports = Number(trade.entrySolLamports);
  const outLamports = Number(trade.exitSolLamports);
  if (!Number.isFinite(inLamports) || !Number.isFinite(outLamports)) return 0;
  return (outLamports - inLamports) / 1_000_000_000;
}

function computeTradeStats(
  trades: readonly (ClosedShadowTrade | ClosedLiveTrade)[],
  utcDay?: string
): Readonly<{
  count: number;
  wins: number;
  losses: number;
  winPct: number;
  pnlUsd: number;
  pnlSol: number;
  dailyPnlSol: number;
  profitFactorLabel: string;
  avgHoldMs: number;
  reasons: Readonly<Record<string, number>>;
}> {
  let wins = 0;
  let losses = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let pnlUsd = 0;
  let pnlSol = 0;
  let dailyPnlSol = 0;
  let holdSum = 0;
  const reasons: Record<string, number> = {};
  for (const t of trades) {
    const solDelta = tradePnlSol(t);
    pnlUsd += t.pnlUsd;
    pnlSol += solDelta;
    if (utcDay && t.closedAt.slice(0, 10) === utcDay) {
      dailyPnlSol += solDelta;
    }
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
    pnlSol,
    dailyPnlSol,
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
  const paused = snapshot.paused === true;
  const kb = (active: DashboardView): TelegramInlineKeyboardMarkup =>
    buildMenuKeyboard(active, { paused });

  if (view === 'menu') {
    const sh = snapshot.shadowState;
    const lv = snapshot.liveState;
    const shStats = computeTradeStats(snapshot.shadowTrades);
    const lvStats = computeTradeStats(snapshot.liveTrades);
    const shOpen = sh?.openPositions.length ?? 0;
    const lvText = lv
      ? `${lv.openPositions.length} open | ${signedUsd(lv.stats.cumulativePnlUsd)} (${signedSol(lvStats.pnlSol)})`
      : 'standby';
    const walletLine = snapshot.walletSolBalance !== null
      ? `👛 Burner: <b>${snapshot.walletSolBalance.toFixed(4)} SOL</b>` +
        (snapshot.solPriceUsd !== null ? ` (~$${(snapshot.walletSolBalance * snapshot.solPriceUsd).toFixed(2)})` : '')
      : '👛 Burner: <i>n/a</i>';
    const lines = [
      '🤖 <b>Memecoin Bot — Control Panel</b>',
      ...(paused ? ['⏸ <b>ENTRY PAUSED</b> (posisi terbuka tetap dijaga)'] : []),
      `🧪 Shadow: <b>${shOpen} open</b> | ${sh?.stats.tradesTotal ?? 0} trades | <b>${signedUsd(sh?.stats.cumulativePnlUsd ?? 0)}</b> (${escapeHtml(signedSol(shStats.pnlSol))})`,
      `🟢 Live: <b>${escapeHtml(lvText)}</b>`,
      walletLine,
      '',
      'Pilih menu di bawah untuk update langsung:',
      stamp
    ];
    return { html: lines.join('\n'), replyMarkup: kb('menu') };
  }

  if (view === 'status') {
    const lines: string[] = ['📊 <b>Status Bot</b>'];
    lines.push(`🚦 <b>Entry:</b> ${paused ? '<code>PAUSED</code> (exit tetap aktif)' : '<code>ACTIVE</code>'}`);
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
    return { html: lines.join('\n'), replyMarkup: kb('status') };
  }

  if (view === 'pos') {
    const lines: string[] = ['📂 <b>Posisi Terbuka</b>'];
    const shPos = snapshot.shadowState?.openPositions ?? [];
    const lvPos = snapshot.liveState?.openPositions ?? [];

    const formatOpenPos = (p: {
      mint: string;
      entryUsd: number;
      lastReturnPct: number;
      peakReturnPct: number;
      openedAtMs: number;
      deadlineMs: number;
      partialExited?: boolean;
      slRatcheted?: boolean;
    }): string[] => {
      const holdMs = Math.max(0, nowMs - p.openedAtMs);
      const remMs = Math.max(0, p.deadlineMs - nowMs);
      const gmgn = `https://gmgn.ai/sol/token/${encodeURIComponent(p.mint)}`;
      const badge = p.partialExited === true ? ' <code>[RUNNER]</code>' : '';
      const barLine = p.partialExited === true
        ? `  <code>${renderProgressBar(p.lastReturnPct, 5, 150)}</code> SL+5 / Trail-20 / TP+150`
        : p.slRatcheted === true
          ? `  <code>${renderProgressBar(p.lastReturnPct, -5, 50)}</code> SL-5 (Ratchet) / TP+50`
          : `  <code>${renderProgressBar(p.lastReturnPct)}</code> SL-35 / TP+50`;
      return [
        `• <a href="${escapeHtml(gmgn)}"><code>${escapeHtml(shortMint(p.mint))}</code></a> <b>$${p.entryUsd.toFixed(2)}</b> | <b>${escapeHtml(signedPct(p.lastReturnPct))}</b>${badge}`,
        barLine,
        `  Peak ${escapeHtml(signedPct(p.peakReturnPct))} | Hold ${escapeHtml(formatDuration(holdMs))} (sisa ${escapeHtml(formatDuration(remMs))})`
      ];
    };

    if (lvPos.length > 0) {
      lines.push('', '🟢 <b>LIVE</b>');
      for (const p of lvPos) lines.push(...formatOpenPos(p));
    }

    if (shPos.length > 0) {
      lines.push('', '🧪 <b>SHADOW</b>');
      for (const p of shPos) lines.push(...formatOpenPos(p));
    }

    if (lvPos.length === 0 && shPos.length === 0) {
      lines.push('', '<i>Tidak ada posisi aktif saat ini.</i>');
    }

    lines.push('', stamp);
    return { html: lines.join('\n'), replyMarkup: kb('pos') };
  }

  if (view === 'pnl') {
    const shDay = snapshot.shadowState?.stats.utcDay ?? new Date(nowMs).toISOString().slice(0, 10);
    const lvDay = snapshot.liveState?.stats.utcDay ?? new Date(nowMs).toISOString().slice(0, 10);
    const shStats = computeTradeStats(snapshot.shadowTrades, shDay);
    const lvStats = computeTradeStats(snapshot.liveTrades, lvDay);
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
        `• Today: <b>${escapeHtml(signedUsd(dailyPnl ?? 0))}</b> (${escapeHtml(signedSol(stats.dailyPnlSol))})`,
        `• Total: <b>${escapeHtml(signedUsd(cumPnl ?? stats.pnlUsd))}</b> (${escapeHtml(signedSol(stats.pnlSol))})`,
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
    return { html: lines.join('\n'), replyMarkup: kb('pnl') };
  }

  if (view === 'eval') {
    const shStats = computeTradeStats(snapshot.shadowTrades);
    const avgImpact = (trades: readonly (ClosedShadowTrade | ClosedLiveTrade)[], field: 'entryImpactBps' | 'exitImpactBps'): string => {
      const vals = trades.map((t) => t[field]).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      if (vals.length === 0) return 'n/a';
      const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
      return `${(avg / 100).toFixed(2)}%`;
    };
    const pfNumeric = shStats.profitFactorLabel === '∞'
      ? Number.POSITIVE_INFINITY
      : Number(shStats.profitFactorLabel);
    const verdict = shStats.count < 10
      ? `⏳ <b>COLLECTING</b> (${shStats.count}/10 trade min untuk cek awal)`
      : pfNumeric >= OOS_BASELINE.profitFactor
        ? '🟢 <b>OUTPERFORMING</b> (PF &gt;= OOS 1.78)'
        : pfNumeric >= OOS_BASELINE.minGoLivePf
          ? '🟡 <b>ON_TRACK</b> (PF &gt;= ambang 1.20)'
          : '🔴 <b>BELOW_OOS</b> (PF &lt; 1.20 — tahan scale-up)';

    const lvStats = computeTradeStats(snapshot.liveTrades);
    const lines = [
      '🧪 <b>Evaluasi vs Backtest OOS</b>',
      `Patokan OOS: n=${OOS_BASELINE.trades} | Win <b>${OOS_BASELINE.winPct}%</b> | PF <b>${OOS_BASELINE.profitFactor}</b>`,
      '',
      `<b>Shadow Saat Ini</b>`,
      `• Trades: <b>${shStats.count}</b> | Win: <b>${shStats.winPct.toFixed(1)}%</b> | PF: <b>${shStats.profitFactorLabel}</b>`,
      `• PnL: <b>${escapeHtml(signedUsd(shStats.pnlUsd))}</b> (<b>${escapeHtml(signedSol(shStats.pnlSol))}</b>)`,
      `• Avg Impact: in <code>${avgImpact(snapshot.shadowTrades, 'entryImpactBps')}</code> / out <code>${avgImpact(snapshot.shadowTrades, 'exitImpactBps')}</code>`,
      `• Verdict: ${verdict}`
    ];
    if (lvStats.count > 0) {
      lines.push(
        '',
        '<b>Live Micro-Pilot</b>',
        `• Trades: <b>${lvStats.count}</b> | Win: <b>${lvStats.winPct.toFixed(1)}%</b> | PF: <b>${lvStats.profitFactorLabel}</b> | PnL <b>${escapeHtml(signedUsd(lvStats.pnlUsd))}</b> (${escapeHtml(signedSol(lvStats.pnlSol))})`
      );
    }
    lines.push('', stamp);
    return { html: lines.join('\n'), replyMarkup: kb('eval') };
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
        const icon = t.exitReason === 'TARGET' || t.exitReason === 'RUNNER_TP' ? '🎯'
          : t.exitReason === 'RUNNER_TRAIL' || t.exitReason === 'RUNNER_STOP' ? '💰'
            : t.exitReason === 'RATCHET_STOP' ? '🛡️'
              : t.exitReason === 'STOP' || t.exitReason === 'RUG_NO_ROUTE' ? '🛑'
                : '⏱️';
        const tag = t.mode === 'LIVE' ? 'LIVE' : 'SHD';
        const gmgn = `https://gmgn.ai/sol/token/${encodeURIComponent(t.mint)}`;
        const txPart = 'exitTxSignature' in t && t.exitTxSignature
          ? ` · <a href="${escapeHtml(`https://solscan.io/tx/${encodeURIComponent(t.exitTxSignature)}`)}">Tx</a>`
          : '';
        lines.push(
          `${icon} <b>[${tag}]</b> <a href="${escapeHtml(gmgn)}"><code>${escapeHtml(shortMint(t.mint))}</code></a> ${escapeHtml(t.exitReason)}`,
          `   <b>${escapeHtml(signedUsd(t.pnlUsd))}</b> (${escapeHtml(signedPct(t.returnPct))} | ${escapeHtml(signedSol(tradePnlSol(t)))}) | ${escapeHtml(formatDuration(t.holdMs))}${txPart}`
        );
      }
    }
    lines.push('', stamp);
    return { html: lines.join('\n'), replyMarkup: kb('trades') };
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
  const base = kb('wallet');
  return {
    html: lines.join('\n'),
    replyMarkup: {
      inline_keyboard: extraRow.length > 0 ? [extraRow, ...base.inline_keyboard] : base.inline_keyboard
    }
  };
}

export function renderDailyDigest(
  snapshot: DashboardSnapshot,
  nowMs: number
): Readonly<{ html: string; replyMarkup: TelegramInlineKeyboardMarkup }> {
  const shStats = computeTradeStats(snapshot.shadowTrades);
  const lvStats = computeTradeStats(snapshot.liveTrades);
  const wibDay = new Date(nowMs + 7 * 3_600_000).toISOString().slice(0, 10);
  const lines = [
    `☀️ <b>Daily Digest — ${escapeHtml(wibDay)} (08:00 WIB)</b>`,
    snapshot.paused ? '🚦 Entry: <code>PAUSED</code>' : '🚦 Entry: <code>ACTIVE</code>',
    `🧪 Shadow: <b>${snapshot.shadowState?.openPositions.length ?? 0} open</b> | ${shStats.count} trades | Win <b>${shStats.winPct.toFixed(1)}%</b> | PF <b>${shStats.profitFactorLabel}</b> | Total <b>${escapeHtml(signedUsd(snapshot.shadowState?.stats.cumulativePnlUsd ?? 0))}</b> (${escapeHtml(signedSol(shStats.pnlSol))})`,
    snapshot.liveState
      ? `🟢 Live: <b>${snapshot.liveState.openPositions.length} open</b> | ${lvStats.count} trades | Win <b>${lvStats.winPct.toFixed(1)}%</b> | Total <b>${escapeHtml(signedUsd(snapshot.liveState.stats.cumulativePnlUsd))}</b> (${escapeHtml(signedSol(lvStats.pnlSol))})`
      : '🟢 Live: <i>standby</i>',
    snapshot.walletSolBalance !== null
      ? `👛 Burner: <b>${snapshot.walletSolBalance.toFixed(4)} SOL</b>` +
        (snapshot.solPriceUsd !== null ? ` (~$${(snapshot.walletSolBalance * snapshot.solPriceUsd).toFixed(2)})` : '')
      : '👛 Burner: <i>n/a</i>'
  ];
  return {
    html: lines.join('\n'),
    replyMarkup: buildMenuKeyboard('menu', { paused: snapshot.paused === true })
  };
}

export function shouldSendDailyDigest(
  lastSentWibDay: string | null,
  nowMs: number,
  targetHourWib = 8
): Readonly<{ send: boolean; wibDay: string }> {
  const wibDate = new Date(nowMs + 7 * 3_600_000);
  const wibDay = wibDate.toISOString().slice(0, 10);
  const wibHour = wibDate.getUTCHours();
  const send = wibHour === targetHourWib && lastSentWibDay !== wibDay;
  return { send, wibDay };
}

export type WatchdogState = Readonly<{
  staleAlertActive: boolean;
  lowSolAlertActive: boolean;
  lowSolLastSentAtMs: number;
}>;

export type WatchdogConfig = Readonly<{
  staleCheckpointSec: number;
  lowSolThreshold: number;
  lowSolCooldownMs: number;
}>;

export const DEFAULT_WATCHDOG_CONFIG: WatchdogConfig = Object.freeze({
  staleCheckpointSec: 1_200, // 20m: checkpoint only advances on graduation/reconcile events
  lowSolThreshold: 0.04,
  lowSolCooldownMs: 6 * 3_600_000
});

export function evaluateWatchdogAlerts(
  snapshot: DashboardSnapshot,
  prev: WatchdogState,
  config: WatchdogConfig,
  nowMs: number
): Readonly<{ alerts: readonly string[]; next: WatchdogState }> {
  const alerts: string[] = [];
  let staleAlertActive = prev.staleAlertActive;
  let lowSolAlertActive = prev.lowSolAlertActive;
  let lowSolLastSentAtMs = prev.lowSolLastSentAtMs;

  const updatedAt = snapshot.discovery?.updatedAt;
  if (typeof updatedAt === 'string') {
    const parsedMs = Date.parse(updatedAt);
    if (Number.isFinite(parsedMs)) {
      const ageSec = Math.max(0, Math.round((nowMs - parsedMs) / 1_000));
      if (ageSec > config.staleCheckpointSec && !staleAlertActive) {
        staleAlertActive = true;
        alerts.push(
          `⚠️ <b>[WATCHDOG] Discovery Stale</b>\nCheckpoint tidak update selama <b>${escapeHtml(formatDuration(ageSec * 1_000))}</b> (batas ${Math.round(config.staleCheckpointSec / 60)}m). Cek <code>memecoin-bot.service</code>.`
        );
      } else if (ageSec <= config.staleCheckpointSec && staleAlertActive) {
        staleAlertActive = false;
        alerts.push(
          `✅ <b>[WATCHDOG] Discovery Pulih</b>\nCheckpoint kembali aktif (${ageSec}s lalu).`
        );
      }
    }
  }

  if (snapshot.walletSolBalance !== null) {
    if (snapshot.walletSolBalance < config.lowSolThreshold) {
      if (!lowSolAlertActive || nowMs - lowSolLastSentAtMs >= config.lowSolCooldownMs) {
        lowSolAlertActive = true;
        lowSolLastSentAtMs = nowMs;
        alerts.push(
          `⚠️ <b>[WATCHDOG] Saldo Burner Rendah</b>\nSaldo saat ini <b>${snapshot.walletSolBalance.toFixed(4)} SOL</b> (&lt; ${config.lowSolThreshold.toFixed(2)} SOL). Top-up bila ingin entry baru tetap berjalan.`
        );
      }
    } else if (lowSolAlertActive) {
      lowSolAlertActive = false;
      alerts.push(
        `✅ <b>[WATCHDOG] Saldo Burner Cukup</b>\nSaldo kembali ke <b>${snapshot.walletSolBalance.toFixed(4)} SOL</b>.`
      );
    }
  }

  return {
    alerts,
    next: { staleAlertActive, lowSolAlertActive, lowSolLastSentAtMs }
  };
}

export const SHADOW_MILESTONES: readonly number[] = Object.freeze([25, 35, 50, 70, 90, 115]);

export function evaluateShadowMilestone(
  snapshot: DashboardSnapshot,
  alreadyNotified: readonly number[],
  nowMs: number,
  milestones: readonly number[] = SHADOW_MILESTONES
): Readonly<{
  milestone: number;
  html: string;
  replyMarkup: TelegramInlineKeyboardMarkup;
} | null> {
  const trades = snapshot.shadowTrades;
  const count = trades.length;
  const reached = milestones.filter((m) => count >= m && !alreadyNotified.includes(m));
  if (reached.length === 0) return null;
  const milestone = Math.max(...reached);

  const stats = computeTradeStats(trades);
  const telTrades = trades.filter((t) => t.entryTelemetry !== undefined);
  const telemetryCount = telTrades.length;

  const lowLiq = trades.filter((t) => t.entryLiquidityUsd < 25_000);
  const highLiq = trades.filter((t) => t.entryLiquidityUsd >= 25_000);
  const lowSells = telTrades.filter((t) => (t.entryTelemetry?.sellsM5 ?? 0) < 5);
  const highSells = telTrades.filter((t) => (t.entryTelemetry?.sellsM5 ?? 0) >= 5);
  const fmtBucket = (rows: readonly ClosedShadowTrade[]): string => {
    if (rows.length === 0) return 'n=0';
    const wins = rows.filter((r) => r.pnlUsd > 0).length;
    const pnl = rows.reduce((sum, r) => sum + r.pnlUsd, 0);
    return `n=${rows.length}, win=${((wins / rows.length) * 100).toFixed(0)}%, ${signedUsd(pnl)}`;
  };

  const lines = [
    `🔔 <b>[CHECKPOINT] Shadow Mencapai ${count} Trade!</b> (target ${milestone})`,
    `• Win: <b>${stats.winPct.toFixed(1)}%</b> (${stats.wins}W / ${stats.losses}L) | PF: <b>${stats.profitFactorLabel}</b> | Total: <b>${escapeHtml(signedUsd(stats.pnlUsd))}</b> (${escapeHtml(signedSol(stats.pnlSol))})`,
    `• Trade dengan telemetry baru: <b>${telemetryCount}/${count}</b>`,
    `• <code>liq &lt; $25k</code>: ${escapeHtml(fmtBucket(lowLiq))}`,
    `• <code>liq &gt;= $25k</code>: ${escapeHtml(fmtBucket(highLiq))}`,
    `• <code>sells5m &lt; 5</code>: ${escapeHtml(fmtBucket(lowSells))}`,
    `• <code>sells5m &gt;= 5</code>: ${escapeHtml(fmtBucket(highSells))}`,
    '',
    'Waktunya cek kembali &amp; evaluasi filter <code>liq</code> / <code>sells5m</code> sebelum live micro-pilot.',
    `<i>${escapeHtml(formatWibClock(nowMs))}</i>`
  ];
  return {
    milestone,
    html: lines.join('\n'),
    replyMarkup: buildMenuKeyboard('eval', { paused: snapshot.paused === true })
  };
}

