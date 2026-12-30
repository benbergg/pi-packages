import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { create, dir, load, save, summary } from '../src/state.ts';

test('中文历史记录与英文内部状态双向转换，不改变存储格式', () => {
  process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), 'plan-format-'));
  const p = create('兼容性', process.cwd(), 'local');
  assert.equal(p.status, 'planning');
  assert.equal(p.depth, 'auto');
  save(p);
  const file = join(dir(p.id), 'plan.json');
  const statuses = {
    planning: '规划中', design_pending: '技术方案待确认', plan_drafting: '实施计划编写中',
    plan_ready: '实施计划待提交', approval_pending: '待确认', ready: '待执行',
    executing: '执行中', acceptance_pending: '待验收', completed: '已完成', cancelled: '已取消',
  };
  const depths = { auto: '自动', light: '轻量', standard: '标准', deep: '深度' };
  for (const [status, storedStatus] of Object.entries(statuses)) {
    for (const [depth, storedDepth] of Object.entries(depths)) {
      const legacy = { ...p, status: storedStatus, depth: storedDepth };
      writeFileSync(file, JSON.stringify(legacy));
      const current = load(p.id);
      assert.equal(current.status, status);
      assert.equal(current.depth, depth);
      assert.equal(summary(current).includes('要求正式计划'), depth === 'deep');
      assert.ok(!summary(current).includes(` · ${storedDepth} · `));
      save(current);
      assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...legacy, updated: current.updated });
      assert.equal(current.status, status);
    }
  }
  for (const invalid of [{status:'未知', depth:'自动'}, {status:'待执行', depth:'未知'}]) {
    writeFileSync(file, JSON.stringify({ ...p, ...invalid }));
    assert.throws(() => load(p.id), /规划记录无效/);
  }
});
