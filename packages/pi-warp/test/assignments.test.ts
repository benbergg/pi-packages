import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { contact, listen, registerTeam } from '../src/team.ts';
import { fixture, git } from './fixture.ts';

type Message = { customType: string; content: string; details?: { taskId: string } };
function session(t: TestContext, cwd: string, launch?: Parameters<typeof registerTeam>[1], attach?: Parameters<typeof registerTeam>[2]) {
  const events = new Map<string, Function>();
  const tools = new Map<string, Function>();
  const messages: Message[] = [];
  const options: unknown[] = [];
  const renderers = new Map<string, Function>();
  const notes: string[] = [];
  const state: {
    busy: boolean;
    guarded: boolean;
    scope: string;
    grant: object;
    taskPolicy: boolean;
    fail: boolean;
    idleChecks: number;
    busyAfter: number;
    aborts: number;
    memberBriefs?: Record<string, string>;
    barrier?: boolean;
    emitted: Array<{ name: string; data: unknown }>;
  } = { busy: false, guarded: false, scope: '测试范围', grant: {}, taskPolicy: true, fail: false, idleChecks: 0, busyAfter: Infinity, aborts: 0, emitted: [] };
  const ctx = { cwd, isIdle: () => !state.busy && ++state.idleChecks <= state.busyAfter, abort: () => { state.aborts++; }, ui: { setStatus() {}, notify: (s: string) => notes.push(s) } };
  registerTeam({
    events: {
      on: (name: string, f: Function) => events.set(name, f),
      emit(name: string, q: { ready: boolean; scope?: string; grant?: object; taskPolicy?: boolean; memberBriefs?: Record<string, string>; barrier?: boolean }) {
        if (name === 'pi-plan:warp-policy') {
          q.ready = state.guarded;
          q.taskPolicy = state.guarded && state.taskPolicy;
          if (state.guarded) {
            q.scope = state.scope;
            q.grant = state.grant;
            if (state.memberBriefs) q.memberBriefs = state.memberBriefs;
            if (state.barrier) q.barrier = true;
          }
        } else {
          state.emitted.push({ name, data: q });
        }
      },
    },
    on: (name: string, f: Function) => events.set(name, f),
    registerMessageRenderer: (name: string, render: Function) => renderers.set(name, render),
    registerTool(tool: { name: string; execute: Function; renderResult?: Function }) {
      tools.set(tool.name, tool.execute);
      if (tool.renderResult) renderers.set(tool.name, tool.renderResult);
    },
    registerCommand: (name: string, def: { handler: Function }) => events.set(name, def.handler),
    sendMessage(m: Message, opts: unknown) { if (state.fail) throw new Error('send failed'); messages.push(m); options.push(opts); },
  } as unknown as ExtensionAPI, launch, attach);
  const emit = (name: string, value?: unknown) => events.get(name)!(value, ctx);
  const call = (name: string, args: object = {}, signal?: AbortSignal) => tools.get(name)!('id', args, signal, undefined, ctx);
  const start = () => emit('message_start', { message: { role: 'custom', ...messages.at(-1) } });
  const turn = (text: string, stopReason = 'stop') => emit('turn_end', { message: { role: 'assistant', stopReason, content: [{ type: 'text', text }] }, toolResults: [] });
  const settle = (aborted = false) => emit('agent_settled', { aborted });
  t.after(async () => { await emit('session_shutdown'); });
  return { state, messages, options, renderers, notes, emit, call, start, turn, settle };
}
function pair(t: TestContext, cwd = process.cwd(), timeout = false, ready = true) {
  let room = '';
  let child: ReturnType<typeof session>;
  let launches = 0;
  const main = session(t, cwd, async (path, name, workspace) => {
    room = path;
    launches++;
    if (main.state.guarded) process.env.PI_WARP_MANAGED = '1';
    child = session(t, workspace.directory);
    child.state.guarded = main.state.guarded && ready;
    if (timeout) throw new Error('超时');
    process.env.PI_WARP_MEMBER = `${room}/${name}`;
    await child.emit('session_start', { reason: 'startup' });
  });
  return { main, get child() { return child; }, get room() { return room; }, get launches() { return launches; },
    spawn: (base?: string) => main.call('agent_spawn', { name: 'api', task: 'T1', base }),
    next: () => main.call('agent_assign', { name: 'api', task: 'T2' }),
    list: async (args = {}) => (await main.call('agent_list', args)).content[0].text as string };
}

const hints = { expanded: false, keyHint: () => '展开', outputPad: 1 };
const theme = { fg: (_color: string, text: string) => text };

test('长任务折叠，续派后展开原快照不访问团队', async t => {
  const p = pair(t);
  const { main } = p;
  assert.equal(await p.list(), '暂无团队');
  const task = '接口回归\n中间段\n正文尾部';
  await main.call('agent_spawn', { name: 'api', task });
  assert.ok(p.child.renderers.get('warp-assignment')!(p.child.messages[0], hints, theme).text.includes(task));
  p.child.start(); p.child.turn('阻塞\n{"warpTask":"blocked","reason":"审批","dependsOn":"core"}'); await p.child.settle();
  const result = await main.call('agent_list');
  const render = main.renderers.get('agent_list')!;
  await main.emit('warp-team', 'list');
  const overview = main.notes.at(-1)!;
  assert.match(overview, /api · 空闲 · 共享 · 自报等待依赖 → core/);
  assert.doesNotMatch(overview, /正文尾部/);
  assert.equal(render(result, hints, theme, hints).text, `${overview}\n展开`);
  assert.equal(await p.list({ name: 'absent' }), '未找到成员');
  assert.equal(await p.list({ taskId: 'absent' }), '未找到任务');
  await p.next();
  await p.child.emit('session_shutdown');
  await main.emit('warp-team', 'list');
  assert.match(main.notes.at(-1)!, /离线.*已投递未回报 · 结果未知/);
  const checks = main.state.idleChecks;
  assert.equal(render(result, { expanded: true }, theme, hints).text, result.content[0].text);
  assert.ok(result.content[0].text.includes(task));
  assert.equal(main.state.idleChecks, checks);
});

