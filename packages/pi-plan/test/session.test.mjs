import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  realpathSync,
  mkdirSync,
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { getKeybindings } from "@earendil-works/pi-tui";
import { list, save } from "../src/state.ts";
import { designReview, explicit, instructions, planReview } from "../src/policy.ts";
import { review } from "../src/review.ts";
import { capability } from "../src/wiki.ts";

// Use the real Pi runner and file tools, but supply deterministic model turns locally.
async function fixture(
  t,
  withWiki = false,
  tmp = mkdtempSync(join(tmpdir(), "plan-test-")),
  compaction,
  warpOrder,
) {
  const agentDir = join(tmp, "agent"),
    cwd = join(tmp, "project"),
    root = join(tmp, "wiki");
  for (const d of [agentDir, cwd, root]) mkdirSync(d, { recursive: true });
  Object.assign(process.env, {
    PI_OFFLINE: "1",
    PI_CODING_AGENT_DIR: agentDir,
    PI_WIKI_GLOBAL_ROOT: root,
    PI_WIKI_CONFIG: join(tmp, "config.json"),
    OPENAI_API_KEY: "test-only",
  });
  const modelRuntime = await ModelRuntime.create({ agentDir });
  const model = modelRuntime.getModel("openai", "gpt-4o");
  assert.ok(model);
  const paths = [resolve(import.meta.dirname, "../extensions/plan.ts")];
  if (warpOrder) paths[warpOrder](resolve(import.meta.dirname, "../../pi-warp/index.ts"));
  if (process.env.PI_ASK_TEST_EXTENSION) paths.push(resolve(process.env.PI_ASK_TEST_EXTENSION));
  else if (warpOrder) paths.push(resolve(import.meta.dirname, '../../pi-ask/index.ts'));
  if (withWiki) paths.unshift(resolve(import.meta.dirname, "../../pi-wiki/extensions/wiki/index.ts"));
  const resourceLoader = new DefaultResourceLoader({
    agentDir,
    cwd,
    additionalExtensionPaths: paths,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
  });
  await resourceLoader.reload();
  const { session: s } = await createAgentSession({
    agentDir,
    cwd,
    resourceLoader,
    modelRuntime,
    model,
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager: compaction && SettingsManager.inMemory({ compaction }),
  });
  t.after(() => s.dispose());
  const notes = [],
    widgets = [],
    panels = [],
    results = [],
    errors = [],
    answers = [];
  await s.bindExtensions({
    mode: "tui",
    uiContext: {
      setWidget(_key, lines) { widgets.push(lines?.join("\n")); },
      setStatus() {},
      notify(m) {
        notes.push(m);
      },
      async custom(factory, options) {
        const answer = answers.shift();
        const theme = { fg: (_, text) => text, bold: (text) => text };
        let result;
        const panel = await factory({ mode: "fullscreen", terminal: { rows: 50 }, requestRender() {} }, theme, getKeybindings(), (v) => { result = v; });
        const rows = panel.render(100).map((line) => line.trim());
        panels.push(rows.join("\n"));
        const index = rows.findIndex((line) => line.endsWith(`. ${answer}`));
        if (typeof answer === "string") assert.notEqual(index, -1, rows.join("\n"));
        if (answer?.text) {
          const other = rows.find(line => line.includes("其他：自由输入"));
          if (other) panel.handleInput(other.match(/(\d+)\. /)[1]);
          for (const char of answer.text) panel.handleInput(char);
          panel.handleInput("\r");
        } else if (options?.blocked?.kind === "permission") {
          assert.ok(!rows.some(row => row.startsWith("❯")), rows.join("\n"));
          panel.handleInput("\r");
          assert.equal(result, undefined);
          assert.match(panel.render(100).join("\n"), /请先选择/);
          if (answer) {
            panel.handleInput(index >= 0 ? rows[index].match(/(\d+)\. /)[1] : "1");
            assert.equal(result, undefined);
            panel.handleInput("\r");
          } else panel.handleInput("\x1b");
        } else panel.handleInput(index >= 0 ? rows[index].match(/(\d+)\. /)[1] : answer ? "1" : "\x1b");
        panel.dispose();
        return result;
      },
      async select(_title, options, opts) {
        panels.push([_title, ...options].join("\n"));
        if (answers[0]?.text) return "其他：自由输入";
        const answer = answers.shift();
        if (typeof answer === "string") assert.ok(options.includes(answer), `${answer}: ${options}`);
        if (opts?.blockedKind === "permission") {
          assert.equal(options[0], "暂缓并退出");
          if (!answer) return options[0];
          if (answer === true) return options[1];
        }
        return answer === true ? options[0] : answer || undefined;
      },
      input: async () => answers.shift()?.text,
    },
    onError: (e) => errors.push(e),
  });
  let turns = [],
    id = 0;
  s.subscribe((e) => {
    if (e.type === "tool_execution_end") results.push(e);
  });
  s.agent.streamFunction = () => {
    const stream = createAssistantMessageEventStream();
    const call = s.isCompacting ? undefined : turns.shift();
    const batch = call && (Array.isArray(call[0]) ? call : [call]);
    const message = {
      role: "assistant",
      provider: model.provider,
      api: model.api,
      model: model.id,
      timestamp: Date.now(),
      stopReason: call ? "toolUse" : "stop",
      usage: {
        input: 1,
        output: 1,
        totalTokens: 2,
        cacheRead: 0,
        cacheWrite: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      content: call
        ? batch.map(([name, args]) => ({
            type: "toolCall",
            id: `test${++id}`,
            name,
            arguments: args,
          }))
        : [{ type: "text", text: "ok" }],
    };
    stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason: message.stopReason, message });
    stream.end();
    return stream;
  };
  async function prompt(text, calls = [], options = {}) {
    results.length = 0;
    turns = [...calls];
    if (typeof text === 'function') await text();
    else await s.prompt(text, options);
    await new Promise((r) => setImmediate(r));
    await s.waitForIdle();
    assert.deepEqual(errors, []);
    assert.equal(
      turns.length,
      0,
      JSON.stringify({ notes, last: s.messages.at(-1) }),
    );
    return results
      .filter((e) => !e.parentToolCallId)
      .map((e) => ({
        error: e.isError,
        text: e.result.content[0]?.text,
        details: e.result.details,
      }));
  }
  async function pressF6() {
    const runner = s.extensionRunner;
    await runner.getShortcuts({}).get("f6").handler(runner.createContext());
    await new Promise(r => setImmediate(r));
    await s.waitForIdle();
  }
  return { tmp, cwd, root, s, modelRuntime, prompt, notes, answers, results, panels, widgets, pressF6 };
}
const write = ["write", { path: "output.txt", content: "changed" }];
const guidePlan = ["plan_guide", { topics: ["plan"] }];
const validPlan = (title = "实施计划", milestones = ["运行验证"]) =>
  [
    `# ${title}`,
    "",
    "## 1. 前置核对与非目标红线",
    "- 仅修改 `src/app.ts` 与测试，不改线上数据，异常即回退。",
    "",
    "## 2. 里程碑总览",
    "| 序号 | 里程碑 | 范围 | 证据 |",
    "|---|---|---|---|",
    ...milestones.map((m, i) => `| ${i + 1} | ${m} | Step ${i + 1} | 单测通过 |`),
    "",
    "## 3. 分步骤改动",
    "### Step 1：核心改动",
    "- 修改 `src/app.ts`",
    "",
    "## 4. 验证命令",
    "```bash",
    "node --test",
    "```",
  ].join("\n");

test('单独执行确认包含协作，重议后旧范围失效', async t => {
  const {s, prompt, answers, panels} = await fixture(t);
  await prompt('/plan 独立授权');
  await prompt('计划', [['plan_record', {...propose[1], lightweight:true}]]);
  answers.push('确认并执行');
  await prompt('授权', [['plan_record', {action:'request_execution', scope:'测试协作', collaboration:true}]]);
  assert.match(panels.at(-1), /模型费用/);
  const count = panels.length;
  const call = () => s.extensionRunner.emitToolCall({type:'tool_call', toolCallId:'warp', toolName:'agent_assign', input:{name:'api',task:'验证'}});
  assert.equal(await call(), undefined);
  assert.equal(panels.length, count);
  await prompt('重议', [['plan_record',{action:'replan',next:'修改范围'}]]);
  assert.ok((await call()).block);
});

for (const planned of [true, false]) test(`主控协作一次授权，随计划批准=${planned}`, async t => {
  const { s, prompt, answers, panels } = await fixture(t);
  const call = (toolName, parentToolCallId) => s.extensionRunner.emitToolCall({
    type: 'tool_call', toolCallId: 'warp', toolName, parentToolCallId,
    input: { name: 'api', base: 'HEAD', task: 'review', to: 'web', message: 'status' },
  });
  await prompt('/plan 协作');
  assert.equal(await call('agent_list'), undefined);
  assert.equal(await call('agent_changes'), undefined);
  for (const name of ['agent_spawn', 'agent_assign', 'agent_send', 'agent_apply']) assert.ok((await call(name)).block);
  answers.push(true, '确认计划并执行');
  await prompt('提交', [['plan_document', {kind:'plan', direct:true, content: validPlan('协作')}], ['plan_record', {...propose[1], collaboration:planned}]]);
  if (!planned) {
    assert.ok((await call('agent_apply')).block);
    answers.push('取消');
    assert.ok((await call('agent_spawn')).block);
    assert.equal((await prompt('原授权', [write]))[0].error, false);
    answers.push('确认');
    assert.equal(await call('agent_spawn'), undefined);
  }
  assert.match(panels.at(-1), /成员协作.*模型费用/);
  const count = panels.length;
  for (const name of ['agent_spawn', 'agent_assign', 'agent_send', 'agent_apply']) {
    assert.equal(await call(name), undefined);
    assert.equal(panels.length, count);
    assert.ok((await call(name, 'nested')).block);
    assert.equal((await prompt('原授权', [write]))[0].error, false);
  }
  const runner = s.extensionRunner;
  const noUI = t.mock.method(runner, 'hasUI', () => false);
  assert.ok((await call('agent_spawn')).block);
  noUI.mock.restore();
  await prompt(`/plan resume ${list()[0].id}`);
  assert.ok((await call('agent_spawn')).block);
  await prompt('开始执行');
  runner.setUIContext({confirm: async () => {
    await runner.emit({type:'session_shutdown', reason:'exit'});
    return true;
  }}, 'rpc');
  assert.ok((await call('agent_spawn')).block);
});

for (const order of ['push', 'unshift']) test(`派工范围仅在当前任务生效，扩展顺序 ${order}`, async t => {
  const room = mkdtempSync('/tmp/pi-team-');
  process.env.PI_WARP_MEMBER = `${room}/api`;
  process.env.PI_WARP_MANAGED = '1';
  let f;
  try { f = await fixture(t, false, undefined, undefined, order); }
  finally { delete process.env.PI_WARP_MEMBER; delete process.env.PI_WARP_MANAGED; }
  t.after(() => f.s.extensionRunner.emit({ type: 'session_shutdown', reason: 'exit' }));
  const { contact } = await import('../../pi-warp/src/team.ts');
  const info = JSON.parse(await contact(room, 'api', undefined, '/info'));
  assert.equal(info.guarded, true);
  assert.equal(info.taskPolicy, true);
  const { prompt, cwd, panels, answers, s } = f;
  assert.equal((await prompt('拒绝', [write]))[0].error, true);
  assert.equal(existsSync(join(cwd, 'output.txt')), false);
  const cmd = ['bash', { command: 'pwd' }];
  execFileSync('git', ['init', '-q', '-b', 'test'], {cwd});
  const assigned = (mode, scope, calls) => {
    const job = {name:'api', taskId:`${mode}-${scope}`, task:'验证', scope,
      workspace:{directory:realpathSync(cwd), mode, branch:'test'}};
    return prompt(() => contact(room, 'api', JSON.stringify(job), '/assign'), calls);
  };
  const questions = [{question:'选择年份', options:[{label:'2025 年'}, {label:'2026 年'}]}];
  const ask = ['ask_user_question', {questions}];
  const permission = ['ask_user_question', {kind:'permission', questions:[{question:'写入文件？',
    allowOther:false, options:[{label:'确认'}, {label:'暂缓'}]}]}];
  const dispatch = ['agent_spawn', {name:'another', task:'二次派工'}];
  answers.push('2026 年');
  const shared = await assigned('shared','只读分析',[ask,permission,write,cmd,cmd,dispatch]);
  assert.deepEqual(shared.map(x => x.error), [false,true,true,true,true,true]);
  assert.deepEqual(shared[0].details.answers, [{selected:['2026 年']}]);
  assert.match(shared[1].text, /主控/);
  assert.match(shared.at(-1).text, /二次派工/);
  assert.equal(panels.length, 1);
  answers.push(false);
  const cancelled = await assigned('shared','取消后停止',[ask,ask]);
  assert.equal(cancelled[0].details.status, 'cancelled');
  assert.match(cancelled[1].text, /不再追问/);
  assert.equal(panels.length, 2);
  answers.push({text:'2025'});
  const dev = await assigned('worktree','测试文件和本地验证',[
    ['ask_user_question', {kind:'question', questions}],permission,write,cmd,cmd,dispatch]);
  assert.deepEqual(dev.map(x => x.error), [false,true,false,false,false,true]);
  assert.equal(dev[0].details.answers[0].text,'2025');
  assert.match(dev[1].text, /主控/);
  const expired = await prompt('任务结束', [ask,write]);
  assert.deepEqual(expired.map(x => x.error), [true,true]);
  assert.match(expired[0].text, /有效派工/);
  const missing = await assigned('worktree',undefined,[ask,write,cmd,cmd]);
  assert.deepEqual(missing.map(x => x.error), [true,true,true,true]);
  assert.equal(panels.length, 3);
  const call = (toolName, parentToolCallId) => s.extensionRunner.emitToolCall({type:'tool_call', toolCallId:'warp', toolName, parentToolCallId, input:{to:'web', message:'status'}});
  for (const name of ['agent_spawn', 'agent_assign', 'unknown']) assert.ok((await call(name)).block);
  assert.ok((await call('bash', 'nested')).block);
  assert.ok((await call('agent_send')).block);
  await prompt('/plan 成员');
  assert.equal((await prompt('只读', [write]))[0].error, true);
  const blocked = ['write', { path:'output.txt', content:'越权' }];
  const localReadOnly = await assigned('worktree','本地只读',[blocked, cmd]);
  assert.deepEqual(localReadOnly.map(x => x.error), [true,true]);
  await prompt('计划', [['plan_record', {...propose[1], lightweight:true}]]);
  answers.push('确认并执行');
  await prompt('授权', [['plan_record', {action:'request_execution', scope:'写入测试文件'}]]);
  assert.equal(list()[0].status, 'executing');
  assert.deepEqual((await assigned('shared','共享不扩权',[blocked,cmd])).map(x => x.error), [true,true]);
  assert.equal(readFileSync(join(cwd,'output.txt'),'utf8'), 'changed');
  assert.deepEqual((await assigned('worktree','本地执行',[write,cmd])).map(x => x.error), [false,false]);
  assert.ok((await call('agent_spawn')).block);
  assert.ok((await call('unknown')).block);
  assert.ok((await call('bash', 'nested')).block);
});

test("重要操作默认退出或暂不执行均不授权写入", async t => {
  const { prompt, answers, cwd } = await fixture(t);
  await prompt("/plan 取消测试");
  await prompt("计划", [["plan_record", { ...propose[1], lightweight: true }]]);
  for (const answer of [false, "暂不执行"]) {
    answers.push(answer);
    const out = await prompt("核对", [["plan_record", { action: "request_execution", scope: "隔离测试" }], write]);
    assert.deepEqual(out.map(r => r.error), [false, true]);
    assert.equal(existsSync(join(cwd, "output.txt")), false);
  }
});

test("正式评审一次授权后可新增测试文件、调整验证命令，重议立即撤权", async t => {
  const { prompt, answers, cwd, panels } = await fixture(t);
  await prompt("/plan 本地验证");
  answers.push(true, "确认计划并执行");
  const plan = ["plan_document", {kind: "plan", direct: true, content: validPlan("本地验证")}];
  const out = await prompt("提交", [plan, propose, write, ["write", {path: "test.txt", content: "x"}],
    ["bash", {command: "pwd"}], ["bash", {command: "pwd && echo extra"}]]);
  assert.deepEqual(out.map(r => r.error), Array(6).fill(false), JSON.stringify(out));
  assert.match(out[1].text, /已切换到执行模式/);
  assert.equal(panels.length, 2);
  assert.match(panels[1], /写入本地测试文件并验证，不外发[\s\S]*运行验证[\s\S]*确认计划并执行/, panels[1]);
  assert.match(out.at(-1).text, /extra/);
  assert.equal(readFileSync(join(cwd, "test.txt"), "utf8"), "x");
  const stopped = await prompt("重议", [["plan_record", {action: "replan"}], write]);
  assert.deepEqual(stopped.map(r => r.error), [false, true]);
  assert.equal(list()[0].scope, undefined);
});

test("待执行进度提示 F6，恢复旧提示后可取消或直接启动", async t => {
  const {prompt, answers, widgets, panels, pressF6} = await fixture(t);
  await prompt("/plan 快捷启动");
  answers.push(true, "稍后评审");
  await prompt("提交", [["plan_document", {kind:"plan", direct:true, content: validPlan("本地验证")}], propose]);
  const p = list()[0];
  save({...p, status:"ready", next:"实施计划已确认，回复“开始执行”即可实施"});
  await prompt(`/plan resume ${p.id}`);
  assert.match(widgets.at(-1), /F6 核对范围并执行/);
  assert.doesNotMatch(widgets.at(-1), /回复/);
  answers.push(false);
  await pressF6();
  assert.match(panels.at(-1), /范围与影响：[\s\S]*运行验证[\s\S]*开始执行/, panels.at(-1));
  assert.equal((await prompt("检查", [write]))[0].error, true);
  answers.push("开始执行");
  await pressF6();
  assert.equal((await prompt("检查", [write]))[0].error, false);
  assert.doesNotMatch(widgets.at(-1), /F6/);
});

