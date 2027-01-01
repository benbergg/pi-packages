import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  RegisteredCommand,
} from '@earendil-works/pi-coding-agent';
import { registerControlServer } from '../src/core/server.ts';
import { registerControlCommands } from '../src/ui/commands.ts';
import { registerControlMonitor } from '../src/ui/monitor.ts';
import { sessionLine } from '../src/ui/panel.ts';
import { toolAction } from '../src/tool/control-tool.ts';
import * as c from '../src/core/client.ts';
import { queryUiPromptBridge } from 'pi-protocol';

async function until(check: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail('等待超时：' + check);
}
function extension() {
  const events = new EventEmitter();
  const hooks = new Map<string, (event: unknown, ctx?: ExtensionContext) => Promise<void>>();
  const commands = new Map<string, RegisteredCommand>();
  const reports: { content: string; options: unknown }[] = [];
  const branch: unknown[] = [];
  const pi = {
    events,
    on: (name: string, handler: typeof hooks extends Map<string, infer F> ? F : never) =>
      hooks.set(name, handler),
    registerCommand: (name: string, command: RegisteredCommand) => commands.set(name, command),
    appendEntry: (customType: string, data: unknown) => branch.push({ type: 'custom', customType, data }),
    sendMessage: ({ content }: { content: string }, options: unknown) => reports.push({ content, options }),
  } as unknown as ExtensionAPI;
  return { pi, events, commands, hooks, branch, reports };
}
async function setup(t: TestContext, mode = 'rpc') {
  const id = 'worker',
    root = mkdtempSync(join(tmpdir(), 'ctl-monitor-')),
    opts = { controlDir: root };
  const slave = extension(),
    master = extension();
  let busy = false,
    local: ((choice: string) => void) | undefined;
  const ctx = {
    cwd: root,
    mode,
    isIdle: () => !busy,
    hasPendingMessages: () => false,
    getContextUsage() {},
    ui: {
      setStatus() {},
      setWidget() {},
      notify() {},
      setTitle() {},
      select: () =>
        new Promise<string>((resolve) => {
          local = resolve;
        }),
      editor: () => new Promise<string>(() => {}),
    },
    sessionManager: {
      getEntries: () => [
        { type: 'message', message: { role: 'assistant', content: '回归通过' } },
        { type: 'custom', customType: 'factory-milestone', data: '阶段结果' },
      ],
    },
  } as unknown as ExtensionContext;
  slave.pi.sendUserMessage = () => {
    busy = true;
    void slave.hooks.get('agent_start')!({});
  };
  const server = registerControlServer(slave.pi);
  const monitor = registerControlMonitor(master.pi, opts);
  registerControlCommands(master.pi, monitor, opts);
  const notices: string[] = [],
    dialogs: string[] = [],
    choices: (string | (() => Promise<string>))[] = [];
  let lines: string[] | undefined, status: string | undefined;
  const ui = {
    theme: { fg: (_color: string, text: string) => text },
    notify: (s: string) => notices.push(s),
    setWidget: (_key: string, value?: string[]) => {
      lines = value;
    },
    setStatus: (_key: string, value?: string) => {
      status = value;
    },
    select: async (title: string, options: string[]) => {
      dialogs.push(title);
      const next = choices.shift();
      const result = typeof next === 'function' ? await next() : next;
      if (result) assert.ok(options.includes(result), `${result} not in ${options}`);
      return result;
    },
    confirm: async () => true,
    input: async () => '',
    editor: async (_title: string, text: string) => text + '\n修改',
  };
  const main = {
    ui,
    sessionManager: { getBranch: () => master.branch },
  } as unknown as ExtensionCommandContext;
  const run = (args: string) => master.commands.get('ctl')!.handler(args, main);
  const state = () => monitor.tracked.get(id)!;
  const action = (p: Parameters<typeof toolAction>[0]) => toolAction({ sessionId: id, ...p }, opts, monitor);
  const shutdown = () => master.hooks.get('session_shutdown')!({});
  t.after(async () => {
    await shutdown();
    await server.stop();
    rmSync(root, { recursive: true, force: true });
  });
  process.env.PI_CONTROL_SESSION = id;
  process.env.PI_CONTROL_DIR = join(root, id);
  await slave.hooks.get('session_start')!({ reason: 'startup' }, ctx);
  await master.hooks.get('session_start')!({}, main);
  // 被控运行在同一个测试进程，元数据模拟外部 Pi。
  const meta = { ...c.loadSessionMeta(id, root), pid: process.pid + 1 };
  writeFileSync(join(meta.sessionDir, 'meta.json'), JSON.stringify(meta));
  return {
    id,
    meta,
    opts,
    slave,
    master,
    server,
    monitor,
    notices,
    dialogs,
    choices,
    main,
    run,
    state,
    action,
    shutdown,
    ui: ctx.ui,
    local: (value: string) => local!(value),
    lines: () => lines,
    status: () => status,
    start: async () => {
      await action({ action: 'send', message: '回归\n测试', label: '回归', wait: false });
    },
    settle: async () => {
      busy = false;
      await slave.hooks.get('agent_settled')!({ aborted: false });
    },
  };
}

