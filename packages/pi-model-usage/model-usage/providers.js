import { createHash } from 'node:crypto';

const origins = { 'openai-codex': 'https://chatgpt.com', 'minimax-code': 'https://agent.minimax.cn' };
const record = v => v && typeof v === 'object' && !Array.isArray(v) ? v : {};
const number = v => typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const str = v => typeof v === 'string' && v.trim() ? v.trim() : undefined;
const safe = v => String(v).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 80);
const hash = v => createHash('md5').update(v).digest('hex');

export async function resolveAuth(registry, provider, model) {
  const expected = origins[provider];
  if (!expected) throw new Error('不支持的 Provider');
  const original = registry.getProvider(provider);
  const check = url => { try { return new URL(url).origin === expected; } catch { return false; } };
  if (!original || !check(original.baseUrl) || (model && !check(model.baseUrl))) throw new Error('Provider 地址不是官方地址');
  const result = await registry.getProviderAuth(provider);
  if (registry.getProvider(provider) !== original || !check(original.baseUrl) || (result?.auth?.baseUrl && !check(result.auth.baseUrl))) throw new Error('Provider 地址已变更或不是官方地址');
  const header = Object.entries(result?.auth?.headers ?? {}).find(([k]) => k.toLowerCase() === 'authorization')?.[1];
  const token = typeof header === 'string' ? /^Bearer\s+(\S+)$/i.exec(header)?.[1] : result?.auth?.apiKey;
  if (!str(token)) throw new Error('未登录或无法取得账号认证');
  return token;
}

