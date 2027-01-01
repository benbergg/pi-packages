import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const account = 'https://account.minimax.cn';
const client_id = 'mcode-public';
const scope = 'agent.default';
const audience = 'agent-backend';

async function post(path, values, signal, fetchImpl) {
  const response = await fetchImpl(`${account}${path}`, {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(values), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
    redirect: 'error',
  });
  let body;
  try { body = await response.json(); } catch { throw new Error(`MiniMax OAuth: invalid response (HTTP ${response.status})`); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('MiniMax OAuth: invalid response');
  return { body, ok: response.ok && !body.error, status: response.status };
}
function grant(body, previous) {
  const access = body.access_token;
  const refresh = body.refresh_token || previous;
  let claims = {};
  try { claims = JSON.parse(Buffer.from(access.split('.')[1], 'base64url').toString('utf8')); } catch {}
  const scopes = body.scope ?? claims.scope ?? claims.scp;
  const scopeList = typeof scopes === 'string' ? scopes.split(/\s+/) : scopes;
  if (typeof access !== 'string' || !access || typeof refresh !== 'string' || !refresh ||
      typeof body.token_type !== 'string' || body.token_type.toLowerCase() !== 'bearer' ||
      !Number.isFinite(body.expires_in) || body.expires_in <= 0 || !Array.isArray(scopeList) || !scopeList.includes(scope)) {
    throw new Error('MiniMax OAuth: invalid token response');
  }
  return { access, refresh, expires: Date.now() + Math.max(0, body.expires_in * 1000 - 60000) };
}
function fail(response) {
  const code = typeof response.body.error === 'string' && /^[a-z_]+$/.test(response.body.error) ? response.body.error : 'request_failed';
  throw new Error(`MiniMax OAuth: ${code} (HTTP ${response.status})`);
}
export async function login(callbacks, fetchImpl = fetch) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
  const initial = await post('/oauth2/device/code', { client_id, scope, audience, code_challenge: challenge, code_challenge_method: 'S256' }, callbacks.signal, fetchImpl);
  if (!initial.ok) fail(initial);
  const b = initial.body;
  const accountMode = !b.device_code && typeof b.user_code === 'string' && typeof b.expired_in === 'number';
  // The China authorization page needs the user_code query from the complete URL.
  const uri = b.verification_uri_complete ?? b.verification_uri ?? b.verification_url;
  let parsed;
  try { parsed = new URL(uri); } catch { throw new Error('MiniMax OAuth: invalid verification URL'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !(parsed.hostname === 'minimax.cn' || parsed.hostname.endsWith('.minimax.cn'))) throw new Error('MiniMax OAuth: untrusted verification URL');
  const seconds = b.expires_in ?? (b.expired_in >= 1e12 ? Math.ceil((b.expired_in - Date.now()) / 1000) : b.expired_in);
  if (typeof b.user_code !== 'string' || !b.user_code || (!accountMode && (typeof b.device_code !== 'string' || !b.device_code)) || !Number.isFinite(seconds) || seconds <= 0) throw new Error('MiniMax OAuth: invalid device response');
  let interval = Number.isFinite(b.interval) && b.interval > 0 ? (accountMode ? b.interval : b.interval * 1000) : 5000;
  callbacks.onDeviceCode({ userCode: b.user_code, verificationUri: parsed.toString(), intervalSeconds: interval / 1000, expiresInSeconds: seconds });
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    callbacks.signal?.throwIfAborted();
    const polling = accountMode ? { user_code: b.user_code } : { device_code: b.device_code };
    const result = await post('/oauth2/token', { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', ...polling, client_id, code_verifier: verifier }, callbacks.signal, fetchImpl);
    const status = result.ok ? result.body.status : result.body.error;
    if (status === 'pending' || status === 'authorization_pending' || status === 'slow_down') {
      if (status === 'slow_down') interval += 5000;
      await delay(Math.min(interval, Math.max(0, deadline - Date.now())), undefined, { signal: callbacks.signal });
      continue;
    }
    if (!result.ok) fail(result);
    if (status === 'denied' || status === 'access_denied' || status === 'expired' || status === 'expired_token') throw new Error(`MiniMax OAuth: ${status}`);
    return grant(result.body);
  }
  throw new Error('MiniMax OAuth: device authorization expired');
}
export async function refreshToken(credentials, signal, fetchImpl = fetch) {
  const result = await post('/oauth2/token', { grant_type: 'refresh_token', refresh_token: credentials.refresh, client_id, scope, audience }, signal, fetchImpl);
  if (!result.ok) fail(result);
  return grant(result.body, credentials.refresh);
}