for (const prefix of ["本轮仅审阅计划，不执行。", "本轮仅提交修订计划供审阅，不执行。", "本轮仅提交修订计划，不执行。"]) test(`仅评审声明不授权：${prefix}`, async t => {
  const {prompt, answers, panels, pressF6} = await fixture(t);
  await prompt("/plan 双路验证");
  const scope = prefix + "后续实验仅在临时目录进行。";
  answers.push(true);
  const res = await prompt("提交", [["plan_document", {kind:"plan", direct:true, content: validPlan("双路验证")}],
    ["plan_record", {...propose[1], scope, collaboration:true}]]);
  assert.equal(res[1].error, true);
  assert.match(res[1].text, /必须提供 scope/);
  answers.push("稍后评审");
  await prompt("补充范围", [propose]);
  const p = list()[0];
  const [invalid] = await prompt("核对", [["plan_record", {action:"request_execution", scope}]]);
  assert.equal(invalid.error, true);
  save({...p, scope, collaboration:true, status:"executing"});
  await prompt(`/plan resume ${p.id}`);
  const count = panels.length;
  await pressF6();
  assert.equal(panels.length, count);
  await prompt("/plan execute");
  assert.equal((await prompt("按计划执行", [write]))[0].error, true);
  answers.push("确认并执行");
  const valid = await prompt("先验证", [["plan_record", {action:"request_execution", scope:"仅执行 Task 1，不执行性能采样。"}], write]);
  assert.deepEqual(valid.map(r => r.error), [false, false]);
  assert.equal(panels.length, count + 1);
});

for (const confirm of [true, false]) test(`仅替换执行范围，保留验证证据且不继承协作：确认=${confirm}`, async t => {
  const {prompt, answers, panels, s} = await fixture(t);
  await prompt("/plan 分段授权");
  answers.push(true, "确认计划并执行");
  await prompt("提交", [["plan_document", {kind:"plan", direct:true, content: validPlan("验证", ["环境", "探针"])}],
    ["plan_record", {action:"propose", milestones:["环境", "探针"], scope:"检查环境", collaboration:true}],
    ["plan_record", {action:"verify", index:1, evidence:"环境就绪"}]]);
  const before = list()[0];
  assert.equal(before.milestones[0].evidence, "环境就绪");
  const request = {action:"request_execution", scope:"只运行探针，验证后停止"};
  const [hint] = await prompt("继续", [["plan_record", request]]);
  assert.match(hint.text, /replaceScope:true/);
  const count = panels.length;
  answers.push(confirm ? "确认并执行" : "暂不执行");
  const out = await prompt("核对新范围", [["plan_record", {...request, replaceScope:true}], write]);
  assert.deepEqual(out.map(r => r.error), [false, !confirm]);
  assert.equal(panels.length, count + 1);
  assert.doesNotMatch(panels.at(-1), /模型费用/);
  const after = list()[0];
  assert.equal(after.status, confirm ? "executing" : "ready");
  assert.equal(after.scope, confirm ? request.scope : undefined);
  assert.deepEqual(after.documents, before.documents);
  assert.deepEqual(after.milestones, before.milestones);
  answers.push(false);
  assert.ok((await s.extensionRunner.emitToolCall({type:"tool_call", toolCallId:"warp", toolName:"agent_assign", input:{name:"api",task:"验证"}})).block);
});

test("正式计划缺范围时拒绝提交，历史无范围计划执行前仍需补充范围", async t => {
  const {prompt, answers, pressF6} = await fixture(t);
  await prompt("/plan 旧计划");
  answers.push(true);
  const res = await prompt("提交", [["plan_document", {kind:"plan", direct:true, content: validPlan("旧计划", ["补验"])}],
    ["plan_record", {action:"propose", milestones:["补验"]}]]);
  assert.equal(res[1].error, true);
  assert.match(res[1].text, /必须提供 scope/);
  const p = list()[0];
  save({...p, status:"ready", milestones:[{name:"补验"}], scope:undefined});
  await prompt(`/plan resume ${p.id}`);
  await pressF6();
  const out = await prompt("检查", [write]);
  assert.equal(out[0].error, true);
  assert.equal(list()[0].status, "ready");
  answers.push("确认并执行");
  const approved = await prompt("补充范围", [["plan_record", {action:"request_execution", scope:"本地写入测试文件"}], write]);
  assert.deepEqual(approved.map(r => r.error), [false, false]);
});

test("隔离联调：方案反馈、修订、授权、补验、合并归档", async t => {
  const { prompt, answers, root } = await fixture(t, true);
  const rec = args => ["plan_record", args];
  const doc = (kind, content, extra) => ["plan_document", {kind, content, ...extra}];
  const ask = rec({action:"request_design",scope:"整理加载路径"});
  await prompt("/plan 路径核验");
  answers.push({text:"先说明路径"});
  const feedback = await prompt("交付", [doc("design", "# 初稿"), ask]);
  assert.match(feedback[1].text, /先说明路径/);
  answers.push(true, "确认方案并编写实施计划");
  await prompt("调整", [doc("design", "# 说明路径"), ask]);
  assert.equal(list()[0].status, "plan_drafting");
  await prompt("计划", [guidePlan, doc("plan", validPlan("初版"))]);
  const path = list()[0].documents.plan;
  answers.push(false);
  await prompt("取消", [doc("plan", validPlan("应取消"), {intent:"revise"})]);
  assert.match(readFileSync(join(root,path),"utf8"), /初版/);
  answers.push(true, "稍后评审");
  await prompt("修订", [doc("plan", validPlan("新版"), {intent:"revise"}), propose]);
  assert.equal(list()[0].documents.plan,path);
  assert.match(readFileSync(join(root,path),"utf8"),/新版/);
  const auth = rec({action:"request_execution", scope:"仅测试文件"});
  answers.push("确认并执行");
  const attempted = await prompt("授权", [auth, write, ["write",{path:"other.txt",content:"x"}]]);
  assert.deepEqual(attempted.map(r=>r.error), [false,false,false]);
  assert.equal(list()[0].scope, "仅测试文件");
  await prompt("原范围", [rec({action:"verify",index:1,evidence:"待回读",outcome:"unverified"})]);
  assert.equal(list()[0].status,"executing");
  const [observed] = await prompt("读取", [["read", {path:"output.txt"}]]);
  assert.match(observed.text,/changed/);
  await prompt("补验", [doc("research","## 目录\n路径"),doc("report","## 结果\n通过"),rec({action:"verify",index:1,evidence:observed.text})]);
  const { taskId } = list()[0];
  const accept = rec({action:"accept"});
  const proceed = '继续处理归档冲突（尚未批准写入）';
  answers.push(proceed, "暂缓");
  const [deferred] = await prompt("确认", [accept]);
  assert.match(deferred.text,/未归档/);
  assert.equal(list()[0].status, 'acceptance_pending');
  answers.push(proceed, "合并为一页", "验收并结项并应用以上变更");
  const [approved] = await prompt("归档", [accept]);
  const actions = approved.text.split("\n").slice(1).map(line => {
    const {taskId:id,...a} = JSON.parse(line);
    assert.equal(id, taskId);
    if (a.action === "create") a.body = "## 本地验证\n" + a.type;
    return a;
  });
  assert.ok(actions.some(a=>a.sourceDocs.length === 2),approved.text);
  const [missing] = await prompt("遗漏来源", [["wiki_task_close_apply",{taskId, actions:[{action:"skip"}]}]]);
  assert.match(missing.text,/缺少来源/);
  answers.push(true); // 非 Git 工作区须人工核对交付
  const [closed] = await prompt("应用", [["wiki_task_close_apply",{taskId, actions}]]);
  assert.equal(closed.error,false,closed.text);
  assert.equal(closed.details.promotedTo.length,2);
  assert.ok(existsSync(join(root,closed.details.archivedTo)));
});

test("方案自由输入同文不是审批", async t => {
  const { prompt, answers } = await fixture(t);
  await prompt("/plan 反馈");
  await prompt("保存", [["plan_document", { kind: "design", content: "# 原文" }]]);
  for (const text of ["解释一下", "确认方案并编写实施计划"]) {
    answers.push({ text });
    const [reply] = await prompt("查看", [["plan_record", { action: "request_design", scope: "交互" }]]);
    assert.ok(reply.text.includes(text));
    assert.equal(list()[0].status, "design_pending");
  }
});

test("增补保留未知项，用户接受遗留不改变技术结果", async t => {
  const { prompt, answers } = await fixture(t);
  await prompt("/plan 观察");
  const rec = args => ["plan_record", args];
  await prompt("提交", [rec({ action: "propose", lightweight: true, scope: "本地验证", milestones: ["菜单", "重启", "分支"] })]);
  await prompt("开始执行", [rec({ action: "verify", results: [{index: 1, evidence: "可以看到"}, {index: 2, evidence: "未询问", outcome: "unverified"}, {index: 3, evidence: "仅看到两个目录", outcome: "failed"}] }), rec({action: "replan"})]);
  assert.equal(list()[0].status, 'plan_drafting');
  await prompt('补充计划', [['plan_document', {kind:'plan', content:validPlan('补丁验证', ['补丁'])}]]);
  const [patch] = await prompt("补丁", [rec({action: "propose", scope: "补丁验证", milestones: ["补丁"], affected: [], impactReason:'单独新增补丁，原三项观察不变'})]);
  assert.equal(patch.error, false, patch.text);
  await prompt("按计划执行", [rec({action: "verify", index: 1, evidence: "补丁通过"})]);
  assert.equal(list()[0].status, "executing");
  answers.push("接受以上遗留并结项（不计为通过）");
  await prompt("核对", [rec({action: "accept", gapNotes:{重启:'重启结果未知，待询问',分支:'目录不齐，补全后复查'}})]);
  const archived = list(true)[0];
  assert.deepEqual(archived.acceptedGaps, ["重启", "分支"]);
  assert.equal(archived.milestones[2].evidence, undefined);
  assert.equal(archived.milestones[3].outcome, "failed");
});
for (const mode of ["dialog", "command", "input"]) test(`阶段压缩：${mode} 先压缩后续接，计划与执行独立`, async (t) => {
  const { s, prompt, answers, notes } = await fixture(t, false, undefined, { keepRecentTokens: 30 });
  const order = [];
  s.subscribe(e => {
    if (e.type === "compaction_start") order.push("start");
    if (e.type === "compaction_end") order.push(e.result ? "end" : e.errorMessage);
    if (e.type === "tool_execution_end") order.push(e.toolName);
  });
  await prompt("/plan 测试阶段压缩");
  await prompt("调研".repeat(150));
  const design = ["plan_document", { kind: "design", content: "# 设计" }];
  const plan = ["plan_document", { kind: "plan", content: validPlan("计划") }];
  await prompt("保存", [design]);
  order.length = 0;
  const dialog = mode === "dialog";
  if (dialog) answers.push("确认方案并编写实施计划");
  answers.push("稍后评审");
  const confirmation = ["plan_record", { action: "request_design", scope: "新设计" }];
  const out = await prompt(dialog ? "评审" : mode === "command" ? "/plan approve" : "确认方案", [
    ...(dialog ? [confirmation] : []), write, guidePlan, plan, propose,
  ]);
  assert.deepEqual(order, [...(dialog ? ["plan_record"] : []), "start", "end", "write", "plan_guide", "plan_document", "plan_record"]);
  assert.equal(out.at(-4).error, true);
  const planning = s.sessionManager.getBranch().findLast(e => e.message?.role === "user");
  assert.match(JSON.stringify(planning.message.content), /propose 必须提供 scope/);
  assert.equal(list()[0].status, "approval_pending");
  order.length = 0;
  if (dialog) answers.push("确认并执行");
  const execute = ["plan_record", { action: "request_execution", scope: "仅写入测试文件" }];
  const result = await prompt(dialog ? "核对" : mode === "command" ? "/plan execute" : "按计划执行", [
    ...(dialog ? [execute] : []), write,
  ]);
  assert.deepEqual(order, [...(dialog ? ["plan_record"] : []), "start", "end", "write"]);
  assert.equal(result.at(-1).error, false);
  const branch = s.sessionManager.getBranch();
  assert.equal(branch.filter(e => e.type === "compaction").length, 2);
  if (dialog) {
    const index = branch.findLastIndex(e => e.type === "compaction");
    assert.equal(branch[index - 1].message.role, "toolResult");
    const continuation = branch.slice(index + 1).find(e => e.message?.role === "user");
    assert.match(JSON.stringify(continuation?.message.content), /仅写入测试文件/, JSON.stringify(branch.slice(index + 1).map(e => [e.type, e.message?.role, e.message?.content])));
  }
  order.length = 0;
  await prompt(`/plan resume ${list()[0].id}`);
  assert.ok((await prompt("检查恢复状态", [write]))[0].error);
  assert.equal((await prompt("开始执行", [write]))[0].error, false);
  assert.deepEqual(order, ["write", "write"]);
  answers.push("最近 7 天使用情况");
  await prompt("/plan doctor");
  assert.match(notes.at(-1), /成功 2，跳过 0/);
});

for (const mode of ["cancel", "error", "new-input", "switch"]) test(`阶段压缩：${mode} 时只在普通失败后续接`, async t => {
  const { s, prompt, notes, answers } = await fixture(t, false, undefined, { keepRecentTokens: 30 });
  await prompt("/plan 验证压缩中断");
  await prompt("资料".repeat(200));
  await prompt("保存设计", [["plan_document", { kind: "design", content: "# 初稿" }]]);
  answers.push(true, "稍后评审");
  await prompt("提交", [guidePlan, ["plan_document", { kind: "plan", direct: true, content: validPlan("计划") }], propose]);
  const stream = s.agent.streamFunction;
  const events = [];
  let replacement;
  s.subscribe(e => {
    if (e.type === "compaction_start" && mode === "cancel") s.abortCompaction();
    if (e.type === "compaction_end") {
      events.push(e.aborted ? "cancel" : e.result ? "ok" : "error");
      if (mode === "new-input") replacement = s.prompt("先不要执行，调整范围");
      if (mode === "switch") replacement = s.prompt("/plan pause");
    }
    if (e.type === "agent_start") events.push("run");
  });
  s.agent.streamFunction = (...args) => {
    if (s.isCompacting && mode === "error") throw new Error("summary unavailable");
    return stream(...args);
  };
  const out = await prompt("/plan execute", mode === "error" ? [write] : []);
  await replacement;
  if (mode === "error") {
    assert.deepEqual(events, ["error", "run"]);
    assert.equal(out[0].error, false);
  } else {
    assert.deepEqual(events, mode === "new-input" ? ["ok", "run"] : mode === "cancel" ? ["cancel"] : ["ok"]);
    if (mode === "switch") await prompt(`/plan resume ${list()[0].id}`);
    const [after] = await prompt("检查权限", [write]);
    assert.ok(after.error, JSON.stringify(notes));
  }
});

const simple = { action:'propose', lightweight:true, scope:'只改本地按钮文案', validation:'打开设置并检查按钮' };
for (const strict of [true, false]) test(`路径授权警示、收紧与实际 Bash 权限一致：strict=${strict}`, async t => {
  const f = await fixture(t);
  await f.prompt('/plan 本地按钮');
  const grantSpec = strict ? {writeGlobs:['output.txt']} : {forbiddenPaths:['frozen/**'], allowBash:true};
  f.answers.push(strict ? '禁用 Bash 并确认执行' : '确认并执行');
  const rows = await f.prompt('实施', [['plan_record',{...simple,grantSpec}], write, ['bash',{command:'printf ok'}]]);
  assert.deepEqual(rows.map(r => r.error), [false, false, strict], JSON.stringify(rows));
  assert.match(f.panels.at(-1), /路径拦截仅覆盖文件工具，Bash 仍开放/);
  assert.match(f.panels.at(-1), /禁用 Bash 并确认执行/);
  assert.deepEqual(list()[0].grantSpec, {...grantSpec, allowBash:!strict});
  await f.prompt('/plan show');
  const summary = f.notes.at(-1);
  assert.match(summary, /本次可执行范围：只改本地按钮文案/);
  if (strict) {
    assert.match(summary, /Bash：禁止/);
    assert.doesNotMatch(summary, /Bash 仍开放/);
  } else assert.match(summary, /路径拦截仅覆盖文件工具，Bash 仍开放/);
});

test('换范围取消不恢复旧权，F6 收紧只作用于展示过的候选授权', async t => {
  const f = await fixture(t);
  await f.prompt('/plan 按钮');
  f.answers.push('确认并执行', '暂不执行');
  const initial = { ...simple, grantSpec:{writeGlobs:['output.txt']} };
  const rows = await f.prompt('执行', [['plan_record',initial], ['plan_record',{action:'request_execution',replaceScope:true,scope:'切换范围',grantSpec:{forbiddenPaths:['x']}}], write]);
  assert.deepEqual(rows.map(r => r.error), [false,false,true], JSON.stringify(rows));
  assert.equal(list()[0].scope, undefined);
  const p = list()[0];
  save({...p,scope:'仅测试',grantSpec:initial.grantSpec});
  await f.prompt(`/plan resume ${p.id}`);
  f.answers.push('禁用 Bash 并确认执行');
  await f.pressF6();
  assert.deepEqual(list()[0].grantSpec,{writeGlobs:['output.txt'],allowBash:false});
  assert.equal((await f.prompt('验证', [['bash',{command:'printf ok'}]]))[0].error,true);
});

test('单条和批量 verify 区分证据来源，自述不能记为通过，复验清除旧来源', async t => {
  const f = await fixture(t);
  const rec = params => ['plan_record',params];
  await f.prompt('/plan 验证结果');
  f.answers.push('确认并执行');
  const results = [
    {index:2,evidence:'检查调用方',evidenceType:'inspection'},
    {index:3,evidence:'用户已核对',evidenceType:'user_confirmed'},
    {index:4,evidence:'已完成',evidenceType:'self_report',outcome:'passed'},
  ];
  const rows = await f.prompt('实施', [rec({action:'propose',lightweight:true,scope:'本地测试',milestones:['单测','调用方','核对','集成']}),
    rec({action:'verify',index:1,evidence:'12 passed',evidenceType:'tool_output',toolRef:'npm test'}),rec({action:'verify',results})]);
  assert.deepEqual(rows.map(r=>r.error),[false,false,false],JSON.stringify(rows));
  const p = list()[0];
  assert.equal(p.status,'executing');
  assert.deepEqual(p.milestones.map(m=>m.evidenceType),['tool_output','inspection','user_confirmed','self_report']);
  assert.equal(p.milestones[0].toolRef,'npm test');
  assert.equal(p.milestones[3].outcome,'unverified');
  assert.equal(p.milestones[3].evidence,undefined);
  const [invalid, missing] = await f.prompt('验收', [rec({action:'verify',results,toolRef:'错误位置'}),rec({action:'accept'})]);
  assert.equal(invalid.error,true);
  assert.match(missing.text,/gapNotes/);
  f.answers.push('回到执行模式补充验证');
  await f.prompt('核对', [rec({action:'accept',gapNotes:{集成:'待联调'}})]);
  const panel = f.panels.at(-1);
  for (const line of ['3/4 已验证','工具输出','npm test','检查记录','用户确认','模型自述 self_report，待补证或人工确认','接受以上遗留']) assert.ok(panel.includes(line),panel);
  assert.doesNotMatch(panel,/✓ 已完成/);
  await f.prompt('复验',[rec({action:'verify',results:[{index:1,evidence:'重新运行'},{index:4,evidence:'联调通过',evidenceType:'tool_output',toolRef:'集成测试'}]})]);
  const verified = list()[0];
  assert.equal(verified.status,'acceptance_pending');
  assert.equal(verified.milestones[0].evidenceType,undefined);
  assert.equal(verified.milestones[0].toolRef,undefined);
  assert.equal(verified.milestones[3].toolRef,'集成测试');
});

