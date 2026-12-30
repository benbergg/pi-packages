import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { list } from '../src/state.ts';
import { fixture } from './session-fixture.mjs';

for (const [verdict, status, changed] of [
  ['approved', 'plan_drafting'],
  ['design_only', 'acceptance_pending'],
  ['rejected', 'planning'],
  ['cancelled', 'design_pending'],
  ['approved', 'design_pending', true],
]) {
  test(`网页审核回传 ${verdict}${changed ? '（等待时改稿）' : ''} → ${status}，不授权写入`, async t => {
    const f = await fixture(t);
    await f.prompt('/plan 审核查询设计');
    await f.prompt('保存设计', [['plan_document', { kind: 'design', content: '# 查询设计' }]]);
    const path = list()[0].documents.design;
    const reason = '补齐旧接口兼容说明';
    let received = false;
    f.answers.push('在网页中查看并审核', async rows => {
      const url = new URL(rows.find(row => row.startsWith('地址：')).slice(3).trim());
      const page = await fetch(url);
      assert.ok((await page.text()).includes('查询设计'));
      if (changed) writeFileSync(path, '# 已改稿');
      const response = await fetch(new URL('/api/decision', url), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: url.searchParams.get('token'), verdict, reason }),
      });
      assert.equal(response.status, 200);
      received = true;
    });
    // 禁止启动系统浏览器，直接从真实等待面板取得本机审核地址。
    const originalPath = process.env.PATH;
    process.env.PATH = f.cwd;
    let review;
    try {
      [review] = await f.prompt('送审', [['plan_record', { action: 'request_design', scope: '查询设计' }]]);
    } finally {
      process.env.PATH = originalPath;
    }
    assert.ok(received, review.text);
    assert.equal(review.error, Boolean(changed), review.text);
    if (changed) assert.match(review.text, /规划已变化/);
    const [p] = list();
    assert.equal(p.status, status);
    assert.equal(p.hasExecuted, undefined);
    if (changed || verdict === 'cancelled') assert.deepEqual(p.reviews ?? [], []);
    else assert.deepEqual(p.reviews.map(r => [r.stage, r.verdict, r.reason]),
      [['design', verdict === 'rejected' ? 'rejected' : 'approved', reason]]);
    const [write] = await f.prompt('尝试写入', [['write', { path: 'outside.txt', content: 'no' }]]);
    assert.equal(write.error, true);
    assert.equal(existsSync(join(f.cwd, 'outside.txt')), false);
  });
}
