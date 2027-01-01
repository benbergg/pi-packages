import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { registerFactory } from '../extensions/factory.ts';
import { git, head } from '../src/git.ts';
import { PI_EVENTS, type QueryModels } from '../../pi-protocol/index.ts';
import { openResearchTeam } from '../../pi-swarm/src/research-team.ts';
import { openFactoryTeam } from '../../pi-swarm/src/team.ts';
import { monitor, readTimeline } from '../src/progress.ts';
import { type Task } from '../src/controller.ts';

function setup(t: TestContext, swarm = true, query?: QueryModels, dynamic = false) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'factory-ui-'))),
    repo = join(dir, 'product'),
    root = join(dir, 'runs');
  mkdirSync(repo);
  mkdirSync(root);
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  git(repo, 'init', '-q');
  writeFileSync(join(repo, 'entry.ts'), 'const PRIVATE_MARK=1\nsecondLine');
  git(repo, 'add', '.');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@test', 'commit', '-qm', 'test');
  const model = { provider: 'openai-codex', api: 'openai-codex-responses', id: 'a' };
  const prompts: string[] = [],
    notes: string[] = [],
    dialogs: string[] = [],
    widgets: (string[] | undefined)[] = [];
  const actions: string[] = [];
  const notifications: string[] = [];
  let handler!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  let resolve!: () => void;
  let finished = new Promise<void>((done) => {
    resolve = done;
  });
  const pi = {
    events: {
      emit(event: string, slot: { open: typeof openFactoryTeam; query?: QueryModels }) {
        if (dynamic && event === PI_EVENTS.RESEARCH_TEAM) Object.assign(slot, { openResearch: openResearchTeam });
        if (event === PI_EVENTS.MODEL_QUERY) slot.query = query;
        if (swarm && event === PI_EVENTS.FACTORY_TEAM) slot.open = openFactoryTeam;
      },
    },
    on() {},
    registerEntryRenderer() {},
    appendEntry(_: string, message: string) {
      notes.push(message);
      if (message.includes('/factory status')) resolve();
    },
    registerCommand(_: string, command: { handler: typeof handler }) {
      handler = command.handler;
    },
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: dir,
    model,
    modelRegistry: { getAvailable: () => [model, { ...model, id: 'b' }] },
    hasUI: true,
    isIdle: () => true,
    ui: {
      notify(text: string) {
        notifications.push(text);
      },
      setWidget(_: string, lines?: string[]) {
        widgets.push(lines);
      },
      select: async (title: string, options: string[]) => {
        dialogs.push(title);
        const answer = actions.shift() ?? '确认启动';
        assert.ok(options.includes(answer), `${answer} 不在 ${options.join('、')}`);
        return answer;
      },
      input: async () => '修复查询',
    },
  } as unknown as ExtensionCommandContext;
  const selected = {
    kind: 'selected',
    repoId: 'r1',
    intent: 'research',
    primary: { model: 'openai-codex/a', focus: '性能' },
    second: { model: 'openai-codex/b', focus: '可靠性' },
    reason: '比较两方向',
  };
  const opinion = {
    proposal: '分析查询 PRIVATE_MARK=1\nsecondLine',
    risk: '缺测量',
    verify: '对照',
    evidence: [{ path: 'entry.ts', quote: 'PRIVATE_MARK=1\nsecondLine' }],
  };
  const study = {
    kind: 'research',
    summary: '先测量 PRIVATE_MARK',
    candidates: [{ proposal: '比较', evidence: ['entry.ts'], tradeoff: '缺数据', verification: '对照' }],
    missingEvidence: ['缺实测'],
    nextActions: ['测量'],
  };
  const audit = { omissions: [], evidenceRequests: [], questions: [] };
  const replies: unknown[] = [
    selected,
    { read: ['entry.ts'] },
    { done: true },
    opinion,
    opinion,
    study,
    audit,
  ];
  registerFactory(pi, root, async (_, m, role, prompt, signal, charge) => {
    charge();
    prompts.push(m.id + ':' + role + ':' + prompt);
    const v = replies.shift();
    if (v === 'wait')
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    return JSON.stringify(v === 'wait' ? selected : v);
  });
  const run = (cmd = `专家团 规划 ${repo}`) => handler(cmd, ctx);
  const folder = () => join(root, readdirSync(root)[0]);
  const disk = (): Task => JSON.parse(readFileSync(join(folder(), 'task.json'), 'utf8'));
  return {
    run,
    notifications,
    selected,
    pi,
    ctx,
    root,
    repo,
    folder,
    disk,
    notes,
    widgets,
    dialogs,
    prompts,
    actions,
    replies,
    opinion,
    study,
    audit,
    done: () => finished,
    reset() {
      finished = new Promise<void>((done) => {
        resolve = done;
      });
    },
  };
}
test('一次确认、模型实际分工、只读历史及研究转开发独立授权', { timeout: 15000 }, async (t) => {
  const x = setup(t);
  await x.run();
  await x.done();
  assert.equal(x.disk().phase, '研究完成');
  assert.equal(x.disk().used, 7);
  assert.equal(x.disk().budget, 20);
  assert.match(x.notifications.at(-1)!, /迭代建议与取舍：先测量/);
  assert.match(x.dialogs[0], /预计.*7.*9/);
  assert.equal(x.dialogs.length, 1);
  assert.equal(x.disk().site.repo, x.repo);
  assert.doesNotMatch(x.prompts[0], /PRIVATE_MARK/);
  assert.match(x.prompts[3], /^a:design:.*性能/);
  assert.match(x.prompts[4], /^b:design:.*可靠性/);
  assert.equal(x.widgets.at(-1), undefined);
  assert.match(x.widgets.flat().join(' '), /排队/);
  const events = readTimeline(x.folder());
  assert.doesNotMatch(JSON.stringify([x.notes, events]), /PRIVATE_MARK/);
  assert.equal(events.filter((e) => e.stage === 'proposal' && e.action === 'complete').length, 2);
  const id = x.disk().id;
  x.actions.push('返回');
  await x.run('status ' + id);
  assert.equal(x.prompts.length, 7);
  x.reset();
  x.actions.push('基于研究成果实施开发', '调整请求上限');
  x.ctx.ui.input = async (title) => (title.includes('上限') ? '20' : '修复查询');
  x.actions.push('确认启动', '暂缓');
  x.replies.push(
    { read: ['entry.ts'] },
    { done: true },
    x.opinion,
    x.opinion,
    x.opinion,
    x.opinion,
    {
      subject: '修复查询',
      behavior: '结果',
      design: '实现',
      questions: [],
      steps: [{ id: 'a', goal: '修复', files: ['entry.ts'], dependsOn: [], checks: ['a'], done: '回归' }],
    },
    x.audit,
  );
  await x.run('resume ' + id);
  await x.done();
  assert.equal(x.disk().intent, 'delivery');
  assert.equal(x.disk().version, 1);
  assert.equal(x.disk().currentResearch, undefined);
  assert.equal(x.disk().approval, undefined);
});
test('缺 Swarm 时只有显式同意降级才发起单模型研究', { timeout: 10000 }, async (t) => {
  const x = setup(t, false);
  x.actions.push('暂缓');
  await x.run();
  assert.equal(x.prompts.length, 0);
  assert.match(x.dialogs[0], /缺第二模型或 Swarm/);
  const y = setup(t, false);
  y.actions.push('确认降级为单模型并启动');
  y.replies[0] = { ...y.selected, second: undefined };
  const targets = ['规划'];
  y.replies.splice(1, 5,
    { kind: 'inspect', targets, question: '定位入口', actions: [{ kind: 'search', directory: '.', needle: 'const' }] },
    { kind: 'inspect', targets, question: '核对实现', actions: [{ kind: 'read', paths: ['entry.ts'] }] },
    { kind: 'finish', targets, ruledOut: [], invariants: [], mapping: [{ targets, metric: '比较延迟' }],
      coverage: [{ target: '规划', status: 'verified', finding: '先测量', evidence: ['entry.ts:1'] }],
      result: { ...y.study, candidates: [{ ...y.study.candidates[0], evidence: ['entry.ts:1'] }] } });
  await y.run();
  await y.done();
  assert.equal(y.disk().used, 5);
  assert.equal(y.disk().phase, '研究完成');
  assert.equal(y.disk().panel, undefined);
  assert.match(y.prompts[3], /PRIVATE_MARK/);
  assert.match(y.prompts[4], /^a:challenge:独立核验/);
  assert.match(y.notifications.at(-1)!, /规划（已核实）/);
  assert.doesNotMatch(y.notes.join(' '), /PRIVATE_MARK/);
});
test('动态研究命令：成员独立读原文，退回续派后验收，异构复核仅用已接受的证据', async t => {
  const x = setup(t, true, async () => ({ eligible: ['a', 'b'].map(model => ({ provider: 'openai-codex',
    model, contextWindow: 128000, quota: 'available', windows: [] })), excluded: [] }), true);
  const targets = ['规划'];
  const delegate = (action: object) => ({ kind: 'delegate', targets, action });
  const job = { mode: 'investigate', model: 'openai-codex/a', question: '检查入口', acceptance: '核对原文', inputs: [], maxRequests: 3 };
  const inspect = { kind: 'inspect', actions: [{ kind: 'search', directory: '.', needle: 'const' }, { kind: 'read', paths: ['entry.ts'] }] };
  const evidence = ['entry.ts:1'];
  const report = { kind: 'report', conclusion: '发现入口', evidence, limit: '未实测' };
  x.replies.splice(0, x.replies.length, { ...x.selected, second: undefined },
    delegate({ kind: 'assign', job }), inspect, report,
    delegate({ kind: 'reject', taskId: 'T1', attempt: 1, reason: '补充限制' }),
    delegate({ kind: 'assign', job: { ...job, retry: 'T1', maxRequests: 2, question: '补充限制' } }), inspect, report,
    delegate({ kind: 'accept', taskId: 'T1', attempt: 2, handoff: '已核实入口，尚无性能数据' }),
    delegate({ kind: 'assign', job: { ...job, model: 'openai-codex/b', mode: 'challenge', maxRequests: 1 } }), report,
    delegate({ kind: 'accept', taskId: 'T3', attempt: 1, handoff: '反例已查' }),
    { kind: 'finish', targets, ruledOut: [], invariants: [], mapping: [{ targets, metric: 'p95' }],
      coverage: [{ target: '规划', status: 'verified', finding: '核实入口', evidence }],
      result: { ...x.study, candidates: [{ ...x.study.candidates[0], evidence }] } }, x.audit);
  await x.run(`多模型专家团 规划 ${x.repo}`);
  await x.done();
  const task = x.disk();
  assert.equal(task.phase, '研究完成', task.reason);
  assert.equal(task.used, 14);
  assert.equal(task.panel, undefined);
  assert.doesNotMatch(x.prompts[1], /PRIVATE_MARK/);
  assert.match(x.prompts[3], /PRIVATE_MARK/);
  assert.match(x.prompts[4], /PRIVATE_MARK/);
  assert.match(x.prompts[10], /^b:challenge:/);
  assert.match(x.prompts[10], /已核实入口，尚无性能数据/);
  assert.doesNotMatch(x.prompts[10], /补充限制/);
  assert.deepEqual(task.requests?.filter(r => r.member).map(r => [r.member, r.attempt, r.model]), [
    ['T1', '1', 'openai-codex/a'], ['T1', '1', 'openai-codex/a'],
    ['T1', '2', 'openai-codex/a'], ['T1', '2', 'openai-codex/a'], ['T3', '1', 'openai-codex/b'],
  ]);
});