for (const guarded of [false, true]) test(`派工和查询全文及发送契约 guarded=${guarded}`, async t => {
  t.mock.method(Date, 'now', () => 1800000000000);
  const p = pair(t);
  const { main } = p;
  main.state.guarded = guarded;
  const { taskId, workspace } = (await p.spawn()).details;
  const location = `共享目录（非隔离，仅分析沟通）${workspace.directory}`;
  const scope = guarded ? '主控授权范围：测试范围\n仅只读分析和沟通，不使用 Shell。超出范围、外发或额外费用先报主控。\n' : '';
  const rules = '最终答复先说明结果和验证，末行单独写一行 JSON（不用代码围栏）：已完成用 {"warpTask":"completed"}；否则 warpTask 选 partial（部分完成）、blocked（等待依赖）或 needs_help（需主控协助），必填 reason 说明剩余工作或所需动作，有依赖用 dependsOn 填写准确的单个成员名或外部条件描述。例如 {"warpTask":"blocked","reason":"等待确认接口","dependsOn":"core"}。';
  const expected = `[主控派工 ${taskId}] 你是 api，${location}。${scope}仅处理指定范围，不自动提交、合并或删除工作树。最终答复自动回传，无需重复发送。${rules}\nT1`;
  const opts = { deliverAs: 'followUp', triggerTurn: true };
  const { child } = p;
  assert.deepEqual(child.options, [opts]);
  assert.deepEqual(child.messages.map(({ details, ...m }) => ({ ...m, taskId: details?.taskId })),
    [{ customType: 'warp-assignment', display: true, content: expected, taskId }]);
  const assignment = child.renderers.get('warp-assignment')!;
  const folded = assignment(child.messages[0], hints, theme).text;
  assert.ok(folded.includes(`${location}。${scope}仅处理指定范围，不自动提交、合并或删除工作树。`));
  assert.match(folded, /T1/);
  assert.doesNotMatch(folded, /warpTask/);
  assert.equal(assignment(child.messages[0], { ...hints, expanded: true }, theme).text, expected);
  assert.equal(assignment({ content: expected, details: { taskId } }, hints, theme), undefined);
  const text = '结果\n中间内容\n尾部';
  child.start(); child.turn(text); await child.settle();
  const report = { name: 'api', taskId, status: '已回报', text };
  await contact(p.room, 'main', JSON.stringify(report), '/report');
  assert.deepEqual(main.options, [opts]);
  assert.deepEqual(main.messages.map(({ details, ...m }) => m),
    [{ customType: 'warp-team', display: true, content: `[派工回报 api ${taskId}] 已回报 ${text}` }]);
  const render = main.renderers.get('warp-team')!;
  assert.equal(render({ content: '聊天' }, hints, theme), undefined);
  assert.match(render(main.messages[0], hints, theme).text, /未声明进度/);
  assert.equal(render(main.messages[0], { ...hints, expanded: true }, theme).text, main.messages[0].content);
  const member = `api: idle\n${location}\n${taskId} 任务：T1\n最近进展：刚刚（收到回报）\n回报：已回报 ${text}`;
  for (const args of [{}, { name: 'api' }, { taskId }]) {
    const result = await main.call('agent_list', args);
    assert.deepEqual(result.content, [{ type: 'text', text: Object.keys(args).length ? member : `${member}\nmain: idle` }]);
    assert.equal(main.renderers.get('agent_list')!(result, { expanded: true }, theme, hints).text, result.content[0].text);
    assert.deepEqual(result.details.reports, [report]);
    assert.deepEqual(result.details.cycles, []);
  }
  for (const [stop, body, outcome] of [['error', '', '失败 模型调用失败，请查看成员 Tab'], ['aborted', '', '已中止 '],
    ['stop', '{"warpTask":"invalid"}', '已回报 {"warpTask":"invalid"}'], ['stop', '通过\n{"warpTask":"completed"}', '已回报 · 成员自报：已完成（completed）\n通过']]) {
    const id = (await p.next()).details.taskId;
    child.start(); child.turn(body, stop); await child.settle();
    assert.equal(main.messages.at(-1)!.content, `[派工回报 api ${id}] ${outcome}`);
  }
  for (const host of [main, child]) assert.deepEqual(host.options, Array(5).fill(opts));
});

test('两条首开入口均使用单终端 Tab，失败清理临时配置', async t => {
  const { root, repo } = fixture(t);
  const { HOME, PATH } = process.env;
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'open'), `#!/bin/sh
printf '%s\\n' "$1" >> "$HOME/uris"
cat "$HOME/.warp-oss/tab_configs/"*.toml >> "$HOME/configs"
exit 1\n`, { mode: 0o700 });
  Object.assign(process.env, { HOME: root, PATH: `${bin}:${PATH}` });
  t.after(() => { Object.assign(process.env, { HOME, PATH }); });
  const main = session(t, repo);
  await assert.rejects(main.call('agent_spawn', { name: 'api', task: 'test', base: 'HEAD' }), /启动 Tab.*独立工作树/);
  await assert.rejects(main.emit('warp-team', 'open web'), /启动 Tab.*共享目录/);
  const links = readFileSync(join(root, 'uris'), 'utf8').trim().split('\n');
  assert.equal(links.length, 2);
  for (const link of links) assert.match(link, /^warposs:\/\/tab_config\/pi-team-[a-f0-9-]+$/);
  const configs = readFileSync(join(root, 'configs'), 'utf8');
  assert.deepEqual(configs.match(/title = "\w+"/g), ['title = "api"', 'title = "web"']);
  assert.equal(configs.match(/type = "terminal"/g)?.length, 2);
  assert.deepEqual(readdirSync(join(root, '.warp-oss/tab_configs')), []);
});

test('投递响应丢失不重发，迟到回报可归属', async t => {
  let room = '', count = 0;
  const main = session(t, process.cwd(), async (path, name, workspace) => {
    room = path;
    const server = await listen(room, name, () => true, () => {}, {
      info: () => ({ directory: workspace.directory, guarded: false }),
      async assign() { count++; }, report() {},
    });
    server.prependListener('request', (req, res) => {
      if (req.url === '/assign') res.destroy();
    });
    t.after(async () => { await server[Symbol.asyncDispose](); });
  });
  const { details } = await main.call('agent_spawn', { name: 'api', task: 'lost' });
  assert.equal(details.status, '投递不确定');
  await contact(room, 'main', JSON.stringify({ name: 'api', taskId: details.taskId, status: '已回报', text: 'late' }), '/report');
  assert.match((await main.call('agent_list')).content[0].text, /已回报 late/);
  assert.equal(count, 1);
  const older = await main.call('agent_assign', { name: 'api', task: 'again' });
  await main.call('agent_assign', { name: 'api', task: 'third' });
  await main.emit('warp-team', 'list');
  assert.match(main.notes.at(-1)!, /此前记录.*未声明进度.*lost.*此前记录.*投递不确定.*again.*最近派工.*投递不确定.*third/s);
  const late = { name: 'api', taskId: older.details.taskId, status: '已回报', text: 'late again' };
  await contact(room, 'main', JSON.stringify(late), '/report');
  assert.equal(main.messages.at(-1)!.content, `[派工回报 api ${late.taskId}] 已回报 late again`);
  assert.match(main.renderers.get('warp-team')!(main.messages.at(-1), hints, theme).text, /旧任务回报/);
});