test('局部修复无正文一次授权，空白会话恢复显示有效决定、遗留与只读原因', async t => {
  const first = await fixture(t);
  await first.prompt('/plan fix 修正按钮文案');
  first.answers.push('确认并执行');
  const result = await first.prompt('实施', [
    ['plan_record', { action: 'checkpoint', decisions: ['保留按钮布局'] }], ['plan_record', simple], write,
  ]);
  assert.deepEqual(result.map(r => r.error), [false, false, false], JSON.stringify(result));
  const p = list()[0];
  assert.equal(p.workflow, 'bugfix');
  assert.deepEqual(p.documents, {});
  assert.equal(first.panels.filter(v => v.includes('确认并执行')).length, 1);
  const next = await fixture(t, false, first.tmp);
  await next.prompt(`/plan resume ${p.id}`);
  const text = next.notes.at(-1);
  for (const line of ['目标：修正按钮文案', '已定：保留按钮布局', '当前只读', '已验证 0/1', '下一步：核对范围']) assert.ok(text.includes(line), text);
  assert.doesNotMatch(text, /本次可执行范围/);
  assert.equal((await next.prompt('写入', [write]))[0].error, true);
});

for (const entry of ['tool', 'F6', 'done']) test(`仅确认设计后只读停止，主动结项才验收：${entry}`, async t => {
  const f = await fixture(t);
  await f.prompt('/plan 仅交付设计');
  f.answers.push('确认本次设计');
  const [saved] = await f.prompt('保存', [['plan_document', {kind:'design', content:'# 设计', ...(entry === 'tool' ? {scope:'只读设计'} : {})}]]);
  if (entry === 'done') await f.prompt('/plan done');
  if (entry === 'F6') await f.pressF6();
  if (entry === 'tool') assert.match(saved.text, /设计已确认，未实施/);
  const p = list()[0];
  assert.equal(p.status, 'acceptance_pending');
  assert.equal(p.reviews.at(-1).stage, 'design');
  assert.equal(p.hasExecuted, undefined);
  assert.deepEqual(p.milestones, []);
  assert.deepEqual(Object.keys(p.documents), ['design']);
  assert.equal(f.panels.length, 1);
  assert.doesNotMatch(instructions(p, false), /Code Review|全部里程碑/);
  const blocked = await f.prompt('继续', [write, ['plan_document',{kind:'plan',content:'# 计划'}], ['plan_record', {action:'propose',scope:'实施',milestones:['开发']}]]);
  assert.deepEqual(blocked.map(r => r.error), [true,true,true]);
  const next = await fixture(t, false, f.tmp);
  await next.prompt(`/plan resume ${p.id}`);
  assert.match(next.notes.at(-1), /设计已确认，未实施/);
  next.answers.push('验收并结项并应用以上变更');
  await next.prompt('/plan done', [['plan_record', {action:'accept'}]]);
  assert.match(next.panels.at(-1), /设计已确认，未实施/);
  assert.doesNotMatch(next.panels.at(-1), /代码验收|纯调研|里程碑 0\/0/);
  assert.equal(list(true)[0].status, 'completed');
});

test('已交付设计可明确继续写计划，不重复审批；改稿后必须重审', async t => {
  const f = await fixture(t);
  await f.prompt('/plan 设计交付');
  f.answers.push('确认本次设计');
  await f.prompt('保存', [['plan_document', {kind:'design', content:'# 设计', scope:'设计'}]]);
  await f.prompt('/plan approve');
  assert.equal(list()[0].status, 'plan_drafting');
  assert.equal(list()[0].reviews.length, 1);
  await f.prompt('修改', [['plan_document',{kind:'design',section:'范围',content:'修订'}]]);
  assert.equal(list()[0].status, 'design_pending');
});

test('无 UI 不模拟设计确认；实施修订和拆分责任不能仅确认设计', async t => {
  const f = await fixture(t);
  await f.prompt('/plan 设计交付');
  const mock = t.mock.method(f.s.extensionRunner, 'hasUI', () => false);
  await f.prompt('交付', [['plan_document',{kind:'design',content:'# 设计',scope:'只交付设计'}]]);
  await f.prompt('/plan done');
  mock.mock.restore();
  const p = list()[0];
  assert.equal(p.status, 'design_pending');
  assert.equal(f.panels.length, 0);
  for (const fields of [{hasExecuted:true}, {milestones:[{name:'开发'}]}, {documents:{...p.documents, plan:'plan.md'}}, {workstreams:[{title:'子项',goal:'交付'}]}]) {
    save({...p,...fields});
    await f.prompt(`/plan resume ${p.id}`);
    f.answers.push('暂不继续');
    await f.prompt('/plan done');
    assert.doesNotMatch(f.panels.at(-1), /确认本次设计/);
    assert.equal(list()[0].status, 'design_pending');
  }
});

test('逐题取消后保留首答，同轮不重问，继续只问未答项', async t => {
  const { prompt, answers, panels } = await fixture(t);
  await prompt('/plan 选择展示范围');
  const prompts = ['显示', '时间'].map(question => ({question, options:['全部','部分']}));
  answers.push('全部', undefined);
  const again = ['plan_record', {action:'ask', ...prompts[1]}];
  const before = panels.length;
  const out = await prompt('选择', [['plan_record',{action:'ask', prompts}], again]);
  assert.match(out[0].text, /未答问题已保留/);
  assert.equal(out[1].error, true);
  assert.equal(panels.length, before + 2);
  assert.deepEqual(list()[0].decisions, ['显示：全部']);
  assert.deepEqual(list()[0].questions, ['时间（全部 / 部分）']);
  answers.push('部分');
  await prompt('继续', [again]);
  assert.deepEqual(list()[0].questions, []);
  assert.equal(panels.length, before + 3);
});

test('设计暂缓后同轮保存不催重新确认', async t => {
  const {prompt,answers,panels} = await fixture(t);
  await prompt('/plan 保存设计');
  answers.push('暂不继续');
  const [deferred,saved] = await prompt('保存', [
    ['plan_document',{kind:'design',content:'# 初稿',scope:'标题'}],
    ['plan_document',{kind:'design',section:'说明',content:'补充说明',scope:'标题'}],
  ]);
  assert.match(deferred.text,/暂不继续/);
  assert.match(saved.text,/本轮不再追问/);
  assert.doesNotMatch(saved.text,/request_design/);
  assert.equal(panels.filter(p=>p.includes('确认方案并编写实施计划')).length,1);
});

test('简案具体反馈后同轮可提交修订，空反馈不再弹窗', async t => {
  const { prompt, answers, panels } = await fixture(t);
  await prompt('/plan 调整按钮');
  const call = ['plan_record', simple];
  answers.push('调整方案', undefined);
  await prompt('先看看', [call, call]);
  assert.equal(panels.filter(p=>p.includes(simple.validation)).length, 1);
  answers.push('调整方案', {text:'改成保存'}, '确认并执行');
  const out = await prompt('继续', [call, ['plan_record', {...simple,scope:'按钮文字改成保存'}], write]);
  assert.match(out[0].text,/改成保存/);
  assert.deepEqual(out.map(r=>r.error), [false,false,false], JSON.stringify(out));
  assert.match(panels.at(-1), /按钮文字改成保存/);
});

test('简案一次确认、复用目标验收，换 L3 范围先撤权', async t => {
  const {prompt, answers, panels} = await fixture(t);
  await prompt('/plan 修改按钮文案');
  answers.push('确认并执行');
  const out = await prompt('提交', [['plan_record', simple], write]);
  assert.deepEqual(out.map(r=>r.error), [false,false], JSON.stringify(out));
  assert.match(out[0].text, /index:1/);
  assert.equal(panels.filter(p=>p.includes(simple.validation)).length,1);
  const p = list()[0];
  assert.deepEqual(p.documents, {});
  assert.deepEqual(p.milestones.map(m=>m.name), [p.goal]);
  const blocked = await prompt('换范围', [['plan_record', {action:'request_execution', replaceScope:true, scope:'预算调用', grantSpec:{externalPolicy:'budgeted'}}], write]);
  assert.match(blocked[0].text, /L3/);
  assert.deepEqual(blocked.map(r=>r.error),[true,true]);
  answers.push('确认并执行');
  const resumed = await prompt('恢复',[['plan_record',{action:'request_execution',scope:simple.scope}], ['plan_record',{action:'verify',index:1,evidence:'文案已核对'}]]);
  assert.deepEqual(resumed.map(r=>r.error),[false,false]);
  answers.push('验收并结项并应用以上变更');
  await prompt('验收',[['plan_record',{action:'accept'}]]);
  assert.equal(list(true)[0].milestones[0].evidence,'文案已核对');
});

test('简案缺验证和旧清单恢复申请 L3 均不能执行', async t => {
  const {prompt, panels} = await fixture(t);
  await prompt('/plan 修改按钮');
  const results = await prompt('检查', [
    ['plan_record',{...simple, validation:''}],
    ['plan_record',{action:'propose',lightweight:true,milestones:['验证']}],
    ['plan_record',{action:'request_execution',scope:'外部调用',grantSpec:{externalPolicy:'budgeted'}}], write]);
  assert.deepEqual(results.map(r=>r.error),[true,false,true,true]);
  assert.match(results[2].text,/L3/);
  assert.ok(!panels.some(p=>p.includes('外部调用')));
});

test('旧简案的 L3 范围在 F6、命令和自然语言确认时均不授权', async t => {
  const {prompt, pressF6, notes, panels} = await fixture(t);
  await prompt('/plan 旧清单');
  const p = list()[0];
  save({...p, status:'approval_pending', milestones:[{name:'检查'}], scope:'外发', grantSpec:{externalPolicy:'budgeted'}});
  await prompt('/plan resume ' + p.id);
  await pressF6();
  await prompt('/plan execute');
  await prompt('按计划执行');
  assert.ok(notes.filter(n=>n.includes('L3 范围')).length >= 3, JSON.stringify(notes));
  assert.ok(!panels.some(panel=>panel.includes('确认计划并执行')));
  assert.equal((await prompt('检查权限',[write]))[0].error,true);
  assert.equal(list()[0].status,'approval_pending');
});

test('独立计划无需跳过设计确认，步骤重议仍写计划', async t => {
  const {prompt, answers, panels} = await fixture(t);
  await prompt('/plan 成熟功能');
  const doc = ['plan_document',{kind:'plan',standalone:true,content:validPlan()}];
  answers.push('确认计划并执行');
  const out = await prompt('开发',[doc,propose,write]);
  assert.deepEqual(out.map(r=>r.error),[false,false,false],JSON.stringify(out));
  assert.ok(!panels.some(p=>p.includes('直接编写实施计划')));
  assert.equal(list()[0].documents.design,undefined);
  await prompt('调整步骤',[['plan_record',{action:'replan',target:'plan'}]]);
  assert.equal(list()[0].status,'plan_drafting');
  assert.equal((await prompt('重新简写',[doc]))[0].error,true);
});

test('设计待审不能改走简案或独立计划', async t => {
  const {prompt} = await fixture(t);
  await prompt('/plan 变更权限');
  const out = await prompt('核对', [['plan_document',{kind:'design',content:'# 权限设计'}],['plan_record',simple],['plan_document',{kind:'plan',standalone:true,content:validPlan()}],write]);
  assert.deepEqual(out.map(r=>r.error),[false,true,true,true]);
  assert.equal(list()[0].status,'design_pending');
});

const propose = [
  "plan_record",
  { action: "propose", scope: "写入本地测试文件并验证，不外发", milestones: ["运行验证"] },
];
test("执行确认：先提交，取消不授权，确认后同轮实施，等待前置条件不重提", async (t) => {
  const { prompt, answers, cwd } = await fixture(t);
  const request = ["plan_record", { action: "request_execution", scope: "仅写入本地验证文件，不外发" }];
  await prompt("/plan 验证本地输出");
  assert.equal((await prompt("执行吧", [request]))[0].error, true);
  await prompt("准备", [["plan_record", { ...propose[1], lightweight: true }]]);
  for (const answer of [undefined, "暂不执行", "调整方案"]) {
    answers.push(answer);
    const out = await prompt("确认", [request, request, write]);
    assert.deepEqual(out.map((r) => r.error), [false, true, true]);
    assert.equal(list()[0].status, answer === '调整方案' ? 'planning' : 'approval_pending');
  }
  assert.equal(list()[0].scope, undefined);
  await prompt('调整后提交', [['plan_record', {action:'propose', lightweight:true, milestones:['运行验证']}]]);
  answers.push("确认并执行");
  const out = await prompt("请核对范围", [request, write, ["plan_record", { action: "checkpoint", next: "等待环境就绪" }]]);
  assert.deepEqual(out.map((r) => r.error), [false, false, false], JSON.stringify(out));
  assert.equal(readFileSync(join(cwd, "output.txt"), "utf8"), "changed");
  assert.equal(list()[0].status, "executing");
  assert.equal((await prompt("环境已就绪", [write]))[0].error, false);
  await prompt("/plan resume " + list()[0].id);
  assert.equal((await prompt("好的", [write]))[0].error, true);
  assert.equal((await prompt("按计划执行", [write]))[0].error, false);
});

test("确认设计只开放计划编写，暂缓计划评审不开放执行，确认计划直接执行", async (t) => {
  const { prompt, answers } = await fixture(t);
  await prompt("/plan 迁移数据");
  answers.push("确认方案并编写实施计划");
  const out = await prompt("准备方案", [
    ["plan_document", { kind: "design", content: "# 分批迁移" }],
    ["plan_record", { action: "request_design", scope: "分批迁移，保留原数据" }],
    guidePlan,
    ["plan_document", { kind: "plan", content: validPlan("迁移与验证") }], propose, write,
  ]);
  assert.deepEqual(out.map((r) => r.error), [false, false, false, false, false, true], JSON.stringify(out));
  answers.push("暂不执行");
  const checked = await prompt("核对里程碑", [["plan_record", { action: "request_execution", scope: "迁移测试数据" }], write]);
  assert.deepEqual(checked.map((r) => r.error), [false, true]);
  assert.equal(list()[0].status, "approval_pending");
  answers.push("确认并执行");
  const started = await prompt("批准执行", [["plan_record", { action: "request_execution", scope: "迁移测试数据" }], write]);
  assert.deepEqual(started.map((r) => r.error), [false, false]);
  assert.equal(list()[0].status, "executing");
});

test("doctor：区分命令、工具报错与权限拦截，不记录原文或改变授权", async (t) => {
  const { prompt, answers, notes, tmp, s } = await fixture(t);
  const secret = "private-diagnostic-sample";
  await prompt(`/plan ${secret}`);
  await prompt(`/plan execute ${secret}`);
  const [missing] = await prompt("检查", [
    ["plan_document", { kind: "design", section: "不存在的章节" }], write,
    ["plan_record", { action: "propose", lightweight: true, milestones: [secret] }],
  ]);
  assert.match(missing.text, /找不到章节/);
  answers.push("分析当前会话");
  await prompt("/plan doctor");
  assert.match(notes.at(-1), /结果 2，错误返回 1/);
  answers.push("高频错误与拦截");
  await prompt("/plan doctor");
  assert.match(notes.at(-1), /命令附带文字/);
  assert.match(notes.at(-1), /章节不存在/);
  assert.match(notes.at(-1), /只读限制/);
  answers.push("确认并执行");
  await prompt("执行准备", [["plan_record", { action: "request_execution", scope: secret }]]);
  answers.push("最近 7 天使用情况");
  await prompt("/plan doctor");
  assert.match(notes.at(-1), /授权 1 次/);
  const dir = join(tmp, "agent", "pi-plan", "logs");
  const raw = readdirSync(dir).map(f => readFileSync(join(dir, f), "utf8")).join("");
  assert.ok(!raw.includes(secret) && !raw.includes(tmp));
  const rows = raw.trim().split("\n").map(line => JSON.parse(line));
  assert.ok(rows.every(row => row.session === s.sessionManager.getSessionId() && row.version && row.plan === list()[0].id));
  assert.ok(rows.some(row => row.event === "state" && row.action === "规划中" && row.status === "待确认"));
  assert.ok(rows.some(row => row.event === "authorization" && row.action === "dialog"));
  assert.equal((await prompt("继续", [write]))[0].error, false);
});

test("日志目录不可写时提示一次，不中断规划", async (t) => {
  const { prompt, tmp, notes } = await fixture(t);
  const dir = join(tmp, "agent", "pi-plan");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "logs"), "occupied");
  await prompt("/plan 验证日志不可写",  [["plan_record", { ...propose[1], lightweight: true }]]);
  assert.equal(list()[0].status, "approval_pending");
  assert.equal(notes.filter(n => n.includes("诊断日志写入失败")).length, 1);
});

test("独立的执行短语才授权", () => {
  for (const text of ["开始吧", "执行", "执行吧！", "按计划执行"]) assert.ok(explicit({ source: "interactive", text }));
  for (const text of ["确认", "好的", "不要执行吧", "按计划执行，但不写库"]) assert.ok(!explicit({ source: "interactive", text }));
});

