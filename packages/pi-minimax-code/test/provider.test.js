import { test } from 'node:test';
import assert from 'node:assert/strict';
import { login, refreshToken } from '../minimax-code/oauth.js';
import { parseCatalog, refreshModels } from '../minimax-code/catalog.js';

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const token = { access_token: 'access', refresh_token: 'refresh', token_type: 'Bearer', expires_in: 3600, scope: 'agent.default' };
test('device login uses PKCE, polls account user_code and handles pending', async () => {
  const requests = [];
  const fetcher = async (url, init) => {
    requests.push({ url, body: Object.fromEntries(init.body), redirect: init.redirect });
    if (requests.length === 1) return json({ user_code: 'ABC', verification_url: 'https://account.minimax.cn/activate', expired_in: Date.now() + 10000, interval: 1 });
    if (requests.length === 2) return json({ status: 'pending' });
    return json(token);
  };
  let shown;
  const result = await login({ onDeviceCode: v => { shown = v; } }, fetcher);
  assert.equal(shown.userCode, 'ABC');
  assert.equal(requests[0].body.code_challenge_method, 'S256');
  assert.equal(requests[1].body.user_code, 'ABC');
  assert.ok(requests[1].body.code_verifier);
  assert.equal(requests[0].redirect, 'error');
  assert.equal(result.access, 'access');
  assert.equal(result.refresh, 'refresh');
});
test('prefers the complete verification URL for standard device flow', async () => {
  let shown;
  let requests = 0;
  const result = await login({ onDeviceCode: v => { shown = v; } }, async () => {
    if (++requests === 1) return json({ user_code: 'ABC', device_code: 'device', verification_uri: 'https://account.minimax.cn/oauth-authorize', verification_uri_complete: 'https://account.minimax.cn/oauth-authorize?user_code=ABC', expires_in: 10 });
    return json(token);
  });
  assert.equal(new URL(shown.verificationUri).searchParams.get('user_code'), 'ABC');
  assert.equal(result.access, 'access');
});
test('rejects untrusted verification URL and invalid token', async () => {
  await assert.rejects(login({ onDeviceCode() {} }, async () => json({ user_code: 'A', device_code: 'B', verification_uri: 'https://evil.example/', expires_in: 10 })), /untrusted/);
  await assert.rejects(login({ onDeviceCode() {} }, async () => json({ user_code: 'A', device_code: 'B', verification_uri: 'https://account.minimax.cn/verify', verification_uri_complete: 'https://evil.example/?user_code=A', expires_in: 10 })), /untrusted/);
  await assert.rejects(refreshToken({ refresh: 'secret' }, undefined, async () => json({ ...token, scope: 'other' })), /invalid token/);
});
test('refresh retains refresh token if omitted and propagates cancellation', async () => {
  const result = await refreshToken({ refresh: 'old' }, undefined, async () => json({ ...token, refresh_token: undefined }));
  assert.equal(result.refresh, 'old');
  const c = new AbortController(); c.abort();
  await assert.rejects(login({ signal: c.signal, onDeviceCode() {} }, async (_url, init) => { init.signal.throwIfAborted(); }));
});
test('catalog discovers all models with valid limits and restores cached models', async () => {
  const snapshot = { providers: [{ providerId: 'minimax', config: { models: {
    'MiniMax-M4': { reasoning: true, limit: { context: 400000, output: 128000 } },
    'DeepSeek-Flash': { limit: { context: 64000, output: 8000 } },
    'Other': { limit: { context: 1, output: 1 } },
  } } }] };
  assert.deepEqual(parseCatalog(snapshot).map(m => m.id), ['MiniMax-M4', 'DeepSeek-Flash', 'Other']);
  assert.ok(parseCatalog(snapshot).every(m => m.label === undefined));
  assert.deepEqual(parseCatalog({ providers: [{ providerId: 'minimax', config: { models: { 'DeepSeek-Flash': {} } } }] }), []);
  assert.throws(() => parseCatalog({}), /invalid/);
  let auth, stored;
  const models = await refreshModels({ allowNetwork: true, credential: { type: 'oauth', access: 'abc' }, signal: new AbortController().signal, publish: async entry => { stored = entry.persist; return true; } }, async (_url, init) => { auth = init.headers.Authorization; return json(snapshot); });
  assert.equal(auth, 'Bearer abc');
  assert.equal(models.length, 3);
  assert.deepEqual((await refreshModels({ allowNetwork: false, stored })).map(m => m.id), models.map(m => m.id));
  stored.models[0].label = 'Code 账号登录';
  assert.equal((await refreshModels({ allowNetwork: false, stored }))[0].label, undefined);
});
