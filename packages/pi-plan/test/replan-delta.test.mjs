import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  createAgentSession,
  createEventBus,
  DefaultResourceLoader,
  SessionManager,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { getKeybindings } from "@earendil-works/pi-tui";
import { create, load, localDocument, save, summary } from "../src/state.ts";
import { proposalLines } from "../src/runtime/approval.ts";
import { isPlanStale } from "../src/quality.ts";
import { PI_EVENTS, PROTOCOL_VERSION } from "../../pi-protocol/index.ts";

async function setupSession(t, { withWarp = true } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "plan-replan-delta-"));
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
  const paths = [resolve(import.meta.dirname, "../extensions/plan.ts")];
  if (withWarp) paths.push(resolve(import.meta.dirname, "../../pi-swarm/index.ts"));
  const eventBus = createEventBus();
  const resourceLoader = new DefaultResourceLoader({
    agentDir,
    cwd,
    eventBus,
    additionalExtensionPaths: paths,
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

  const panels = [];
  const answers = [];
  const confirms = [];
  await session.bindExtensions({
    mode: "tui",
    uiContext: {
      setWidget() {},
      setStatus() {},
      notify() {},
      async input() { return undefined; },
      async custom(factory, options) {
        const answer = answers.shift();
        const theme = { fg: (_, text) => text, bold: (text) => text };
        let result;
        const panel = await factory(
          { mode: "fullscreen", terminal: { rows: 50 }, requestRender() {} },
          theme,
          getKeybindings(),
          (v) => { result = v; },
        );
        const rows = panel.render(120).map((line) => line.trim());
        panels.push(rows.join("\n"));
        const index = typeof answer === "string" ? rows.findIndex((line) => line.endsWith(`. ${answer}`)) : -1;
        if (typeof answer === "string") assert.notEqual(index, -1, `Option not found: ${answer}\n${rows.join("\n")}`);
        if (options?.blocked?.kind === "permission") {
          panel.handleInput(index >= 0 ? rows[index].match(/(\d+)\. /)[1] : "\x1b");
          if (index >= 0) panel.handleInput("\r");
        } else {
          panel.handleInput(index >= 0 ? rows[index].match(/(\d+)\. /)[1] : "\x1b");
        }
        panel.dispose();
        return result;
      },
      async select(_title, options) {
        panels.push([_title, ...options].join("\n"));
        return answers.shift();
      },
      async confirm(title) {
        confirms.push(title);
        return false;
      },
    },
  });

  const toolResults = [];
  const customMessages = [];
  session.subscribe((ev) => {
    if (ev.type === "tool_execution_end") toolResults.push({ id: ev.toolCallId, tool: ev.toolName, isError: ev.isError, result: ev.result });
    if (ev.type === "message_end" && ev.message?.role === "custom") customMessages.push(ev.message);
  });
  return { session, cwd, panels, answers, confirms, toolResults, customMessages, eventBus };
}

async function call(f, args, name = "plan_record") {
  const id = `step-${f.toolResults.length}`;
  mockTurns(f.session, [{ content: [{ type: "toolCall", id, name, arguments: args }] }]);
  await f.session.prompt(id);
  await f.session.waitForIdle();
  const result = f.toolResults.find(r => r.id === id);
  return { error: result.isError, text: result.result.content[0].text };
}

test("订单查询改用原表：核销取消项、重开后端、保留展示样例，兼容与联调仍待验证", async t => {
  const f = await setupSession(t, { withWarp: false });
  const p = create("新增订单查询，旧接口保持兼容", f.cwd, "local");
  p.status = "executing";
  p.hasExecuted = true;
  p.decisions = ["新增索引表", "旧接口保持兼容"];
  p.milestones = [
    { name: "新建索引表", evidence: "建表测试通过" },
    { name: "后端查询", evidence: "索引表查询样例通过" },
    { name: "前端展示", evidence: "接口样例展示通过" },
    { name: "历史回填" },
  ];
  await localDocument(p, "design", "# 设计\n## 数据源\n索引表");
  await localDocument(p, "plan", "# 计划\n## 里程碑\n新建索引表、后端查询、前端展示、历史回填");
  save(p);
  await f.session.prompt(`/plan resume ${p.id}`);
  const ok = async (...args) => { const r = await call(f, ...args); assert.equal(r.error, false, r.text); };
  await ok({ action: "checkpoint", questions: ["能否复用原表？"] });
  assert.equal(load(p.id).decisionRevision ?? 0, 0);
  await ok({ action: "replan", target: "design", next: "改用原表，取消索引与回填", questions: [],
    supersedeDecisions: ["新增索引表"], decisionsAppend: ["复用原表"], affected: ["后端查询"],
    docImpact: [{docPath:p.documents.design, sections:["数据源"]}, {docPath:p.documents.plan, sections:["里程碑"]}] });
  assert.equal(load(p.id).decisionRevision, 1);
  assert.deepEqual(load(p.id).supersededDecisions, ["新增索引表"]);
  f.answers.push("确认方案并编写实施计划");
  await ok({ kind:"design", intent:"revise", content:"# 设计\n## 数据源\n复用原表", scope:"复用原表，旧接口保持兼容" }, "plan_document");
  await ok({ kind:"plan", intent:"revise", section:"里程碑", content:"后端查询、前端展示、旧接口兼容、前后端联调。修改 src/orders.ts，执行 npm test。非目标：建表。" }, "plan_document");
  const proposal = { action:"propose", scope:"仅修改后端查询", milestones:["后端查询", "前端展示", "旧接口兼容", "前后端联调"], affected:["后端查询"] };
  const before = load(p.id);
  const missed = await call(f, proposal);
  assert.equal(missed.error, true);
  assert.match(missed.text, /逐项核销.*新建索引表.*历史回填/);
  assert.deepEqual(load(p.id), before);
  f.answers.push("确认计划并执行");
  await ok({ ...proposal, dropMilestones:["新建索引表", "历史回填"] });
  const updated = load(p.id);
  assert.deepEqual(updated.milestones.map(m => m.name), proposal.milestones);
  assert.equal(updated.milestones[0].evidence, undefined);
  assert.equal(updated.milestones[1].evidence, "接口样例展示通过");
  const delta = proposalLines(updated).join("\n");
  for (const line of ["取消：新建索引表", "取消：历史回填", "重开：后端查询", "保留：前端展示", "新增：旧接口兼容", "新增：前后端联调"]) assert.ok(delta.includes(line), delta);
  assert.match(summary(updated), /已验证 1\/4/);
  await ok({ action:"verify", index:1, evidence:"原表查询回归通过" });
  assert.match((await call(f, { action:"accept" })).text, /旧接口兼容.*前后端联调/);
  await ok({ action:"checkpoint", decisions:["复用原表", "兼容旧接口及历史时区"] });
  assert.equal(load(p.id).decisionRevision, 2);
  await ok({ action:"checkpoint", decisions:load(p.id).decisions });
  assert.equal(load(p.id).decisionRevision, 2);
  await ok({ action:"checkpoint", supersedeDecisions:["兼容旧接口及历史时区"] });
  assert.equal(load(p.id).decisionRevision, 3);
});

async function orderTeam(t) {
  const f = await setupSession(t, { withWarp: false });
  const p = create('订单查询时间格式', f.cwd, 'local');
  save(p);
  await f.session.prompt(`/plan resume ${p.id}`);
  f.answers.push('确认并执行');
  const r = await call(f, { request: {
    action: 'propose', lightweight: true, scope: '前后端实现与主控联调', collaboration: true,
    milestones: ['前端展示', '后端查询', '时间字段联调'], integrationMilestones: ['时间字段联调'],
    memberTargets: [{ member: 'web', targetMilestones: ['前端展示'] }, { member: 'api', targetMilestones: ['后端查询'] }],
  } });
  assert.equal(r.error, false, r.text);
  assert.equal(load(p.id).status, 'executing');
  const emit = (event, name, taskId, fields) => f.eventBus.emit(event, { protocolVersion: PROTOCOL_VERSION, name, taskId, ...fields });
  const dispatch = (name, taskId) => emit(PI_EVENTS.WARP_DISPATCHED, name, taskId, { mode: 'worktree' });
  const report = (name, taskId, text) => emit(PI_EVENTS.WARP_REPORTED, name, taskId, { status: '已回报', progress: { state: 'completed', summary: text }, text });
  return { f, current: () => load(p.id), dispatch, report };
}

test('成员均成功但时间格式不一致：不能由回报或遗留说明替代主控联调', async t => {
  const { f, current, dispatch, report } = await orderTeam(t);
  dispatch('web', 'web-1');
  dispatch('api', 'api-1');
  report('web', 'web-1', '按 ISO 8601 字符串渲染通过');
  report('api', 'api-1', '返回 Unix 秒数通过');
  assert.deepEqual(current().dispatches.map(d => [d.status, d.targetMilestones]), [['reported', ['前端展示']], ['reported', ['后端查询']]]);
  assert.equal(current().milestones.some(m => m.evidence), false);
  const verify = fields => call(f, { action: 'verify', ...fields });
  const members = await verify({ results: [{ index: 1, evidence: '前端样例测试通过' }, { index: 2, evidence: '后端单测通过' }] });
  assert.equal(members.error, false, members.text);
  assert.match(summary(current()), /时间字段联调（主控独立集成验证）/);
  const gap = async () => {
    const result = await call(f, { action: 'accept', gapNotes: { 时间字段联调: '两人均成功' } });
    assert.equal(result.error, true);
    assert.match(result.text, /集成验证缺口.*时间字段联调.*主控独立 verify/);
    assert.equal(current().status, 'executing');
  };
  await gap();
  const unsupported = await verify({ index: 3, evidence: '成员均已完成' });
  assert.equal(unsupported.error, true);
  assert.match(unsupported.text, /主控须独立 verify/);
  const claimed = await verify({ index: 3, evidence: '成员成功', evidenceType: 'tool_output', toolRef: 'warp:api-1' });
  assert.match(claimed.text, /成员回报不能作为验证证据/);
  const failed = await verify({ index: 3, outcome: 'failed', evidence: '实际响应为 Unix 秒，前端期望 ISO 8601' });
  assert.equal(failed.error, false, failed.text);
  await gap();
  const passed = await verify({ index: 3, evidenceType: 'tool_output', toolRef: 'npm run e2e', evidence: '实际请求按 ISO 8601 返回，页面时区与历史订单一致' });
  assert.equal(passed.error, false, passed.text);
  assert.equal(current().status, 'acceptance_pending');
  const accepted = await call(f, { action: 'accept' });
  assert.equal(accepted.error, false, accepted.text);
  assert.match(f.panels.at(-1), /时间字段联调（主控独立集成验证）/);
});

test('设计变更后的在途旧回报按任务号隔离，不能作为当前通过证据', async t => {
  const { f, current, dispatch, report } = await orderTeam(t);
  dispatch('api', 'old');
  const changed = await call(f, { action: 'replan', target: 'design', affected: ['后端查询'], next: '改用原表' });
  assert.equal(changed.error, false, changed.text);
  assert.equal(current().decisionRevision, 1);
  report('api', 'old', '索引表版本测试通过');
  const p = current();
  assert.equal(p.status, 'planning');
  assert.deepEqual(p.dispatches, [{ member: 'api', taskId: 'old', dispatchedAtRevision: 0, targetMilestones: ['后端查询'], status: 'stale_report' }]);
  assert.match(summary(p), /stale_report.*过时参考，不计通过/);
  assert.equal(p.milestones.some(m => m.evidence), false);
});

test('局部重议保留授权，同一成员新旧派工乱序回报，批量验证不得引用过时任务', async t => {
  const { f, current, dispatch, report } = await orderTeam(t);
  dispatch('api', 'first');
  const change = await call(f, { action: 'replan', target: 'patch', affected: ['后端查询'], next: '修正格式化逻辑' });
  assert.equal(change.error, false, change.text);
  dispatch('api', 'second');
  report('api', 'second', '新版完成');
  report('api', 'first', '旧版完成');
  assert.deepEqual(current().dispatches.map(d => [d.dispatchedAtRevision, d.status]), [[0, 'stale_report'], [1, 'reported']]);
  const result = await call(f, { action: 'verify', results: [{ index: 1, evidence: '样例通过' }, { index: 2, evidence: '旧版完成', toolRef: 'first' }] });
  assert.equal(result.error, true);
  assert.match(result.text, /stale_report/);
  assert.equal(current().milestones.some(m => m.evidence), false);
});

test('切换聚焦后回报和费用归还原规划，不污染新任务', async t => {
  const { f, current, dispatch } = await orderTeam(t);
  dispatch('web', 'in-flight');
  const second = create('无关任务', f.cwd, 'local');
  save(second);
  await f.session.prompt(`/plan resume ${second.id}`);
  const snap = {};
  f.eventBus.emit(PI_EVENTS.PLAN_SNAPSHOT, snap);
  assert.equal(snap.plan.id, second.id);
  const before = load(second.id);
  f.eventBus.emit(PI_EVENTS.WARP_REPORTED, { name: 'web', taskId: 'in-flight', status: '已回报', usage: { cost: 0.25 } });
  assert.equal(current().dispatches[0].status, 'reported');
  assert.equal(current().governance.totalCostUsd, 0.25);
  assert.deepEqual(load(second.id), before);
});

function mockTurns(session, turns) {
  let i = 0;
  session.agent.streamFunction = () => {
    const stream = createAssistantMessageEventStream();
    const turn = turns[i++] ?? { content: [{ type: "text", text: "done" }] };
    const message = {
      role: "assistant",
      content: turn.content,
      api: "openai-responses",
      provider: "openai",
      model: "gpt-4o",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: turn.content.some((c) => c.type === "toolCall") ? "toolUse" : "stop",
      timestamp: Date.now(),
    };
    stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason: message.stopReason, message });
    stream.end();
    return stream;
  };
}