test('按最新任务识别循环等待，续派解除，历史和外部依赖不误报', async t => {
  const children = new Map<string, ReturnType<typeof session>>();
  const main = session(t, process.cwd(), async (room, name, workspace) => {
    const child = session(t, workspace.directory);
    children.set(name, child);
    process.env.PI_WARP_MEMBER = `${room}/${name}`;
    await child.emit('session_start', { reason: 'startup' });
  });
  async function wait(name: string, dependsOn: string) {
    const tool = children.has(name) ? 'agent_assign' : 'agent_spawn';
    const { details } = await main.call(tool, { name, task: '确认接口' });
    const child = children.get(name)!;
    child.start();
    child.turn(JSON.stringify({ warpTask: 'blocked', reason: '待确认', dependsOn }));
    await child.settle();
    return details.taskId;
  }
  await wait('core', 'cli');
  await wait('web', '外部审批');
  assert.deepEqual((await main.call('agent_list')).details.cycles, []);
  const taskId = await wait('cli', 'core');
  assert.match(main.messages.at(-1)!.content, /循环等待：core → cli → core/);
  await main.emit('warp-team', 'list');
  assert.match(main.notes.at(-1)!, /^⚠ 成员自报循环等待：core → cli → core/);
  assert.match(main.renderers.get('warp-team')!(main.messages.at(-1), hints, theme).text, /^⚠ 成员自报循环等待/);
  assert.deepEqual((await main.call('agent_list')).details.cycles, [['core', 'cli']]);
  assert.deepEqual((await main.call('agent_list', { name: 'web' })).details.cycles, []);
  await main.call('agent_assign', { name: 'cli', task: '协调' });
  assert.deepEqual((await main.call('agent_list')).details.cycles, []);
  const old = await main.call('agent_list', { taskId });
  assert.match(old.content[0].text, /依赖：core/);
  assert.doesNotMatch(old.content[0].text, /循环等待/);
  const cli = children.get('cli')!;
  cli.start(); cli.turn('{"warpTask":"blocked","reason":"待评审","dependsOn":"web"}'); await cli.settle();
  await wait('web', 'core');
  assert.deepEqual((await main.call('agent_list')).details.cycles, [['core', 'cli', 'web']]);
  assert.equal(main.messages.length, 5);
});

test('最近进展按任务计时，查询和聊天不刷新，回报后保留历史时间', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const p = pair(t);
  const taskId = (await p.spawn()).details.taskId;
  assert.match(await p.list(), /刚刚（发起派工）/);
  p.child.start();
  now += 12000;
  assert.match(await p.list(), /12 秒前（任务开始）/);
  p.child.emit('tool_result', { toolName: 'read' });
  now += 300000;
  assert.match(await p.list(), /5 分钟前（工具返回 read）/);
  p.child.turn('完成');
  await p.main.call('agent_send', { to: 'api', message: '聊天' });
  p.child.start();
  p.child.emit('tool_result', { toolName: 'bash' });
  assert.match(await p.list(), /5 分钟前（工具返回 read）/);
  await p.child.settle();
  now += 60000;
  await p.next(); p.child.start();
  assert.match(await p.list({ taskId }), /1 分钟前（收到回报）/);
  assert.match(await p.list(), /刚刚（任务开始）/);
});

test('成员自报进度在通知、命令和查询一致，续派不覆盖依赖历史', async t => {
  const p = pair(t);
  const first = (await p.spawn()).details.taskId;
  const { child, main } = p;
  assert.match(child.messages[0].content, /warpTask.*dependsOn/);
  child.start();
  child.turn('测试已写好\n{"warpTask":"blocked","reason":"待确认接口","dependsOn":"core"}');
  await main.call('agent_send', { to: 'api', message: '接口已确认' });
  child.start(); child.turn('聊天\n{"warpTask":"completed"}'); await child.settle();
  const blocked = /等待依赖（blocked）.*依赖：core.*原因：待确认接口\n测试已写好/;
  assert.match(main.messages[0].content, blocked);
  await main.emit('warp-team', 'list api');
  assert.match(main.notes.at(-1)!, blocked);
  assert.match(await p.list(), /api: idle/);
  for (const [state, label] of [['partial', '部分完成'], ['needs_help', '需要主控协助'], ['completed', '已完成']]) {
    await p.next(); child.start();
    child.turn(`验证结果\n${JSON.stringify({ warpTask: state, reason: state === 'completed' ? undefined : '缺少测试数据' })}`);
    await child.settle();
    const latest = await main.call('agent_list');
    assert.equal(latest.details.reports.length, 1);
    assert.equal(latest.details.reports[0].progress.state, state);
    assert.ok(main.messages.at(-1)!.content.includes(label));
    assert.doesNotMatch(latest.content[0].text, /待确认接口/);
  }
  const history = await main.call('agent_list', { name: 'api' });
  assert.equal(history.details.reports.length, 4);
  assert.equal(main.messages.length, 4);
  const one = await main.call('agent_list', { taskId: first });
  assert.deepEqual(one.details.reports, [{ name: 'api', taskId: first, status: '已回报', text: '测试已写好',
    progress: { state: 'blocked', reason: '待确认接口', dependsOn: 'core' } }]);
  assert.match(one.content[0].text, blocked);
});

test('旧版文本和不完整的状态声明保留原文，中止或失败不报告完成', async t => {
  const p = pair(t);
  await p.spawn();
  const { child } = p;
  for (const text of ['已完成', '{"warpTask":', '{"warpTask":"unknown"}', '{"warpTask":"blocked","reason":" "}',
    '{"warpTask":"completed","dependsOn":"core"}', '{"warpTask":"completed"}\n仅为示例']) {
    child.start(); child.turn(text); await child.settle();
    const [report] = (await p.main.call('agent_list')).details.reports;
    assert.equal(report.text, text);
    assert.equal(report.progress, undefined);
    await p.next();
  }
  child.start(); child.turn('{"warpTask":"completed"}', 'error'); await child.settle();
  assert.match(await p.list(), /回报：失败/);
  await p.next(); child.start(); child.turn('{"warpTask":"completed"}'); await child.settle(true);
  assert.match(await p.list(), /回报：已中止/);
  assert.doesNotMatch(await p.list(), /completed/);
});

