import { createTelegramNotifierFromEnv, escapeHtml } from './notifications/telegram.ts';
import { validSolanaAddress } from './core/address.ts';

async function main(): Promise<void> {
  if (process.argv.length > 2) {
    process.stderr.write('Usage: node src/telegram-test.ts\n');
    process.exitCode = 2;
    return;
  }
  const notifier = createTelegramNotifierFromEnv(process.env);
  if (!notifier.enabled) {
    process.stderr.write('TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are required.\n');
    process.exitCode = 2;
    return;
  }
  const wallet = process.env.BURNER_PUBLIC_KEY?.trim();
  const lines = [
    '🤖 <b>Memecoin Bot — Telegram Connected</b>',
    'Rule: <code>liq &gt;= $20,000 | stop -35% | target +50% | hold 3h</code>',
    `Time: <code>${escapeHtml(new Date().toISOString())}</code>`
  ];
  if (wallet && validSolanaAddress(wallet)) {
    const url = `https://gmgn.ai/sol/address/${encodeURIComponent(wallet)}`;
    lines.push(`Wallet: <code>${escapeHtml(wallet)}</code> · <a href="${escapeHtml(url)}">GMGN Monitor</a>`);
  }
  await notifier.sendHtml(lines.join('\n'));
  process.stdout.write(`${JSON.stringify({ mode: 'telegram-test', sent: true })}\n`);
}

main().catch((error: unknown) => {
  const detail = error instanceof Error ? error.message : 'Telegram test failed';
  process.stderr.write(`TELEGRAM_TEST_FAILED: ${detail}\n`);
  process.exitCode = 1;
});