async function json(url, options, fetchImpl, signal) {
  const response = await fetchImpl(url, { ...options, redirect: 'error', signal });
  if (!response.ok) throw new Error(`接口请求失败 (HTTP ${response.status})`);
  const value = record(await response.json());
  const code = record(value.statusInfo).code ?? record(value.base_resp).status_code;
  if (code !== undefined && code !== 0) throw new Error('接口返回业务错误');
  return value;
}
function codexAccount(token) {
  try { return str(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())['https://api.openai.com/auth']?.chatgpt_account_id); } catch { return undefined; }
}
export function parseCodex(body) {
  const windows = [];
  const groups = [{ name: 'Codex', value: body.rate_limit }, ...(Array.isArray(body.additional_rate_limits) ? body.additional_rate_limits.map(item => ({ name: safe(str(item.limit_name) ?? str(item.metered_feature) ?? '其他'), value: item.rate_limit })) : [])];
  for (const group of groups) for (const [key, fallback] of [['primary_window', '5h'], ['secondary_window', 'wk']]) {
    const window = record(record(group.value)[key]);
    const used = number(window.used_percent);
    if (used === undefined || used < 0 || used > 100) continue;
    const duration = number(window.limit_window_seconds);
    windows.push({ group: group.name, label: duration ? durationLabel(duration) : fallback, remaining: 100 - used, resetAt: number(window.reset_at) ? window.reset_at * 1000 : undefined });
  }
  if (!windows.length) throw new Error('接口未返回可识别的额度窗口');
  const credits = record(body.credits);
  let creditValue;
  if (credits.has_credits === false) creditValue = 'none';
  else if (credits.has_credits === true) creditValue = credits.unlimited === true ? 'unlimited' : (number(credits.balance) ?? str(credits.balance) ?? 'available');
  const resets = number(record(body.rate_limit_reset_credits).available_count);
  return { provider: 'openai-codex', title: 'OpenAI Codex', windows, ...(creditValue !== undefined ? { credits: safe(creditValue) } : {}), ...(Number.isSafeInteger(resets) && resets >= 0 ? { resetCredits: resets } : {}), ...(str(body.plan_type) ? { plan: safe(body.plan_type) } : {}) };
}
function durationLabel(seconds) {
  if (seconds === 604800) return 'wk';
  if (seconds % 604800 === 0) return `${seconds / 604800}w`;
  if (seconds % 86400 === 0) return `${seconds / 86400}d`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  return `${Math.ceil(seconds / 60)}m`;
}
export function parseMiniMax(body, modelId, now = Date.now()) {
  const items = (Array.isArray(body.model_remains) ? body.model_remains : record(body.data).model_remains) ?? [];
  if (!Array.isArray(items)) throw new Error('接口未返回额度数据');
  const match = items.map(record).find(item => str(item.model_name)?.toLowerCase() === 'general') ?? items.map(record).find(item => str(item.model_name)?.toLowerCase() === modelId?.toLowerCase() && !/video/i.test(modelId));
  if (!match) throw new Error('接口未返回适用的文本额度');
  const windows = [];
  for (const [kind, label] of [['interval', '5h'], ['weekly', 'wk']]) {
    const prefix = `current_${kind}`;
    let remaining = number(match[`${prefix}_remaining_percent`]);
    const total = number(match[`${prefix}_total_count`]);
    const count = number(match[`${prefix}_usage_count`]); // Legacy field is remaining, not used.
    if (remaining === undefined && total > 0 && count !== undefined) remaining = count / total * 100;
    const unlimited = match[`${prefix}_status`] === 3;
    if (!unlimited && (remaining === undefined || remaining < 0 || remaining > 100)) continue;
    const ms = number(match[kind === 'interval' ? 'remains_time' : 'weekly_remains_time']);
    const end = number(match[kind === 'interval' ? 'end_time' : 'weekly_end_time']);
    windows.push({ group: 'MiniMax Code', label, remaining: unlimited ? 'unlimited' : remaining, resetAt: end > 0 ? end : ms >= 0 ? now + ms : undefined });
  }
  if (!windows.length) throw new Error('接口未返回可识别的额度窗口');
  return { provider: 'minimax-code', title: 'MiniMax Code', group: safe(str(match.model_name) ?? 'Token Plan'), windows };
}
export async function queryCodex(token, fetchImpl = fetch, signal = AbortSignal.timeout(10000)) {
  const id = codexAccount(token);
  if (!id) throw new Error('Codex 登录缺少账号信息，请重新登录');
  const body = await json('https://chatgpt.com/backend-api/wham/usage', { headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, 'chatgpt-account-id': id } }, fetchImpl, signal);
  return parseCodex(body);
}
export async function queryMiniMax(token, modelId, fetchImpl = fetch, signal = AbortSignal.timeout(15000)) {
  async function matrix(path, payload, userId = '0') {
    const now = Date.now(), sec = Math.floor(now / 1000), url = new URL(path, 'https://agent.minimax.cn');
    url.search = new URLSearchParams({ device_platform: 'web', biz_id: '3', app_id: '3001', version_code: '22201', unix: String(now), timezone_offset: String(new Date(now).getTimezoneOffset() * -60), sys_language: 'zh', lang: 'zh', device_id: '0', user_id: userId, client: 'desktop', region: 'cn', is_desktop: '1' }).toString();
    const body = payload === undefined ? '' : JSON.stringify(payload);
    return json(url, { method: payload === undefined ? 'GET' : 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, yy: hash(`${encodeURIComponent(url.pathname + url.search)}_${body || '{}'}${hash(String(now))}ooui`), 'x-timestamp': String(sec), 'x-signature': hash(`${sec}I*7Cf%WZ#S&%1RlZJ&C2${body}`) }, ...(body ? { body } : {}) }, fetchImpl, signal);
  }
  const identity = await matrix('/v1/api/user/info');
  const data = record(identity.data), user = record(data.userInfo ?? data.user_info ?? identity.userInfo ?? identity.user_info);
  const id = str(user.realUserID ?? user.real_user_id);
  if (!id) throw new Error('无法获取 MiniMax 账号信息');
  const extra = await matrix('/matrix/api/v1/user/get_user_extra_info', {}, id);
  const workspaces = extra.workspaces ?? record(extra.data).workspaces;
  const personal = Array.isArray(workspaces) ? workspaces.map(record).find(w => w.workspace_type === 0 && (typeof w.workspace_id === 'number' || str(w.workspace_id))) : undefined;
  if (!personal) throw new Error('未找到个人工作区');
  const membership = await matrix('/matrix/api/v1/commerce/get_membership_info', { workspace_id: personal.workspace_id }, id);
  const member = record(membership.data);
  const subscriptionFacts = [personal.has_token_plan, membership.has_token_plan ?? member.has_token_plan];
  if (!subscriptionFacts.includes(true)) {
    if (subscriptionFacts.includes(false)) throw new Error('未发现可用的 Token Plan 订阅');
    throw new Error('无法确认 Token Plan 订阅状态');
  }
  const group = str(personal.op_group_id ?? membership.op_group_id ?? member.op_group_id);
  if (!group) throw new Error('无法确定订阅所属账号');
  const body = await json('https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=desktop', { headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, 'X-Group-Id': group } }, fetchImpl, signal);
  return parseMiniMax(body, modelId);
}
