import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { PI_EVENTS, type EventBusLike, type ModelCandidate, type QueryModels, type QuotaSnapshot, type Tier } from '../../pi-protocol/index.ts';

const tiers = new Map<string, Tier>([
  ['openai-codex/gpt-6.3-astra', 'high'], ['minimax-code/MiniMax-M4', 'high'],
  ['openai-codex/gpt-6.1-terra', 'medium'], ['minimax-code/DeepSeek-Flash', 'medium'],
  ['openai-codex/gpt-6-luna', 'low'], ['minimax-code/MiniMax-M3.1-Flash', 'low'],
]);
const rank = { low: 1, medium: 2, high: 3 };

type Identity = { provider: string; id: string; contextWindow: number };
export function selectModels(models: Identity[], snapshots: QuotaSnapshot[], need: Parameters<QueryModels>[0], now: number) {
  const eligible: ModelCandidate[] = [], excluded: ModelCandidate[] = [];
  for (const { provider, id: model, contextWindow } of models) {
    const tier = tiers.get(`${provider}/${model}`);
    const snapshot = snapshots.find(s => s.provider === provider && s.expiresAt > now);
    const windows = snapshot?.windows.filter(({ pool }) =>
      provider === 'openai-codex' ? pool === 'Codex' : provider === 'minimax-code' &&
        ['general', model.toLowerCase()].includes(pool.toLowerCase())) ?? [];
    const quota = windows.some(w => w.remaining === 0 && (w.resetAt === undefined || w.resetAt > now))
      ? 'exhausted' : !windows.length || windows.some(w => w.resetAt !== undefined && w.resetAt <= now)
        ? 'unknown' : 'available';
    const candidate: ModelCandidate = { provider, model, contextWindow, tier, quota, windows,
      observedAt: windows.length ? snapshot?.observedAt : undefined };
    const reason = quota === 'exhausted' ? '适用额度窗口已耗尽'
      : need.minTier && (!tier || rank[tier] < rank[need.minTier]) ? (tier ? '能力档不足' : '未分档')
      : need.minContext !== undefined && contextWindow < need.minContext ? '上下文不足'
      : need.minRemainingPct !== undefined && quota === 'unknown' ? '额度未知，无法确认最低余额'
      : windows.some(w => w.remaining !== 'unlimited' && w.remaining < (need.minRemainingPct ?? 0)) ? '余额不足'
      : undefined;
    if (reason) excluded.push({ ...candidate, reason });
    else eligible.push(candidate);
  }
  eligible.sort((a, b) => Number(a.quota === 'unknown') - Number(b.quota === 'unknown'));
  return { eligible, excluded };
}

export async function requireModel(query: QueryModels, requested: string, provider?: string) {
  const { eligible, excluded } = await query({});
  const matches = [...eligible, ...excluded].filter(c => (!provider || provider === c.provider) &&
    (requested === c.model || requested === `${c.provider}/${c.model}`));
  if (matches.length !== 1) throw new Error(`模型不可用或身份不唯一：${requested}`);
  const candidate = matches[0];
  if (candidate.reason) throw new Error(`${requested}：${candidate.reason}`);
  return candidate;
}

export function modelQuery(ctx: ExtensionContext, events: EventBusLike): QueryModels {
  return async need => {
    const slot: { snapshots?: QuotaSnapshot[] } = {};
    events.emit(PI_EVENTS.QUOTA_SNAPSHOT, slot);
    const scoped = ctx.scopedModels;
    const models = ctx.modelRegistry.getAvailable().filter(m => !scoped.length ||
      scoped.some(({ model }) => model.provider === m.provider && model.id === m.id));
    return selectModels(models, slot.snapshots ?? [], need, Date.now());
  };
}
