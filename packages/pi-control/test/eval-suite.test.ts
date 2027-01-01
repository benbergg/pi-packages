import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { runSuite, checkAssertion } from '../src/eval/suite-runner.ts';
import { compareControlSessions } from '../src/core/client.ts';
import { evaluateSessionDir, formatComparisonMarkdown } from '../src/eval/eval.ts';

test('评测 v2 从完整磁盘材料归并阶段、请求、交付、成员、交互及异常', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = '12345678-abc',
    taskDir = join(dir, id);
  mkdirSync(taskDir);
  const json = (p: string, x: unknown) => writeFileSync(p, JSON.stringify(x));
  json(join(dir, 'meta.json'), {
    sessionId: 'one',
    sessionDir: dir,
    eventsPath: join(dir, 'events.jsonl'),
    createdAt: 10,
    startedAt: 10,
    stoppedAt: 100,
    factoryRootDir: dir,
    factoryTaskIds: [id],
  });
  json(join(taskDir, 'task.json'), {
    id,
    phase: '已交付',
    used: 4,
    budget: 6,
    site: { branch: 'review' },
    delivery: { commit: 'abc' },
    evidence: taskDir,
  });
  json(join(taskDir, 'receipt.json'), { branch: 'review', commit: 'abc' });
  json(join(taskDir, 'result.json'), { results: [{ id: 'test', pass: true }] });
  json(join(taskDir, 'decision.json'), { status: 'accepted' });
  writeFileSync(
    join(taskDir, 'timeline.jsonl'),
    [
      ['proposal', 'start', 'A'],
      ['proposal', 'complete', 'A'],
      ['challenge', 'complete', 'B'],
      ['commit', 'complete'],
    ]
      .map(([stage, action, member], i) =>
        JSON.stringify({ at: new Date(i * 100).toISOString(), stage, action, member, summary: '-' }),
      )
      .join('\n'),
  );
  const trace = [
    ['command_sent', {}],
    ['agent_start', {}],
    ['ui_prompt_open', { promptId: 'p', title: '1/1\npage', isPaged: true }],
    ['ui_prompt_resolved', { promptId: 'p', source: 'policy', status: 'submitted' }],
    ['turn_end', { totalTokens: 10, cost: 0.1 }],
    ['warp_reported', { name: 'w', taskId: 'k', usage: { totalTokens: 2, cost: 0.01 } }],
    ['agent_settled', {}],
  ];
  writeFileSync(
    join(dir, 'events.jsonl'),
    trace.map(([type, data], i) => JSON.stringify({ seq: i + 1, at: (i + 1) * 10, type, data })).join('\n'),
  );
  const r = evaluateSessionDir(dir);
  assert.equal(r.timeline.wallDurationMs, 90);
  assert.equal(r.timeline.uiWaitMs, 10);
  assert.equal(r.usage.combined.totalTokens, 12);
  assert.equal(r.prompts.pages, 1);
  assert.equal(r.factory?.experts['proposal:A'], 'complete');
  assert.equal(r.factory?.stageMs.proposal, 200);
  assert.equal(r.factory?.commit, 'abc');
  assert.deepEqual(r.factory?.vortex, { status: 'accepted' });
  assert.deepEqual(r.anomalies, []);
  assert.ok(checkAssertion('used <= budget', r));
  assert.equal(checkAssertion("finalPhase === '未完成'", r), false);
  assert.throws(() => checkAssertion('process.exit()', r));
  assert.throws(() => checkAssertion('fake === true', r));
});
test('真实 RPC 子进程：两条 Factory 恢复路径、CLI 共用剧本、未匹配失败仍保存报告', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-control-suite-')),
    agent = join(root, 'agent'),
    cwd = join(root, 'repo');
  mkdirSync(cwd);
  const one = 'a1234567-abc',
    two = 'b1234567-abc';
  for (const task of [
    {
      id: one,
      phase: '已暂停',
      version: 0,
      model: 'fixture',
      used: 2,
      budget: 4,
      goal: '研究',
      site: { repo: cwd, base: '123', branch: 'test', work: join(cwd, 'absent') },
    },
    { id: two, phase: '阻塞', goal: '查找项目', reason: '缺少路径' },
  ]) {
    const dir = join(agent, 'pi-factory', task.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'task.json'), JSON.stringify(task));
  }
  const old = process.env.PI_CODING_AGENT_DIR,
    oldPath = process.env.PATH;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.PATH = resolve(import.meta.dirname, '../../../node_modules/.bin') + ':' + oldPath;
  t.after(() => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    process.env.PATH = oldPath;
    rmSync(root, { recursive: true, force: true });
  });
  const options = { controlDir: join(root, 'sessions'), timeoutMs: 30000 };
  const a = {
    name: 'resume-review',
    fixture: 'repo',
    command: '/factory resume ' + one,
    rules: [{ match: '已暂停', select: '暂缓' }],
    assertions: ["finalPhase === '已暂停'", 'used <= budget', 'prompts.bySource.remote === 1'],
  };
  const b = {
    name: 'route-clarification',
    fixture: 'repo',
    command: '/factory resume ' + two,
    rules: [{ match: '补充项目标识', cancel: true }],
    assertions: ["finalPhase === '阻塞'", 'prompts.cancellations === 1'],
  };
  const s = await runSuite({ cases: [a, b, { ...b, rules: [] }] }, root, options);
  assert.equal(s.ok, false);
  assert.deepEqual(
    s.results.map((r) => r.ok),
    [true, true, false],
    JSON.stringify(s.results),
  );
  assert.match(s.results[2].error ?? '', /未匹配/);
  assert.match(readFileSync(s.results[2].savedPath!, 'utf8'), /剧本未结算/);
  const diff = await compareControlSessions(
    s.results.slice(0, 2).map((r) => r.sessionId),
    options,
  );
  assert.deepEqual(
    diff.sessions.map((r) => r.finalPhase),
    ['已暂停', '阻塞'],
  );
  assert.match(formatComparisonMarkdown(diff), /已暂停/);
});
