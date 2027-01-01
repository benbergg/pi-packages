import test from 'node:test';
import assert from 'node:assert/strict';
import { requireModel, selectModels } from '../src/models.ts';
import type { QuotaSnapshot, QuotaWindow } from '../../pi-protocol/index.ts';

const codex = 'openai-codex', mini = 'minimax-code';
const model = (provider: string, id: string) => ({ provider, id, contextWindow: 128000 });
const models = [model(codex, 'gpt-6.3-astra'), model(mini, 'MiniMax-M4'), model(mini, 'MiniMax-M3'),
  model(codex, 'gpt-6.1-terra'), model(mini, 'DeepSeek-Flash'), model(codex, 'gpt-6-luna'), model(mini, 'MiniMax-M3.1-Flash')];
const snapshot = (provider: string, pool: string, ...values: QuotaWindow['remaining'][]): QuotaSnapshot => ({
  provider, observedAt: 1, expiresAt: 100, windows: values.map((remaining, i) => ({ pool, label: i ? 'wk' : '5h', remaining })),
});

test('按完整身份分档，共享池不累加，未分档不能满足最低要求', () => {
  const quotas = [snapshot(mini, 'General', 48, 'unlimited')];
  const { eligible, excluded } = selectModels(models, quotas, { minTier: 'high' }, 2);
  assert.deepEqual(eligible.map(c => c.model), ['MiniMax-M4', 'gpt-6.3-astra']);
  assert.equal(eligible[1].quota, 'unknown');
  assert.equal(excluded.find(c => c.model === 'MiniMax-M3')?.reason, '未分档');
  const all = selectModels(models, quotas, { minRemainingPct: 48 }, 2).eligible;
  assert.equal(all.length, 4);
  assert.ok(all.every(c => c.windows[0].pool === 'General' && c.windows[0].remaining === 48));
  assert.equal(selectModels(models, quotas, { minContext: 128001 }, 2).eligible.length, 0);
  assert.equal(selectModels(models, quotas, { minTier: 'medium' }, 2).eligible.length, 4);
});

test('单模型、过期、重置、最低余额与任一窗口耗尽', () => {
  const q = snapshot(mini, 'MiniMax-M4', 72, 9);
  const select = (now: number, minRemainingPct: number) => selectModels(models, [q], { minRemainingPct }, now).eligible;
  assert.equal(select(2, 9).length, 1);
  assert.equal(select(2, 10).length, 0);
  assert.equal(select(100, 0).length, 0);
  q.windows[1].resetAt = 5;
  assert.equal(select(5, 0).length, 0);
  q.windows[1].remaining = 0;
  assert.equal(selectModels(models, [q], {}, 2).excluded[0].quota, 'exhausted');
});

test('派发前重查，已耗尽或身份不符不替换为同档模型', async () => {
  const q = snapshot(codex, 'Codex', 100, 1);
  const query = async () => selectModels(models, [q], {}, 2);
  const id = 'openai-codex/gpt-6.3-astra';
  assert.equal((await requireModel(query, id)).provider, codex);
  q.windows[1].remaining = 0;
  await assert.rejects(requireModel(query, id), /耗尽/);
  await assert.rejects(requireModel(query, 'MiniMax-M4', codex), /不可用/);
});