test("阶段职责：按阶段裁剪指令，同一目标和决定贯穿设计、计划、执行和验收", async (t) => {
  const { prompt } = await fixture(t);
  await prompt("/plan 导出兼容旧编码");
  const p = { ...list()[0], decisions: ["旧编码保留原值"] };
  const planning = instructions(p, false);
  const deepPlanning = instructions({ ...p, depth: "deep" }, false);
  const drafting = instructions({ ...p, status: "plan_drafting" }, false);
  const deepDrafting = instructions({ ...p, status: "plan_drafting", depth: "deep" }, false);
  const executing = instructions({ ...p, status: "executing" }, true);
  const accepting = instructions({ ...p, status: "acceptance_pending" }, false);
  for (const text of [planning, deepPlanning, drafting, deepDrafting, executing, accepting]) {
    assert.match(text, /导出兼容旧编码/);
    assert.match(text, /旧编码保留原值/);
  }
  assert.match(planning, /有明确选项用 plan_record ask/);
  assert.ok(!planning.includes(designReview));
  assert.ok(deepPlanning.includes(designReview));
  assert.match(planning, /lightweight:true.*validation/);
  assert.match(planning, /standalone:true/);
  assert.ok(!planning.includes(planReview));
  assert.doesNotMatch(planning, /确认计划并执行/);
  assert.match(deepPlanning, /多方案对比取舍/);
  assert.match(deepPlanning, /独立评审方案/);
  assert.ok(drafting.includes(planReview));
  assert.ok(!drafting.includes(designReview));
  assert.match(drafting, /审核通过即直接进入执行模式/);
  assert.match(deepDrafting, /独立评审计划/);
  assert.doesNotMatch(deepDrafting, /多方案对比取舍/);
  assert.match(executing, /持续推进全部获准里程碑/);
  assert.match(executing, /request_execution\(replaceScope:true/);
  assert.ok(!executing.includes(designReview) && !executing.includes(planReview));
  assert.match(accepting, /只读规划/);
  assert.match(accepting, /不代用户验收/);
  assert.ok(!accepting.includes(designReview) && !accepting.includes(planReview));
  for (const text of [executing, accepting]) assert.match(text, /若发布后还需补订、迁移或配置.*上线运维说明/);
  assert.doesNotMatch(planning, /上线运维说明/);
});

test("request_design 与 propose 弹窗均可触发独立评审且不提前推进状态", async (t) => {
  const { modelRuntime, prompt, answers, panels } = await fixture(t);
  const requests = [];
  t.mock.method(modelRuntime, "complete", async (_model, request) => {
    requests.push(request);
    return {
      provider: "openai",
      model: "gpt-4o",
      usage: { input: 10, output: 20, totalTokens: 30, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: "text", text: "1. 阻断级问题（Blocking）：缺少回滚边界\n4. 评审结论：需修改后复审" }],
      stopReason: "stop",
    };
  });
  await prompt("/plan 评审弹窗测试");
  answers.push("独立评审方案");
  const out = await prompt("提交设计", [
    ["plan_document", { kind: "design", content: "# 初始设计" }],
    ["plan_record", { action: "request_design", scope: "核心取舍：沿用原表" }],
    write,
  ]);
  assert.deepEqual(out.map((r) => r.error), [false, false, true], JSON.stringify(out));
  assert.match(panels.at(-1), /独立评审方案/);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].systemPrompt.includes(designReview));
  assert.match(requests[0].systemPrompt, /阻断级问题（Blocking）/);
  assert.match(out[1].text, /独立评审结果（尚未确认方案，不编写实施计划）/);
  assert.match(out[1].text, /缺少回滚边界/);
  assert.equal(list()[0].status, "design_pending");

  await prompt("确认方案");
  assert.equal(list()[0].status, "plan_drafting");
  answers.push("独立评审计划");
  const planOut = await prompt("提交计划", [
    guidePlan,
    ["plan_document", { kind: "plan", content: validPlan("初始实施计划") }],
    propose,
    write,
  ]);
  assert.deepEqual(planOut.map((r) => r.error), [false, false, false, true], JSON.stringify(planOut));
  assert.match(panels.at(-1), /独立评审计划/);
  assert.equal(requests.length, 2);
  assert.ok(requests[1].systemPrompt.includes(designReview));
  assert.ok(requests[1].systemPrompt.includes(planReview));
  assert.match(planOut[2].text, /独立评审结果（尚未确认计划，保持只读，不授权执行）/);
  assert.equal(list()[0].status, "approval_pending");
  const pending = list()[0];
  answers.push('稍后评审');
  const [shown] = await prompt('重显', [['plan_record', {action:'propose'}]]);
  assert.equal(shown.error, false, shown.text);
  assert.equal(requests.length, 2);
  assert.deepEqual(list()[0], pending);
  assert.deepEqual(answers, []);
});
test("工程指南：从包目录按需读取，不写入规划正文或接受任意路径", async (t) => {
  const { s, prompt } = await fixture(t);
  await prompt("/plan 梳理工程契约");
  assert.ok(s.getActiveToolNames().includes("plan_guide"));
  const templates = ["refactoring", "integration", "feature", "business-change", "complex-business", "workflow-audit"];
  const [research, index, plan, invalid, traversal, misplaced, ...designs] = await prompt("读取指南", [
    ["plan_guide", { topics: ["research"] }],
    ["plan_guide", { topics: ["design"] }],
    ["plan_guide", { topics: ["plan"] }],
    ["plan_guide", { topics: ["../package.json"] }],
    ["plan_guide", { topics: ["design"], template: "../../README" }],
    ["plan_guide", { topics: ["research"], template: "feature" }],
    ...templates.map((template) => ["plan_guide", { topics: ["design"], template }]),
  ]);
  const asset = (name) => readFileSync(resolve(`${name}.md`), "utf8");
  assert.equal(research.text, asset("guides/research"));
  assert.match(research.text, /下一次正常业务会读取哪个值/);
  assert.match(index.text, /当前结果 → 后续正常操作 → 最终结果/);
  assert.equal(index.text, asset("guides/technical-design"));
  assert.equal(plan.text, [asset("guides/implementation-plan"), asset("templates/plan/implementation")].join("\n"));
  for (const result of [invalid, traversal, misplaced]) assert.equal(result.error, true);
  for (const [i, template] of templates.entries()) {
    assert.ok(index.text.includes(`\`${template}\``));
    const expected = [index.text, asset(`templates/design/${template}`)];
    if (["refactoring", "integration"].includes(template)) expected.push(asset(`examples/design/${template}`));
    assert.equal(designs[i].text, expected.join("\n"));
    const example = "售后异常单解决后退出待跟踪列表";
    assert.equal(designs[i].text.includes(example), template === "business-change");
    if (template === "business-change") {
      assert.match(designs[i].text, /只改详情展示.*导出不变/);
      assert.match(designs[i].text, /从列表解决，再补录物流.*两次消费后都没有待跟踪行/);
      assert.match(designs[i].text, /客服重开.*仅一条待跟踪记录/);
      assert.match(designs[i].text, /仅订阅创建的存量租户.*补订后.*更新事件/);
    }
  }
  assert.deepEqual(list()[0].documents, {});
  await prompt("/plan pause");
  assert.ok(!s.getActiveToolNames().includes("plan_guide"));
});
test("独立评审：改稿后只看新设计，重新提交后再评实施计划", async (t) => {
  const { prompt } = await fixture(t);
  const requests = [];
  const ctx = {
    model: { id: "test" },
    modelRegistry: {
      async complete(_model, request) {
        requests.push(request);
        return { content: [{ type: "text", text: "通过" }], stopReason: "stop" };
      },
    },
  };
  const check = () => review({ appendUsage() {} }, ctx, list()[0]);
  await prompt("/plan 简化导出服务");
  await prompt("形成方案", [["plan_document", { kind: "design", content: "# 导出服务" }]]);
  await prompt("/plan approve", [
    guidePlan,
    ["plan_document", { kind: "plan", content: validPlan("按旧方案接入队列") }], propose,
  ]);
  await check();
  assert.ok(requests[0].systemPrompt.includes(planReview));
  assert.match(requests[0].messages[0].content, /按旧方案接入队列/);
  await prompt("调整方案", [["plan_document", { kind: "design", section: "新决定", content: "移除队列" }]]);
  await check();
  assert.ok(requests[1].systemPrompt.includes(designReview));
  assert.ok(!requests[1].systemPrompt.includes(planReview));
  assert.match(requests[1].messages[0].content, /移除队列/);
  assert.doesNotMatch(requests[1].messages[0].content, /按旧方案接入队列/);
});

test("方案和计划分开确认；拒绝跳过、跨会话改稿后不能沿用旧批准", async (t) => {
  const first = await fixture(t);
  await first.prompt("/plan 调整权限升级规则");
  const design = ["plan_document", { kind: "design", content: "# 规则" }];
  const plan = ["plan_document", { kind: "plan", content: validPlan("变更路径") }];
  const early = await first.prompt("1A、2B", [plan, propose, design, ["plan_document", { ...plan[1], direct: true }]]);
  assert.deepEqual(early.map((r) => r.error), [true, true, false, true]);
  assert.equal(list()[0].documents.plan, undefined);
  first.answers.push("确认技术方案并编写实施计划");
  await first.prompt("/plan", [guidePlan, plan, propose]);
  assert.equal(list()[0].status, "approval_pending");
  await first.prompt("/plan approve");
  const second = await fixture(t, false, first.tmp);
  await second.prompt("/plan resume " + list()[0].id);
  const {documents} = list()[0];
  await second.prompt('范围改变', [['plan_record',{action:'replan',target:'design',next:'变更权限范围',docImpact:[{docPath:documents.design,sections:['范围']},{docPath:documents.plan,sections:['3. 分步骤改动']}]}]]);
  const changed = await second.prompt("更新技术方案", [
    ["plan_document", { kind: "design", section: "范围", content: "仅补缺失权限" }],
    ["plan_record", { ...propose[1], lightweight: true }],
  ]);
  assert.deepEqual(changed.map((r) => r.error), [false, true]);
  assert.equal(list()[0].status, "design_pending");
  await second.prompt("开始开发");
  assert.match(second.notes.at(-1), /确认技术方案/);
  assert.equal((await second.prompt("继续", [write]))[0].error, true);
  await second.prompt("/plan approve", [propose]);
  assert.equal(list()[0].status, "plan_drafting");
});

test("规划模式：读、保存、隔离写权限、恢复及验收", async (t) => {
  const { cwd, s, prompt, notes, answers } = await fixture(t);
  const baseline = s.getActiveToolNames().sort();
  writeFileSync(join(cwd, "input.txt"), "source");
  await prompt("/plan 调研功能");
  const a = list()[0];
  assert.ok(a, JSON.stringify(notes));
  const branch = s.sessionManager.getLeafId();
  const out = await prompt("调研", [
    ["read", { path: "input.txt" }],
    write,
    ["bash", { command: "pwd" }],
    [
      "plan_record",
      {
        action: "checkpoint",
        decisions: ["保留历史"],
        questions: ["兼容范围？"],
        next: "确认范围",
      },
    ],
    ["plan_document", { kind: "design", content: "# 依据\n\n## 范围\n\n旧值" }],
  ]);
  assert.deepEqual(
    out.map((v) => v.error),
    [false, true, false, false, false],
    JSON.stringify(out),
  );
  assert.equal(out[0].text, "source");
  assert.ok(!existsSync(join(cwd, "output.txt")));
  await prompt("/plan pause");
  assert.deepEqual(s.getActiveToolNames().sort(), baseline);
  await prompt("/plan resume " + a.id);
  assert.match(notes.at(-1), /兼容范围/);
  const saved = await prompt("仅新数据", [
    ["plan_document", { kind: "design", section: "范围", content: "新值" }],
    ["plan_record", { action: "checkpoint", questions: [] }],
  ]);
  assert.ok(
    saved.every((v) => !v.error),
    JSON.stringify(saved),
  );
  assert.match(
    readFileSync(list()[0].documents.design, "utf8"),
    /依据[\s\S]+新值/,
  );
  assert.equal(list()[0].status, "design_pending");
  const plan = ["plan_document", { kind: "plan", content: validPlan("实施路径") }];
  const blocked = await prompt("1A、2B", [plan, propose, write]);
  assert.deepEqual(blocked.map((r) => r.error), [true, true, true]);
  assert.equal(list()[0].documents.plan, undefined);
  await prompt("/plan execute");
  assert.equal(list()[0].status, "design_pending");
  await prompt("/plan pause");
  await prompt("/plan resume " + a.id);
  const drafting = await prompt("/plan approve", [propose, write, guidePlan, plan, propose]);
  assert.deepEqual(drafting.map((r) => r.error), [true, true, false, false, false], JSON.stringify(drafting));
  assert.equal(list()[0].status, "approval_pending");
  const ids = list().map((p) => p.id);
  await prompt("/plan execute 开始核验");
  assert.match(notes.at(-1), /请单独发送 \/plan execute/);
  assert.deepEqual(list().map((p) => p.id), ids);
  assert.equal(list()[0].status, "approval_pending");
  for (const [msg, source] of [
    ["同意", "interactive"],
    ["先不要开始开发", "interactive"],
    ["开始开发", "extension"],
    ["开始开发", "rpc"],
  ])
    assert.equal((await prompt(msg, [write], { source }))[0].error, true);
  await prompt("/plan approve");
  assert.equal(list()[0].status, "executing");
  assert.equal((await prompt("继续写入", [write]))[0].error, false);
  assert.equal(readFileSync(join(cwd, "output.txt"), "utf8"), "changed");
  await s.navigateTree(branch);
  assert.equal((await prompt("继续", [write]))[0].error, true);
  await prompt("/plan execute");
  const checked = await prompt("验证", [
    [
      "plan_record",
      { action: "verify", index: 1, evidence: "读取 output.txt 为 changed" },
    ],
    write,
  ]);
  assert.deepEqual(
    checked.map((v) => v.error),
    [false, true],
    JSON.stringify(checked),
  );
  answers.push("验收并结项并应用以上变更");
  await prompt("/plan done", [["plan_record", { action: "accept" }]]);
  assert.equal(list(true)[0].status, "completed");  assert.match(readFileSync(list(true)[0].documents.design, "utf8"), /新值/);
  assert.equal(list().length, 0);
});
test("对话确认设计只推进当前方案，不授权执行", async (t) => {
  const { prompt } = await fixture(t);
  await prompt("/plan 调整导出", [["plan_document", { kind: "design", content: "# 设计" }]]);
  for (const text of ["同意", "确认方案？", "确认方案，但先改范围", "不确认设计"]) await prompt(text);
  await prompt("确认设计", [], { source: "extension" });
  assert.equal(list()[0].status, "design_pending");
  const result = await prompt("确认方案", [write, guidePlan, ["plan_document", { kind: "plan", content: validPlan("实施") }], propose]);
  assert.deepEqual(result.map((r) => r.error), [true, false, false, false]);
  assert.equal(list()[0].status, "approval_pending");
});

test(
  "Wiki：带说明的确认命令和对话确认不切换规划，设计与计划共用任务",
  { skip: !existsSync("../pi-wiki/extensions/wiki/index.ts") },
  async (t) => {
    const { prompt, root } = await fixture(t, true);
    await prompt("/plan 调整导出", [
      ["plan_document", { kind: "design", content: "# 设计" }],
      ["plan_record", { action: "checkpoint", questions: ["范围？"] }],
    ]);
    const original = list()[0];
    await prompt("/plan approve 确认技术方案，编写实施计划");
    assert.deepEqual(list(), [original]);
    await prompt("仅新数据", [["plan_record", { action: "checkpoint", questions: [] }]]);
    await prompt("/plan approve\n确认设计");
    assert.equal(list()[0].status, "plan_drafting");
    await prompt("更新范围", [["plan_document", { kind: "design", section: "范围", content: "新数据" }]]);
    await prompt("确认设计", [guidePlan, ["plan_document", { kind: "plan", content: validPlan("实施") }], propose]);
    assert.equal(list().length, 1);
    const p = list()[0];
    assert.equal(p.id, original.id);
    assert.equal(p.status, "approval_pending");
    for (const kind of ["design", "plan"]) {
      assert.ok(p.documents[kind].startsWith(`workspace/active/${original.taskId}/`));
      assert.ok(existsSync(join(root, p.documents[kind])));
    }
  },
);

for (const separate of [true, false]) test(
  `Wiki：目标路径接续，${separate ? "独立计划" : "原计划章节"}评审不直接授权`,
  { skip: !existsSync("../pi-wiki/extensions/wiki/index.ts") },
  async (t) => {
    const { prompt, answers, root } = await fixture(t, true);
    answers.push("仅本次直接写入 Wiki");
    const [seed] = await prompt("已有技术方案", [["wiki_task_write", { taskName: "接口优化", docType: "design", content: "# 设计" }]]);
    const { taskId } = seed.details;
    answers.push("仅本次直接写入 Wiki");
    const [original] = await prompt("已有开发计划", [["wiki_task_write", { taskId, docType: "plan", content: "# 开发基线" }]]);
    const goal = `基于\`pi-wiki/workspace/active/${taskId}\`制定预发验证计划，评审后实施`;
    await prompt(`/plan ${goal}`);
    const id = list()[0].id;
    const pick = ["plan_wiki", { action: "pick" }];
    const plan = ["plan_document", { kind: "plan", section: "预发验证计划", direct: true, content: "先灰度并运行验证" }];
    answers.push(separate ? "单独保存为新文件" : "写入原文件的同名章节", "稍后评审");
    const results = await prompt("继续", [...(separate ? [pick] : []), plan, propose, write]);
    assert.ok(results.slice(0, -1).every(r => !r.error), JSON.stringify(results));
    assert.ok(results.at(-1).error);
    assert.deepEqual(answers, []);
    const [p] = list();
    assert.equal(p.id, id);
    assert.equal(p.goal, goal);
    assert.equal(p.taskId, taskId);
    assert.equal(p.status, "approval_pending");
    const path = separate ? `workspace/active/${taskId}/预发验证计划.md` : original.details.docPath;
    assert.equal(p.documents.plan, path);
    assert.match(readFileSync(join(root, path), "utf8"), /先灰度/);
    if (separate) {
      await prompt(`/plan resume ${id}`);
      const [edit, read] = await prompt("修订", [
        ["plan_document", { kind: "plan", intent: "revise", docPath:path, section: "预发验证计划", content: "先对账" }],
        ["plan_document", { kind: "plan" }],
      ]);
      assert.equal(edit.text, path);
      assert.match(read.text, /先对账/);
      assert.doesNotMatch(readFileSync(join(root, original.details.docPath), "utf8"), /先灰度|先对账/);
    }
    assert.match(readFileSync(join(root, original.details.docPath), "utf8"), /开发基线/);
  },
);

