import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatWindow, status } from '../model-usage/index.js';
import { parseCodex, parseMiniMax } from '../model-usage/providers.js';

const now = 1800000000000;
const later = (days, hours, minutes) => now + ((days * 24 + hours) * 60 + minutes) * 60000;
test('Codex weekly-only quota matches pi-usage formatting', () => {
  const report = parseCodex({ rate_limit: { secondary_window: { used_percent: 92, limit_window_seconds: 604800, reset_at: later(2, 19, 34) / 1000 } } });
  assert.equal(status(report, now), 'codex 8% ↻ 2d19h');
});
test('MiniMax formats both windows like pi-usage and omits countdown labels', () => {
  const report = parseMiniMax({ model_remains: [{ model_name: 'general', current_interval_remaining_percent: 15, end_time: later(0, 2, 30), current_weekly_remaining_percent: 80, weekly_end_time: later(6, 0, 0) }] }, 'MiniMax-M3', now);
  assert.equal(status(report, now), 'minimax-code 15% ↻ 2h30m · 80% ↻ 6d');
});
test('fallback labels, unlimited, and reset boundaries', () => {
  assert.equal(formatWindow({ label: 'wk', remaining: 8 }, 'openai-codex', now), 'wk:8%');
  assert.equal(formatWindow({ label: '5h', remaining: 'unlimited', resetAt: later(0, 1, 0) }, 'minimax-code', now), '5h:unlimited');
  assert.equal(formatWindow({ label: 'wk', remaining: 8, resetAt: now - 1 }, 'openai-codex', now), '8% ↻ 0m');
  assert.equal(formatWindow({ label: 'wk', remaining: 8, resetAt: now - 1 }, 'minimax-code', now), 'wk:8%');
  assert.equal(formatWindow({ label: 'wk', remaining: 8, resetAt: later(2, 0, 34) }, 'openai-codex', now), '8% ↻ 2d34m');
});
