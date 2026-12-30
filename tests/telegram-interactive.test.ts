import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildEntryKeyboard, buildExitKeyboard, buildMenuKeyboard, formatExitMessage,
  TelegramNotifier
} from '../src/notifications/telegram.ts';
import {
  DEFAULT_WATCHDOG_CONFIG, evaluateShadowMilestone, evaluateWatchdogAlerts,
  renderDailyDigest, renderDashboardView, resolveCallbackView, resolveCommandView,
  resolveControlAction, shouldSendDailyDigest, type DashboardSnapshot
} from '../src/notifications/telegram-dashboard.ts';
import { handleTelegramUpdate } from '../src/telegram-bot.ts';
import {
  DEFAULT_SHADOW_CONFIG, initialShadowState, ShadowTraderEngine
} from '../src/shadow/engine.ts';
import { WSOL_MINT } from '../src/providers/jupiter/swap-v2.ts';

const TEST_TOKEN = '123456789:ABCDEFGHijklmnopqrstuvwxyz_12345';
const TEST_CHAT_ID = '973949451';
const SAMPLE_MINT = 'bd1sHcVWmdsQi7dz5DxwQnLobm4DLw39rrxHYiWpump';
const SAMPLE_POOL = '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2';
const SAMPLE_WALLET = '9TjHm7HJwsVM6tMwYDdJZubP5WjwADMnkHCEgp8Mj9J2';

function makeSnapshot(nowMs: number): DashboardSnapshot {
  const sh = {
    ...initialShadowState(nowMs),
    openPositions: [{
      id: 'shadow:1',
      mint: SAMPLE_MINT,
      pool: SAMPLE_POOL,
      router: 'metis',
      openedAtMs: nowMs - 90 * 60_000,
      deadlineMs: nowMs + 90 * 60_000,
      entryLiquidityUsd: 35_000,
      entrySolLamports: '49000000',
      entrySol: 0.049,
      entryUsd: 3,
      entrySolPriceUsd: 61.2,
      entryTokensRaw: '1000000',
      entryImpactBps: 40,
      peakReturnPct: 18.5,
      troughReturnPct: -4.2,
      lastReturnPct: 13.23,
      lastCheckedAtMs: nowMs - 4_000,
      consecutiveNoRoute: 0
    }],
    stats: {
      utcDay: '2026-12-24',
      dailyPnlUsd: 1.5,
      cumulativePnlUsd: 1.5,
      tradesTotal: 2,
      winsTotal: 1,
      lossesTotal: 1,
      skippedTotal: 10,
      skipReasons: { LIQUIDITY_BELOW_MINIMUM: 8, MAX_CONCURRENT_REACHED: 2 }
    }
  };
  return {
    discovery: { committedSlot: 485492580, updatedAt: new Date(nowMs - 15_000).toISOString() },
    shadowState: sh,
    shadowTrades: [
      {
        v: 1,
        mode: 'SHADOW',
        id: 't1',
        mint: SAMPLE_MINT,
        pool: SAMPLE_POOL,
        router: 'metis',
        openedAt: new Date(nowMs - 7_200_000).toISOString(),
        closedAt: new Date(nowMs - 3_600_000).toISOString(),
        holdMs: 3_600_000,
        exitReason: 'TARGET',
        entryLiquidityUsd: 40_000,
        entrySolLamports: '50000000',
        exitSolLamports: '75000000',
        entryUsd: 3,
        pnlUsd: 1.5,
        returnPct: 50,
        peakReturnPct: 52,
        troughReturnPct: -5,
        entryImpactBps: 20,
        exitImpactBps: 25
      },
      {
        v: 1,
        mode: 'SHADOW',
        id: 't2',
        mint: SAMPLE_MINT,
        pool: SAMPLE_POOL,
        router: 'metis',
        openedAt: new Date(nowMs - 10_000_000).toISOString(),
        closedAt: new Date(nowMs - 8_000_000).toISOString(),
        holdMs: 2_000_000,
        exitReason: 'STOP',
        entryLiquidityUsd: 25_000,
        entrySolLamports: '50000000',
        exitSolLamports: '32500000',
        entryUsd: 3,
        pnlUsd: -1.05,
        returnPct: -35,
        peakReturnPct: 2,
        troughReturnPct: -35,
        entryImpactBps: 30,
        exitImpactBps: 45
      }
    ],
    liveState: null,
    liveTrades: [],
    walletPublicKey: SAMPLE_WALLET,
    walletSolBalance: 0.098403,
    solPriceUsd: 61.0
  };
}

