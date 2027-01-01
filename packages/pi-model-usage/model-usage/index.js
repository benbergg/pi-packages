import { resolveAuth, queryCodex, queryMiniMax } from './providers.js';

const SUPPORTED = new Set(['openai-codex', 'minimax-code']);
const INTERVAL = 120000;
const RETRY_INTERVAL = 30000;
function countdown(at, now) {
  if (!Number.isFinite(at)) return undefined;
  const minutes = Math.max(0, Math.ceil((at - now) / 60000));
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes % 1440 / 60), mins = minutes % 60;
  if (days) return `${days}d${hours ? `${hours}h` : mins ? `${mins}m` : ''}`;
  if (hours) return `${hours}h${mins ? `${mins}m` : ''}`;
  return `${mins}m`;
}
export function formatWindow(w, provider, now = Date.now()) {
  const value = w.remaining === 'unlimited' ? 'unlimited' : `${w.remaining.toFixed(0)}%`;
  const reset = w.remaining === 'unlimited' || (provider === 'minimax-code' && w.resetAt <= now) ? undefined : countdown(w.resetAt, now);
  return reset === undefined ? `${w.label}:${value}` : `${value} ↻ ${reset}`;
}
export function status(report, now = Date.now()) {
  const group = report.windows[0]?.group;
  return `${report.provider === 'openai-codex' ? 'codex' : 'minimax-code'} ${report.windows.filter(w => w.group === group).map(w => formatWindow(w, report.provider, now)).join(' · ')}`;
}
function resetTime(timestamp, now) {
  if (!Number.isFinite(timestamp)) return '';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  const day = date.toDateString() === new Date(now).toDateString() ? '' : ` on ${date.getDate()} ${date.toLocaleDateString(undefined, { month: 'short' })}`;
  return ` (resets ${time}${day})`;
}
function percentBar(remaining) {
  const filled = Math.round(remaining / 5);
  return `[${'█'.repeat(filled)}${'░'.repeat(20 - filled)}] ${remaining.toFixed(0)}% left`;
}
export function formatReport(report, currentProvider, now = Date.now()) {
  const isCodex = report.provider === 'openai-codex';
  const state = report.provider === currentProvider ? 'Current' : 'Configured';
  const title = isCodex ? `${report.title} Usage` : `${report.title} Token Plan`;
  const semantics = isCodex ? 'ChatGPT subscription limits' : 'MiniMax Token Plan quota';
  const lines = [`${title} · ${state}`, `Semantics: ${semantics}`, ''];
  if (isCodex) {
    let previousGroup;
    for (const window of report.windows) {
      if (window.group !== previousGroup && window.group !== 'Codex') lines.push(`${window.group} limit:`);
      previousGroup = window.group;
      const label = window.label === 'wk' ? 'Weekly' : window.label;
      lines.push(`${`${label} limit:`.padEnd(29)}${percentBar(window.remaining)}${resetTime(window.resetAt, now)}`);
    }
    if (report.credits !== undefined) lines.push(`${'Credits:'.padEnd(29)}${report.credits}`);
    if (report.resetCredits !== undefined) lines.push(`${'Usage limit resets:'.padEnd(29)}${report.resetCredits} available`);
    if (report.plan) lines.push(`Plan: ${report.plan}`);
  } else {
    lines.push(`${report.group ?? 'Token Plan'}:`);
    for (const window of report.windows) {
      const label = window.label === 'wk' ? 'Weekly window:' : 'Rolling window:';
      const value = window.remaining === 'unlimited' ? 'unlimited' : `${percentBar(window.remaining)}${resetTime(window.resetAt, now)}`;
      lines.push(`${label.padEnd(29)}${value}`);
    }
  }
  return lines.join('\n');
}
async function query(ctx, provider, model, signal) {
  const token = await resolveAuth(ctx.modelRegistry, provider, model);
  const report = provider === 'openai-codex' ? await queryCodex(token, fetch, signal) : await queryMiniMax(token, model?.id, fetch, signal);
  if (await resolveAuth(ctx.modelRegistry, provider, model) !== token) throw new Error('账号已更改，请重新查询');
  return report;
}
export function failureReason(error) {
  const message = error instanceof Error ? error.message : '';
  const http = /^接口请求失败 \(HTTP (\d{3})\)$/.exec(message);
  if (http) return `HTTP ${http[1]}`;
  if (message === '未登录或无法取得账号认证') return 'not signed in';
  if (message === 'Codex 登录缺少账号信息，请重新登录') return 'invalid Codex login';
  if (message.includes('地址')) return 'untrusted provider address';
  if (message === '接口未返回可识别的额度窗口') return 'no quota data';
  if (message === '账号已更改，请重新查询') return 'account changed';
  if (error?.name === 'TimeoutError') return 'timeout';
  return 'request failed';
}
export function quotaSnapshot(report, observedAt) {
  const codex = report.provider === 'openai-codex';
  const pool = codex ? 'Codex' : report.group;
  const windows = report.windows.filter(w => !codex || w.group === 'Codex')
    .map(({ label, remaining, resetAt }) => ({ pool, label, remaining, resetAt }));
  return { provider: report.provider, observedAt, expiresAt: observedAt + INTERVAL, windows };
}
export default function (pi) {
  const snapshots = new Map();
  function remember(report) {
    snapshots.set(report.provider, quotaSnapshot(report, Date.now()));
  }
  pi.events?.on('pi-model-usage:snapshot', slot => {
    slot.snapshots = structuredClone([...snapshots.values()].filter(s => s.expiresAt > Date.now()));
  });
  let seq = 0, timer, retryTimer, active = false, lastRefresh = 0, controller;
  async function update(ctx, force = false) {
    if (!active || !ctx.hasUI) return;
    const model = ctx.model, provider = model?.provider;
    if (!SUPPORTED.has(provider)) { ++seq; controller?.abort(); clearTimeout(retryTimer); ctx.ui.setStatus('model-usage', undefined); return; }
    if (!force && Date.now() - lastRefresh < INTERVAL) return;
    clearTimeout(retryTimer);
    lastRefresh = Date.now();
    const current = ++seq;
    controller?.abort(); controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
    ctx.ui.setStatus('model-usage', `${provider === 'openai-codex' ? 'codex' : 'minimax-code'} loading…`);
    try {
      const report = await query(ctx, provider, model, signal);
      if (active && current === seq && ctx.model?.provider === provider && ctx.model?.id === model.id) {
        remember(report);
        ctx.ui.setStatus('model-usage', status(report));
      }
    } catch (error) {
      if (active && current === seq) {
        snapshots.delete(provider);
        ctx.ui.setStatus('model-usage', `${provider === 'openai-codex' ? 'codex' : 'minimax-code'} usage unavailable (${failureReason(error)})`);
        retryTimer = setTimeout(() => { void update(ctx, true); }, RETRY_INTERVAL);
        retryTimer.unref?.();
      }
    }
  }
  pi.on('session_start', (_event, ctx) => {
    if (!ctx.hasUI) return;
    active = true; void update(ctx, true);
    timer = setInterval(() => { void update(ctx, true); }, INTERVAL);
    timer.unref?.();
  });
  pi.on('model_select', (_event, ctx) => { void update(ctx, true); });
  pi.on('agent_settled', (_event, ctx) => { void update(ctx); });
  pi.on('session_shutdown', () => { snapshots.clear(); active = false; ++seq; controller?.abort(); clearInterval(timer); clearTimeout(retryTimer); });
  pi.registerCommand('usage', {
    description: 'Show Codex and MiniMax Code usage',
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      for (;;) {
        const results = await Promise.all([...SUPPORTED].map(async provider => {
          try {
            const model = ctx.model?.provider === provider ? ctx.model : undefined;
            const report = await query(ctx, provider, model, AbortSignal.timeout(15000));
            if (active) remember(report);
            return formatReport(report, ctx.model?.provider);
          } catch (error) {
            snapshots.delete(provider);
            const message = error instanceof Error && /^(接口|未登录|无法|账号|Provider|不支持|Codex 登录|未发现|未找到)/.test(error.message) ? error.message : '请求失败或超时';
            return `${provider === 'openai-codex' ? 'OpenAI Codex' : 'MiniMax Code'}：${message}`;
          }
        }));
        const choice = await ctx.ui.select(`Provider usage\n\n${results.join('\n\n')}`, ['Refresh usage', 'Close']);
        if (choice !== 'Refresh usage') break;
      }
      void update(ctx, true);
    },
  });
}
