import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { getKeybindings } from "@earendil-works/pi-tui";
import {
  archive,
  childrenOf,
  create,
  createChild,
  findPlan,
  list,
  load,
  localDocument,
  save,
  summary,
} from "../src/state.ts";

async function createSplitFixture(t, options = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "plan-split-test-"));
  const agentDir = join(tmp, "agent");
  const cwd = join(tmp, "project");
  for (const d of [agentDir, cwd]) mkdirSync(d, { recursive: true });
  Object.assign(process.env, {
    PI_OFFLINE: "1",
    PI_CODING_AGENT_DIR: agentDir,
    OPENAI_API_KEY: "test-only",
  });
  const modelRuntime = await ModelRuntime.create({ agentDir });
  const model = modelRuntime.getModel("openai", "gpt-4o");
  assert.ok(model);
  const resourceLoader = new DefaultResourceLoader({
    agentDir,
    cwd,
    additionalExtensionPaths: [resolve(import.meta.dirname, "../extensions/plan.ts")],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    agentDir,
    cwd,
    resourceLoader,
    modelRuntime,
    model,
    sessionManager: SessionManager.inMemory(cwd),
  });
  t.after(() => session.dispose());

  const notes = [];
  const panels = [];
  const answers = [];
  const results = [];
  const newSessionCalls = [];
  const errors = [];

  await session.bindExtensions({
    mode: "tui",
    uiContext: {
      setWidget() {},
      setStatus() {},
      notify(m) {
        notes.push(m);
      },
      async custom(factory, opts) {
        const answer = answers.shift();
        const theme = { fg: (_, text) => text, bold: (text) => text };
        let result;
        const panel = await factory(
          { mode: "fullscreen", terminal: { rows: 50 }, requestRender() {} },
          theme,
          getKeybindings(),
          (v) => {
            result = v;
          },
        );
        const rows = panel.render(120).map((line) => line.trim());
        panels.push(rows.join("\n"));
        const index =
          typeof answer === "string"
            ? rows.findIndex((line) => line.includes(answer))
            : -1;
        if (typeof answer === "string") assert.notEqual(index, -1, rows.join("\n"));
        if (answer?.text) {
          const other = rows.find((line) => line.includes("其他：自由输入"));
          if (other) panel.handleInput(other.match(/(\d+)\. /)[1]);
          for (const ch of answer.text) panel.handleInput(ch);
          panel.handleInput("\r");
        } else if (opts?.blocked?.kind === "permission") {
          if (answer) {
            panel.handleInput(index >= 0 ? rows[index].match(/(\d+)\. /)[1] : "1");
            panel.handleInput("\r");
          } else {
            panel.handleInput("\x1b");
          }
        } else {
          panel.handleInput(index >= 0 ? rows[index].match(/(\d+)\. /)[1] : answer ? "1" : "\x1b");
        }
        panel.dispose();
        return result;
      },
      async select(title, opts) {
        panels.push([title, ...opts].join("\n"));
        const answer = answers.shift();
        if (typeof answer === "string") {
          const match = opts.find((o) => o.includes(answer));
          assert.ok(match, `expected option containing "${answer}" in: ${opts.join(" | ")}`);
          return match;
        }
        return answer === true ? opts[0] : undefined;
      },
      input: async () => answers.shift()?.text,
    },
    ...(options.mockNewSession
      ? {
          commandContextActions: {
            waitForIdle: () => session.agent.waitForIdle(),
            newSession: async (opts) => {
              const recorded = { parentSession: opts?.parentSession, entries: [], messages: [] };
              if (opts?.setup) {
                const fakeSm = {
                  appendCustomEntry(customType, data) {
                    recorded.entries.push({ customType, data });
                    return "entry-1";
                  },
                };
                await opts.setup(fakeSm);
              }
              if (opts?.withSession) {
                const fakeNextCtx = {
                  async sendUserMessage(content) {
                    recorded.messages.push(content);
                  },
                };
                await opts.withSession(fakeNextCtx);
              }
              newSessionCalls.push(recorded);
              return { cancelled: false };
            },
            fork: async () => ({ cancelled: true }),
            navigateTree: async () => ({ cancelled: true }),
            switchSession: async () => ({ cancelled: true }),
            reload: async () => {},
          },
        }
      : {}),
    onError: (e) => errors.push(e),
  });

  let turns = [];
  let callId = 0;
  session.subscribe((e) => {
    if (e.type === "tool_execution_end") results.push(e);
  });
  session.agent.streamFunction = () => {
    const stream = createAssistantMessageEventStream();
    const call = turns.shift();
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
            id: `c${++callId}`,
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

  return {
    cwd,
    session,
    notes,
    panels,
    answers,
    results,
    newSessionCalls,
    errors,
    async prompt(text, script = [], reply = []) {
      turns = [...script];
      answers.push(...reply);
      await session.prompt(text);
      await new Promise((r) => setImmediate(r));
      await session.waitForIdle();
      await new Promise((r) => setImmediate(r));
      await session.waitForIdle();
    },
  };
}