test('TelegramNotifier sends inline keyboards, edits messages, answers callbacks, and polls updates', async () => {
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const tg = new TelegramNotifier({
    botToken: TEST_TOKEN,
    chatId: TEST_CHAT_ID,
    fetcher: async (input, init) => {
      const method = String(input).split('/').pop() ?? '';
      calls.push({ method, body: JSON.parse(String(init?.body ?? '{}')) });
      const result = method === 'getUpdates'
        ? [{ update_id: 42, message: { message_id: 1, chat: { id: 973949451 }, text: '/status' } }]
        : true;
      return new Response(JSON.stringify({ ok: true, result }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });

  const kb = buildMenuKeyboard('status');
  await tg.sendHtml('<b>Hi</b>', { replyMarkup: kb });
  await tg.editMessageHtml(77, '<b>Updated</b>', { replyMarkup: kb });
  await tg.answerCallbackQuery('cb-1');
  await tg.setMyCommands([{ command: 'menu', description: 'Menu' }]);
  const updates = await tg.getUpdates(10, 5);

  assert.equal(calls[0].method, 'sendMessage');
  assert.deepEqual(calls[0].body.reply_markup, kb);
  assert.equal(calls[1].method, 'editMessageText');
  assert.equal(calls[1].body.message_id, 77);
  assert.equal(calls[2].method, 'answerCallbackQuery');
  assert.equal(calls[3].method, 'setMyCommands');
  assert.equal(calls[4].method, 'getUpdates');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].update_id, 42);

  const entryKb = buildEntryKeyboard({
    mode: 'LIVE',
    mint: SAMPLE_MINT,
    pool: SAMPLE_POOL,
    liquidityUsd: 30_000,
    solAmount: 0.05,
    usdAmount: 3,
    priceImpactBps: 20,
    router: 'metis',
    openCount: 1,
    maxConcurrent: 3,
    walletPublicKey: SAMPLE_WALLET,
    txSignature: '5'.repeat(88)
  });
  assert.equal(entryKb.inline_keyboard[0].length, 3);
  const exitData = {
    mode: 'SHADOW' as const,
    reason: 'TARGET' as const,
    mint: SAMPLE_MINT,
    holdMs: 60_000,
    returnPct: 50,
    pnlUsd: 1.5,
    pnlSol: 0.025,
    dailyPnlUsd: 1.5,
    cumulativePnlUsd: 1.5,
    openCount: 0,
    maxConcurrent: 3
  };
  const exitKb = buildExitKeyboard(exitData);
  assert.equal(exitKb.inline_keyboard.length, 2);
  assert.match(formatExitMessage(exitData), /\+0\.0250 SOL/);
});

test('Telegram dashboard resolves commands/callbacks and renders all views safely', () => {
  assert.equal(resolveCommandView('/start'), 'menu');
  assert.equal(resolveCommandView('/status@MemeCoinMHIbot'), 'status');
  assert.equal(resolveCommandView('/positions'), 'pos');
  assert.equal(resolveCommandView('/pnl'), 'pnl');
  assert.equal(resolveCommandView('/trades'), 'trades');
  assert.equal(resolveCommandView('/bal'), 'wallet');
  assert.equal(resolveCommandView('hello'), null);
  assert.equal(resolveCallbackView('pos'), 'pos');
  assert.equal(resolveCallbackView('evil'), null);

  const nowMs = Date.parse('2026-12-24T18:20:00.000Z');
  const snap = makeSnapshot(nowMs);

  assert.match(renderDashboardView('menu', snap, nowMs).html, /Control Panel/);
  assert.match(renderDashboardView('menu', snap, nowMs).html, /\+0\.0075 SOL/);
  assert.match(renderDashboardView('status', snap, nowMs).html, /485492580/);
  assert.match(renderDashboardView('status', snap, nowMs).html, /standby/);
  assert.match(renderDashboardView('pos', snap, nowMs).html, /\+13\.23%/);
  assert.match(renderDashboardView('pos', snap, nowMs).html, /SL-35 \/ TP\+50/);
  assert.match(renderDashboardView('pnl', snap, nowMs).html, /50\.0%/);
  assert.match(renderDashboardView('pnl', snap, nowMs).html, /1\.43/); // 1.5 / 1.05
  assert.match(renderDashboardView('pnl', snap, nowMs).html, /\+0\.0075 SOL/);
  assert.match(renderDashboardView('trades', snap, nowMs).html, /TARGET/);
  assert.match(renderDashboardView('trades', snap, nowMs).html, /\+0\.0250 SOL/);
  assert.match(renderDashboardView('wallet', snap, nowMs).html, /0\.098403 SOL/);
});

test('handleTelegramUpdate enforces strict chat_id allowlist and edits messages in-place for callbacks', async () => {
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const tg = new TelegramNotifier({
    botToken: TEST_TOKEN,
    chatId: TEST_CHAT_ID,
    fetcher: async (input, init) => {
      const method = String(input).split('/').pop() ?? '';
      calls.push({ method, body: JSON.parse(String(init?.body ?? '{}')) });
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });
  const nowMs = Date.parse('2026-12-24T18:20:00.000Z');
  const deps = {
    tg,
    now: () => nowMs,
    loadSnapshot: async () => makeSnapshot(nowMs)
  };

  // Unauthorized chat must be completely ignored.
  assert.equal(await handleTelegramUpdate({
    update_id: 1,
    message: { message_id: 1, chat: { id: 111111111 }, text: '/status' }
  }, deps), false);
  assert.equal(await handleTelegramUpdate({
    update_id: 2,
    callback_query: {
      id: 'cb-evil',
      data: 'wallet',
      from: { id: 111111111 },
      message: { message_id: 1, chat: { id: 111111111 } }
    }
  }, deps), false);
  assert.equal(calls.length, 0);

  // Authorized command sends dashboard message with keyboard.
  assert.equal(await handleTelegramUpdate({
    update_id: 3,
    message: { message_id: 10, chat: { id: Number(TEST_CHAT_ID) }, text: '/pos' }
  }, deps), true);
  assert.equal(calls[0].method, 'sendMessage');
  assert.match(String(calls[0].body.text), /Posisi Terbuka/);

  // Authorized callback answers query and edits message in-place.
  assert.equal(await handleTelegramUpdate({
    update_id: 4,
    callback_query: {
      id: 'cb-ok',
      data: 'pnl',
      from: { id: Number(TEST_CHAT_ID) },
      message: { message_id: 10, chat: { id: Number(TEST_CHAT_ID) } }
    }
  }, deps), true);
  assert.equal(calls[1].method, 'answerCallbackQuery');
  assert.equal(calls[2].method, 'editMessageText');
  assert.equal(calls[2].body.message_id, 10);
  assert.match(String(calls[2].body.text), /Ringkasan PnL/);
});

test('Telegram eval view, pause/resume controls, daily digest, and watchdog alerts work safely', async () => {
  const nowMs = Date.parse('2026-12-25T01:05:00.000Z'); // 08:05 WIB
  const snap = makeSnapshot(nowMs);

  // Eval view & control action parsing
  assert.equal(resolveCommandView('/eval'), 'eval');
  assert.equal(resolveCallbackView('eval'), 'eval');
  assert.equal(resolveControlAction('command', '/pause'), 'pause');
  assert.equal(resolveControlAction('command', '/resume@MemeCoinMHIbot'), 'resume');
  assert.equal(resolveControlAction('callback', 'toggle_pause'), 'toggle_pause');
  assert.equal(resolveControlAction('callback', 'other'), null);

  const evalView = renderDashboardView('eval', snap, nowMs);
  assert.match(evalView.html, /Evaluasi vs Backtest OOS/);
  assert.match(evalView.html, /COLLECTING/);
  assert.match(evalView.html, /0\.25%/); // avg entry impact (20+30)/2 bps

  // Daily digest schedule (08:00 WIB)
  const first = shouldSendDailyDigest(null, nowMs, 8);
  assert.equal(first.send, true);
  assert.equal(first.wibDay, '2026-12-25');
  assert.equal(shouldSendDailyDigest(first.wibDay, nowMs, 8).send, false);
  assert.equal(shouldSendDailyDigest(null, Date.parse('2026-12-25T02:00:00.000Z'), 8).send, false);
  assert.match(renderDailyDigest(snap, nowMs).html, /Daily Digest/);

  // Watchdog alerts: 6m quiet gap must NOT trigger alert under 20m threshold
  const emptyState = { staleAlertActive: false, lowSolAlertActive: false, lowSolLastSentAtMs: 0 };
  const quietSnap: DashboardSnapshot = {
    ...snap,
    discovery: { committedSlot: 1, updatedAt: new Date(nowMs - 360_000).toISOString() },
    walletSolBalance: 0.1
  };
  assert.equal(evaluateWatchdogAlerts(quietSnap, emptyState, DEFAULT_WATCHDOG_CONFIG, nowMs).alerts.length, 0);

  // Stale checkpoint (>20m) + low SOL + cooldown + recovery
  const badSnap: DashboardSnapshot = {
    ...snap,
    discovery: { committedSlot: 1, updatedAt: new Date(nowMs - 1_500_000).toISOString() },
    walletSolBalance: 0.02
  };
  const r1 = evaluateWatchdogAlerts(badSnap, emptyState, DEFAULT_WATCHDOG_CONFIG, nowMs);
  assert.equal(r1.alerts.length, 2);
  assert.match(r1.alerts[0], /Discovery Stale/);
  assert.match(r1.alerts[1], /Saldo Burner Rendah/);

  // Within cooldown -> no duplicate alerts
  const r2 = evaluateWatchdogAlerts(badSnap, r1.next, DEFAULT_WATCHDOG_CONFIG, nowMs + 60_000);
  assert.equal(r2.alerts.length, 0);

  // Recovered -> sends recovery alerts
  const goodSnap: DashboardSnapshot = {
    ...snap,
    discovery: { committedSlot: 2, updatedAt: new Date(nowMs + 100_000).toISOString() },
    walletSolBalance: 0.25
  };
  const r3 = evaluateWatchdogAlerts(goodSnap, r2.next, DEFAULT_WATCHDOG_CONFIG, nowMs + 120_000);
  assert.equal(r3.alerts.length, 2);
  assert.match(r3.alerts[0], /Discovery Pulih/);
  assert.match(r3.alerts[1], /Saldo Burner Cukup/);

  // Authorized /pause and toggle_pause callback update pause state safely
  let paused = false;
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const tg = new TelegramNotifier({
    botToken: TEST_TOKEN,
    chatId: TEST_CHAT_ID,
    fetcher: async (input, init) => {
      const method = String(input).split('/').pop() ?? '';
      calls.push({ method, body: JSON.parse(String(init?.body ?? '{}')) });
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });
  const deps = {
    tg,
    now: () => nowMs,
    loadSnapshot: async () => ({ ...snap, paused }),
    setPaused: async (next: boolean) => { paused = next; }
  };
  // Stranger cannot pause
  assert.equal(await handleTelegramUpdate({
    update_id: 9,
    message: { message_id: 1, chat: { id: 999999 }, text: '/pause' }
  }, deps), false);
  assert.equal(paused, false);

  assert.equal(await handleTelegramUpdate({
    update_id: 10,
    message: { message_id: 2, chat: { id: Number(TEST_CHAT_ID) }, text: '/pause' }
  }, deps), true);
  assert.equal(paused, true);
  assert.match(String(calls[0].body.text), /PAUSED/);

  assert.equal(await handleTelegramUpdate({
    update_id: 11,
    callback_query: {
      id: 'cb-resume',
      data: 'toggle_pause',
      from: { id: Number(TEST_CHAT_ID) },
      message: { message_id: 2, chat: { id: Number(TEST_CHAT_ID) } }
    }
  }, deps), true);
  assert.equal(paused, false);

  // ShadowTraderEngine skips BUY when paused without touching open positions
  let clockMs = Date.parse('2026-12-24T18:00:00.000Z');
  const engine = new ShadowTraderEngine({
    config: DEFAULT_SHADOW_CONFIG,
    now: () => clockMs,
    isEntryPaused: () => true,
    authorities: { async fetchMintAuthorities() { throw new Error('should not query'); } },
    liquidity: { async fetchPoolLiquidityUsd() { throw new Error('should not query'); } },
    jupiter: {
      async solPriceUsd() { return 61; },
      async quoteOrder() {
        return {
          status: 'ok',
          quote: {
            inputMint: SAMPLE_MINT, outputMint: WSOL_MINT, inAmountRaw: '1', outAmountRaw: '1',
            inUsdValue: 3, outUsdValue: 3, priceImpactBps: 10, feeBps: 50, router: 'metis'
          }
        };
      }
    },
    notifier: { enabled: false, async sendHtml() {} },
    persistence: { async saveState() {}, async appendTrade() {} }
  }, initialShadowState(clockMs));

  await engine.ingestJournalChunk([JSON.stringify({
    v: 1,
    kind: 'PUMPSWAP_MIGRATED',
    sourceId: 'pumpfun',
    mint: SAMPLE_MINT,
    pool: SAMPLE_POOL,
    slot: 1,
    occurredAt: new Date(clockMs).toISOString(),
    evidenceId: `solana:${'5'.repeat(88)}:outer-1`,
    loggedAt: new Date(clockMs).toISOString()
  })], 100);
  clockMs += 60_000;
  assert.equal(await engine.processPendingEntries(), 0);
  assert.equal(engine.snapshot().stats.skipReasons.PAUSED_BY_OPERATOR, 1);

  // Milestone notification triggers once per threshold and includes liquidity buckets
  assert.equal(evaluateShadowMilestone(snap, [], nowMs, [25]), null);
  const milestoneHit = evaluateShadowMilestone(snap, [], nowMs, [2, 25]);
  assert.ok(milestoneHit);
  assert.equal(milestoneHit.milestone, 2);
  assert.match(milestoneHit.html, /Shadow Mencapai 2 Trade/);
  assert.match(milestoneHit.html, /liq &gt;= \$25k/);
  assert.match(milestoneHit.html, /sells5m &gt;= 5/);
  assert.equal(evaluateShadowMilestone(snap, [2], nowMs, [2, 25]), null);
});

test('Telegram renders V4 partial exit, RUNNER/Ratchet /pos bars, and exit icons cleanly', async () => {
  const { formatPartialExitMessage } = await import('../src/notifications/telegram.ts');
  const nowMs = Date.parse('2026-12-30T03:00:00.000Z');
  const baseSnap = makeSnapshot(nowMs);
  const runnerSnap: DashboardSnapshot = {
    ...baseSnap,
    shadowState: {
      ...baseSnap.shadowState!,
      openPositions: [
        { ...baseSnap.shadowState!.openPositions[0], id: 'r1', partialExited: true, lastReturnPct: 75, peakReturnPct: 80 },
        { ...baseSnap.shadowState!.openPositions[0], id: 'r2', slRatcheted: true, lastReturnPct: 10, peakReturnPct: 28 }
      ]
    },
    shadowTrades: [
      { ...baseSnap.shadowTrades[0], id: 'vt1', exitReason: 'RUNNER_TP', closedAt: new Date(nowMs - 1_000).toISOString() },
      { ...baseSnap.shadowTrades[0], id: 'vt2', exitReason: 'RUNNER_TRAIL', closedAt: new Date(nowMs - 2_000).toISOString() },
      { ...baseSnap.shadowTrades[0], id: 'vt3', exitReason: 'RATCHET_STOP', closedAt: new Date(nowMs - 3_000).toISOString() },
      { ...baseSnap.shadowTrades[0], id: 'vt4', exitReason: 'TIME_STOP', closedAt: new Date(nowMs - 4_000).toISOString() }
    ]
  };
  const posHtml = renderDashboardView('pos', runnerSnap, nowMs).html;
  assert.match(posHtml, /\[RUNNER\]/);
  assert.match(posHtml, /SL\+5 \/ Trail-20 \/ TP\+150/);
  assert.match(posHtml, /SL-5 \(Ratchet\) \/ TP\+50/);

  const tradesHtml = renderDashboardView('trades', runnerSnap, nowMs).html;
  assert.match(tradesHtml, /🎯.*RUNNER_TP/);
  assert.match(tradesHtml, /💰.*RUNNER_TRAIL/);
  assert.match(tradesHtml, /🛡️.*RATCHET_STOP/);
  assert.match(tradesHtml, /⏱️.*TIME_STOP/);

  const partialMsg = formatPartialExitMessage({
    mode: 'SHADOW',
    mint: SAMPLE_MINT,
    soldPct: 50,
    triggerReturnPct: 50,
    lockedPnlUsd: 0.75,
    lockedPnlSol: 0.0125,
    runnerFloorPct: 5,
    runnerTrailDropPct: 20,
    runnerTp2Pct: 150,
    openCount: 1,
    maxConcurrent: 3
  });
  assert.match(partialMsg, /PARTIAL TP1 \(50% SOLD\)/);
  assert.match(partialMsg, /SL \+5% \| Trail -20% \| TP2 \+150%/);

  assert.match(formatExitMessage({
    mode: 'SHADOW', reason: 'RATCHET_STOP', mint: SAMPLE_MINT, holdMs: 60_000,
    returnPct: -5, pnlUsd: -0.15, pnlSol: -0.0025, dailyPnlUsd: 0, cumulativePnlUsd: 0,
    openCount: 0, maxConcurrent: 3
  }), /🛡️.*RATCHET_STOP/);
});