test("replan(target=patch): keeps execution grant, preserves passed milestones, supersedes old decisions, and syncs design section without double approval", async (t) => {
  const f = await setupSession(t, { withWarp: false });
  const p = create("小红书日报优化", f.cwd, "local");
  p.status = "ready";
  p.designVersion = 1;
  p.planDesignVersion = 1;
  p.decisions = ["正文展示中性和负面笔记", "互动量>=100标红"];
  p.autoReviewed = { design: true, plan: true };
  p.milestones = [
    { name: "M1：23 列 Excel 附件通过验证", evidence: "已通过 151 例" },
    { name: "M2：预发验收" },
  ];
  await localDocument(p, "design", "# 技术方案\n\n## 1. 正文规则\n\n展示中性和负面。\n");
  await localDocument(p, "plan", "# 实施计划\n\n## 1. 里程碑\n\n- M1：23 列 Excel 附件通过验证\n- M2：预发验收\n");
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);

  f.answers.push("确认并执行");
  mockTurns(f.session, [
    {
      content: [
        {
          type: "toolCall",
          id: "exec1",
          name: "plan_record",
          arguments: {
            action: "request_execution",
            scope: "仅修改 src/mail 目录并跑单测",
            grantSpec: { writeGlobs: ["src/mail/**"] },
          },
        },
      ],
    },
    {
      content: [
        {
          type: "toolCall",
          id: "patch1",
          name: "plan_record",
          arguments: {
            action: "replan",
            target: "patch",
            docImpact: [{docPath:p.documents.design,sections:['1. 正文规则']},{docPath:p.documents.plan,unchangedReason:'仅列原里程碑，新增项单独跟踪'}],
            patchMilestone: "M3：仅负面筛选与空标题前30字通过验证",
            decisionsAppend: ["邮件正文仅展示负面笔记，空标题取正文前30字"],
            supersedeDecisions: ["中性和负面"],
            next: "仅改展示和过滤，不改附件与契约",
          },
        },
      ],
    },
    {
      content: [
        {
          type: "toolCall",
          id: "doc1",
          name: "plan_document",
          arguments: {
            kind: "design",
            intent: 'sync', section: "1. 正文规则",
            content: "仅展示负面笔记；标题为空时取正文前 30 字。",
          },
        },
      ],
    },
    {
      content: [
        {
          type: "toolCall",
          id: "write1",
          name: "write",
          arguments: { path: "src/mail/renderer.ts", content: "export const onlyNegative = true;\n" },
        },
      ],
    },
    { content: [{ type: "text", text: "patched" }] },
  ]);

  await f.session.prompt("执行并做局部微调");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();

  const byId = new Map(f.toolResults.map((r) => [r.id, r]));
  assert.equal(byId.get("patch1")?.isError, false, JSON.stringify(byId.get("patch1")));
  assert.match(byId.get("patch1")?.result.content[0].text ?? "", /已记录局部微调变更/);
  assert.match(byId.get("patch1")?.result.content[0].text ?? "", /已归档 1 条被推翻的旧决策/);
  assert.equal(byId.get("doc1")?.isError, false);
  assert.equal(byId.get("write1")?.isError, false, "execution grant must remain active after patch replan + design section sync");
  assert.equal(f.panels.length, 1, "only initial execution confirmation panel should appear; no double approval");

  const saved = load(p.id);
  assert.equal(saved.status, "executing");
  assert.equal(saved.governance?.replanCount ?? 0, 0, "patch replan must not consume replanCount");
  assert.equal(saved.autoReviewed?.design, true, "patch replan must not clear autoReviewed");
  assert.equal(saved.milestones[0].evidence, "已通过 151 例", "unrelated passed milestone must stay verified");
  assert.equal(saved.milestones[2]?.name, "M3：仅负面筛选与空标题前30字通过验证");
  assert.deepEqual(saved.decisions, ["互动量>=100标红", "邮件正文仅展示负面笔记，空标题取正文前30字"]);
  assert.deepEqual(saved.supersededDecisions, ["正文展示中性和负面笔记"]);
  assert.equal(isPlanStale(saved), false, "patch design sync must not falsely mark plan stale");
});