test(
  "Wiki：绑定 A、接续 B、同名新建 C，延迟结项只归档 B",
  { skip: !existsSync("../pi-wiki/extensions/wiki/index.ts") },
  async (t) => {
    const { prompt, notes, answers, root, s } = await fixture(t, true);
    const make = async (taskName) => {
      answers.push("仅本次直接写入 Wiki");
      return (
        await prompt("建任务", [
          [
            "wiki_task_write",
            { taskName, docType: "design", content: "# 原文" },
          ],
        ])
      )[0].details;
    };
    const b = await make("独立规划");
    const a = await make("原任务");
    assert.ok(a.ok && b.ok, JSON.stringify({ a, b }));
    const read = (path) => readFileSync(join(root, path), "utf8");
    const before = read(a.docPath);
    const bound = () =>
      s.sessionManager
        .getBranch()
        .findLast((e) => e.customType === "pi-wiki-task").data.taskId;
    assert.equal(bound(), a.taskId);
    await prompt("/plan 目标：简化`/voc/permissions/upgrades`接口设计并新增投诉权限");
    assert.equal(list()[0].storage, "wiki", JSON.stringify(notes));
    answers.push(true);
    const docs = await prompt("明确要求一起生成方案和计划", [
      [
        ["plan_document", { kind: "design", taskName: "独立规划", content: "# 新设计" }],
        guidePlan,
        ["plan_document", { kind: "plan", direct: true, content: validPlan("实施") }],
      ],
      [
        "wiki_task_write",
        { taskId: a.taskId, docType: "plan", content: "错误" },
      ],
    ]);
    assert.deepEqual(
      docs.map((d) => d.error),
      [false, false, false, true],
      JSON.stringify(docs),
    );
    const c = list()[0];
    assert.match(c.documents.design, /独立规划-技术方案\.md$/);
    assert.match(c.documents.plan, /独立规划-实施计划\.md$/);
    assert.notEqual(c.taskId, b.taskId);
    assert.notEqual(c.taskId, a.taskId);
    assert.ok(
      Object.values(c.documents).every((path) => path.includes(c.taskId)),
    );
    assert.equal(bound(), a.taskId);
    assert.match(read(c.documents.plan), /实施/);
    const wrongPick = await prompt("接续", [["plan_wiki", { action: "pick" }]]);
    assert.match(wrongPick[0].text, /\/plan wiki/);
    answers.push("核对 Wiki 关联（使用当前模型，只读）");
    const check = await prompt("/plan doctor", [["plan_wiki", { action: "check" }], ["plan_record", { action: "replan" }]]);
    assert.match(check[0].text, /任务及关联文档清单一致/);
    assert.match(check[1].text, /诊断期间/);
    const original = join(root, "workspace", "active", c.taskId);
    const moved = join(root, "moved");
    renameSync(original, moved);
    answers.push("核对 Wiki 关联（使用当前模型，只读）");
    const absent = await prompt("/plan doctor", [["plan_wiki", { action: "check" }]]);
    assert.match(absent[0].text, /原任务不在活跃列表/);
    assert.equal(list()[0].taskId, c.taskId);
    renameSync(moved, original);
    assert.equal(bound(), a.taskId);
    await prompt("/plan pause");
    answers.push(b.taskId);
    const picked = await prompt("/plan wiki", [
      ["plan_wiki", { action: "pick" }],
    ]);
    assert.equal(picked[0].error, false, JSON.stringify(picked));
    assert.equal(list()[0].status, "design_pending");
    const update = await prompt("/plan approve", [
      guidePlan,
      ["plan_document", { kind: "plan", content: validPlan("B 的计划") }],
      ["plan_document", { kind: "design" }],
    ]);
    assert.match(update[1].text, new RegExp(b.taskId));
    assert.match(update[2].text, /原文/);
    const apply = (target) => [
      "wiki_task_close_apply",
      { taskId: target, actions: [{ action: "skip", sourceDoc: b.docPath }] },
    ];
    const preview = ["plan_wiki", { action: "preview" }];
    answers.push(false);
    const deferred = await prompt("/plan done", [
      preview,
      apply(a.taskId),
      apply(b.taskId),
    ]);
    assert.deepEqual(
      deferred.map((v) => v.error),
      [false, true, true],
      JSON.stringify(deferred),
    );
    assert.match(read(b.docPath), /原文/);
    const other = ["wiki_task_close_preview", { taskId: `pi-wiki/workspace/active/${a.taskId}` }];
    for (const choice of [`仅处理指定任务：${a.taskId}`, `仅处理当前任务：${b.taskId}`, "两个都处理，先当前再指定，合并重复知识", undefined]) {
      answers.push(choice);
      const [scope, retry, blocked] = await prompt("完成并归档", [other, other, apply(a.taskId)]);
      assert.ok(scope.error && retry.error && blocked.error);
      assert.ok(scope.text.includes(choice ?? "已取消范围选择"), scope.text);
      assert.match(retry.text, /本轮已询问/);
      assert.equal(list()[0].taskId, b.taskId);
      assert.equal(list()[0].status, "completed");
      assert.equal(bound(), a.taskId);
    }
    answers.push(true);
    const done = await prompt("/plan done", [preview, apply(b.taskId)]);
    assert.deepEqual(
      done.map((v) => v.error),
      [false, false],
      JSON.stringify(done),
    );
    assert.equal(bound(), a.taskId);
    assert.equal(read(a.docPath), before);
    const sealed = list(true)[0];
    assert.equal(sealed.taskId, b.taskId);
    assert.match(read(sealed.documents.plan), /B 的计划/);
  },
);

test("旧版 Wiki 不能冒充可无绑定写入的版本", () => {
  assert.equal(
    capability({
      getAllTools: () => [
        {
          name: "wiki_task_write",
          parameters: { properties: { forceNew: {} } },
        },
      ],
    }),
    "legacy",
  );
});

test("取消保留待决，手填确认并执行仅记录答案，不开启写权限", async (t) => {
  const { prompt, answers } = await fixture(t);
  await prompt("/plan 测试普通问答");
  const ask = ["plan_record", { action: "ask", question: "按钮文案", options: ["继续", "返回"] }];
  answers.push(undefined);
  await prompt("选择文案", [ask]);
  assert.equal(list()[0].questions.length, 1);
  answers.push({ text: "确认并执行" });
  const [reply, blocked] = await prompt("填写文案", [ask, write]);
  assert.equal(reply.error, false, reply.text);
  assert.deepEqual(list()[0].questions, []);
  assert.deepEqual(list()[0].decisions, ["按钮文案：确认并执行"]);
  assert.equal(blocked.error, true);
});

test("同轮最多二次澄清，取消即止，超限延至下一轮", async (t) => {
  const { prompt, answers } = await fixture(t);
  await prompt("/plan 数据迁移");
  assert.match(instructions(list()[0], false), /每轮只问一个问题/);
  assert.match(instructions(list()[0], false), /架构级路线分歧/);
  const history = ["plan_record", { action: "ask", question: "历史数据怎么处理？", options: ["保留", "清理"] }];
  const route = ["plan_record", { action: "ask", question: "写入路线选哪个？", options: ["通过 Dubbo 接口（推荐）", "直连数据库"] }];
  const scope = ["plan_record", { action: "ask", question: "迁移哪些数据？", options: ["全部", "本月"] }];
  answers.push("保留", "通过 Dubbo 接口（推荐）", "本月");
  const out = await prompt("讨论", [history, route, scope]);
  assert.deepEqual(out.map((r) => r.error), [false, false, true]);
  assert.deepEqual(answers, ["本月"]);
  assert.deepEqual(list()[0].decisions, ["历史数据怎么处理？：保留", "写入路线选哪个？：通过 Dubbo 接口（推荐）"]);
  await prompt("继续", [scope]);
  assert.deepEqual(list()[0].decisions, [
    "历史数据怎么处理？：保留",
    "写入路线选哪个？：通过 Dubbo 接口（推荐）",
    "迁移哪些数据？：本月",
  ]);

  // 取消后本轮立刻停止，不再弹第二次
  answers.push(undefined);
  const cancelled = await prompt("取消测试", [scope, history]);
  assert.deepEqual(cancelled.map((r) => r.error), [false, true]);
});

test("新会话恢复已决和未决问题，变更范围暂停授权，保留验证结果", async (t) => {
  const first = await fixture(t);
  await first.prompt("/plan 从想法开始");
  first.answers.push("保留");
  await first.prompt("讨论", [
    [
      "plan_record",
      { action: "ask", question: "历史数据", options: ["保留", "清理"] },
    ],
    [
      "plan_record",
      {
        action: "checkpoint",
        questions: ["范围：全部或本月"],
        next: "确认范围",
      },
    ],
  ]);
  const id = list()[0].id;
  const second = await fixture(t, false, first.tmp);
  await second.prompt("/plan resume " + id);
  assert.match(second.notes.at(-1), /历史数据：保留[\s\S]+范围：全部或本月/);
  await second.prompt("本月", [
    [
      "plan_record",
      { action: "propose", lightweight: true, scope: "查证与导入", questions: [], milestones: ["查证", "导入"] },
    ],
  ]);
  const out = await second.prompt("开始开发", [
    ["plan_record", { action: "verify", index: 1, evidence: "核对现有字段" }],
    ["plan_record", { action: "replan", questions: ["是否新增列？"] }],
    write,
  ]);
  assert.deepEqual(
    out.map((v) => v.error),
    [false, false, true],
    JSON.stringify(out),
  );
  await second.prompt("调整", [
    [
      "plan_record",
      { action: "propose", lightweight: true, questions: [], milestones: ["查证", "修改原列"] },
    ],
  ]);
  assert.equal(list()[0].milestones[0].evidence, "核对现有字段");
  assert.equal((await second.prompt("同意", [write]))[0].error, true);
});

test(
  "Wiki 缺失时保留关联，禁止本地分叉",
  { skip: !existsSync("../pi-wiki/extensions/wiki/index.ts") },
  async (t) => {
    const first = await fixture(t, true);
    await first.prompt("/plan 持续推进");
    await first.prompt("保存", [
      ["plan_document", { kind: "research", content: "原调研结论" }],
    ]);
    const linked = list()[0];
    assert.ok(linked.taskId);
    const second = await fixture(t, false, first.tmp);
    await second.prompt("/plan resume " + linked.id);
    assert.match(second.notes.join("\n"), /Wiki 暂不可用/);
    const [failed] = await second.prompt("改稿", [
      ["plan_document", { kind: "design", content: "新设计" }],
    ]);
    assert.equal(failed.error, true);
    assert.deepEqual(list()[0], linked);
  },
);

test("转发、排队、引用及条件均不授权", () => {
  for (const e of [
    { streamingBehavior: "followUp" },
    { streamingBehavior: "steer" },
    { source: "extension" },
    { text: "“开始开发”" },
    { text: "如果通过就开始开发" },
  ])
    assert.equal(
      explicit({ source: "interactive", text: "开始开发", ...e }),
      false,
    );
});

test("记录接口：verify 批量与 decisionsAppend 去重", async (t) => {
  const { prompt, answers } = await fixture(t);
  await prompt("/plan 记录批量验证");
  const early = await prompt("未授权", [["plan_record", { action: "verify", index: 1, evidence: "x" }]]);
  assert.equal(early[0].error, true);
  await prompt("提交里程碑", [
    ["plan_record", { action: "propose", lightweight: true, milestones: ["查证", "改动"] }],
  ]);
  answers.push("确认并执行");
  const run = await prompt("核对范围", [
    ["plan_record", { action: "request_execution", scope: "仅写入本地临时文件" }],
    ["plan_record", { action: "checkpoint", decisionsAppend: ["A：理由"] }],
    ["plan_record", { action: "checkpoint", decisionsAppend: ["B：理由", "A：理由"] }],
  ]);
  assert.deepEqual(run.map((r) => r.error), [false, false, false], JSON.stringify(run));
  assert.deepEqual(list()[0].decisions, ["A：理由", "B：理由"]);
  const checked = await prompt("批量验证", [
    [
      "plan_record",
      {
        action: "verify",
        results: [
          { index: 1, evidence: "核对现有字段" },
          { index: 2, evidence: "读取 output.txt" },
        ],
      },
    ],
  ]);
  assert.equal(checked[0].error, false, checked[0].text);
  const p = list()[0];
  assert.equal(p.status, "acceptance_pending");
  assert.deepEqual(p.milestones.map((m) => m.evidence), ["核对现有字段", "读取 output.txt"]);
  assert.match(p.next, /plan_record accept/);
  const mixed = await prompt("互斥与非执行中", [
    ["plan_record", { action: "verify", index: 1, evidence: "x", results: [{ index: 1, evidence: "y" }] }],
    ["plan_record", { action: "verify", results: [{ index: 1, evidence: "y" }] }],
  ]);
  assert.equal(mixed[0].error, true);
  assert.match(mixed[0].text, /不要同时传/);
  assert.equal(mixed[1].error, true);
  assert.match(mixed[1].text, /仅在授权执行时/);
  const replaced = await prompt("全量替换", [["plan_record", { action: "checkpoint", decisions: ["C：理由"] }]]);
  assert.equal(replaced[0].error, false, replaced[0].text);
  assert.deepEqual(list()[0].decisions, ["C：理由"]);
});

async function multiPlanFixture(t) {
  const f = await fixture(t,true);
  const docs = {};
  let taskId;
  for (const [key,docType,title] of [['design','design'],['plan','plan'],['plan_2','plan','单独测试计划']]) {
    f.answers.push('仅本次直接写入 Wiki');
    const [r] = await f.prompt('准备文档',[['wiki_task_write',{...(taskId?{taskId}:{taskName:'A--B'}),docType,...(title?{title}:{}),content:'# 文档\n\n## 验收\n\n旧断言'}]]);
    assert.equal(r.error,false,r.text);
    taskId=r.details.taskId;
    docs[key]=r.details.docPath;
  }
  assert.match(docs.plan,/A--B-/);
  await f.prompt(`/plan 基于 workspace/active/${taskId} 调整规则`);
  const p=list()[0];
  Object.assign(p,{taskId,documents:{design:docs.design,plan:docs.plan_2},status:'acceptance_pending',hasExecuted:true,scope:'列表',designVersion:1,planDesignVersion:1,milestones:[{name:'列表',evidence:'旧断言通过'},{name:'导出',evidence:'导出通过'}]});
  save(p);
  await f.prompt(`/plan resume ${p.id}`);
  const rec=args=>['plan_record',args];
  return {f, p, docs, rec, taskId};
}

test('正式设计重议不得漏登记或漏写独立 Wiki 测试计划', async t => {
  const {f, docs, rec} = await multiPlanFixture(t);
  const revise = key => ['plan_document', {kind:key === 'design' ? 'design' : 'plan', intent:'revise', docPath:docs[key], section:'验收', content:'列表、导出按新规则验收'}];
  const impact = keys => rec({action:'checkpoint', docImpact:keys.map(key => ({docPath:docs[key],sections:['验收']}))});
  const submit = rec({action:'propose', affected:['列表'], milestones:['列表','导出'], scope:'核对新规则'});
  const initial = await f.prompt('重议', [rec({action:'replan',target:'design',next:'列表规则变化'}),write,impact(['design','plan']),revise('design')]);
  assert.deepEqual(initial.map(r => r.error),[false,true,false,true],JSON.stringify(initial));
  assert.ok(initial[3].text.includes(docs.plan_2));
  f.answers.push('确认方案并编写实施计划');
  const partial = await f.prompt('更新开发计划',[impact(['plan_2']),revise('design'),rec({action:'request_design',scope:'列表规则'}),revise('plan'),submit]);
  assert.deepEqual(partial.map(r => r.error),[false,false,false,false,true],JSON.stringify(partial));
  assert.equal(list()[0].planDesignVersion,1);
  assert.match(readFileSync(join(f.root,docs.plan_2),'utf8'),/旧断言/);
  f.answers.push('稍后评审');
  const complete = await f.prompt('同步测试计划',[revise('plan_2'),submit]);
  assert.ok(complete.every(r => !r.error),JSON.stringify(complete));
  assert.equal(list()[0].planDesignVersion,2);
  assert.equal(list()[0].status,'approval_pending');
});

test('Wiki 多文档按文件核销，断点恢复不沿用提前结果', async t => {
  const {f,p,docs,rec,taskId}=await multiPlanFixture(t);
  const sync=key=>['plan_document',{kind:key==='design'?'design':'plan',intent:'sync',docPath:docs[key],section:'验收',content:`新断言 ${key}`}];
  f.answers.push('确认并执行');
  const rows=await f.prompt('变更',[rec({action:'request_execution',scope:'列表'}),rec({action:'replan',target:'patch',next:'更新空态',affected:['列表'],docImpact:Object.values(docs).map(docPath=>({docPath,sections:['验收']}))}),sync('design'),rec({action:'verify',index:1,evidence:'提前'}),rec({action:'verify',index:2,evidence:'无关项通过'}),sync('plan')]);
  assert.deepEqual(rows.map(r=>r.error),[false,false,false,true,false,false],JSON.stringify(rows));
  assert.match(rows[3].text,/先同步/);
  assert.equal(list()[0].planDesignVersion,1);
  assert.equal(list()[0].documents.plan,docs.plan_2);
  assert.match(readFileSync(join(f.root,docs.plan),'utf8'),/新断言 plan/);
  assert.match(readFileSync(join(f.root,docs.plan_2),'utf8'),/旧断言/);
  await f.prompt(`/plan resume ${p.id}`);
  const [last,blocked]=await f.prompt('续办',[sync('plan_2'),rec({action:'accept'})]);
  assert.equal(last.error,false,last.text);
  assert.match(blocked.text,/待复验/);
  assert.equal(list()[0].planDesignVersion,2);
  assert.equal(list()[0].milestones[1].evidence,'无关项通过');
  assert.equal(readdirSync(join(f.root,'workspace','active',taskId)).filter(n=>n.endsWith('.md')).length,4);
  f.answers.push('确认并执行');
  const result=await f.prompt('复验',[rec({action:'request_execution',scope:'列表'}),rec({action:'verify',index:1,evidence:'新断言通过'})]);
  assert.ok(result.every(r=>!r.error), JSON.stringify(result));
  assert.equal(list()[0].status,'acceptance_pending');
});