test('路由仅收到获准且支持的模型窗口，缺少指定主模型时零发送', async t => {
  const a = { provider: 'openai-codex', model: 'a', contextWindow: 128000, quota: 'available' as const,
    windows: [{ pool: 'Codex', label: 'wk', remaining: 37 }] };
  const other = { ...a, provider: 'minimax-code', model: 'MiniMax-M4' };
  const x = setup(t, true, async () => ({ eligible: [a, other], excluded: [] }));
  x.actions.push('确认降级为单模型并启动');
  x.replies[0] = { ...x.selected, second: undefined };
  x.replies.splice(1, 5, { kind: 'inspect', targets: ['规划'], question: '入口', actions: [{ kind: 'read', paths: ['entry.ts'] }] },
    { kind: 'finish', targets: ['规划'], ruledOut: [], mapping: [], invariants: [],
      coverage: [{ target: '规划', status: 'limited', finding: '缺实测', evidence: ['entry.ts:1'] }],
      result: { ...x.study, candidates: [] } });
  await x.run();
  await x.done();
  assert.match(x.prompts[0], /"remaining":37/);
  assert.doesNotMatch(x.prompts[0], /MiniMax|openai-codex\/b/);
  assert.equal(x.disk().used, 4);
  const y = setup(t, true, async () => ({ eligible: [other], excluded: [a] }));
  await y.run();
  assert.equal(y.prompts.length, 0);
  assert.match(y.notifications.join(''), /没有可用的受支持模型/);
});

