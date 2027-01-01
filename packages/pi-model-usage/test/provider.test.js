import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCodex, parseMiniMax, queryCodex, queryMiniMax, resolveAuth } from '../model-usage/providers.js';

const json = value => Response.json(value);
const token = `x.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'test-account' } })).toString('base64url')}.x`;
test('Codex parses windows and sends only required authorization', async () => {
  const payload = { rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000, reset_at: 1800000000 }, secondary_window: { used_percent: 75, limit_window_seconds: 604800 } } };
  let request;
  const report = await queryCodex(token, async (url, init) => { request = { url, init }; return json(payload); });
  assert.equal(request.url, 'https://chatgpt.com/backend-api/wham/usage');
  assert.equal(request.init.redirect, 'error');
  assert.equal(request.init.headers['chatgpt-account-id'], 'test-account');
  assert.deepEqual(report.windows.map(w => w.remaining), [75, 25]);
  assert.throws(() => parseCodex({ rate_limit: { primary_window: { used_percent: -1 } } }), /额度/);
  await assert.rejects(queryCodex('invalid', async () => { throw Error('must not call'); }), /账号信息/);
});
test('MiniMax selects shared text quota, handles legacy remaining and unknown fields', () => {
  const body = { model_remains: [ { model_name: 'video', current_interval_remaining_percent: 8 }, { model_name: 'general', current_interval_total_count: 100, current_interval_usage_count: 65, remains_time: 1000, current_weekly_status: 3 } ] };
  const windows = parseMiniMax(body, 'MiniMax-M3', 10000).windows;
  assert.equal(windows[0].remaining, 65); assert.equal(windows[0].resetAt, 11000); assert.equal(windows[1].remaining, 'unlimited');
  assert.throws(() => parseMiniMax({ model_remains: [body.model_remains[0]] }, 'MiniMax-M3'), /文本额度/);
  assert.throws(() => parseMiniMax({ model_remains: [{ model_name: 'general', current_interval_remaining_percent: 101 }] }), /额度窗口/);
});
test('MiniMax resolves identity and personal subscription before requesting remains', async () => {
  const calls = [];
  const responses = [ { data: { userInfo: { realUserID: 'user' } } }, { workspaces: [{ workspace_type: 0, workspace_id: 42, has_token_plan: true, op_group_id: 'group' }] }, { data: { has_token_plan: true } }, { model_remains: [{ model_name: 'general', current_interval_remaining_percent: 55 }] } ];
  const report = await queryMiniMax('secret', 'MiniMax-M3', async (url, init) => { calls.push({ url: String(url), init }); return json(responses.shift()); });
  assert.equal(report.windows[0].remaining, 55);
  assert.equal(calls.length, 4);
  assert.ok(calls.slice(0, 3).every(c => new URL(c.url).origin === 'https://agent.minimax.cn' && c.init.redirect === 'error'));
  assert.equal(new URL(calls[3].url).origin, 'https://www.minimaxi.com');
  assert.equal(calls[3].init.headers['X-Group-Id'], 'group');
});
test('resolved auth rejects custom destinations and non-bearer headers', async () => {
  const provider = { baseUrl: 'https://chatgpt.com/backend-api' };
  const registry = { getProvider: () => provider, getProviderAuth: async () => ({ auth: { apiKey: token } }) };
  assert.equal(await resolveAuth(registry, 'openai-codex'), token);
  await assert.rejects(resolveAuth(registry, 'openai-codex', { baseUrl: 'https://evil.example' }), /地址/);
  const wrong = { ...registry, getProviderAuth: async () => ({ auth: { apiKey: token, baseUrl: 'https://evil.example' } }) };
  await assert.rejects(resolveAuth(wrong, 'openai-codex'), /地址/);
  const bad = { ...registry, getProviderAuth: async () => ({ auth: { headers: { Authorization: 'Basic bad' } } }) };
  await assert.rejects(resolveAuth(bad, 'openai-codex'), /未登录/);
});
