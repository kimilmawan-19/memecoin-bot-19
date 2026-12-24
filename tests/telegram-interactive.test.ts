import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildEntryKeyboard, buildExitKeyboard, buildMenuKeyboard, TelegramNotifier
} from '../src/notifications/telegram.ts';
import {
  renderDashboardView, resolveCallbackView, resolveCommandView, type DashboardSnapshot
} from '../src/notifications/telegram-dashboard.ts';
import { handleTelegramUpdate } from '../src/telegram-bot.ts';
import { initialShadowState } from '../src/shadow/engine.ts';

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
  const exitKb = buildExitKeyboard({
    mode: 'SHADOW',
    reason: 'TARGET',
    mint: SAMPLE_MINT,
    holdMs: 60_000,
    returnPct: 50,
    pnlUsd: 1.5,
    dailyPnlUsd: 1.5,
    cumulativePnlUsd: 1.5,
    openCount: 0,
    maxConcurrent: 3
  });
  assert.equal(exitKb.inline_keyboard.length, 2);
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
  assert.match(renderDashboardView('status', snap, nowMs).html, /485492580/);
  assert.match(renderDashboardView('status', snap, nowMs).html, /standby/);
  assert.match(renderDashboardView('pos', snap, nowMs).html, /\+13\.23%/);
  assert.match(renderDashboardView('pos', snap, nowMs).html, /SL-35 \/ TP\+50/);
  assert.match(renderDashboardView('pnl', snap, nowMs).html, /50\.0%/);
  assert.match(renderDashboardView('pnl', snap, nowMs).html, /1\.43/); // 1.5 / 1.05
  assert.match(renderDashboardView('trades', snap, nowMs).html, /TARGET/);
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
