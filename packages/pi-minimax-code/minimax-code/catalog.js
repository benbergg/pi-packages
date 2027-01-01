const baseUrl = 'https://agent.minimax.cn/mavis/api/v1/llm';
const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export function parseCatalog(root) {
  const provider = Array.isArray(root?.providers) && root.providers.find(p => p?.providerId === 'minimax');
  const models = provider?.config?.models;
  if (!models || typeof models !== 'object' || Array.isArray(models) || Object.keys(models).length === 0) {
    throw new Error('MiniMax model catalog is invalid');
  }
  return Object.entries(models).flatMap(([id, data]) => {
    if (!id.trim() || !data || typeof data !== 'object' || Array.isArray(data)) return [];
    const limit = data.limit ?? {};
    if (!Number.isSafeInteger(limit.context) || limit.context <= 0 || !Number.isSafeInteger(limit.output) || limit.output <= 0) return [];
    const input = data.modalities?.input;
    return [{
      id, name: typeof data.name === 'string' && data.name.trim() ? data.name : id,
      reasoning: data.reasoning === true,
      input: Array.isArray(input) && input.includes('image') ? ['text', 'image'] : ['text'],
      cost: zeroCost, contextWindow: limit.context, maxTokens: limit.output,
    }];
  });
}

export async function refreshModels(context, fetchImpl = fetch) {
  const stored = context.stored?.models
    ?.filter(m => m.provider === 'minimax-code' && m.api === 'anthropic-messages' && m.baseUrl === baseUrl)
    .map(({ label, ...model }) => model);
  if (!context.allowNetwork) return stored;
  const access = context.credential?.type === 'oauth' ? context.credential.access : undefined;
  const response = await fetchImpl('https://agent.minimax.cn/mavis/api/v1/models?region=cn&buildEnv=prod', {
    headers: { Accept: 'application/json', ...(access ? { Authorization: `Bearer ${access}` } : {}) },
    signal: AbortSignal.any([context.signal, AbortSignal.timeout(10000)]), redirect: 'error',
  });
  if (!response.ok) throw new Error(`MiniMax model catalog failed (HTTP ${response.status})`);
  const models = parseCatalog(await response.json());
  if (models.length === 0) throw new Error('MiniMax model catalog has no models with valid limits');
  const saved = models.map(m => ({ ...m, provider: 'minimax-code', api: 'anthropic-messages', baseUrl }));
  if (!await context.publish({ persist: { models: saved, checkedAt: Date.now() } })) return undefined;
  return models;
}