test('本地批量同步中断不宣称成功，恢复后按最新断言复验', async t => {
  const f = await fixture(t);
  await f.prompt('/plan 本地章节');
  const p = list()[0];
  const {localDocument} = await import('../src/state.ts');
  await localDocument(p, 'plan', '# 计划\n## 范围\n旧范围\n## 断言\n旧断言');
  Object.assign(p,{status:'ready',scope:'仅列表',milestones:[{name:'列表',evidence:'历史'}]});
  save(p);
  await f.prompt(`/plan resume ${p.id}`);
  const path = p.documents.plan;
  const sections = [{section:'范围',content:'新范围'},{section:'断言',content:'新断言'}];
  const sync = ['plan_document',{intent:'sync',kind:'plan',sections}];
  await f.prompt('登记',[['plan_record',{action:'replan',target:'patch',next:'同步空态文案',affected:['列表'],docImpact:[{docPath:path,sections:['范围','断言']}]}]]);
  writeFileSync(path,'# 计划\n## 范围\n旧范围');
  const [failure] = await f.prompt('同步',[sync]);
  assert.match(failure.text,/找不到章节/);
  assert.ok(list()[0].changes[0].pending.length);
  writeFileSync(path,readFileSync(path,'utf8')+'\n## 断言\n旧断言');
  await f.prompt(`/plan resume ${p.id}`);
  const [success] = await f.prompt('重试',[sync]);
  assert.equal(success.error,false,success.text);
  assert.equal(list()[0].changes[0].pending.length,0);
  assert.equal((readFileSync(path,'utf8').match(/新范围/g)??[]).length,1);
  assert.equal(list()[0].milestones[0].evidence,undefined);
});

test('无关差异沿用不覆盖原证据，再变更需重新核对',async t=>{
  const f=await fixture(t);
  execFileSync('git',['init','-q'],{cwd:f.cwd});
  await f.prompt('/plan 沿用依据');
  const rec=args=>['plan_record',args];
  await f.prompt('提交',[rec({action:'propose',lightweight:true,scope:'本地',milestones:['列表','导出']})]);
  await f.prompt('开始执行',[rec({action:'verify',index:1,evidence:'原列表通过'})]);
  const before=list()[0].milestones[0].verifiedFingerprint;
  writeFileSync(join(f.cwd,'export.txt'),'v1');
  const [checked]=await f.prompt('核实',[rec({action:'verify',reuse:[{index:1,reason:'只改导出'}],index:2,evidence:'导出通过'})]);
  assert.equal(checked.error,false,checked.text);
  const m=list()[0].milestones[0];
  assert.equal(m.verifiedFingerprint,before);
  assert.notEqual(m.reuse.fingerprint,before);
  writeFileSync(join(f.cwd,'export.txt'),'v2');
  const [blocked]=await f.prompt('验收',[rec({action:'accept'})]);
  assert.match(blocked.text,/列表、导出/);
});

for (const outcome of ['failed','unverified']) test(`交付变化后 ${outcome} 观察必须重新核对`, async t => {
  const f = await fixture(t);
  execFileSync('git',['init','-q'],{cwd:f.cwd});
  const rec = args => ['plan_record',args];
  const accept = rec({action:'accept',gapNotes:{列表:'列表不可用，恢复后重试'}});
  await f.prompt('/plan 遗留基线');
  await f.prompt('提交',[rec({action:'propose',lightweight:true,scope:'列表',milestones:['列表']})]);
  await f.prompt('开始执行',[rec({action:'verify',index:1,evidence:'服务不可用',outcome})]);
  const original = list()[0].milestones[0].verifiedFingerprint;
  assert.ok(original);
  writeFileSync(join(f.cwd,'list.txt'),'fix');
  const count = f.panels.length;
  const [blocked] = await f.prompt('旧观察',[accept]);
  assert.match(blocked.text,/验证后代码已变/);
  assert.equal(f.panels.length,count);
  await f.prompt('复测',[rec({action:'verify',index:1,evidence:'复测服务仍不可用',outcome})]);
  assert.notEqual(list()[0].milestones[0].verifiedFingerprint,original);
  writeFileSync(join(f.cwd,'unrelated.txt'),'note');
  f.answers.push('接受以上遗留并结项（不计为通过）');
  const result = await f.prompt('核对说明',[rec({action:'verify',reuse:[{index:1,reason:'只改说明文件'}]}),accept]);
  assert.ok(result.every(r => !r.error),JSON.stringify(result));
  const [m] = list(true)[0].milestones;
  assert.equal(m.outcome,outcome);
  assert.equal(m.evidence,undefined);
  assert.equal(m.observation,'复测服务仍不可用');
  assert.equal(m.reuse.reason,'只改说明文件');
});

test('旧版重开观察、批量重复序号和显式遗留',async t=>{
  const f=await fixture(t);
  await f.prompt('/plan 旧记录');
  const p=list()[0];
  Object.assign(p,{status:'executing',scope:'仅复验',milestones:[{name:'列表',outcome:'unverified',observation:'旧结果通过'},{name:'导出',evidence:'保持通过'}]});
  save(p);
  await f.prompt(`/plan resume ${p.id}`);
  const rec=args=>['plan_record',args];
  const accept=rec({action:'accept',gapNotes:{列表:'列表未确认，恢复后联调'}});
  f.answers.push('确认并执行');
  const rows=await f.prompt('旧记录',[rec({action:'request_execution',scope:p.scope}),accept,rec({action:'verify',results:[{index:1,evidence:'A'},{index:1,evidence:'B'}]})]);
  assert.match(rows[1].text,/待复验/);
  assert.match(rows[2].text,/重复/);
  assert.equal(list()[0].milestones[0].observation,'旧结果通过');
  await f.prompt('恢复',[rec({action:'verify',index:1,evidence:'新结果'})]);
  assert.equal(list()[0].status,'acceptance_pending');
  f.answers.push('回到执行模式补充验证');
  await f.prompt('补验',[accept]);
  await f.prompt('未验证',[rec({action:'verify',index:1,outcome:'unverified',evidence:'环境中断'})]);
  assert.equal(list()[0].milestones[0].outcomeSource,'verify');
  f.answers.push('接受以上遗留并结项（不计为通过）');
  await f.prompt('结项',[accept]);
  assert.doesNotMatch(f.panels.at(-1),/通过代码验收|在网页中查看|开启下一轮/);
  assert.deepEqual(list(true)[0].acceptedGaps,['列表']);
});

for (const route of ['反馈','补验']) for (const confirm of [true,false]) test(`恢复${route}授权保留白名单，确认=${confirm}`, async t => {
  const f = await fixture(t);
  await f.prompt('/plan 授权恢复');
  const p = list()[0];
  Object.assign(p,{status:'acceptance_pending',scope:'仅改 output.txt',grantSpec:{writeGlobs:['output.txt']},hasExecuted:true,milestones:[{name:'列表',evidence:'原结果'}]});
  save(p);
  await f.prompt(`/plan resume ${p.id}`);
  if (route === '反馈') f.answers.push('提出修改意见并补修',{text:'空态未更新'});
  else f.answers.push('回到执行模式补充验证');
  f.answers.push(confirm ? '确认并执行' : '暂不执行');
  const rows = await f.prompt('核对授权',[['plan_record',{action:'accept'}],write,['write',{path:'other.txt',content:'blocked'}]]);
  assert.deepEqual(rows.map(r=>r.error),[false,!confirm,true],JSON.stringify(rows));
  assert.equal(existsSync(join(f.cwd,'other.txt')),false);
  assert.equal(existsSync(join(f.cwd,'output.txt')),confirm);
  if (route === '反馈' && confirm) {
    const [bad,good] = await f.prompt('核对影响',[['plan_record',{action:'verify',index:1,evidence:'遗漏影响'}],['plan_record',{action:'verify',affected:['列表'],index:1,evidence:'空态已更新'}]]);
    assert.equal(bad.error,true);
    assert.equal(good.error,false,good.text);
  }
});

for (const method of ['F6','approve','request_execution','auto']) test(`全通过计划修订 ${method} 仅确认不授权`,async t=>{
  const f=await fixture(t);
  await f.prompt('/plan 计划顺序');
  const p=list()[0];
  Object.assign(p,{status:'plan_ready',revised:true,hasExecuted:true,milestones:[{name:'列表',evidence:'原结果'}]});
  save(p);
  await f.prompt(`/plan resume ${p.id}`);
  f.answers.push(method==='auto'?'确认计划并执行':'稍后评审');
  const [result]=await f.prompt('调整顺序',[['plan_record',{action:'propose',scope:'仅列表',affected:[],impactReason:'只调整文档顺序',milestones:['列表']}]]);
  assert.equal(result.error,false,result.text);
  if(method==='F6'){ f.answers.push('确认计划并执行'); await f.pressF6(); }
  if(method==='approve') await f.prompt('/plan approve');
  if(method==='request_execution'){f.answers.push('确认并执行');await f.prompt('确认',[['plan_record',{action:method,scope:'仅列表'}]]);}
  assert.equal(list()[0].status,'acceptance_pending');
  assert.equal(list()[0].milestones[0].evidence,'原结果');
  assert.equal((await f.prompt('检查权限',[write]))[0].error,true);
});

test("待验收结项：accept 回退执行与暂不结项", async (t) => {
  const { prompt, answers } = await fixture(t);
  await prompt("/plan 验收回退");
  await prompt("提交里程碑", [
    ["plan_record", { action: "propose", lightweight: true, milestones: ["改动"] }],
  ]);
  answers.push("确认并执行");
  const run = await prompt("核对范围", [
    ["plan_record", { action: "request_execution", scope: "仅写入 output.txt" }],
    ["plan_record", { action: "verify", index: 1, evidence: "核对 output.txt" }],
  ]);
  assert.deepEqual(run.map((r) => r.error), [false, false], JSON.stringify(run));
  assert.equal(list()[0].status, "acceptance_pending");
  answers.push("暂不结项");
  const deferred = await prompt("验收", [["plan_record", { action: "accept" }], write, ["plan_record", {action:"accept"}]]);
  assert.match(deferred[2].text, /不再发起验收/);
  assert.equal(deferred[0].error, false, deferred[0].text);
  assert.match(deferred[0].text, /保持待验收只读/);
  assert.equal(deferred[1].error, true);
  assert.equal(list()[0].status, "acceptance_pending");
  const before = list()[0];
  answers.push("回到执行模式补充验证");
  const back = await prompt("验收", [["plan_record", { action: "accept" }], write]);
  assert.equal(back[0].error, false, back[0].text);
  assert.equal(back[1].error, false, JSON.stringify(back[1]));
  const after = list()[0];
  assert.equal(after.status, "executing");
  assert.deepEqual(after.decisions, before.decisions);
  assert.deepEqual(after.milestones, before.milestones);
  await prompt("补证", [["plan_record", { action: "verify", index: 1, evidence: "复核 output.txt 为 changed" }]]);
  assert.equal(list()[0].status, "acceptance_pending");
  answers.push("验收并结项并应用以上变更");
  const sealed = await prompt("验收归档", [["plan_record", { action: "accept" }]]);
  assert.equal(sealed[0].error, false, sealed[0].text);
  assert.match(sealed[0].text, /归档本地规划/);
  assert.equal(list().length, 0);
  assert.equal(list(true)[0].status, "completed");
});

test("/plan new 剥离前缀与无参动作拒绝尾参", async (t) => {
  const { prompt, answers, notes } = await fixture(t);
  await prompt("/plan new 精简导出配置");
  assert.equal(list().length, 1);
  assert.equal(list()[0].goal, "精简导出配置");
  await prompt("/plan new done");
  assert.equal(list().length, 2);
  assert.equal(list()[0].goal, "done");
  assert.notEqual(list()[0].status, "completed");
  answers.push({ text: "空标题目标" });
  await prompt("/plan new");
  assert.equal(list().length, 3);
  assert.equal(list()[0].goal, "空标题目标");
  assert.ok(!list()[0].goal.startsWith("new"));
  const before = list().length;
  const status = list()[0].status;
  await prompt("/plan done 附加说明");
  assert.match(notes.at(-1), /请单独发送 \/plan done/);
  assert.equal(list().length, before);
  assert.equal(list()[0].status, status);
  await prompt("/plan 普通自由目标");
  assert.equal(list().length, before + 1);
  assert.equal(list()[0].goal, "普通自由目标");
});

test('补修并复验后同轮可再次验收', async t => {
  const {prompt, answers} = await fixture(t);
  await prompt('/plan 修正标题');
  const verify = ['plan_record',{action:'verify',index:1,evidence:'检查标题'}];
  const accept = ['plan_record',{action:'accept'}];
  answers.push('确认并执行','提出修改意见并补修',{text:'修正标题'},'暂不结项');
  const reverify = ['plan_record',{...verify[1],affected:['修正标题']}];
  const out = await prompt('执行', [['plan_record',simple],verify,accept,write,reverify,accept]);
  assert.match(out[2].text,/affected/);
  assert.ok(out.every(r=>!r.error), JSON.stringify(out));
  assert.match(out.at(-1).text, /保持待验收/);
});

async function readyToAccept(t, goal) {
  const fx = await fixture(t, true);
  const { prompt, answers } = fx;
  execFileSync('git',['init','-q'],{cwd:fx.cwd});
  await prompt(`/plan ${goal}`);
  answers.push(true);
  const docs = await prompt("生成方案与计划", [
    [
      ["plan_document", { kind: "design", taskName: goal, content: "# 设计" }],
      guidePlan,
      ["plan_document", { kind: "plan", direct: true, content: validPlan("实施", ["改动"]) }],
    ],
  ]);
  assert.deepEqual(docs.map((d) => d.error), [false, false, false], JSON.stringify(docs));
  answers.push('稍后评审');
  await prompt("提交里程碑", [
    ["plan_record", { action: "propose", scope:'仅修改临时 Wiki 任务', milestones: ["改动"] }],
  ]);
  answers.push("确认并执行");
  const run = await prompt("核对范围", [
    ["plan_record", { action: "request_execution", scope: "仅修改临时 Wiki 任务" }],
    ["plan_record", { action: "verify", index: 1, evidence: "核对临时 Wiki 文档" }],
  ]);
  assert.deepEqual(run.map((r) => r.error), [false, false], JSON.stringify(run));
  const p = list()[0];
  assert.equal(p.status, "acceptance_pending");
  assert.ok(p.taskId);
  const [preview] = await prompt("预览", [["wiki_task_close_preview", { taskId: p.taskId }]]);
  assert.equal(preview.error, false, preview.text);
  const actions = preview.details.recommendedActions.map((a) => {
    if (a.action === "skip") return { action: "skip", sourceDoc: a.sourceDoc };
    const target = a.targetPath || a.title || a.suggestedTitle;
    return {
      action: a.action,
      sourceDoc: a.sourceDoc,
      ...(a.targetPath ? { targetPath: a.targetPath } : { title: target }),
      scope: a.suggestedScope,
      type: a.suggestedType,
      body: "提炼正文",
    };
  });
  return { ...fx, taskId: p.taskId, actions };
}

test('归档冲突不挡仅代码验收，结项才解决冲突并展示最终动作', async t => {
  const f = await readyToAccept(t, '目标冲突分流');
  const {writeTaskDoc} = await import('../../pi-wiki/src/task.mjs');
  for (const docType of ['research','report']) {
    const result = writeTaskDoc({taskId:f.taskId, docType, content:'## 核对\n测试内容'}, {globalRoot:f.root, cwd:f.cwd});
    assert.ok(result.ok, JSON.stringify(result));
  }
  const accept = ['plan_record',{action:'accept'}];
  f.answers.push('通过代码验收（暂不归档，可继续提交/联调）');
  const [code] = await f.prompt('仅代码',[accept]);
  assert.match(code.text,/已通过代码验收/);
  assert.match(f.panels.at(-1),/继续处理归档冲突/);
  assert.equal(list()[0].codeAccepted,true);
  const proceed = '继续处理归档冲突（尚未批准写入）';
  f.answers.push(proceed,'暂缓');
  await f.prompt('先不处理',[accept]);
  assert.equal(list()[0].status,'acceptance_pending');
  f.answers.push(proceed,'分别命名',{text:'甲结论'},{text:'乙结论'},'验收并结项并应用以上变更');
  const [done] = await f.prompt('继续处理',[accept]);
  assert.match(done.text,/wiki_task_close_apply/);
  assert.match(f.panels.at(-1), /甲结论[\s\S]*乙结论/);
});

for (const route of ['原样续办','变更后重试','空动作重试','恢复后重试']) test(`Apply 失败：${route}`, async t => {
  const f = await readyToAccept(t,route);
  f.answers.push('验收并结项并应用以上变更');
  const actions = route === '空动作重试' ? [] : route === '变更后重试'
    ? f.actions.map(a=>a.title ? {...a,title:a.title+'变更'} : a) : f.actions;
  const apply = ['wiki_task_close_apply',{taskId:f.taskId, actions}];
  const [accepted] = await f.prompt('验收',[['plan_record',{action:'accept'}]]);
  assert.equal(accepted.error,false,accepted.text);
  const dir = join(f.root,'workspace/active',f.taskId);
  const parked = join(f.tmp,'parked');
  renameSync(dir,parked);
  const changed = actions !== f.actions;
  if (changed) f.answers.push(true);
  const [failed] = await f.prompt('归档',[apply]);
  assert.deepEqual(f.answers, []);
  assert.match(failed.text,/Active task not found/);
  assert.equal(list()[0].status,'completed');
  renameSync(parked,dir);
  const restored = route === '恢复后重试';
  if (restored) await f.prompt(`/plan resume ${list()[0].id}`);
  const before = f.panels.length;
  if (restored) f.answers.push(true);
  const retry = changed ? await f.prompt('原样重试',[apply]) : await f.prompt('/plan done', [['plan_wiki',{action:'preview'}],apply]);
  assert.deepEqual(retry.map(r=>r.error),changed ? [false] : [false,false],JSON.stringify(retry));
  assert.equal(f.panels.length,before + Number(restored));
  assert.equal(list().length,0);
});

test(
  "结项：accept 单次确认后 close_apply 免弹窗并归档",
  { skip: !existsSync("../pi-wiki/extensions/wiki/index.ts") },
  async (t) => {
    const { prompt, answers, taskId, actions } = await readyToAccept(t, "结项单次确认");
    answers.push("验收并结项并应用以上变更");
    const out = await prompt("验收并结项", [
      ["plan_record", { action: "accept" }],
      ["wiki_task_close_apply", { taskId, actions }],
    ]);
    assert.equal(out[0].error, false, out[0].text);
    assert.match(out[0].text, new RegExp(taskId));
    assert.match(out[0].text, /wiki_task_close_apply/);
    assert.equal(out[1].error, false, out[1].text);
    assert.deepEqual(answers, []);
    assert.equal(list().length, 0);
    assert.ok(list(true).some((p) => p.taskId === taskId));
  },
);