test('父项 done 与 accept 拦截未派生子项', async t => {
  const f = await createSplitFixture(t);
  await f.prompt('/plan 父项');
  const parent = list()[0];
  await f.prompt('拆分', [['plan_record', {action:'split',chunks:[{title:'A',goal:'改文案'}]}]]);
  await f.prompt('/plan done');
  assert.equal(load(parent.id).status,'planning');
  await f.prompt('验收',[['plan_record',{action:'accept'}]]);
  assert.match(f.results.at(-1).result.content[0].text,/尚未验收：A/);
});

test('子项全部通过不替代集成验证，重开后父项重新核对子结果', async t => {
  const f = await createSplitFixture(t);
  await f.prompt('/plan 联合验收');
  const parent = list()[0];
  const child = createChild(parent,{title:'接口',goal:'接口确认'});
  child.status = 'completed';
  save(child);
  parent.milestones = [{name:'集成验证'}];
  parent.status = 'acceptance_pending';
  save(parent);
  await f.prompt('/plan resume '+parent.id);
  const accept = [['plan_record',{action:'accept'}]];
  await f.prompt('验收',accept);
  assert.match(f.results.at(-1).result.content[0].text,/待复验：集成验证/);
  child.status = 'acceptance_pending';
  save(child);
  await f.prompt('再次验收',accept);
  assert.match(f.results.at(-1).result.content[0].text,/尚未验收：接口/);
});

for (const partial of [false,true]) test(`父项汇总须确认，接受遗留=${partial}`, async t => {
  const f = await createSplitFixture(t);
  await f.prompt('/plan 分块交付');
  const parent = list()[0];
  for (const title of ['文案','契约']) {
    const child = createChild(parent,{title,goal:title});
    child.status = 'completed';
    if (partial && title === '契约') {
      child.acceptedGaps = ['集成'];
      child.gapNotes = {集成:'待联调'};
    }
    save(child);
  }
  const accept = [['plan_record',{action:'accept'}]];
  await f.prompt('先看',accept,['暂不结项']);
  assert.equal(load(parent.id).status,'planning');
  const panel = f.panels.at(-1);
  assert.match(panel,partial ? /通过 1\/2，接受遗留 1/ : /通过 2\/2，接受遗留 0/);
  if (partial) assert.match(panel,/待联调/);
  await f.prompt('确认',accept,[partial ? '接受以上遗留并结项（不计为通过）' : '验收并结项并应用以上变更']);
  const done = findPlan(parent.id);
  assert.equal(done.archived,true);
  assert.equal(done.plan.acceptedGaps.length,Number(partial));
});

test("state: createChild, findPlan, childrenOf, and live parent/child summary aggregation", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "plan-split-state-"));
  const agentDir = join(tmp, "agent");
  const cwd = join(tmp, "project");
  for (const d of [agentDir, cwd]) mkdirSync(d, { recursive: true });
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const parent = create("VXE 表格稳定性整体重构", cwd, "local");
  parent.taskName = "VXE整体重构";
  parent.depth = "deep";
  parent.decisions = ["共享不变量：绝不触发误点击", "先 PoC 再接入生产"];
  await localDocument(parent, "design", "# 总体技术方案\n\n共享架构约束。");
  save(parent);

  const child1 = createChild(parent, {
    title: "影子核验 PoC",
    goal: "先在隔离环境验证 VXE 行身份影子核验",
  });
  assert.equal(child1.parentId, parent.id);
  assert.equal(child1.depth, "auto");
  assert.deepEqual(child1.decisions, parent.decisions);
  assert.equal(child1.parentDocuments?.design, parent.documents.design);
  child1.milestones = [{ name: "复现错行", evidence: "44/44 通过" }];
  child1.status = "completed";
  child1.charter = { mode: "poc", verdict: "iterate", verdictNote: "继续下一阶段" };
  save(child1);
  archive(child1);

  const childNoInherit = createChild(parent, {
    title: "独立子块",
    goal: "不继承父决策",
    inheritDecisions: false,
  });
  assert.deepEqual(childNoInherit.decisions, []);

  parent.workstreams = [
    { title: "影子核验 PoC", goal: child1.goal, planId: child1.id },
    { title: "取消机制探针", goal: "验证 Chromium 无点击取消机制" },
  ];
  save(parent);

  assert.equal(findPlan(child1.id)?.archived, true);
  assert.equal(childrenOf(parent.id).length, 1);

  const parentSum = summary(parent);
  assert.match(parentSum, /子规划拆解（通过 1\/2，接受遗留 0）：/);
  assert.match(parentSum, /✓ 1\. 影子核验 PoC \[.+ · 已完成 · 里程碑 1\/1 · 继续迭代\]/);
  assert.match(parentSum, /○ 2\. 取消机制探针 \[待派生\]/);

  const childSum = summary(child1);
  assert.match(childSum, new RegExp(`父规划：VXE整体重构 \\(${parent.id.slice(0, 8)} · 规划中\\)`));
  assert.match(childSum, /父规划参考文档（只读）：design=/);
});

