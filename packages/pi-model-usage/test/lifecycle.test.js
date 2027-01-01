import { test } from 'node:test';
import assert from 'node:assert/strict';
import extension, { failureReason, quotaSnapshot } from '../model-usage/index.js';

test('snapshot strips account fields, unrelated Codex limits and keeps MiniMax pool identity', () => {
  const window = { group: 'Codex', label: 'wk', remaining: 80, resetAt: 23 };
  const codex = quotaSnapshot({ provider: 'openai-codex', credits: 'PRIVATE', windows: [window, { ...window, group: 'other' }] }, 1);
  assert.deepEqual(codex.windows, [{ pool: 'Codex', label: 'wk', remaining: 80, resetAt: 23 }]);
  assert.doesNotMatch(JSON.stringify(codex), /PRIVATE/);
  for (const group of ['General', 'MiniMax-M4']) {
    assert.equal(quotaSnapshot({ provider: 'minimax-code', group, windows: [window] }, 1).windows[0].pool, group);
  }
});
const tick = () => new Promise(resolve => setImmediate(resolve));
test('reports safe failure details without exposing arbitrary exception text', () => {
  assert.equal(failureReason(new Error('接口请求失败 (HTTP 401)')), 'HTTP 401');
  assert.equal(failureReason(new Error('未登录或无法取得账号认证')), 'not signed in');
  assert.equal(failureReason(new Error('secret-token')), 'request failed');
});
test('startup failure retries and recovers; shutdown clears timer', async () => {
  const handlers = {}, statuses = [], realFetch = globalThis.fetch, realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout;
  let pending, cleared = false, calls = 0;
  const provider = { baseUrl: 'https://chatgpt.com/backend-api' };
  const token = `x.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'test' } })).toString('base64url')}.x`;
  const ctx = { hasUI: true, model: { provider: 'openai-codex', id: 'test', baseUrl: provider.baseUrl }, ui: { setStatus: (_key, value) => statuses.push(value) }, modelRegistry: { getProvider: () => provider, getProviderAuth: async () => { if (++calls === 1) throw new Error('network failure'); return { auth: { apiKey: token } }; } } };
  try {
    globalThis.setTimeout = (fn, ms, ...args) => ms === 30000 ? (pending = { fn, unref() {} }) : realSetTimeout(fn, ms, ...args);
    globalThis.clearTimeout = timer => { if (timer === pending && timer) { cleared = true; pending = undefined; } else realClearTimeout(timer); };
    globalThis.fetch = async () => Response.json({ rate_limit: { secondary_window: { used_percent: 92, limit_window_seconds: 604800, reset_at: Math.floor(Date.now() / 1000) + 3600 } } });
    const on = (name, fn) => { handlers[name] = fn; };
    extension({ on, events: { on }, registerCommand() {} });
    const snapshot = () => { const slot = {}; handlers['pi-model-usage:snapshot'](slot); return slot.snapshots; };
    handlers.session_start({}, ctx);
    for (let i = 0; i < 10 && !pending; i++) await tick();
    assert.match(statuses.at(-1), /usage unavailable \(request failed\)/);
    const retry = pending; pending = undefined; retry.fn();
    for (let i = 0; i < 20 && !statuses.at(-1)?.includes(' ↻ '); i++) await tick();
    assert.match(statuses.at(-1), /^codex 8% ↻ /);
    const before = calls;
    const values = snapshot();
    assert.equal(values[0].windows[0].remaining, 8);
    values[0].windows[0].remaining = 99;
    assert.equal(snapshot()[0].windows[0].remaining, 8);
    assert.equal(calls, before);
    handlers.model_select({}, { ...ctx, model: { ...ctx.model, provider: 'other' } });
    handlers.session_shutdown();
    assert.deepEqual(snapshot(), []);
    assert.ok(cleared || pending === undefined);
  } finally {
    handlers.session_shutdown?.(); globalThis.fetch = realFetch; globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClearTimeout;
  }
});