test('Git 采集超限时相同归档坐标不自动放行',async t=>{
  const f=await readyToAccept(t,'超限交付');
  const path=join(f.cwd,'large.txt');
  const large='x'.repeat(11*1024*1024);
  writeFileSync(path,large+'first');
  execFileSync('git',['add','large.txt'],{cwd:f.cwd});
  f.answers.push('验收并结项并应用以上变更');
  const [accepted]=await f.prompt('核对',[['plan_record',{action:'accept'}]]);
  assert.equal(accepted.error,false,accepted.text);
  assert.equal(list()[0].acceptedBaseline,null);
  writeFileSync(path,large+'second');
  execFileSync('git',['add','large.txt'],{cwd:f.cwd});
  f.answers.push(false);
  const [refused]=await f.prompt('实际归档',[['wiki_task_close_apply',{taskId:f.taskId,actions:f.actions}]]);
  assert.match(refused.text,/基线变化或不可比/);
  assert.equal(list()[0].status,'acceptance_pending');
});

for (const changed of [false,true]) test(`归档前交付变化，坐标变化=${changed}`,async t=>{
  const f=await readyToAccept(t,'验收后变更');
  f.answers.push('验收并结项并应用以上变更');
  const [ok]=await f.prompt('接受',[['plan_record',{action:'accept'}]]);
  assert.equal(ok.error,false,ok.text);
  assert.ok(list()[0].acceptedBaseline);
  writeFileSync(join(f.cwd,'app.txt'),'new');
  if(changed) f.answers.push(true);
  const [blocked]=await f.prompt('续办',[['wiki_task_close_apply',{taskId:f.taskId,actions:changed?[]:f.actions}]]);
  assert.match(blocked.text,/交付基线变化/);
  assert.equal(list()[0].status,'acceptance_pending');
  assert.equal((await f.prompt('只读',[write]))[0].error,true);
});

test(
  "结项：坐标改动必弹差异确认",
  { skip: !existsSync("../pi-wiki/extensions/wiki/index.ts") },
  async (t) => {
    const { prompt, answers, taskId, actions } = await readyToAccept(t, "结项差异确认");
    const changed = actions.map((a) => (a.title ? { ...a, title: a.title + "改" } : a));
    answers.push("验收并结项并应用以上变更", false);
    const out = await prompt("验收", [
      ["plan_record", { action: "accept" }],
      ["wiki_task_close_apply", { taskId, actions: changed }],
    ]);
    assert.equal(out[0].error, false, out[0].text);
    assert.equal(out[1].error, true);
    assert.match(out[1].text, /重新预览/);
    assert.equal(list().length, 1);
    assert.equal(list()[0].status, "completed");
    answers.push(true);
    const retried = await prompt("重新预览后确认", [
      ["plan_wiki", { action: "preview" }],
      ["wiki_task_close_apply", { taskId, actions: changed }],
    ]);
    assert.deepEqual(retried.map((r) => r.error), [false, false], JSON.stringify(retried));
    assert.equal(list().length, 0);
  },
);