test(
  '真实 headless Pi：工具启动、异步派发、主控确认、Factory 回报和意外退出',
  { timeout: 30000 },
  async (t) => {
    const h = await setup(t);
    const sessionId = 'headless',
      cwd = h.opts.controlDir;
    const agent = process.env.PI_CODING_AGENT_DIR,
      path = process.env.PATH;
    process.env.PI_CODING_AGENT_DIR = join(cwd, 'agent');
    process.env.PATH = join(import.meta.dirname, '../../../node_modules/.bin') + ':' + path;
    const state = () => h.monitor.tracked.get(sessionId)!;
    try {
      await h.action({
        action: 'start',
        sessionId,
        mode: 'headless',
        cwd,
        label: '实测',
        extensions: [join(import.meta.dirname, 'fixtures/approval.ts')],
      });
      assert.equal(state().label, '实测');
      await h.action({ action: 'send', sessionId, message: '/ctl-fixture', wait: false });
      await until(() => state().state === 'needs_approval');
      assert.match(h.lines()![1], /实测.*执行测试/);
      assert.equal(h.master.reports.length, 0);
      h.choices.push('回答');
      await h.run('approve');
      await until(() => h.master.reports.length > 0);
      assert.match(h.master.reports[0].content, /factory-milestone: 测试完成/);
      assert.equal(state().state, 'done');
      process.kill(c.loadSessionMeta(sessionId, cwd).pid!, 'SIGKILL');
      await until(() => state().state === 'error');
      assert.equal(h.master.reports.length, 2);
      assert.match(h.master.reports[1].content, /异常退出/);
    } finally {
      if (agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = agent;
      process.env.PATH = path;
      if (state()?.connected) await c.stopControlSession(sessionId, h.opts);
    }
  },
);

test('SSE 首帧、实时事件、断点补发与流关闭', { timeout: 5000 }, async (t) => {
  const h = await setup(t);
  const stream = c.controlStream(h.meta, AbortSignal.timeout(4000));
  const first = (await stream.next()).value!;
  assert.equal(first.event, 'snapshot');
  const p = h.ui.confirm('确认', '范围');
  const opened = (await stream.next()).value!;
  assert.equal(opened.event, 'trace');
  assert.equal(opened.data.type, 'ui_prompt_open');
  await stream.return();
  await h.action({ action: 'respond', promptId: String(opened.data.data?.promptId), confirm: true });
  assert.equal(await p, true);
  await h.settle();
  const resumed = c.controlStream(h.meta, AbortSignal.timeout(4000), opened.data.seq);
  assert.equal((await resumed.next()).value!.event, 'snapshot');
  const types = [];
  for await (const frame of resumed) {
    assert.equal(frame.event, 'trace');
    types.push(frame.data.type);
    if (frame.data.type === 'agent_settled') await h.server.stop();
  }
  assert.deepEqual(types, ['ui_prompt_resolved', 'agent_settled', 'session_shutdown']);
});

for (const mode of ['rpc', 'tui'])
  test(`${mode}：派发、分页审批、完成回推、解绑与正常退出`, async (t) => {
    const h = await setup(t, mode);
    await h.run('attach worker');
    await until(() => h.state().connected);
    assert.equal(h.state().state, 'starting');
    await h.start();
    await until(() => h.state().state === 'working');
    assert.equal(h.state().lastDelegation, '回归 测试');
    const page = h.ui.select('1/1\n审查全文', ['阅读完毕']);
    await until(() => h.state().state === 'needs_approval');
    assert.match(h.status()!, /1待确认/);
    assert.match(h.lines()![1], /回归.*待确认/);
    assert.match(
      JSON.stringify(await h.action({ action: 'list' })),
      /"tracked":true.*回归.*needs_approval.*"pendingPromptsCount":1/,
    );
    h.choices.push('查看分页正文', '阅读完毕', '回答', '阅读完毕');
    await h.run('approve');
    assert.equal(await page, '阅读完毕');
    assert.ok(h.dialogs.includes('1/1\n审查全文'));
    await until(() => h.state().state === 'working');
    assert.equal(h.master.reports.length, 0);
    await h.settle();
    await until(() => h.master.reports.length === 1);
    assert.match(h.master.reports[0].content, /已完成[\s\S]*回归通过[\s\S]*阶段结果/);
    assert.deepEqual(h.master.reports[0].options, { triggerTurn: true, deliverAs: 'followUp' });
    assert.equal(h.state().state, 'done');
    await h.run('detach worker');
    assert.equal(h.status(), undefined);
    assert.equal(h.lines(), undefined);
    assert.equal((await c.getControlStatus(h.id, h.opts)).alive, true);
    await h.run('attach worker');
    await until(() => h.state().connected);
    await h.server.stop();
    await until(() => h.state().state === 'stopped');
    assert.equal(h.master.reports.length, 1);
    await h.run('clear');
    assert.equal(h.monitor.tracked.size, 0);
  });

test('主控审批：暂缓、确认、输入、编辑、桥接多题和策略；分支恢复不停止被控', async (t) => {
  const h = await setup(t);
  await h.start();
  await until(() => h.state().connected);
  await h.shutdown();
  await h.master.hooks.get('session_tree')!({}, h.main);
  await until(() => h.state().connected);
  assert.equal(h.state().label, '回归');
  const confirm = h.ui.confirm('提交？', '仅本地');
  h.choices.push('暂缓');
  await h.run('approve worker');
  assert.match(h.dialogs[0], /仅本地/);
  h.choices.push('回答');
  await h.run('approve worker');
  assert.equal(await confirm, true);
  const input = h.ui.input('备注');
  h.choices.push('回答');
  await h.run('approve worker');
  assert.equal(await input, '');
  const editor = h.ui.editor('编辑', '原文');
  h.choices.push('回答');
  await h.run('approve worker');
  assert.equal(await editor, '原文\n修改');
  const bridge = queryUiPromptBridge(h.slave.events)!;
  const permission = bridge.wrap(
    {
      kind: 'permission',
      title: '授权',
      details: '限当前项目',
      questions: [{ question: '提交？', options: ['提交', '暂缓'], allowOther: false }],
    },
    async () => undefined,
    (r) => (r.status === 'submitted' ? r.answers : undefined),
  );
  h.choices.push('回答', '2. 暂缓');
  await h.run('approve worker');
  assert.deepEqual(await permission, [{ selected: ['暂缓'] }]);
  assert.match(h.dialogs.at(-1)!, /限当前项目/);
  const question = bridge.wrap(
    {
      kind: 'question',
      title: '问题',
      questions: [
        { question: '范围', options: ['本地', '远程'], allowOther: false },
        { question: '补充', options: [], allowOther: true },
      ],
    },
    async () => undefined,
    (r) => (r.status === 'submitted' ? r.answers : undefined),
  );
  h.choices.push('回答', '1. 本地');
  await h.run('approve worker');
  assert.deepEqual(await question, [{ selected: ['本地'] }, { selected: [], text: '' }]);
  h.choices.push('开启自动翻页');
  await h.run('policy worker');
  assert.deepEqual((await c.getControlStatus(h.id, h.opts)).policy, { autoReadPages: true });
  h.master.branch.length = 0;
  await h.master.hooks.get('session_tree')!({}, h.main);
  assert.equal(h.monitor.tracked.size, 0);
});

test('被控 TUI 抢答后主控和工具旧答案均不能命中新弹窗；本地编辑器不开放远程', async (t) => {
  const h = await setup(t, 'tui');
  await h.start();
  const first = h.ui.select('第一个', ['批准']);
  await until(() => h.state().state === 'needs_approval');
  const promptId = h.state().status!.pendingPrompts[0].id;
  h.choices.push('回答', async () => {
    h.local('批准');
    await first;
    void h.ui.select('第二个', ['批准']);
    return '批准';
  });
  await h.run('approve');
  assert.match(h.notices.join('\n'), /已解决/);
  await assert.rejects(h.action({ action: 'respond', promptId, index: 1 }), /已解决/);
  await assert.rejects(h.action({ action: 'respond', index: 1 }), /promptId/);
  assert.equal((await c.getControlStatus(h.id, h.opts)).pendingPrompts[0].title, '第二个');
  h.local('批准');
  await c.updateControlPolicy(h.id, { remoteEditor: false }, h.opts);
  void h.ui.editor('编辑');
  await h.run('approve worker');
  assert.match(h.notices.at(-1)!, /仅支持在被控终端/);
});

async function simulate(t: TestContext, legacy = false) {
  const h = await setup(t);
  const status = await c.getControlStatus(h.id, h.opts);
  await h.server.stop();
  writeFileSync(join(h.meta.sessionDir, 'meta.json'), JSON.stringify(h.meta));
  const streams: ServerResponse[] = [],
    urls: string[] = [];
  const server = createServer((req, res) => {
    const path = req.url!;
    urls.push(path);
    if (path.startsWith('/stream')) {
      if (legacy) {
        res.writeHead(400).end();
        return;
      }
      streams.push(res);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: snapshot\ndata: ${JSON.stringify(status)}\n\n: ping\n\n`);
    } else if (path === '/status') res.end(JSON.stringify(status));
    else if (path === '/health') res.end(JSON.stringify({ sessionId: h.id }));
    else res.end(JSON.stringify({ messages: [] }));
  });
  server.listen(h.meta.socketPath);
  await once(server, 'listening');
  const crash = () => {
    server.close();
    server.closeAllConnections();
  };
  t.after(crash);
  return { ...h, streams, urls, snapshot: status, crash };
}

test('存活重连携带 since，重复弹窗和完成补发不重复回推，异常断开只报告一次', async (t) => {
  const h = await simulate(t);
  h.snapshot.pendingPrompts.push({ kind: 'confirm', id: 'q', createdAt: 1, title: '批准？' });
  h.snapshot.busy = true;
  h.monitor.attach(h.meta);
  await until(() => h.state().state === 'needs_approval');
  const since = h.snapshot.eventCount;
  h.streams[0].destroy();
  await until(() => h.streams.length === 2 && h.state().connected);
  assert.ok(h.urls.includes(`/stream?since=${since}`));
  assert.equal(h.notices.length, 1);
  assert.equal(h.master.reports.length, 0);
  h.snapshot.pendingPrompts = [];
  h.snapshot.busy = false;
  h.snapshot.eventCount++;
  h.streams[1].end();
  await until(() => h.master.reports.length === 1);
  const trace = `event: trace\ndata: ${JSON.stringify({ type: 'agent_settled', seq: since + 1 })}\n\n`;
  h.streams[2].write(trace + trace);
  await until(() => h.state().lastEventSeq === since + 1);
  assert.equal(h.master.reports.length, 1);
  h.crash();
  await until(() => h.state().state === 'error');
  assert.equal(h.master.reports.length, 2);
  assert.match(h.master.reports[1].content, /异常退出/);
  assert.match(h.status()!, /1异常/);
});

test('旧版 400 降级：按秒更新阶段与耗时，空闲完成后解绑停止轮询', async (t) => {
  const h = await simulate(t, true);
  h.snapshot.busy = true;
  h.monitor.attach(h.meta);
  await until(() => h.state().state === 'working');
  const first = h.lines()![1];
  await until(() => h.lines()![1] !== first);
  h.snapshot.busy = false;
  h.snapshot.eventCount++;
  await until(() => h.master.reports.length === 1);
  assert.match(h.lines()![1], /完成 \d+s/);
  assert.equal(h.urls.filter((v) => v === '/stream').length, 1);
  await h.run('clear');
  const count = h.urls.length;
  await delay(1050);
  assert.equal(h.urls.length, count);
});

test('看板按审批、异常、运行、待命、完成、停止排序，折叠第七项且仅显示非零计数', async (t) => {
  const h = await setup(t);
  const s = h.monitor.attach(h.meta);
  await until(() => s.connected);
  const states = ['done', 'stopped', 'starting', 'working', 'error', 'needs_approval'] as const;
  for (const state of states)
    h.monitor.tracked.set(state, {
      ...s,
      sessionId: state,
      state,
      status: { ...s.status!, pendingPrompts: [{ id: 'p', kind: 'confirm', title: '范围', createdAt: 1 }] },
    });
  h.monitor.delegated(h.id, '任务', 1);
  assert.deepEqual(
    h
      .lines()!
      .slice(1, 7)
      .map((v) => v.split(' ')[1]),
    ['needs_approval', 'error', 'working', 'worker', 'starting', 'done'],
  );
  assert.match(h.lines()!.at(-1)!, /另有 1 个会话/);
  assert.match(h.status()!, /1待确认.*1异常.*1运行.*2待命.*1完成.*1停止/);
});

test('已关闭会话短暂停留后自动退场，恢复时不复活僵尸会话，/ctl sync 主动同步', async (t) => {
  const h = await setup(t);
  const fastMonitor = registerControlMonitor(h.master.pi, { ...h.opts, stoppedGraceMs: 40 });
  await h.master.hooks.get('session_start')!({}, h.main);
  fastMonitor.attach(h.meta, '短期任务');
  await until(() => fastMonitor.tracked.get(h.id)?.connected === true);
  await h.server.stop();
  await until(() => !fastMonitor.tracked.has(h.id));
  assert.equal(h.lines(), undefined);
  assert.equal(h.status(), undefined);
  // restore 不会把已关闭的僵尸会话重新挂回看板
  await h.master.hooks.get('session_tree')!({}, h.main);
  assert.equal(fastMonitor.tracked.size, 0);
  const synced = await fastMonitor.sync();
  assert.deepEqual(synced.pruned, []);
  assert.deepEqual(synced.external, []);
});

test('看板展示模型、通用领域阶段、团队与消耗指标，且已停会话菜单裁剪无效动作', async (t) => {
  const h = await setup(t);
  const s = h.monitor.attach(h.meta, '架构重构');
  await until(() => s.connected);
  s.state = 'working';
  s.status = {
    ...s.status!,
    model: { provider: 'openai-codex', id: 'gpt-6.3-astra' },
    domains: { plan: { domain: 'plan', available: true, active: true, phase: 'review' } },
    team: {
      room: 'r1',
      name: 'swarm',
      memberCount: 3,
      members: [],
      assignmentCount: 2,
      pendingAssignments: 2,
      deferredCount: 0,
      barrierQueuedCount: 0,
    },
    usage: { ...s.status!.usage, turns: 12, toolCalls: 28, cost: 1.2 },
    contextUsage: { tokens: 120000, contextWindow: 272000, percent: 44.1 },
  };
  h.monitor.delegated(h.id, '架构重构', 2);
  const row = h.lines()![1];
  const full = sessionLine(s);
  assert.match(row, /Plan: review/);
  assert.match(row, /gpt-6\.3-astra/);
  assert.match(row, /Team 2\/3/);
  assert.match(row, /12轮\/28工具/);
  assert.match(row, /44%ctx/);
  assert.match(full, /\$1\.20/);

  // 已停止会话在 /ctl list 菜单中不暴露发指令/中止/停止
  await h.server.stop();
  await until(() => h.state().state === 'stopped');
  let capturedOptions: string[] = [];
  const origSelect = h.main.ui.select;
  h.main.ui.select = async (_title: string, options: string[]) => {
    capturedOptions = options;
    return undefined;
  };
  try {
    await h.run(`list ${h.id}`);
  } finally {
    h.main.ui.select = origSelect;
  }
  assert.deepEqual(capturedOptions, ['看屏', '评测', '解绑']);
});
