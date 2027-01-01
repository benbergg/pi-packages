import { anthropicMessagesApi } from '@earendil-works/pi-ai/compat';
import { login, refreshToken } from './oauth.js';
import { refreshModels } from './catalog.js';

export default async function (pi) {
  // Pi selects startup models before its interactive catalog refresh. A short,
  // unauthenticated discovery makes the official catalog available at startup;
  // Pi's persisted snapshot remains available if the network is offline.
  let initialModels = [];
  try {
    initialModels = await refreshModels({ allowNetwork: true, signal: AbortSignal.timeout(4000), publish: async () => true }) ?? [];
  } catch {
    // The regular refresh restores the last successful snapshot or reports an error.
  }
  pi.registerProvider('minimax-code', {
    name: 'MiniMax Code (China)',
    baseUrl: 'https://agent.minimax.cn/mavis/api/v1/llm',
    api: 'anthropic-messages',
    models: initialModels,
    refreshModels,
    oauth: { name: 'MiniMax Code (China)', login, refreshToken, getApiKey: credentials => credentials.access },
    streamSimple(model, context, options) {
      if (!options?.apiKey) throw new Error('MiniMax Code 未登录，请先执行 /login');
      if (model.baseUrl.replace(/\/+$/, '') !== 'https://agent.minimax.cn/mavis/api/v1/llm') {
        throw new Error('MiniMax Code 拒绝向非官方模型地址发送账号令牌');
      }
      return anthropicMessagesApi().streamSimple(
        { ...model, compat: { ...model.compat, ...(model.id.startsWith('MiniMax-M') ? { forceAdaptiveThinking: true } : {}) } },
        context,
        { ...options, apiKey: 'sk-xxx', headers: { ...options.headers, Authorization: `Bearer ${options.apiKey}`, 'User-Agent': 'MiniMaxAgent' } },
      );
    },
  });
}
