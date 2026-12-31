import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { measure } from '../../src/verification.ts';

test('A1–A5：选中导出、拒绝失权、清空选择及重选下载、单条兼容、拒绝空集合', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'factory-export-'));
  t.diagnostic(`Chrome 原始观察：${folder}`);
  const file = (...ids: number[]) => [['id', 'name'], ...ids.map((id) => [String(id), `row-${id}`])];
  const transitions = (...prior: number[]) =>
    [51, 21].map((id) => ({ count: '0', disabled: true, rows: file(...prior, id) }));
  const good = {
    selected: file(17, 42),
    single: file(17),
    transitions: transitions(),
    before: [17, 42],
    after: [17],
    status: 403,
    body: 'Forbidden',
    attachment: null,
    downloads: 0,
    empty: 400,
  };
  const [result, stale] = await measure(
    import.meta.dirname,
    ['good', 'stale'].map((id) => ({
      id,
      script: `${id}.mjs`,
      scenario: '完整文件与隐藏选择反例',
      before: null,
      expected: good,
    })),
    'expected',
    t.signal,
    folder,
  );
  assert.equal(result.pass, true);
  assert.equal(stale.pass, false);
  assert.deepEqual(stale.actual, { ...good, transitions: transitions(17) });
});