test("同轮连贯：澄清后提审、独立评审后重提审、确认设计后同轮 propose 均不断路", async (t) => {
  const { modelRuntime, prompt, answers, panels } = await fixture(t);
  t.mock.method(modelRuntime, "complete", async () => ({
    provider: "openai",
    model: "gpt-4o",
    usage: { input: 10, output: 20, totalTokens: 30, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    content: [{ type: "text", text: "1. 阻断级问题（Blocking）：无\n4. 评审结论：通过" }],
    stopReason: "stop",
  }));
  await prompt("/plan 同轮连贯测试");
  // 1. ask answered -> save design -> request_design (choose independent review) -> revise design -> request_design (approve) -> save plan -> propose (approve & execute)
  answers.push(
    "保留",
    "独立评审方案",
    true,
    "确认方案并编写实施计划",
    "确认计划并执行",
  );
  const out = await prompt("一气呵成", [
    ["plan_record", { action: "ask", question: "兼容旧数据？", options: ["保留", "清理"] }],
    ["plan_document", { kind: "design", content: "# 初稿" }],
    ["plan_record", { action: "request_design", scope: "保留旧数据" }],
    ["plan_document", { kind: "design", content: "# 修订稿" }],
    ["plan_record", { action: "request_design", scope: "修订后方案" }],
    guidePlan,
    ["plan_document", { kind: "plan", content: validPlan("实施计划") }],
    propose,
    write,
  ]);
  assert.deepEqual(out.map((r) => r.error), [false, false, false, false, false, false, false, false, false], JSON.stringify(out));
  assert.match(panels.at(-1), /实施计划评审/);
  assert.equal(list()[0].status, "executing");
});

test("全阶段 F6 快捷推进：技术方案待确认、待确认与恢复后的待继续均可一键续接", async (t) => {
  const { prompt, answers, widgets, pressF6 } = await fixture(t);
  await prompt("/plan F6全阶段");
  await prompt("保存设计", [["plan_document", { kind: "design", content: "# 设计" }]]);
  assert.match(widgets.at(-1), /F6 确认技术方案/);
  answers.push("确认方案并编写实施计划");
  await pressF6();
  assert.equal(list()[0].status, "plan_drafting");
  answers.push("稍后评审");
  await prompt("提交计划", [guidePlan, ["plan_document", { kind: "plan", content: validPlan("计划") }], propose]);
  assert.equal(list()[0].status, "approval_pending");
  assert.match(widgets.at(-1), /F6 评审实施计划/);
  answers.push("确认计划并执行");
  await pressF6();
  assert.equal(list()[0].status, "executing");
  await prompt(`/plan resume ${list()[0].id}`);
  assert.match(widgets.at(-1), /F6 核对范围并继续执行/);
  assert.equal((await prompt("未授权", [write]))[0].error, true);
  answers.push("开始执行");
  await pressF6();
  assert.equal((await prompt("恢复授权", [write]))[0].error, false);
});

test("纯调研任务无里程碑可通过 plan_record accept 验收归档", async (t) => {
  const { prompt, answers, panels } = await fixture(t);
  await prompt("/plan 排查慢查询原因");
  await prompt("保存调研", [["plan_document", { kind: "research", content: "# 调研结论\n索引缺失" }]]);
  answers.push("验收并结项并应用以上变更");
  const [res] = await prompt("结项", [["plan_record", { action: "accept" }]]);
  assert.equal(res.error, false, res.text);
  assert.match(panels.at(-1), /纯调研结项/);
  assert.equal(list().length, 0);
  assert.equal(list(true)[0].status, "completed");
});

test("带附注的自然语言确认通过弹窗推进，不静默授权", async (t) => {
  const { prompt, answers } = await fixture(t);
  await prompt("/plan 附注确认");
  await prompt("保存设计", [["plan_document", { kind: "design", content: "# 方案" }]]);
  answers.push("仅作为反馈，暂不确认方案");
  await prompt("确认方案，但第3点先不做");
  assert.equal(list()[0].status, "design_pending");
  answers.push("确认方案并附带说明继续");
  await prompt("确认方案，但第3点先不做");
  assert.equal(list()[0].status, "plan_drafting");
  answers.push("稍后评审");
  await prompt("提交计划", [guidePlan, ["plan_document", { kind: "plan", content: validPlan("计划") }], propose]);
  assert.equal(list()[0].status, "approval_pending");
  answers.push("仅作为消息，暂不授权");
  const blocked = await prompt("按计划执行，先做第一步", [write]);
  assert.equal(blocked[0].error, true);
  answers.push("确认并附带说明执行");
  const allowed = await prompt("按计划执行，先做第一步", [write]);
  assert.equal(allowed[0].error, false);
});

test("plan_document 保存 design 传 scope 可一步拉起确认，且关闭阶段压缩设置生效", async (t) => {
  const { prompt, answers, s } = await fixture(t, false, undefined, { keepRecentTokens: 30 });
  const compacted = [];
  s.subscribe((e) => { if (e.type === "compaction_start") compacted.push(true); });
  answers.push("阶段自动压缩：开启", "关闭自动压缩");
  await prompt("/plan settings");
  await prompt("/plan 一步提审");
  await prompt("调研".repeat(150));
  answers.push("确认方案并编写实施计划");
  const [res] = await prompt("保存并提审", [["plan_document", { kind: "design", content: "# 设计", scope: "一步确认测试" }]]);
  assert.equal(res.error, false, res.text);
  assert.equal(list()[0].status, "plan_drafting");
  assert.equal(compacted.length, 0);
});

test("审核不通过带意见修订后可同轮直接再审并通过进入下一阶段", async (t) => {
  const { prompt, answers } = await fixture(t);
  await prompt("/plan 审改闭环");
  // Design review: choose 调整方案 -> input feedback -> revise design (no redundant overwrite confirm) -> re-request_design -> approve
  answers.push("调整方案", { text: "补充回滚策略" }, "确认方案并编写实施计划");
  const designOut = await prompt("提审设计", [
    ["plan_document", { kind: "design", content: "# 初版设计" }],
    ["plan_record", { action: "request_design", scope: "初版范围" }],
    ["plan_document", { kind: "design", content: "# 含回滚策略设计" }],
    ["plan_record", { action: "request_design", scope: "补充回滚策略" }],
  ]);
  assert.deepEqual(designOut.map((r) => r.error), [false, false, false, false], JSON.stringify(designOut));
  assert.match(designOut[1].text, /补充回滚策略/);
  assert.equal(list()[0].status, "plan_drafting");

  // Plan review: choose 提出修改意见 -> input feedback -> revise plan (no redundant overwrite confirm) -> re-propose -> approve & execute
  answers.push("提出修改意见", { text: "拆分为两步验证" }, "确认计划并执行");
  const planOut = await prompt("提审计划", [
    guidePlan,
    ["plan_document", { kind: "plan", content: validPlan("初版计划") }],
    propose,
    ["plan_document", { kind: "plan", intent: "revise", content: validPlan("修订计划") }],
    propose,
    write,
  ]);
  assert.deepEqual(planOut.map((r) => r.error), [false, false, false, false, false, false], JSON.stringify(planOut));
  assert.match(planOut[2].text, /拆分为两步验证/);
  assert.equal(list()[0].status, "executing");
});

test("执行遇阻 replan 默认仅回退实施计划不重审设计，target=design 才退回设计", async (t) => {
  const { prompt, answers } = await fixture(t);
  await prompt("/plan 分级回退");
  answers.push("确认方案并编写实施计划", "确认计划并执行");
  await prompt("推进到执行", [
    ["plan_document", { kind: "design", content: "# 技术方案" }],
    ["plan_record", { action: "request_design", scope: "方案要点" }],
    guidePlan,
    ["plan_document", { kind: "plan", content: validPlan("实施计划") }],
    propose,
  ]);
  assert.equal(list()[0].status, "executing");

  // Default replan (target=plan): returns to 实施计划编写中, does NOT require re-approving design
  const planRev = await prompt("执行遇阻局部修订", [
    ["plan_record", { action: "replan", next: "补充环境下载步骤", docImpact:[{docPath:list()[0].documents.design,unchangedReason:'只改环境'},{docPath:list()[0].documents.plan,sections:['3. 分步骤改动']}] }],
    write,
  ]);
  assert.deepEqual(planRev.map((r) => r.error), [false, true]);
  assert.equal(list()[0].status, "plan_drafting");

  answers.push("确认计划并执行");
  const resumed = await prompt("修订计划并重审", [
    ["plan_document", { kind: "plan", intent: "revise", content: validPlan("修订后计划") }],
    propose,
    write,
  ]);
  assert.deepEqual(resumed.map((r) => r.error), [false, false, false], JSON.stringify(resumed));
  assert.equal(list()[0].status, "executing");

  // target=design: returns to 规划中, blocks plan/propose until design is re-confirmed
  const designRev = await prompt("架构变更", [
    ["plan_record", { action: "replan", target: "design", next: "调整核心架构" }],
    propose,
  ]);
  assert.deepEqual(designRev.map((r) => r.error), [false, true]);
  assert.equal(list()[0].status, "planning");
});

test("replaceScope 切换执行范围不重复触发阶段压缩", async (t) => {
  const { s, prompt, answers } = await fixture(t, false, undefined, { keepRecentTokens: 30 });
  let compacts = 0;
  s.subscribe((e) => { if (e.type === "compaction_start") compacts++; });
  await prompt("/plan 防重复压缩");
  await prompt("调研".repeat(150));
  answers.push("确认方案并编写实施计划");
  await prompt("设计", [
    ["plan_document", { kind: "design", content: "# 设计" }],
    ["plan_record", { action: "request_design", scope: "设计要点" }],
  ]);
  assert.equal(compacts, 1);
  answers.push("确认计划并执行");
  await prompt("计划", [
    guidePlan,
    ["plan_document", { kind: "plan", content: validPlan("计划", ["Task 1", "Task 2"]) }],
    ["plan_record", { action: "propose", milestones: ["Task 1", "Task 2"], scope: "执行 Task 1" }],
  ]);
  assert.equal(compacts, 2);
  answers.push("确认并执行");
  const next = await prompt("切换范围", [
    ["plan_record", { action: "request_execution", replaceScope: true, scope: "执行 Task 2" }],
    write,
  ]);
  assert.deepEqual(next.map((r) => r.error), [false, false], JSON.stringify(next));
  assert.equal(compacts, 2);
});

test("调研期白名单放行 bash 与 vortex，request_research 临时放行其他外部只读工具并确认方案后收回", async (t) => {
  const { s, prompt, answers } = await fixture(t);
  const call = (toolName, input = {}) => s.extensionRunner.emitToolCall({
    type: "tool_call", toolCallId: "res", toolName, input,
  });
  await prompt("/plan 外部调研");
  assert.equal(await call("mcp__clouddm", { tool: "clouddm_describe_table", args: {} }), undefined);
  assert.equal(await call("mcp__clouddm__clouddm_describe_table", {}), undefined);
  assert.equal(await call("mcp__bytenew_log", { tool: "query_logs", args: {} }), undefined);
  assert.equal(await call("mcp__bytenew_log__query_logs", {}), undefined);
  assert.equal(await call("mcp__vortex", {}), undefined);
  assert.equal(await call("mcp__vortex__vortex_navigate", {}), undefined);
  assert.equal(await call("mcp", { tool: "clouddm_describe_table", args: {} }), undefined);
  assert.equal(await call("mcp", { server: "clouddm" }), undefined);
  assert.equal(await call("mcp", { tool: "vortex_navigate", args: {} }), undefined);
  assert.equal(await call("mcp", { server: "vortex" }), undefined);
  assert.equal(await call("bash", { command: "pwd" }), undefined);
  assert.ok((await call("mcp")).block);
  assert.ok((await call("mcp__browser")).block);
  assert.ok((await call("mcp__browser__open")).block);

  const [bad] = await prompt("禁止写入类工具", [
    ["plan_record", { action: "request_research", scope: "尝试放行写入", tools: ["write"] }],
  ]);
  assert.equal(bad.error, true);
  assert.match(bad.text, /不支持写入/);

  answers.push("允许调研只读访问");
  const [ok] = await prompt("申请联网调研", [
    ["plan_record", { action: "request_research", scope: "查阅 Chrome 官方文档", tools: ["mcp", "mcp__browser"] }],
  ]);
  assert.equal(ok.error, false, ok.text);
  assert.equal(await call("mcp"), undefined);
  assert.equal(await call("mcp__browser"), undefined);
  assert.equal(await call("mcp__browser__open"), undefined);
  assert.ok((await call("write")).block);

  answers.push("确认方案并编写实施计划");
  await prompt("确认方案后收回", [
    ["plan_document", { kind: "design", content: "# 方案" }],
    ["plan_record", { action: "request_design", scope: "方案要点" }],
  ]);
  assert.ok((await call("mcp")).block);
  assert.ok((await call("mcp__browser")).block);
  assert.ok((await call("mcp__browser__open")).block);
  assert.ok((await call("bash", { command: "pwd" })).block);
  assert.equal(await call("mcp__vortex"), undefined);
  assert.equal(await call("mcp__vortex__vortex_navigate"), undefined);
});

test("人工审核闭环：审核不通过持久化记录并强制退回修订，未改稿前不能推进，改稿复审通过后进入下一阶段", async (t) => {
  const { prompt, answers } = await fixture(t);
  await prompt("/plan 审核门禁闭环");

  // 1. Design round 1: rejected -> reverts to 规划中 + pendingRevision=design
  answers.push("调整方案", { text: "缺少降级方案" });
  const r1 = await prompt("初版设计提审", [
    ["plan_document", { kind: "design", content: "# 初版技术方案" }],
    ["plan_record", { action: "request_design", scope: "初版范围" }],
  ]);
  assert.equal(r1[1].error, false);
  assert.match(r1[1].text, /第 1 轮审核未通过/);
  let saved = list()[0];
  assert.equal(saved.status, "planning");
  assert.equal(saved.pendingRevision, "design");
  assert.equal(saved.reviews?.length, 1);
  assert.deepEqual(
    { stage: saved.reviews[0].stage, round: saved.reviews[0].round, verdict: saved.reviews[0].verdict, reason: saved.reviews[0].reason },
    { stage: "design", round: 1, verdict: "rejected", reason: "缺少降级方案" },
  );

  // 2. Before revising design, checkpoint must NOT flip back to 技术方案待确认, and request_design must fail
  const blockedDesign = await prompt("未改稿直接再审", [
    ["plan_record", { action: "checkpoint", next: "试图跳过修订" }],
    ["plan_record", { action: "request_design", scope: "试图直接再审" }],
  ]);
  assert.equal(blockedDesign[1].error, true);
  assert.equal(list()[0].status, "planning");

  // 3. Revise design -> round 2 approve -> enters 实施计划编写中 with 2 design reviews (no redundant overwrite confirm during pendingRevision)
  answers.push("确认方案并编写实施计划");
  const r2 = await prompt("修订设计并复审", [
    ["plan_document", { kind: "design", content: "# 修订后技术方案\n\n## 降级方案\n超时走本地缓存。" }],
    ["plan_record", { action: "request_design", scope: "已补充降级方案" }],
  ]);
  assert.deepEqual(r2.map((x) => x.error), [false, false], JSON.stringify(r2));
  saved = list()[0];
  assert.equal(saved.status, "plan_drafting");
  assert.equal(saved.pendingRevision, undefined);
  assert.equal(saved.reviews?.filter((r) => r.stage === "design").length, 2);
  assert.equal(saved.reviews?.at(-1)?.verdict, "approved");

  // 4. Plan round 1: rejected -> reverts to 实施计划编写中 + scope cleared + pendingRevision=plan
  answers.push("提出修改意见", { text: "补充回归测试里程碑" });
  const p1 = await prompt("初版计划提审", [
    guidePlan,
    ["plan_document", { kind: "plan", content: validPlan("初版实施计划") }],
    propose,
  ]);
  assert.equal(p1[2].error, false);
  assert.match(p1[2].text, /第 1 轮审核未通过/);
  saved = list()[0];
  assert.equal(saved.status, "plan_drafting");
  assert.equal(saved.pendingRevision, "plan");
  assert.equal(saved.scope, undefined);
  assert.equal(saved.reviews?.at(-1)?.stage, "plan");
  assert.equal(saved.reviews?.at(-1)?.verdict, "rejected");
  assert.equal(saved.reviews?.at(-1)?.reason, "补充回归测试里程碑");

  // 5. Before revising plan, re-propose must fail
  const blockedPlan = await prompt("未改计划直接重提", [propose]);
  assert.equal(blockedPlan[0].error, true);
  assert.equal(list()[0].status, "plan_drafting");

  // 6. Revise plan -> round 2 approve -> enters 执行中 (no redundant overwrite confirm during pendingRevision)
  answers.push("确认计划并执行");
  const p2 = await prompt("修订计划并复审", [
    ["plan_document", { kind: "plan", intent: "revise", content: validPlan("修订后实施计划") }],
    propose,
    write,
  ]);
  assert.deepEqual(p2.map((x) => x.error), [false, false, false], JSON.stringify(p2));
  saved = list()[0];
  assert.equal(saved.status, "executing");
  assert.equal(saved.pendingRevision, undefined);
  assert.equal(saved.reviews?.filter((r) => r.stage === "plan").length, 2);
  assert.equal(saved.reviews?.at(-1)?.verdict, "approved");
});

test("计划质量门禁：强制先读指南、结构校验、里程碑对齐与设计变更同步校验", async (t) => {
  const { prompt, answers } = await fixture(t);
  await prompt("/plan 体验罗盘旧角色权限退役");
  answers.push("确认方案并编写实施计划");
  await prompt("设计", [
    ["plan_document", { kind: "design", content: "# 技术方案\n采用独立明细表。" }],
    ["plan_record", { action: "request_design", scope: "独立明细表" }],
  ]);

  // 1. 未读 plan_guide 直接保存 plan -> 拦截
  const [noGuide] = await prompt("跳过指南", [
    ["plan_document", { kind: "plan", content: validPlan("实施计划") }],
  ]);
  assert.equal(noGuide.error, true);
  assert.match(noGuide.text, /先调用 plan_guide/);

  // 2. 读完指南但正文退化为设计摘要 -> 结构拦截
  const [g, badDoc] = await prompt("读取指南但写草稿", [
    guidePlan,
    ["plan_document", { kind: "plan", content: "## 实施顺序\n1. 新增 Controller 和 Service。\n2. 补齐单测。" }],
  ]);
  assert.equal(g.error, false);
  assert.equal(badDoc.error, true);
  assert.match(badDoc.text, /缺少必要结构/);

  // 3. 补齐结构后保存成功，但 propose 里程碑不在正文中 -> 拦截
  const [savedDoc, badPropose] = await prompt("保存合规计划但里程碑不匹配", [
    ["plan_document", { kind: "plan", content: validPlan("旧角色权限退役实施计划", ["落地退役接口"]) }],
    ["plan_record", { action: "propose", milestones: ["不存在的里程碑"], scope: "仅本地验证" }],
  ]);
  assert.equal(savedDoc.error, false, savedDoc.text);
  assert.equal(badPropose.error, true);
  assert.match(badPropose.text, /未在实施计划正文中出现/);

  // 4. 里程碑对齐后可正常 propose
  answers.push("稍后评审");
  const [okPropose] = await prompt("正确提审", [
    ["plan_record", { action: "propose", milestones: ["落地退役接口"], scope: "仅本地验证" }],
  ]);
  assert.equal(okPropose.error, false, okPropose.text);

  // 5. 更新 design 后，未同步 plan 直接 propose -> 拦截
  await prompt("更新技术方案", [
    ["plan_document", { kind: "design", section: "缓存", content: "显式刷新缓存" }],
  ]);
  answers.push("确认方案并编写实施计划");
  await prompt("确认新版设计", [
    ["plan_record", { action: "request_design", scope: "已更新缓存设计" }],
  ]);
  const [stalePropose] = await prompt("未同步计划直接提审", [
    ["plan_record", { action: "propose", milestones: ["落地退役接口"], scope: "仅本地验证" }],
  ]);
  assert.equal(stalePropose.error, true);
  assert.match(stalePropose.text, /基于旧版设计尚未同步/);

  // 6. 同步修订 plan 后可恢复 propose
  answers.push(true, "稍后评审");
  const [syncedDoc, syncedPropose] = await prompt("同步计划后提审", [
    ["plan_document", { kind: "plan", intent: "revise", content: validPlan("同步后的实施计划", ["落地退役接口"]) }],
    ["plan_record", { action: "propose", milestones: ["落地退役接口"], scope: "仅本地验证" }],
  ]);
  assert.equal(syncedDoc.error, false, syncedDoc.text);
  assert.equal(syncedPropose.error, false, syncedPropose.text);
});

test(
  "未启用 pi-plan 时直接 wiki_task_write(plan) 弹出接入护栏，可一键切入 pi-plan 规范流程",
  { skip: !existsSync("../pi-wiki/extensions/wiki/index.ts") },
  async (t) => {
    const { s, prompt, answers, panels } = await fixture(t, true);
    answers.push("改用 pi-plan 规范流程（推荐）");
    const [blocked] = await prompt("直接写实施计划", [
      ["wiki_task_write", { taskName: "体验罗盘旧角色权限退役", docType: "plan", content: "## 实施顺序\n1. 直接写" }],
    ]);
    assert.equal(blocked.error, true);
    assert.match(blocked.text, /已切换到 pi-plan 规范流程/);
    assert.match(panels.at(-1), /检测到未启用 pi-plan 直接写入实施计划/);
    assert.equal(list().length, 1);
    assert.equal(list()[0].taskName, "体验罗盘旧角色权限退役");
    assert.ok(s.getActiveToolNames().includes("plan_document"));
  },
);

test("/plan 后直接换行或制表符输入多行需求时仍正确激活规划并开启只读保护", async (t) => {
  const { s, prompt } = await fixture(t);
  await prompt("/planner 这不是规划命令");
  assert.equal(list().length, 0);
  assert.ok(!s.getActiveToolNames().includes("plan_document"));

  const [blockedWrite] = await prompt(
    "/plan\n# 目标：体验罗盘旧角色权限退役\n## 任务描述\n按批次移除旧权限并支持恢复",
    [write],
  );
  assert.equal(list().length, 1);
  assert.match(list()[0].goal, /^# 目标：体验罗盘旧角色权限退役/);
  assert.equal(list()[0].status, "planning");
  assert.ok(s.getActiveToolNames().includes("plan_document"));
  assert.ok(s.getActiveToolNames().includes("plan_record"));
  assert.equal(blockedWrite.error, true);
  assert.match(blockedWrite.text, /规划只读/);

  // 支持 /plan\t<子命令> 形式的制表符分隔
  await prompt("/plan\tpause");
  assert.ok(!s.getActiveToolNames().includes("plan_document"));
});

test("审核驳回后重置提问配额且整稿重写免冗余确认", async (t) => {
  const { prompt, answers, panels } = await fixture(t);
  await prompt("/plan 权限退役架构对齐");
  answers.push(
    "全量与多公司均支持",
    "通过 Dubbo 接口（推荐）",
    "调整方案",
    { text: "改走 Dubbo 接口并确认记录表方案" },
    "新建轻量记录表（推荐）",
    "确认方案并编写实施计划",
  );
  const out = await prompt("完整澄清与驳回修订", [
    ["plan_record", { action: "ask", question: "操作范围？", options: ["全量与多公司均支持", "仅多公司"] }],
    ["plan_record", { action: "ask", question: "权限变更方式？", options: ["通过 Dubbo 接口（推荐）", "直连数据库"] }],
    ["plan_document", { kind: "design", content: "# 初版技术方案" }],
    ["plan_record", { action: "request_design", scope: "初版要点" }],
    ["plan_record", { action: "ask", question: "Dubbo 模式下记录存哪里？", options: ["新建轻量记录表（推荐）", "复用旧台账"] }],
    ["plan_document", { kind: "design", content: "# 改走 Dubbo 后的完整修订方案" }],
    ["plan_record", { action: "request_design", scope: "Dubbo + 轻量记录表" }],
  ]);
  assert.deepEqual(out.map((r) => r.error), Array(7).fill(false), JSON.stringify(out));
  assert.ok(!panels.some((p) => p.includes("替换整篇文档？")), panels.join("\n---\n"));
  assert.equal(list()[0].status, "plan_drafting");
  assert.ok(list()[0].decisions.includes("Dubbo 模式下记录存哪里？：新建轻量记录表（推荐）"));
});

test("accept 展示确定性 diff 风险验收卡，且本地归档后同轮拦截临门一脚写入", async (t) => {
  const { prompt, answers, panels, notes, cwd } = await fixture(t);
  execFileSync("git", ["init", "-b", "main"], { cwd });
  execFileSync("git", ["config", "user.name", "Test"], { cwd });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
  writeFileSync(join(cwd, "auth.ts"), "export const ok = true;\n");
  execFileSync("git", ["add", "."], { cwd });
  execFileSync("git", ["commit", "-m", "init"], { cwd });

  await prompt("/plan 验收风险扫描测试");
  await prompt("提交轻量计划", [
    ["plan_record", { action: "propose", lightweight: true, milestones: ["更新鉴权"] }],
  ]);
  answers.push("确认并执行");
  await prompt("执行并修改敏感文件", [
    ["plan_record", { action: "request_execution", scope: "修改 auth.ts" }],
    ["write", { path: "auth.ts", content: "export const ok = false;\n" }],
    ["plan_record", { action: "verify", index: 1, evidence: "单测通过" }],
  ]);

  answers.push("验收并结项并应用以上变更");
  const out = await prompt("验收并尝试临门一脚写入", [
    ["plan_record", { action: "accept" }],
    write,
  ]);
  assert.equal(out[0].error, false, out[0].text);
  assert.equal(out[1].error, true, "post-accept write in same turn must be blocked");
  assert.match(out[1].text, /结项已完成/);
  assert.match(panels.at(-1), /风险分级：高风险/);
  assert.match(panels.at(-1), /auth\.ts/);
  assert.match(panels.at(-1), /撤回提示：/);

  answers.push("任务产出记分卡");
  await prompt("/plan doctor");
  assert.match(notes.at(-1), /任务产出记分卡/);
  assert.match(notes.at(-1), /已完成 1/);
  assert.ok(!notes.at(-1).includes("验收风险扫描测试"));
});

test("执行中 replan(target=design) 保留 hasExecuted，重新确认设计与计划不再重复触发阶段压缩", async (t) => {
  const { s, prompt, answers } = await fixture(t, false, undefined, { keepRecentTokens: 30 });
  let compacts = 0;
  s.subscribe((e) => { if (e.type === "compaction_start") compacts++; });
  await prompt("/plan 局部重设防双压缩");
  await prompt("调研".repeat(150));
  answers.push("确认方案并编写实施计划");
  await prompt("初版设计", [
    ["plan_document", { kind: "design", content: "# 初版设计" }],
    ["plan_record", { action: "request_design", scope: "初版设计要点" }],
  ]);
  assert.equal(compacts, 1);

  answers.push("确认计划并执行");
  await prompt("初版计划", [
    guidePlan,
    ["plan_document", { kind: "plan", content: validPlan("初版计划", ["Task 1"]) }],
    ["plan_record", { action: "propose", milestones: ["Task 1"], scope: "执行 Task 1" }],
  ]);
  assert.equal(compacts, 2);
  assert.equal(list()[0].hasExecuted, true);

  await prompt("执行排障".repeat(150));
  answers.push("确认方案并编写实施计划");
  const redesign = await prompt("执行中退回修订设计", [
    ["plan_record", { action: "replan", target: "design", next: "调整共享浏览器边界", docImpact:[{docPath:list()[0].documents.design,sections:['浏览器边界']},{docPath:list()[0].documents.plan,sections:['3. 分步骤改动']}] }],
    ["plan_document", { kind: "design", intent: "revise", content: "# 修订设计" }],
    ["plan_record", { action: "request_design", scope: "修订后设计要点" }],
  ]);
  assert.deepEqual(redesign.map((r) => r.error), [false, false, false], JSON.stringify(redesign));
  assert.equal(list()[0].hasExecuted, true, "replan(design) must preserve hasExecuted");
  assert.equal(compacts, 2, "re-approving design after execution must not trigger compaction again");

  answers.push(true, "确认计划并执行");
  const replanRes = await prompt("同步计划并恢复执行", [
    ["plan_document", { kind: "plan", intent: "revise", content: validPlan("修订计划", ["Task 1"]) }],
    ["plan_record", { action: "propose", milestones: ["Task 1"], affected: ["Task 1"], scope: "恢复执行 Task 1" }],
  ]);
  assert.deepEqual(replanRes.map((r) => r.error), [false, false], JSON.stringify(replanRes));
  assert.equal(list()[0].status, "executing");
  assert.equal(compacts, 2, "re-authorizing plan after replan(design) must not trigger compaction again");
});

test("propose 支持 dropMilestones 显式废弃或改名替换旧里程碑，并拦截非法传参", async (t) => {
  const { prompt, answers } = await fixture(t);
  await prompt("/plan 里程碑改名清理");
  answers.push("确认方案并编写实施计划", "确认计划并执行");
  await prompt("首次推进执行", [
    ["plan_document", { kind: "design", content: "# 设计" }],
    ["plan_record", { action: "request_design", scope: "设计要点" }],
    guidePlan,
    ["plan_document", { kind: "plan", content: validPlan("计划", ["M1 本地单测", "M2 隔离浏览器验证"]) }],
    ["plan_record", { action: "propose", milestones: ["M1 本地单测", "M2 隔离浏览器验证"], scope: "执行 M1 与 M2" }],
    ["plan_record", { action: "verify", index: 1, evidence: "单测通过" }],
  ]);

  // 非法传参拦截：引用不存在的旧里程碑 / 与 milestones 重叠 / 与 affected 重叠
  await prompt("退回修订计划", [
    ["plan_record", { action: "replan", target: "plan", next: "改用当前 Chrome 验证", docImpact:[{docPath:list()[0].documents.design,unchangedReason:'等价验证'},{docPath:list()[0].documents.plan,sections:['4. 验证命令']}] }],
  ]);
  await prompt("修订计划正文", [
    ["plan_document", { kind: "plan", intent: "revise", content: validPlan("修订计划", ["M1 本地单测", "M2 当前 Chrome 验证"]) }],
  ]);

  const invalid = await prompt("非法 dropMilestones 校验", [
    ["plan_record", { action: "propose", milestones: ["M1 本地单测", "M2 当前 Chrome 验证"], dropMilestones: ["不存在项"], scope: "范围" }],
    ["plan_record", { action: "propose", milestones: ["M1 本地单测", "M2 当前 Chrome 验证"], dropMilestones: ["M1 本地单测"], scope: "范围" }],
    ["plan_record", { action: "propose", milestones: ["M1 本地单测", "M2 当前 Chrome 验证"], affected: ["M2 隔离浏览器验证"], dropMilestones: ["M2 隔离浏览器验证"], scope: "范围" }],
  ]);
  assert.deepEqual(invalid.map((r) => r.error), [true, true, true]);
  assert.match(invalid[0].text, /dropMilestones 必须引用原里程碑/);
  assert.match(invalid[1].text, /dropMilestones 不能包含仍在 milestones 中的名称/);
  assert.match(invalid[2].text, /affected 与 dropMilestones 不能包含同一里程碑/);

  // 正确使用 dropMilestones 替换旧里程碑：保留 M1 已验证证据，不残留僵尸项 M2 隔离浏览器验证
  answers.push("确认计划并执行");
  const ok = await prompt("显式废弃旧里程碑并提交", [
    [
      "plan_record",
      {
        action: "propose",
        milestones: ["M1 本地单测", "M2 当前 Chrome 验证"],
        affected: [],
        dropMilestones: ["M2 隔离浏览器验证"],
        scope: "执行 M2 当前 Chrome 验证",
      },
    ],
  ]);
  assert.equal(ok[0].error, false, ok[0].text);
  const p = list()[0];
  assert.deepEqual(p.milestones.map((m) => m.name), ["M1 本地单测", "M2 当前 Chrome 验证"]);
  assert.equal(p.milestones[0].evidence, "单测通过", "existing unaffected milestone evidence must be preserved");
  assert.equal(p.milestones[1].evidence, undefined);

  // 完成 M2 后直接进入待验收（不会被僵尸里程碑卡死）
  const done = await prompt("验证 M2", [
    ["plan_record", { action: "verify", index: 2, evidence: "当前 Chrome 验证通过" }],
  ]);
  assert.equal(done[0].error, false, done[0].text);
  assert.equal(list()[0].status, "acceptance_pending");
});

test("执行态与计划态提示词包含四级变更分流、原地排障约束与能力边界 scope 要求", () => {
  const execPlan = {
    id: "00000000-0000-0000-0000-000000000001",
    goal: "测试执行期变更引导",
    cwd: "/tmp",
    updated: Date.now(),
    depth: "auto",
    status: "executing",
    decisions: [],
    questions: [],
    next: "",
    milestones: [{ name: "M1" }],
    storage: "local",
    documents: {},
  };
  const execText = instructions(execPlan, true);
  assert.match(execText, /原地排障/);
  assert.match(execText, /无需调用 request_execution\(replaceScope:true\) 或 replan/);
  assert.match(execText, /dropMilestones/);

  const planDraft = { ...execPlan, status: "plan_drafting" };
  const planText = instructions(planDraft, false);
  assert.match(planText, /目录\/能力与风险红线边界/);
  assert.match(planText, /dropMilestones/);
});