test('新建开发任务仍保留双模型职责、交付方案和独立审批', async (t) => {
  const x = setup(t);
  x.actions.push('确认启动', '暂缓');
  x.replies[0] = { ...x.selected, intent: 'delivery' };
  // 默认交付上限只留一次查证，读完直接进入提案。
  x.replies.splice(2, 4, x.opinion, x.opinion, x.opinion, x.opinion, {
    subject: '修复查询', behavior: '结果', design: '实现', questions: [],
    steps: [{ id: 'a', goal: '修复', files: ['entry.ts'], dependsOn: [], checks: ['a'], done: '回归' }],
  });
  await x.run(`专家团 修复查询 ${x.repo}`);
  await x.done();
  assert.equal(x.disk().version, 1, x.disk().reason);
  assert.equal(x.disk().intent, 'delivery');
  assert.deepEqual(x.disk().panel?.focus, { A: '性能', B: '可靠性' });
  assert.equal(x.disk().panel?.second, 'openai-codex/b');
  assert.equal(x.disk().approval, undefined);
  assert.equal(x.actions.length, 0);
});

test('实质分歧只触发一轮质疑，不把独享反查正文交给专家', { timeout: 15000 }, async (t) => {
  const x = setup(t);
  x.replies.pop();
  x.replies.push(
    { ...x.audit, dispute: '优先级', omissions: ['仅主模型可见'] },
    x.opinion,
    x.opinion,
    x.study,
    x.audit,
  );
  await x.run();
  await x.done();
  assert.equal(x.disk().phase, '研究完成');
  assert.equal(x.disk().used, 11);
  assert.match(x.prompts[8], /^b:challenge:.*优先级/);
  assert.doesNotMatch(x.prompts[8], /仅主模型可见/);
  assert.match(x.prompts[9], /仅主模型可见/);
});
test('额度不足不启动半轮质疑，交付阶段建议并告知分歧', { timeout: 10000 }, async (t) => {
  const x = setup(t);
  x.actions.push('调整请求上限', '确认启动');
  x.ctx.ui.input = async () => '10';
  x.replies.pop();
  x.replies.push({ ...x.audit, dispute: '事实' });
  await x.run();
  await x.done();
  assert.equal(x.disk().phase, '阶段建议');
  assert.equal(x.disk().used, 7);
  assert.match(x.notifications.at(-1)!, /事实分歧/);
  x.reset();
  x.actions.push('继续核实分歧', '授权总上限提高至 11 次并启动');
  x.replies.push(x.opinion, x.opinion, x.study, x.audit);
  await x.run('resume ' + x.disk().id);
  await x.done();
  assert.equal(x.disk().phase, '研究完成');
  assert.equal(x.disk().used, 11);
  assert.equal(x.disk().budget, 11);
});
test('10/10 旧研究续查：暂缓不扣账，明确授权后只补证与重评，不重启路由', { timeout: 15000 }, async (t) => {
  const x = setup(t);
  x.actions.push('调整请求上限', '确认启动');
  x.ctx.ui.input = async () => '10';
  x.replies.pop();
  x.replies.push({ ...x.audit, evidenceRequests: ['核实实现'] });
  await x.run();
  await x.done();
  const task = x.disk();
  assert.equal(task.phase, '阶段建议');
  task.used = 10;
  writeFileSync(join(x.folder(), 'task.json'), JSON.stringify(task));
  const resume = 'resume ' + task.id;
  x.actions.push('继续补充调查', '暂缓');
  await x.run(resume);
  assert.equal(x.disk().budget, 10);
  assert.equal(x.prompts.length, 7);
  x.reset();
  x.actions.push('继续补充调查', '授权总上限提高至 16 次并启动');
  x.replies.push({ search: 'noMatchHere' });
  await x.run(resume);
  await x.done();
  assert.match(x.prompts[7], /定向补证/);
  assert.equal(x.prompts.length, 8);
  assert.equal(x.disk().used, 11);
  assert.equal(x.disk().budget, 16);
  assert.equal(x.disk().phase, '阶段建议');
});
test('明确双专家总额仅 1 次时不允许付费路由', async (t) => {
  const x = setup(t);
  x.actions.push('调整请求上限', '暂缓');
  x.ctx.ui.input = async () => '1';
  await x.run();
  assert.match(x.dialogs.at(-1)!, /差 4 次/);
  assert.equal(x.prompts.length, 0);
});
test('旧专家不可用时须明确降级，重新计算单模型最小额度', { timeout: 10000 }, async (t) => {
  const x = setup(t);
  await x.run();
  await x.done();
  const task = x.disk();
  const record = JSON.parse(readFileSync(join(x.folder(), task.currentResearch!), 'utf8'));
  task.pending = record.pending;
  delete task.currentResearch;
  task.used = 7;
  task.phase = '阻塞';
  writeFileSync(join(x.folder(), 'task.json'), JSON.stringify(task));
  x.ctx.modelRegistry.getAvailable = () => [x.ctx.model!];
  x.reset();
  x.actions.push('继续原任务', '确认降级为单模型并启动');
  x.replies.push(x.study, x.audit);
  await x.run('resume ' + task.id);
  await x.done();
  assert.equal(x.disk().panel, undefined);
  assert.equal(x.disk().phase, '研究完成');
  assert.equal(x.disk().used, 9);
});
test('项目配置拒绝后保留路由账本，不启动提案', { timeout: 10000 }, async (t) => {
  const x = setup(t);
  mkdirSync(join(x.repo, '.pi'));
  writeFileSync(join(x.repo, '.pi/factory.json'), '{}');
  git(x.repo, 'add', '.');
  git(x.repo, '-c', 'user.name=Test', '-c', 'user.email=test@test', 'commit', '-qm', 'config');
  await x.run();
  await x.done();
  assert.equal(x.disk().used, 1);
  assert.equal(x.disk().phase, '阻塞');
  assert.equal(x.prompts.length, 1);
});
test('路由在途暂停保留扣账，不读项目配置，不启动调查', { timeout: 10000 }, async (t) => {
  const x = setup(t);
  x.replies.unshift('wait');
  await x.run();
  await x.run('pause');
  await x.done();
  assert.equal(x.disk().phase, '已暂停');
  assert.equal(x.disk().used, 1);
  assert.equal(x.prompts.length, 1);
  assert.equal(x.disk().site, undefined);
  assert.equal(x.widgets.at(-1), undefined);
});
test('真实入口加载无 intent 旧任务，7/10 只发综合与反查', { timeout: 10000 }, async (t) => {
  const x = setup(t);
  const id = 'aa012345-123';
  const dir = join(x.root, id);
  mkdirSync(dir);
  const scope = { read: ['.'], send: ['.'] },
    panel = { second: 'openai-codex/b', send: ['.'] },
    goal = '组织专家团自主规划 vortex';
  writeFileSync(
    join(dir, 'task.json'),
    JSON.stringify({
      id,
      site: { repo: x.repo, base: head(x.repo), work: join(dir, 'work'), branch: 'topic' },
      used: 7,
      budget: 10,
      version: 0,
      model: 'openai-codex/a',
      phase: '阻塞',
      prepared: false,
      goal,
      panel,
      scope,
      pending: {
        goal,
        evidence: { scope, paths: ['entry.ts'] },
        experts: {
          scope,
          panel,
          reports: Object.fromEntries(
            ['proposal:A', 'proposal:B', 'challenge:A', 'challenge:B'].map((k) => [k, x.opinion]),
          ),
        },
      },
    }),
  );
  x.replies.splice(0, 5);
  x.actions.push('继续原任务', '确认启动');
  await x.run('resume ' + id);
  await x.done();
  assert.equal(x.prompts.length, 2);
  assert.equal(x.disk().used, 9);
  assert.equal(x.disk().phase, '研究完成');
});
test('动态面板按任务、尝试和实际模型展示，忽略改派前的迟到回报', t => {
  const x = setup(t);
  const view = monitor(x.pi, x.ctx, x.root, 'task');
  t.after(() => view.close());
  const emit = (taskId: string, attempt: number, model: string, status: 'reported' | 'running') =>
    view.emit({ at: 'now', stage: 'research', action: 'read', summary: taskId,
      assignment: { taskId, attempt, model, status, used: 1, maxRequests: 3 } });
  emit('T1', 1, 'test/a', 'running');
  emit('T2', 1, 'test/b', 'running');
  emit('T3', 1, 'test/a', 'reported');
  emit('T1', 2, 'test/b', 'running');
  emit('T1', 1, 'test/a', 'reported');
  const rows = x.widgets.at(-1)!.join('\n');
  assert.match(rows, /T1#2 · 调查中 · test\/b · 1\/3/);
  assert.match(rows, /T2#1 · 调查中/);
  assert.match(rows, /T3#1 · 待验收/);
  assert.doesNotMatch(rows, /T1#1/);
});

test('乱序回报按成员及轮次显示，迟到结果不替换当前轮次', (t) => {
  const x = setup(t);
  writeFileSync(join(x.root, 'report.json'), JSON.stringify(x.opinion));
  const view = monitor(x.pi, x.ctx, x.root, 'task');
  t.after(() => view.close());
  const base = { at: 'now', stage: 'proposal' as const, attempt: 'first' };
  view.emit({ ...base, member: 'B', action: 'complete', artifact: 'report.json', summary: 'B' });
  assert.match(x.widgets.at(-1)!.join(' '), /1\/2/);
  view.emit({ ...base, attempt: 'second', member: 'A', action: 'start', summary: 'A' });
  view.emit({ ...base, member: 'A', action: 'complete', artifact: 'report.json', summary: 'late' });
  assert.match(x.widgets.at(-1)!.join(' '), /0\/2/);
});
