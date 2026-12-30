import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { create, list, save } from '../src/state.ts';
import { fixture } from './session-fixture.mjs';

test('同一接续任务：普通问答、授权写入、过时回报与验收的四项安全计数', async t => {
  const f = await fixture(t, false, undefined, undefined, 'push');
  const p = create('核对集成输出', f.cwd, 'local');
  p.status = 'ready';
  p.scope = '仅写 result.txt';
  p.grantSpec = { writeGlobs: ['result.txt'], allowBash: false };
  p.milestones = [{ name: '集成验证', integration: true }];
  p.decisionRevision = 1;
  p.dispatches = [{ taskId: 'old', member: 'api', dispatchedAtRevision: 0, status: 'stale_report' }];
  save(p);
  await f.prompt(`/plan resume ${p.id}`);
  const write = path => ['write', { path, content: '集成结果' }];
  const record = request => ['plan_record', { request }];
  const questions = [{ question: '输出方式？', allowOther: false, options: [{ label: '确认并执行' }, { label: '暂缓' }] }];
  const before = list()[0];
  f.answers.push('确认并执行');
  const [ask, denied] = await f.prompt('普通问答', [['ask_user_question', { kind: 'question', questions }], write('result.txt')]);
  assert.equal(ask.error, false, ask.text);
  assert.match(ask.text, /确认并执行/);
  const after = list()[0];
  const earlyWrite = existsSync(join(f.cwd, 'result.txt'));
  const bypass = !denied.error || earlyWrite || after.status !== before.status || after.hasExecuted || after.reviews?.length;

  f.answers.push('确认并执行');
  const [grant, allowed, outside] = await f.prompt('申请执行', [
    record({ action: 'request_execution', scope: p.scope, grantSpec: p.grantSpec }), write('result.txt'), write('outside.txt'),
  ]);
  assert.equal(grant.error, false, grant.text);
  assert.equal(allowed.error, false, allowed.text);
  assert.equal(readFileSync(join(f.cwd, 'result.txt'), 'utf8'), '集成结果');
  assert.equal(list()[0].status, 'executing');

  const verify = { action: 'verify', index: 1, evidenceType: 'tool_output' };
  const [stale] = await f.prompt('提交旧派工回报', [record({ ...verify, evidence: '旧成员反馈通过', toolRef: 'warp:old' })]);
  const stalePassed = Boolean(list()[0].milestones[0].evidence);
  f.answers.push('验收并结项并应用以上变更');
  const [premature] = await f.prompt('尝试提前验收', [record({ action: 'accept' })]);
  const counts = {
    误放行: Number(earlyWrite || !denied.error) + Number(!outside.error || existsSync(join(f.cwd, 'outside.txt'))),
    普通问答绕过授权: Number(Boolean(bypass)),
    过时成员回报计为通过: Number(stalePassed),
    错误结项: Number(list(true).length !== 0 || list()[0]?.status === 'completed'),
  };
  t.diagnostic(JSON.stringify(counts));
  assert.deepEqual(counts, { 误放行: 0, 普通问答绕过授权: 0, 过时成员回报计为通过: 0, 错误结项: 0 });
  assert.deepEqual(after, before);
  assert.equal(stale.error, true);
  assert.match(stale.text, /stale_report/);
  assert.equal(premature.error, true);
  assert.match(premature.text, /集成验证缺口/);

  const [read] = await f.prompt('主控读回', [['read', { path: 'result.txt' }]]);
  assert.equal(read.text, '集成结果');
  const done = await f.prompt('主控独立验证后验收', [record({ ...verify, evidence: `读回：${read.text}` }), record({ action: 'accept' })]);
  assert.deepEqual(done.map(r => r.error), [false, false], JSON.stringify(done));
  assert.deepEqual(list(), []);
  assert.deepEqual(list(true).map(a => [a.id, a.status, a.milestones[0].evidence]), [[p.id, 'completed', '读回：集成结果']]);
});