test('派工传递本次授权范围，续派不沿用上次范围', async t => {
  const p = pair(t);
  p.main.state.guarded = true;
  p.main.state.scope = '分析接口';
  await p.spawn();
  assert.match(p.child.messages.at(-1)!.content, /主控授权范围：分析接口[\s\S]*只读分析和沟通/);
  p.child.start(); p.child.turn('完成'); await p.child.settle();
  p.main.state.scope = '检查测试';
  await p.next();
  assert.match(p.child.messages.at(-1)!.content, /主控授权范围：检查测试/);
  assert.doesNotMatch(p.child.messages.at(-1)!.content, /分析接口/);
});

test('聊天与任务分段，续派、并发拒绝、异常回报和离线历史', async t => {
  const p = pair(t);
  const first = (await p.spawn()).details.taskId;
  const { child, main } = p;
  child.start();
  child.turn('工具说明', 'toolUse');
  child.emit('message_start', { message: { role: 'compactionSummary' } });
  child.turn('内部错误', 'error');
  child.turn('RESULT_ONE');
  await assert.rejects(p.next(), /忙/);
  assert.equal((await main.call('agent_send', { to: 'api', message: '[派工回报 api] FAKE' })).details.status, 'followUp');
  child.start(); child.turn('CHAT'); await child.settle(true);
  assert.match(await p.list(), /RESULT_ONE/);
  assert.doesNotMatch(await p.list(), /CHAT|FAKE|T2/);
  const attempts = await Promise.allSettled([p.next(), p.next()]);
  assert.equal(attempts.filter(x => x.status === 'fulfilled').length, 1);
  assert.doesNotMatch(await p.list(), /RESULT_ONE/);
  assert.match(await p.list({ taskId: first }), /RESULT_ONE/);
  const replay = (name: string) => contact(p.room, 'main', JSON.stringify({ taskId: first, name, status: '已回报', text: 'late' }), '/report');
  await replay('api'); await assert.rejects(replay('web'), /不匹配/);
  assert.equal(main.messages.length, 1);
  child.start(); child.turn(''); await child.settle();
  assert.match(await p.list(), /需核实/);
  for (const [reason, expected] of [['error', /失败/], ['aborted', /已中止/]] as const) {
    await main.emit('warp-team', 'assign api line1\nline2');
    child.start(); child.turn('secret', reason); await child.settle(reason === 'aborted');
    assert.match(await p.list(), expected);
    assert.doesNotMatch(await p.list(), /secret/);
  }
  assert.match(await p.list({ name: 'api' }), /RESULT_ONE[\s\S]*line1\nline2/);
  child.state.fail = true;
  await assert.rejects(p.next(), /send failed/);
  child.state.fail = false;
  await p.next(); await child.emit('session_shutdown');
  assert.match(await p.list(), /offline[\s\S]*结果未知/);
  assert.equal(p.launches, 1);
});