test("plan_record split saves chunks, spawns selected child, and launches fresh session via newSession", async (t) => {
  const f = await createSplitFixture(t, { mockNewSession: true });

  await f.prompt("/plan VXE 表格错行治理总纲");
  const parent = list()[0];
  assert.ok(parent);

  await f.prompt(
    "把大任务拆成两块",
    [
      [
        "plan_record",
        {
          action: "checkpoint",
          decisions: ["共享红线：禁止任何误点击"],
        },
      ],
      [
        "plan_record",
        {
          action: "split",
          chunks: [
            { title: "影子核验 PoC", goal: "在隔离 Chromium 验证 VXE 稳定行键" },
            { title: "生产接入", goal: "在 extension 主链路接入错行拒绝" },
          ],
        },
      ],
    ],
    ["启动第 1 块（新会话）：影子核验 PoC"],
  );

  // Allow agent_settled -> /plan-session to complete
  await f.session.agent.waitForIdle();
  await new Promise((r) => setTimeout(r, 50));
  await f.session.agent.waitForIdle();

  assert.equal(f.errors.length, 0, JSON.stringify(f.errors));
  const updatedParent = load(parent.id);
  assert.equal(updatedParent.workstreams?.length, 2);
  const childId = updatedParent.workstreams[0].planId;
  assert.ok(childId, "chunk 1 should be linked to a spawned child planId");
  assert.equal(updatedParent.workstreams[1].planId, undefined);

  const child = load(childId);
  assert.equal(child.parentId, parent.id);
  assert.equal(child.taskName, "影子核验 PoC");
  assert.deepEqual(child.decisions, ["共享红线：禁止任何误点击"]);

  assert.equal(f.newSessionCalls.length, 1, "should invoke ctx.newSession once for clean handoff");
  assert.deepEqual(f.newSessionCalls[0].entries, [{ customType: "pi-plan", data: childId }]);
  assert.equal(f.newSessionCalls[0].messages.length, 1);
  assert.match(f.newSessionCalls[0].messages[0], /影子核验 PoC/);
  assert.match(f.newSessionCalls[0].messages[0], /在隔离 Chromium 验证 VXE 稳定行键/);
});

test("/plan split <目标> falls back cleanly when newSession unavailable and blocks nested grandchild split", async (t) => {
  const f = await createSplitFixture(t, { mockNewSession: false });

  await f.prompt("/plan 总体重构规划");
  const parent = list()[0];
  assert.ok(parent);

  await f.prompt("/plan split 独立探针验证");
  await f.session.agent.waitForIdle();
  await new Promise((r) => setTimeout(r, 50));
  await f.session.agent.waitForIdle();

  const updatedParent = load(parent.id);
  assert.equal(updatedParent.workstreams?.length, 1);
  const childId = updatedParent.workstreams[0].planId;
  assert.ok(childId);
  const child = load(childId);
  assert.equal(child.parentId, parent.id);
  assert.equal(child.goal, "独立探针验证");

  // Because newSession is unavailable in bare inMemory fixture, fallback focuses child in current session.
  // Attempting a nested split from inside child should be rejected.
  await f.prompt("再拆一层", [
    [
      "plan_record",
      {
        action: "split",
        chunks: [{ title: "孙子块", goal: "不应允许" }],
      },
    ],
  ]);
  const splitErr = f.results.find((r) => r.toolName === "plan_record" && r.isError);
  assert.ok(splitErr, "nested grandchild split should return an error");
  assert.match(splitErr.result.content[0].text, /当前已是子规划/);

  // Running /plan split from inside child offers returning to parent
  await f.prompt("/plan split", [], ["查看父规划摘要"]);
  assert.ok(
    f.notes.some((n) => n.includes("子规划拆解（通过 0/1，接受遗留 0）")),
    `expected parent summary in notes: ${f.notes.join("\n---\n")}`,
  );
});
