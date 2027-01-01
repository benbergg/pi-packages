import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatReport } from '../model-usage/index.js';
import { parseCodex, parseMiniMax } from '../model-usage/providers.js';

const now = new Date(2030, 0, 1, 12).getTime();
test('Codex report follows pi-usage labels, bars, account state, and reset time', () => {
  const report = parseCodex({ plan_type: 'pro', credits: { has_credits: false }, rate_limit: { secondary_window: { used_percent: 92, limit_window_seconds: 604800, reset_at: (now + 3600000) / 1000 } } });
  assert.equal(formatReport(report, 'openai-codex', now), [
    'OpenAI Codex Usage · Current', 'Semantics: ChatGPT subscription limits', '',
    `${'Weekly limit:'.padEnd(29)}[██░░░░░░░░░░░░░░░░░░] 8% left (resets 13:00)`,
    `${'Credits:'.padEnd(29)}none`, 'Plan: pro',
  ].join('\n'));
});
test('MiniMax report identifies each window and handles unlimited or missing resets', () => {
  const report = parseMiniMax({ model_remains: [{ model_name: 'general', current_interval_remaining_percent: 100, end_time: now + 3600000, current_weekly_status: 3 }] }, 'MiniMax-M3', now);
  assert.equal(formatReport(report, 'openai-codex', now), [
    'MiniMax Code Token Plan · Configured', 'Semantics: MiniMax Token Plan quota', '', 'general:',
    `${'Rolling window:'.padEnd(29)}[████████████████████] 100% left (resets 13:00)`, `${'Weekly window:'.padEnd(29)}unlimited`,
  ].join('\n'));
});