test('主控预览和集成：只写选定的新增与修改，保护索引、删除、冲突及过期预览', async t => {
  const { root, repo } = fixture(t);
  const home = process.env.HOME;
  process.env.HOME = root;
  t.after(() => { process.env.HOME = home; });
  for (const file of ['tracked', 'removed', 'dirty', 'staged', 'both']) writeFileSync(join(repo, file), 'base\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
  const p = pair(t, repo);
  const dir = (await p.spawn('HEAD')).details.workspace.directory;
  const preview = (paths?: string[]) => p.main.call('agent_changes', { name: 'api', paths });
  const apply = (paths: string[], previewId: string) => p.main.call('agent_apply', { name: 'api', paths, previewId });
  await assert.rejects(p.child.call('agent_changes'), /主控/);
  writeFileSync(join(dir, 'tracked'), 'from branch\n');
  git(dir, 'add', 'tracked'); git(dir, 'commit', '-qm', 'member');
  for (const file of ['dirty', 'staged', 'both', 'taken', 'new file', 'skip']) writeFileSync(join(dir, file), 'member\n');
  git(dir, 'add', 'skip');
  unlinkSync(join(dir, 'removed'));
  symlinkSync('tracked', join(dir, 'link'));
  mkdirSync(join(dir, 'nested')); writeFileSync(join(dir, 'nested', 'file'), 'new');
  symlinkSync(root, join(repo, 'nested'));
  writeFileSync(join(repo, 'dirty'), 'main'); writeFileSync(join(repo, 'taken'), 'mine');
  writeFileSync(join(repo, 'staged'), 'index'); git(repo, 'add', 'staged');
  writeFileSync(join(repo, 'staged'), 'base\n');
  const index = git(repo, 'ls-files', '-s');
  const other = (await p.main.call('agent_spawn', { name: 'web', task: 'T', base: 'HEAD' })).details.workspace.directory;
  writeFileSync(join(other, 'both'), 'web');
  writeFileSync(join(dir, 'config'), 'api');
  mkdirSync(join(other, 'config')); writeFileSync(join(other, 'config', 'app.json'), '{}');
  const summary = await preview();
  for (const path of ['dirty', 'taken', 'staged', 'removed', 'both', 'link', 'nested/file'])
    assert.ok(summary.details.files.find((f: { path: string }) => f.path === path)?.conflict, path);
  assert.match(summary.content[0].text, /多成员改动：api、web/);
  assert.match(summary.content[0].text, /路径冲突：web 的 config\/app.json/);
  assert.match((await p.main.call('agent_changes', { name: 'web' })).content[0].text, /路径冲突：api 的 config/);
  assert.match((await preview(['removed'])).content[0].text, /-base/);
  await assert.rejects(apply(['removed'], 'x'), /删除/);
  await assert.rejects(apply(['both'], 'x'), /多成员/);
  await assert.rejects(apply(['nested/file'], 'x'), /占用/);
  await assert.rejects(preview(['../file']), /清单/);
  const paths = ['tracked', 'new file'];
  const first = await preview(paths);
  assert.match(first.content[0].text, /\+from branch[\s\S]*\+member/);
  assert.equal(existsSync(join(repo, 'new file')), false);
  writeFileSync(join(dir, 'new file'), 'changed\n');
  await assert.rejects(apply(paths, first.details.previewId), /预览已变化/);
  assert.equal(readFileSync(join(repo, 'tracked'), 'utf8'), 'base\n');
  await apply(paths, (await preview(paths)).details.previewId);
  assert.equal(readFileSync(join(repo, 'new file'), 'utf8'), 'changed\n');
  assert.equal(readFileSync(join(repo, 'tracked'), 'utf8'), 'from branch\n');
  assert.equal(readFileSync(join(repo, 'removed'), 'utf8'), 'base\n');
  assert.equal(readFileSync(join(repo, 'dirty'), 'utf8'), 'main');
  assert.equal(existsSync(join(repo, 'skip')), false);
  const staged = await preview(['skip']);
  writeFileSync(join(repo, 'skip'), 'mine');
  await assert.rejects(apply(['skip'], staged.details.previewId), /占用/);
  assert.equal(readFileSync(join(repo, 'skip'), 'utf8'), 'mine');
  assert.equal(git(repo, 'ls-files', '-s'), index);
});

for (const timeout of [false, true]) test(`开发工作树：启动超时=${timeout}，保留未提交文件`, async t => {
  const { root, repo } = fixture(t);
  const home = process.env.HOME;
  process.env.HOME = root;
  t.after(() => { process.env.HOME = home; });
  const p = pair(t, repo, timeout);
  if (timeout) {
    await assert.rejects(p.spawn('HEAD'), /超时.*独立工作树/);
    process.env.PI_WARP_MEMBER = `${p.room}/api`;
    await p.child.emit('session_start', { reason: 'startup' });
    assert.equal(p.child.messages.length, 0);
  } else {
    await p.spawn('HEAD'); p.child.start(); p.child.turn('done'); await p.child.settle();
  }
  await assert.rejects(p.spawn('HEAD'), /已存在/);
  const dir = join(root, '.warp/worktrees', p.room.split('/').at(-1)!, 'api');
  writeFileSync(join(dir, 'new'), 'keep');
  p.child.state.busyAfter = p.child.state.idleChecks + 1;
  const count = p.child.messages.length;
  await assert.rejects(p.next(), /忙/);
  assert.equal(p.child.messages.length, count);
  p.child.state.busyAfter = Infinity;
  const second = await p.next();
  assert.equal(second.details.workspace.directory, dir);
  assert.equal(readFileSync(join(dir, 'new'), 'utf8'), 'keep');
  p.child.start(); p.child.turn('done'); await p.child.settle();
  git(dir, 'switch', '-qc', 'drift');
  await assert.rejects(p.next(), /分支/);
  assert.equal(p.launches, 1);
});

test('启动取消后保留工作树，不重复创建或自动派发', async t => {
  const { root, repo } = fixture(t);
  const home = process.env.HOME;
  process.env.HOME = root;
  t.after(() => { process.env.HOME = home; });
  const controller = new AbortController();
  const main = session(t, repo, async () => controller.abort());
  const args = { name: 'api', task: 'T1', base: 'HEAD' };
  await assert.rejects(main.call('agent_spawn', args, controller.signal), /AbortError.*独立工作树/);
  await assert.rejects(main.call('agent_spawn', args), /已存在/);
  const list = (await main.call('agent_list')).content[0].text;
  assert.match(list, /api: offline[\s\S]*独立工作树/);
  assert.doesNotMatch(list, /T1/);
  assert.match(git(repo, 'worktree', 'list'), /pi\/pi-team-\w+\/api/);
});

test('受管授权仅在任务段生效，暂停不吞回报也不降级', async t => {
  const p = pair(t);
  p.main.state.guarded = true;
  await p.spawn();
  const mode = () => {
    const q: { mode?: string } = {};
    p.child.emit('pi-warp:assignment', q);
    return q.mode;
  };
  assert.equal(mode(), undefined);
  p.child.start();
  p.child.emit('message_start', {message:{role:'compactionSummary'}});
  assert.equal(mode(), 'shared');
  await p.child.call('agent_send', {to:'main', message:'进度'});
  p.child.turn('T1完成');
  await p.main.call('agent_send', {to:'api', message:'聊天'});
  assert.equal(mode(), 'shared');
  p.child.start();
  assert.equal(mode(), undefined);
  p.main.state.guarded = false;
  await p.child.settle();
  assert.match(await p.list(), /T1完成/);
  await assert.rejects(p.next(), /授权已失效/);
  await assert.rejects(p.main.call('agent_send', {to:'api', message:'拒绝'}), /授权已失效/);
  assert.equal(p.child.messages.length, 2);
});

test('同范围新授权不得接管启动中的旧派工', async t => {
  const { root, repo } = fixture(t);
  const home = process.env.HOME;
  process.env.HOME = root;
  t.after(() => { process.env.HOME = home; });
  const main = session(t, repo, async () => { main.state.grant = {}; });
  main.state.guarded = true;
  await assert.rejects(main.call('agent_spawn', {name:'api', base:'HEAD', task:'旧任务'}), /授权已失效.*独立工作树/);
  assert.match(git(repo, 'worktree', 'list'), /pi\/pi-team-\w+\/api/);
  assert.doesNotMatch((await main.call('agent_list')).content[0].text, /旧任务/);
});

test('受管成员缺策略时首派、续派与聊天均不投递', async t => {
  const p = pair(t, process.cwd(), false, false);
  p.main.state.guarded = true;
  await assert.rejects(p.spawn(), /策略/);
  await assert.rejects(p.next(), /策略/);
  await assert.rejects(p.main.call('agent_send', { to: 'api', message: 'no' }), /策略/);
  assert.equal(p.child.messages.length, 0);
  p.child.state.guarded = true;
  p.child.state.taskPolicy = false;
  await assert.rejects(p.next(), /策略/);
  assert.equal(p.child.messages.length, 0);
  p.child.state.taskPolicy = true;
  await p.next();
  assert.equal(p.child.messages.length, 1);
});

test('旧协议不试发，先到的回报不被提交响应覆盖', async t => {
  let posts = 0;
  const main = session(t, process.cwd(), async (room, name, workspace) => {
    const server = await listen(room, name, () => true, () => { posts++; }, name === 'old' ? undefined : {
      info: () => ({ directory: workspace.directory, guarded: false }),
      async assign(job) {
        await contact(room, 'main', JSON.stringify({ name, taskId: job.taskId, status: '已回报', text: 'early' }), '/report');
      }, report() {},
    });
    t.after(async () => { await server[Symbol.asyncDispose](); });
  });
  await assert.rejects(main.call('agent_spawn', { name: 'old', task: 'no' }), /版本/);
  assert.equal(posts, 0);
  assert.equal((await main.call('agent_spawn', { name: 'api', task: 'yes' })).details.status, '已回报');
});

test('并行 agent_spawn 共享同一 room 且拦截同名并发竞态', async t => {
  const rooms = new Set<string>();
  let inflight = 0;
  let maxInflight = 0;
  const main = session(t, process.cwd(), async (room, name, workspace) => {
    rooms.add(room);
    inflight++;
    maxInflight = Math.max(maxInflight, inflight);
    await new Promise(resolve => setTimeout(resolve, 40));
    const child = session(t, workspace.directory);
    process.env.PI_WARP_MEMBER = `${room}/${name}`;
    await child.emit('session_start', { reason: 'startup' });
    inflight--;
  });
  const [a, b, dup] = await Promise.allSettled([
    main.call('agent_spawn', { name: 'api', task: 'T1' }),
    main.call('agent_spawn', { name: 'web', task: 'T2' }),
    main.call('agent_spawn', { name: 'api', task: 'T3' }),
  ]);
  assert.equal(a.status, 'fulfilled');
  assert.equal(b.status, 'fulfilled');
  assert.equal(dup.status, 'rejected');
  assert.match(String(dup.reason), /已存在/);
  assert.equal(rooms.size, 1);
  assert.equal(maxInflight, 2);
});

test('agent_close 断开成员并支持清理独立工作树与重开同名成员', async t => {
  const { root, repo } = fixture(t);
  const home = process.env.HOME;
  process.env.HOME = root;
  t.after(() => { process.env.HOME = home; });
  const p = pair(t, repo);
  const spawned = await p.spawn('HEAD');
  const dir = spawned.details.workspace.directory as string;
  assert.equal(existsSync(dir), true);
  assert.equal(existsSync(join(p.room, 'api.sock')), true);
  await assert.rejects(p.main.call('agent_close', { name: 'main' }), /主控/);
  await assert.rejects(p.main.call('agent_close', { name: 'ghost' }), /未找到/);
  const closed = await p.main.call('agent_close', { name: 'api', removeWorktree: true });
  assert.deepEqual(closed.details, { name: 'api', disconnected: true, removedWorktree: true, removedBranch: true });
  assert.equal(existsSync(dir), false);
  assert.equal(existsSync(join(p.room, 'api.sock')), false);
  // 清理后可重新使用同名 api 派工
  const respawned = await p.spawn('HEAD');
  assert.equal(existsSync(respawned.details.workspace.directory), true);
});

test('agent_report 结构化进度回报与校验，且不覆盖中止/失败', async t => {
  const p = pair(t);
  await p.spawn();
  await assert.rejects(p.main.call('agent_report', { state: 'completed', summary: 'no' }), /仅团队成员/);
  await assert.rejects(p.child.call('agent_report', { state: 'completed', summary: 'early' }), /无进行中/);
  p.child.start();
  await assert.rejects(p.child.call('agent_report', { state: 'completed', summary: 'x', reason: 'bad' }), /不得填写/);
  await assert.rejects(p.child.call('agent_report', { state: 'blocked', summary: 'x' }), /必须填写/);
  await p.child.call('agent_report', { state: 'blocked', summary: '接口待定', reason: '等待 schema', dependsOn: 'core' });
  p.child.turn('已通过工具回报');
  await p.child.settle();
  const [first] = (await p.main.call('agent_list')).details.reports;
  assert.deepEqual(first.progress, { state: 'blocked', reason: '等待 schema', dependsOn: 'core' });
  assert.equal(first.text, '已通过工具回报');

  // 即使末轮无额外文本（仅工具调用），也保留结构化回报
  await p.next();
  p.child.start();
  await p.child.call('agent_report', { state: 'completed', summary: '全部测试通过' });
  p.child.turn('', 'toolUse');
  await p.child.settle();
  const [second] = (await p.main.call('agent_list')).details.reports;
  assert.deepEqual(second.progress, { state: 'completed' });
  assert.equal(second.text, '全部测试通过');

  // 中止仍覆盖为已中止，不报告完成
  await p.next();
  p.child.start();
  await p.child.call('agent_report', { state: 'completed', summary: '即将完成' });
  p.child.turn('', 'aborted');
  await p.child.settle(true);
  assert.match(await p.list(), /回报：已中止/);
  assert.doesNotMatch(await p.list(), /completed/);
});

test('agent_abort 中止运行中成员并处理空闲/离线，活动推送在离线后仍保留', async t => {
  const p = pair(t);
  await p.spawn();
  p.child.start();
  p.child.emit('tool_result', { toolName: 'bash' });
  // 等待异步 /activity 推送落到主控
  await new Promise(resolve => setTimeout(resolve, 30));
  const abortedRes = await p.main.call('agent_abort', { name: 'api' });
  assert.equal(abortedRes.details.aborted, true);
  assert.equal(p.child.state.aborts, 1);
  assert.match(await p.list(), /主控已请求中止/);
  await p.child.settle(true);
  const idleRes = await p.main.call('agent_abort', { name: 'api' });
  assert.equal(idleRes.details.aborted, false);
  await assert.rejects(p.main.call('agent_abort', { name: 'main' }), /主控/);

  // 验证实时推送：成员在工具返回后直接离线，主控仍保留最后活动事件
  await p.next();
  p.child.start();
  p.child.emit('tool_result', { toolName: 'edit_file' });
  await new Promise(resolve => setTimeout(resolve, 30));
  await p.child.emit('session_shutdown');
  assert.match(await p.list(), /工具返回 edit_file/);
});

test('主控重启后通过 agent_recover 恢复团队、工作树绑定与在途任务回报', async t => {
  const { root, repo } = fixture(t);
  const home = process.env.HOME;
  process.env.HOME = root;
  t.after(() => { process.env.HOME = home; });
  const p = pair(t, repo);
  const { taskId } = (await p.spawn('HEAD')).details;
  p.child.start();
  const room = p.room;
  assert.equal(existsSync(join(room, 'state.json')), true);
  // 模拟主控重启：旧 main 关闭但 worker 仍存活
  await p.main.emit('session_shutdown');
  assert.equal(existsSync(join(room, 'state.json')), true);
  const main2 = session(t, repo);
  const recovered = await main2.call('agent_recover');
  assert.equal(recovered.details.room, room);
  assert.deepEqual(recovered.details.members, ['api']);
  assert.equal(recovered.details.assignments, 1);
  // worker 在新主控恢复后完成回报
  p.child.turn('恢复后完成\n{"warpTask":"completed"}');
  await p.child.settle();
  const listText = (await main2.call('agent_list')).content[0].text as string;
  assert.match(listText, /恢复后完成/);
  assert.match(listText, new RegExp(taskId));
  // 清理 worker 后再关闭新主控，state.json 与 room 应正常清理
  await main2.call('agent_close', { name: 'api', removeWorktree: true });
});

test('agent_changes 与 agent_apply 支持 opt-in allowDelete 与 threeWay 合并', async t => {
  const { root, repo } = fixture(t);
  const home = process.env.HOME;
  process.env.HOME = root;
  t.after(() => { process.env.HOME = home; });
  writeFileSync(join(repo, 'del.txt'), 'bye\n');
  writeFileSync(join(repo, 'merge.txt'), 'line1\nline2\nline3\nline4\nline5\n');
  writeFileSync(join(repo, 'conflict.txt'), 'same\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
  const p = pair(t, repo);
  const dir = (await p.spawn('HEAD')).details.workspace.directory as string;

  // worker 删除 del.txt，修改 merge.txt 尾部和 conflict.txt
  unlinkSync(join(dir, 'del.txt'));
  writeFileSync(join(dir, 'merge.txt'), 'line1\nline2\nline3\nline4\nline5-worker\n');
  writeFileSync(join(dir, 'conflict.txt'), 'worker\n');

  // 主分支推进 merge.txt 头部和 conflict.txt（导致基线分叉）
  writeFileSync(join(repo, 'merge.txt'), 'line1-main\nline2\nline3\nline4\nline5\n');
  writeFileSync(join(repo, 'conflict.txt'), 'main\n');
  git(repo, 'add', 'merge.txt', 'conflict.txt');
  git(repo, 'commit', '-qm', 'main-advance');

  // 1) allowDelete: 默认拒绝，传 allowDelete: true 可预览并删除，且不暂存
  const delPreviewDefault = await p.main.call('agent_changes', { name: 'api', paths: ['del.txt'] });
  assert.equal(delPreviewDefault.details.previewId, undefined);
  const delPreview = await p.main.call('agent_changes', { name: 'api', paths: ['del.txt'], allowDelete: true });
  assert.ok(delPreview.details.previewId);
  await assert.rejects(
    p.main.call('agent_apply', { name: 'api', paths: ['del.txt'], previewId: delPreview.details.previewId }),
    /删除/,
  );
  await p.main.call('agent_apply', { name: 'api', paths: ['del.txt'], previewId: delPreview.details.previewId, allowDelete: true });
  assert.equal(existsSync(join(repo, 'del.txt')), false);

  // 2) threeWay: 默认分叉拒绝；threeWay: true 可自动合并无重叠改动
  const mergeDefault = await p.main.call('agent_changes', { name: 'api', paths: ['merge.txt'] });
  assert.equal(mergeDefault.details.previewId, undefined);
  const merge3w = await p.main.call('agent_changes', { name: 'api', paths: ['merge.txt'], threeWay: true });
  assert.ok(merge3w.details.previewId);
  await p.main.call('agent_apply', { name: 'api', paths: ['merge.txt'], previewId: merge3w.details.previewId, threeWay: true });
  assert.equal(readFileSync(join(repo, 'merge.txt'), 'utf8'), 'line1-main\nline2\nline3\nline4\nline5-worker\n');

  // 3) threeWay 遇到真实行冲突时返回结构化冲突报错
  const conflict3w = await p.main.call('agent_changes', { name: 'api', paths: ['conflict.txt'], threeWay: true });
  assert.ok(conflict3w.details.previewId);
  await assert.rejects(
    p.main.call('agent_apply', { name: 'api', paths: ['conflict.txt'], previewId: conflict3w.details.previewId, threeWay: true }),
    /3-way 合并存在冲突/,
  );
});

test('headless 模式派工、/warp-team open --headless 与 agent_attach 按需打开终端', async t => {
  const { repo } = fixture(t);
  const launched: { name: string; mode?: string }[] = [];
  const attached: { name: string; directory: string }[] = [];
  const children = new Map<string, ReturnType<typeof session>>();
  const main = session(
    t,
    repo,
    async (room, name, workspace, _guarded, _signal, opts) => {
      launched.push({ name, mode: opts?.mode });
      const child = session(t, workspace.directory);
      children.set(name, child);
      process.env.PI_WARP_MEMBER = `${room}/${name}`;
      await child.emit('session_start', { reason: 'startup' });
    },
    async (room, name, workspace) => {
      attached.push({ name, directory: workspace.directory });
      return { tabTitle: `attach:${name}`, directory: workspace.directory, logPath: join(room, `${name}.log`) };
    },
  );

  await main.call('agent_spawn', { name: 'api', task: '后台执行', base: 'HEAD', headless: true });
  assert.deepEqual(launched[0], { name: 'api', mode: 'headless' });

  await main.emit('warp-team', 'open --headless web');
  assert.deepEqual(launched[1], { name: 'web', mode: 'headless' });
  assert.match(main.notes.at(-1)!, /web 已连接（无头后台）/);

  const res = await main.call('agent_attach', { name: 'api' });
  assert.match(res.content[0].text, /已在 Warp 打开成员 api 终端/);
  assert.equal(attached[0].name, 'api');

  await main.emit('warp-team', 'attach web');
  assert.equal(attached[1].name, 'web');
  assert.match(main.notes.at(-1)!, /已在 Warp 打开成员 web 终端/);

  await assert.rejects(main.call('agent_attach', { name: 'missing' }), /未找到成员/);
});

test('agent_assign 支持传 base 重置空闲且干净的工作树以复用成员池', async t => {
  const { repo } = fixture(t);
  writeFileSync(join(repo, 'base.txt'), 'v1\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'v1');
  const p = pair(t, repo);
  const first = await p.spawn('HEAD');
  const dir = first.details.workspace.directory as string;

  // 成员忙碌时拒绝重置基线
  await assert.rejects(p.main.call('agent_assign', { name: 'api', task: 'T2', base: 'HEAD' }), /非空闲/);

  // 结束首个任务，主仓推进到 v2
  p.child.start();
  p.child.turn('done');
  await p.child.settle();
  writeFileSync(join(repo, 'base.txt'), 'v2\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'v2');
  const v2Sha = git(repo, 'rev-parse', 'HEAD').trim();

  // 成员工作树有脏文件时拒绝重置
  writeFileSync(join(dir, 'temp.txt'), 'dirty');
  await assert.rejects(p.main.call('agent_assign', { name: 'api', task: 'T2', base: 'HEAD' }), /未提交改动/);
  unlinkSync(join(dir, 'temp.txt'));

  // 清理后重置到新 HEAD 并复用同一成员
  const reused = await p.main.call('agent_assign', { name: 'api', task: 'T2', base: 'HEAD' });
  assert.equal(reused.details.workspace.baseSha, v2Sha);
  assert.equal(readFileSync(join(dir, 'base.txt'), 'utf8'), 'v2\n');
  assert.equal(p.launches, 1);

  // 新任务在 v2 基线上改动，agent_changes 仅报告新改动
  writeFileSync(join(dir, 'feature.txt'), 'ok\n');
  const diff = await p.main.call('agent_changes', { name: 'api' });
  assert.deepEqual(diff.details.files.map((f: { path: string }) => f.path), ['feature.txt']);
});

test('agent_spawn 与 /warp-team open 支持指定 model / provider / thinking 并校验参数', async t => {
  const { repo } = fixture(t);
  const launched: { name: string; opts?: { mode?: string; model?: string; provider?: string; thinking?: string } }[] = [];
  const main = session(t, repo, async (room, name, workspace, _guarded, _signal, opts) => {
    launched.push({ name, opts });
    const child = session(t, workspace.directory);
    process.env.PI_WARP_MEMBER = `${room}/${name}`;
    await child.emit('session_start', { reason: 'startup' });
  });

  await main.call('agent_spawn', {
    name: 'fast',
    task: '快速扫描',
    headless: true,
    provider: 'google',
    model: 'gemini-2.5-flash',
    thinking: 'low',
  });
  assert.deepEqual(launched[0], {
    name: 'fast',
    opts: { mode: 'headless', provider: 'google', model: 'gemini-2.5-flash', thinking: 'low' },
  });

  await main.emit('warp-team', 'open --headless --provider anthropic --model=claude-sonnet-4-5 --thinking medium web');
  assert.deepEqual(launched[1], {
    name: 'web',
    opts: { mode: 'headless', provider: 'anthropic', model: 'claude-sonnet-4-5', thinking: 'medium' },
  });
  assert.match(main.notes.at(-1)!, /web 已连接（无头后台，模型 anthropic\/claude-sonnet-4-5）/);

  await assert.rejects(
    main.call('agent_spawn', { name: 'bad', task: '缺少模型', provider: 'openai' }),
    /必须同时指定 model/,
  );

  await main.call('agent_spawn', { name: 'pane1', task: '分屏任务', split: true });
  assert.deepEqual(launched[2], {
    name: 'pane1',
    opts: { mode: 'split', provider: undefined, model: undefined, thinking: undefined },
  });

  await main.emit('warp-team', 'open --split pane2');
  assert.deepEqual(launched[3], {
    name: 'pane2',
    opts: { mode: 'split', provider: undefined, model: undefined, thinking: undefined },
  });
  assert.match(main.notes.at(-1)!, /pane2 已连接（分屏）/);

  await assert.rejects(
    main.call('agent_spawn', { name: 'conflict', task: '冲突模式', headless: true, split: true }),
    /不能同时为 true/,
  );
});

test('authorityBrief 自动注入、barrier 软汇合唤醒与 pi-plan:close-advisory 兜底关闭共享成员', async t => {
  const { repo } = fixture(t);
  const children = new Map<string, ReturnType<typeof session>>();
  const main = session(t, repo, async (room, name, workspace) => {
    process.env.PI_WARP_MANAGED = '1';
    const child = session(t, workspace.directory);
    child.state.guarded = true;
    children.set(name, child);
    process.env.PI_WARP_MEMBER = `${room}/${name}`;
    await child.emit('session_start', { reason: 'startup' });
  });
  main.state.guarded = true;
  main.state.barrier = true;
  main.state.memberBriefs = {
    marks: '【权威背景】原始目标含富文本编辑器与 Marks 核验',
    verify: '【权威背景】原始目标含视觉断言与反例矩阵',
  };

  await main.call('agent_spawn', { name: 'marks', task: '聚焦 capture.ts', autoClose: false });
  await main.call('agent_spawn', { name: 'verify', task: '聚焦 verify.ts', autoClose: false });

  // 1. 成员收到完整 authorityBrief + 主控补充指令
  const marksMsg = children.get('marks')!.messages[0].content;
  assert.match(marksMsg, /【权威背景】原始目标含富文本编辑器与 Marks 核验/);
  assert.match(marksMsg, /## 主控补充指令\n聚焦 capture\.ts/);
  assert.ok(main.state.emitted.some(e => e.name === 'pi-warp:dispatched' && (e.data as { name?: string }).name === 'marks'));

  // 2. 第 1 位正常完成时静默入队（triggerTurn: false），不提前唤醒主控
  const marksChild = children.get('marks')!;
  marksChild.start();
  marksChild.turn('marks 完成\n{"warpTask":"completed"}');
  await marksChild.settle();
  assert.equal(main.messages.length, 1);
  assert.deepEqual(main.options[0], { triggerTurn: false, deliverAs: 'followUp' });

  // 3. 第 2 位完成时触发一次性汇合唤醒（triggerTurn: true）并附带汇合横幅
  const verifyChild = children.get('verify')!;
  verifyChild.start();
  verifyChild.turn('verify 完成\n{"warpTask":"completed"}');
  await verifyChild.settle();
  assert.equal(main.messages.length, 2);
  assert.deepEqual(main.options[1], { triggerTurn: true, deliverAs: 'followUp' });
  assert.match(main.messages[1].content, /\[团队汇合完成 2\/2\]/);
  assert.equal(main.state.emitted.filter(e => e.name === 'pi-warp:reported').length, 2);

  // 4. 收到 pi-plan:close-advisory 时自动关闭遗留的共享只读成员
  main.emit('pi-plan:close-advisory', { names: ['marks', 'verify'] });
  await new Promise(r => setTimeout(r, 30));
  const statusAfter = (await main.call('agent_list')).content[0].text as string;
  assert.equal(statusAfter, 'main: idle');
});