test("设计重议后显式派审可发送增量变更，并标记旧版本裁决", async (t) => {
  const f = await setupSession(t, { withWarp: true });
  const p = create("按公司每轮合并发信架构重构", f.cwd, "local");
  p.status = "executing";
  p.hasExecuted = true;
  p.designVersion = 1;
  p.planDesignVersion = 1;
  p.autoReviewed = { design: true, plan: true };
  p.autoReviewRounds = { design: 2, plan: 1 };
  p.governance = { autoReviewCount: 3, replanCount: 0 };
  p.milestones = [{ name: "M1：同步合并与发信" }];
  await localDocument(p, "design", "# 技术方案\n\n## 1. 现状\n\n按数据集发信。\n");
  await localDocument(p, "plan", "# 实施计划\n\n## 1. 里程碑\n\n- M1：同步合并与发信\n");
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);
  f.answers.push("深度源码评审（Warp 只读成员）");
  mockTurns(f.session, [
    {
      content: [
        {
          type: "toolCall",
          id: "rp_design",
          name: "plan_record",
          arguments: { action: "replan", target: "design", next: "改为按公司每轮合并发信", docImpact:[{docPath:p.documents.design,sections:['1. 现状']},{docPath:p.documents.plan,sections:['1. 里程碑']}] },
        },
      ],
    },
    {
      content: [
        {
          type: "toolCall",
          id: "save_v2",
          name: "plan_document",
          arguments: {
            kind: "design",
            intent: "revise",
            content: "# 技术方案 v2\n\n## 1. 现状\n\n按公司每轮合并发信。\n",
            scope: "每家公司每轮同步合并为一封日报",
          },
        },
      ],
    },
    {
      content: [
        {
          type: "toolCall",
          id: "send_rev",
          name: "agent_send",
          arguments: { to: "reviewer", message: "补充：跨日重试不漂移" },
        },
      ],
    },
    {
      content: [
        {
          type: "toolCall",
          id: "save_v3",
          name: "plan_document",
          arguments: {
            kind: "design",
            intent: "revise",
            content: "# 技术方案 v3\n\n## 1. 现状\n\n按公司每轮合并发信，且增加跨日防漂移。\n",
          },
        },
      ],
    },
    { content: [{ type: "text", text: "done" }] },
  ]);

  await f.session.prompt("架构级重设计并测试评审并发");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();

  const byId = new Map(f.toolResults.map((r) => [r.id, r]));
  assert.equal(f.confirms.length, 0, "replan(target=design) sets pendingRevision so full rewrite should not prompt overwrite confirm");
  assert.equal(byId.get("save_v2")?.isError, false);
  assert.match(
    byId.get("save_v2")?.result.content[0].text ?? "",
    /用户已授权.*深度源码评审/,
  );
  // agent_send should not be blocked by pi-plan read-only guard (it may fail in pi-warp because no live 'reviewer' member exists, which is NOT a '规划只读' block)
  const sendText = byId.get("send_rev")?.result.content[0].text ?? "";
  assert.doesNotMatch(sendText, /规划只读/, "guardDeepReview must allow agent_send from coordinator");

  // Updating design from v2 -> v3 while v2 deep review is in flight must emit stale review warning
  assert.match(byId.get("save_v3")?.result.content[0].text ?? "", /v2.*在途深度评审.*v3/);

  // Simulate delayed verdict arriving for v2 after design already moved to v3
  f.eventBus.emit(PI_EVENTS.WARP_REPORTED, {
    protocolVersion: PROTOCOL_VERSION,
    name: "reviewer",
    status: "完成",
    reviewVerdict: {
      verdict: "pass",
      summary: "v2 复审通过",
      blocking: [],
      advisory: [],
    },
  });
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();

  const verdictMsg =
    f.customMessages.find((m) => m.customType === "pi-plan-review-verdict") ??
    f.session.sessionManager.getEntries().find((e) => e.type === "custom_message" && e.customType === "pi-plan-review-verdict");
  assert.ok(verdictMsg, "verdict custom message should be emitted");
  assert.match(verdictMsg.content, /已过期裁决.*v2.*v3/);
  assert.equal(verdictMsg.details?.stale, true);

  const saved = load(p.id);
  assert.equal(saved.governance?.replanDesignReviewCount, undefined);
  assert.equal(saved.designVersion, 3);
});
