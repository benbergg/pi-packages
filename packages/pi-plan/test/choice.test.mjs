import test from "node:test";
import assert from "node:assert/strict";
import { createChoices } from "../src/choice.ts";
import { record, prepareRecord } from "../src/record.ts";
import { create } from "../src/state.ts";
import { coordinates, describeClose, previewClose, resolveClose } from "../src/wiki.ts";

test("改范围、章节、跳过来源需要重确认，顺序无关", () => {
  const actions = [{action:"create",sourceDoc:"a",scope:"global",type:"reference",title:"一"},
    {action:"merge",sourceDoc:"b",targetPath:"page",section:"一"}, {action:"skip",sourceDoc:"c"}];
  const original = coordinates("task",actions);
  assert.equal(original,coordinates("task",actions.toReversed()));
  for (const [i, change] of [{scope:"repo:test"},{section:"二"},{sourceDoc:"d"}].entries()) {
    assert.notEqual(original,coordinates("task",actions.with(i,{...actions[i],...change})));
  }
});

test("冲突取消、无 UI 不代选；分别命名后展示最终目标", async () => {
  const docs = ["a","b"];
  const titles = ["调研结论","实测结论"];
  const ctx = {hasUI:false,ui:{input:async()=>titles.shift()},executeTool:async()=>({result:{content:[],details:{
    recommendedActions:docs.map(sourceDoc=>({sourceDoc,action:"create",suggestedTitle:"同名",suggestedScope:"global",suggestedType:"reference"})),
    conflicts:[{target:"同名",docs}],
  }}})};
  const preview = await previewClose(ctx, "task");
  assert.equal(await resolveClose(ctx,"task",{choose:assert.fail},preview),undefined);
  ctx.hasUI=true;
  assert.equal(await resolveClose(ctx,"task",{choose:()=>undefined},preview),undefined);
  const result = await resolveClose(ctx,"task",{choose:()=>"分别命名"},preview);
  assert.match(result.content,/调研结论[\s\S]+实测结论/);
});

test('归档摘要明确废弃及替代目标，空动作仍是有效坐标', () => {
  const result = describeClose('t', [{ action:'supersede', sourceDoc:'a', targetPath:'old', supersededBy:'new' }]);
  assert.match(result.content, /废弃 old，替代为 new/);
  assert.equal(describeClose('t', []).ops, '');
});

test("同名修订不沿用通过证据，单条缺 index 单独提示", async () => {
  const p = create("修订", process.cwd(), "local");
  p.status="plan_ready";
  p.revised=true;
  p.milestones=[{name:"检查", evidence:"旧观察"}];
  await assert.rejects(record(p,{action:"propose",scope:"本地验证",milestones:["检查"]},{},false,()=>{}), /affected/);
  await record(p,{action:"propose",scope:"本地验证",milestones:["检查"],affected:["检查"]},{},false,()=>{});
  assert.equal(p.milestones[0].evidence,undefined);
  assert.equal(p.milestones[0].observation,"旧观察");
  assert.throws(() => prepareRecord({action:"verify",evidence:"观察"}), /参数与动作不匹配/);
});

function choices(ask) {
  return createChoices({ events: { emit(name, receive) {
    if (name === "pi-warp:ui-prompt-bridge") return;
    assert.equal(name, "pi-ask:resolve");
    if (ask) receive(ask);
  } } });
}

test("权限确认仅传固定选项和完整范围，不接受自由文本授权", async () => {
  const ctx = { mode: "tui", signal: new AbortController().signal };
  const api = choices(async (context, questions, kind, signal) => {
    assert.equal(context, ctx);
    assert.equal(signal, ctx.signal);
    assert.equal(kind, "permission");
    assert.deepEqual(questions, [{ question: "核对范围\n禁止外发", allowOther: false, options: [{ label: "确认" }, { label: "取消" }] }]);
    return { status: "submitted", answers: [{ selected: [], text: "确认" }] };
  });
  assert.equal(await api.confirmAction(ctx, "核对范围", "禁止外发"), false);
});

test("单题传递手填，取消或异常不再弹第二次", async () => {
  const api = choices(async (_, questions, kind) => {
    assert.equal(kind, "question");
    assert.equal(questions.length, 1);
    assert.equal(questions[0].allowOther, true);
    return { status: "submitted", answers: [{ selected: [], text: "第三种" }] };
  });
  assert.equal((await api.askQuestion({}, "选择", ["A", "B"])).text, "第三种");
  assert.equal(await choices(() => ({ status: "cancelled" })).choose({}, "选择", ["A"]), undefined);
  await assert.rejects(choices(() => { throw new Error("UI error"); }).choose({}, "选择", ["A"]), /UI error/);
});

test("未安装时原生选择、输入、权限及可检索列表保持可用", async () => {
  const api = choices();
  const ctx = { ui: { select: (_, options) => options.at(-1), input: () => "文本", confirm: () => true } };
  assert.equal((await api.askQuestion(ctx, "选择", ["A"])).text, "文本");
  assert.equal(await api.confirmAction(ctx, "标题", "范围"), true);
  assert.equal(await api.selectTask(ctx, "接续", Array.from({ length: 11 }, (_, i) => String(i))), "10");
});

test("coordinates 忽略 sourceDocs 顺序与空字符串默认值", () => {
  const a = coordinates("t", [{ action: "create", sourceDoc: "a", sourceDocs: ["a", "b"], scope: "global", type: "reference", title: "页", lib: "" }]);
  const b = coordinates("t", [{ action: "create", sourceDoc: "a", sourceDocs: ["b", "a"], scope: "global", type: "reference", title: "页", lib: "global" }]);
  assert.equal(a, b);
  const m1 = coordinates("t", [{ action: "merge", sourceDoc: "a", targetPath: "p", section: "" }]);
  const m2 = coordinates("t", [{ action: "merge", sourceDoc: "a", targetPath: "p" }]);
  assert.equal(m1, m2);
});
