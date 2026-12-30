import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { renderReviewHtml, startWebReviewServer } from "../src/web-review.ts";

const sampleInput = {
  stage: "design",
  round: 2,
  title: "支付幂等改造",
  goal: "避免重复扣款",
  docPath: "/tmp/design.md",
  markdown: "# 总体设计\n\n## 幂等键\n\n使用 `order_id` 作为唯一键。",
  scope: "只改支付回调处理器",
  history: [
    { stage: "design", round: 1, verdict: "rejected", reason: "缺少并发冲突回滚方案", at: 1700000000000 },
  ],
};

test('网页严授权仅在计划允许收紧时回传 strict，不改原批准结果', async t => {
  for (const allowStrict of [false, true]) {
    const srv = await startWebReviewServer({ ...sampleInput, stage:'plan', allowStrict });
    t.after(() => srv.close());
    const res = await fetch(new URL('api/decision', srv.url), { method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({token:srv.token, verdict:'approved_strict'}) });
    assert.equal(res.status, allowStrict ? 200 : 400);
    if (allowStrict) assert.deepEqual(await srv.decision, {status:'approved', strict:true});
  }
});

test('仅合资格的设计网页接受独立 design_only 决定', async t => {
  for (const [stage, allowDesignOnly, expected] of [['plan', true, 400], ['design', false, 400], ['design', true, 200]]) {
    const srv = await startWebReviewServer({ ...sampleInput, stage, allowDesignOnly });
    t.after(() => srv.close());
    const response = await fetch(new URL('api/decision', srv.url), { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: srv.token, verdict: 'design_only', reason: '只交付设计' }) });
    assert.equal(response.status, expected);
    if (response.ok) assert.deepEqual(await srv.decision, { status: 'design_only', note: '只交付设计' });
  }
});

test("renderReviewHtml 转义脚本注入并包含审核上下文与历史记录", () => {
  const html = renderReviewHtml({ ...sampleInput, title: "</script><script>alert(1)</script>" }, "tok-123");
  assert.doesNotMatch(html, /<\/script><script>alert\(1\)<\/script>/);
  assert.match(html, /技术方案审核/);
  assert.match(html, /第 2 轮/);
  assert.match(html, /缺少并发冲突回滚方案/);
});

test("Web 审核服务校验令牌、拦截空原因打回并正确回传不通过原因", async (t) => {
  const srv = await startWebReviewServer(sampleInput);
  t.after(() => srv.close());

  const base = srv.url.split("?")[0];
  const badGet = await fetch(`${base}?token=wrong`);
  assert.equal(badGet.status, 403);

  const okGet = await fetch(srv.url);
  assert.equal(okGet.status, 200);
  const page = await okGet.text();
  assert.match(page, /支付幂等改造/);

  const badPost = await fetch(`${base}api/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: "wrong", verdict: "approved" }),
  });
  assert.equal(badPost.status, 403);

  const emptyReject = await fetch(`${base}api/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: srv.token, verdict: "rejected", reason: "   " }),
  });
  assert.equal(emptyReject.status, 400);

  const okReject = await fetch(`${base}api/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: srv.token, verdict: "rejected", reason: "【幂等键】需要补齐唯一索引迁移脚本" }),
  });
  assert.equal(okReject.status, 200);

  const decision = await srv.decision;
  assert.deepEqual(decision, { status: "rejected", reason: "【幂等键】需要补齐唯一索引迁移脚本" });
});

test("Web 审核服务回传审核通过（含附注）与暂缓", async (t) => {
  const srv1 = await startWebReviewServer({ ...sampleInput, stage: "plan", round: 1, milestones: ["补充单测"] });
  t.after(() => srv1.close());
  const base1 = srv1.url.split("?")[0];
  const res1 = await fetch(`${base1}api/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: srv1.token, verdict: "approved", reason: "先跑通核心用例" }),
  });
  assert.equal(res1.status, 200);
  assert.deepEqual(await srv1.decision, { status: "approved", note: "先跑通核心用例" });

  const srv2 = await startWebReviewServer(sampleInput);
  t.after(() => srv2.close());
  const base2 = srv2.url.split("?")[0];
  const res2 = await fetch(`${base2}api/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: srv2.token, verdict: "cancelled" }),
  });
  assert.equal(res2.status, 200);
  assert.deepEqual(await srv2.decision, { status: "cancelled" });
});

test("renderReviewHtml 支持 Mermaid 图表容器与离线脚本注入，无图表时不注入脚本", () => {
  const noChartHtml = renderReviewHtml(sampleInput, "tok-1");
  assert.doesNotMatch(noChartHtml, /\/assets\/mermaid\.min\.js/);

  const chartInput = {
    ...sampleInput,
    markdown: "# 交互设计\n\n```mermaid\nsequenceDiagram\n  A->>B: 请求\n  B-->>A: 响应\n```\n",
  };
  const chartHtml = renderReviewHtml(chartInput, "tok-2", {
    mermaidScriptUrl: "/assets/mermaid.min.js?token=tok-2",
  });
  assert.match(chartHtml, /<script src="\/assets\/mermaid\.min\.js\?token=tok-2"><\/script>/);
  assert.match(chartHtml, /renderMermaidDiagrams/);
  assert.match(chartHtml, /mermaid-block/);
});

test("Web 审核服务按需离线提供 /assets/mermaid.min.js 并校验令牌", async (t) => {
  const chartSrv = await startWebReviewServer({
    ...sampleInput,
    markdown: "# 流程图\n\n```mermaid\nflowchart TD\n  A[开始] --> B[结束]\n```\n",
  });
  t.after(() => chartSrv.close());

  const chartBase = chartSrv.url.split("?")[0];
  const pageRes = await fetch(chartSrv.url);
  assert.equal(pageRes.status, 200);
  const pageHtml = await pageRes.text();
  assert.match(pageHtml, /\/assets\/mermaid\.min\.js\?token=/);

  const badAsset = await fetch(`${chartBase}assets/mermaid.min.js?token=wrong`);
  assert.equal(badAsset.status, 403);

  const okAsset = await fetch(`${chartBase}assets/mermaid.min.js?token=${chartSrv.token}`);
  assert.equal(okAsset.status, 200);
  assert.match(okAsset.headers.get("content-type") ?? "", /javascript/);
  const jsText = await okAsset.text();
  assert.ok(jsText.length > 10000);

  // 无 Mermaid 代码块时按需不暴露脚本
  const plainSrv = await startWebReviewServer(sampleInput);
  t.after(() => plainSrv.close());
  const plainBase = plainSrv.url.split("?")[0];
  const plainPage = await (await fetch(plainSrv.url)).text();
  assert.doesNotMatch(plainPage, /\/assets\/mermaid\.min\.js/);
  const missingAsset = await fetch(`${plainBase}assets/mermaid.min.js?token=${plainSrv.token}`);
  assert.equal(missingAsset.status, 404);
});

test('冲突验收网页保留仅代码入口并回传独立决定', async t => {
  const srv = await startWebReviewServer({...sampleInput, stage:'acceptance', hasCloseConflicts:true, allowCodeOnlyApprove:true});
  t.after(()=>srv.close());
  const page = await (await fetch(srv.url)).text();
  assert.match(page, /"hasCloseConflicts":true/);
  assert.match(page, /继续处理归档冲突/);
  const reply = await fetch(new URL('api/decision',srv.url), {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:srv.token, verdict:'approved_code_only'})});
  assert.equal(reply.status,200);
  assert.equal((await srv.decision).status,'approved_code_only');
});

test("renderReviewHtml 支持 acceptance 模式渲染交付报告、Git Diff 与仅代码验收按钮", () => {
  const html = renderReviewHtml(
    {
      stage: "acceptance",
      round: 1,
      title: "旧权限退役交付",
      goal: "完成系统旧权限退役接口",
      docPath: "report.md",
      markdown: "# 交付报告\n\n- 60 用例通过\n",
      diffText: "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
      riskSummary: "风险分级：中风险（常规代码改动）",
      closeSummary: "合并到 repos/demo/reference/接口.md ← report.md",
      allowCodeOnlyApprove: true,
    },
    "tok-accept",
  );
  assert.match(html, /代码交付验收/);
  assert.match(html, /tab-diff/);
  assert.match(html, /btn-approve-code/);
  assert.match(html, /通过代码验收（暂不归档）/);
  assert.match(html, /renderDiffHtml/);
  assert.match(html, /风险分级：中风险/);
  assert.match(html, /合并到 repos\/demo\/reference\/接口\.md/);
});

test("renderReviewHtml 生成的内联脚本语法合法", () => {
  const html = renderReviewHtml(sampleInput, "tok-syntax");
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)];
  const inlineJs = scripts
    .filter(([tag]) => !tag.includes('type="application/json"') && !tag.includes("src="))
    .map(([, body]) => body);
  assert.ok(inlineJs.length > 0, "应包含内联审核脚本");
  for (const code of inlineJs) {
    assert.doesNotThrow(() => new vm.Script(code));
  }
});

test("renderReviewHtml 升级版包含阶段语义类、侧栏双标签、主题/专注模式、可折叠审核栏与无残留占位符", () => {
  const designHtml = renderReviewHtml(
    {
      ...sampleInput,
      title: "含 $& 特殊字符的标题",
      markdown: "# 方案\n\n> [[workspace/active/task|任务卡]]\n\n- [x] 已完成项\n- [ ] 待办项\n",
      decisions: ["默认不删除角色关联"],
    },
    "tok-ui",
  );
  assert.match(designHtml, /<body class="stage-design">/);
  assert.match(designHtml, /含 \$&amp; 特殊字符的标题/);
  assert.doesNotMatch(designHtml, /\{\{[A-Z_]+\}\}/);
  assert.match(designHtml, /aside-tab-toc/);
  assert.match(designHtml, /aside-tab-meta/);
  assert.match(designHtml, /toggle-theme/);
  assert.match(designHtml, /toggle-focus/);
  assert.match(designHtml, /dock-drawer/);
  assert.match(designHtml, /mermaid-modal/);
  assert.match(designHtml, /decisions-card/);
  assert.match(designHtml, /selection-popover/);
  assert.match(designHtml, /wiki-link/);
  assert.match(designHtml, /task-item/);
  assert.match(designHtml, /diff-summary-bar/);

  const planHtml = renderReviewHtml({ ...sampleInput, stage: "plan" }, "tok-plan");
  assert.match(planHtml, /<body class="stage-plan">/);

  const acceptHtml = renderReviewHtml({ ...sampleInput, stage: "acceptance" }, "tok-acc");
  assert.match(acceptHtml, /<body class="stage-acceptance">/);
});

test("renderReviewHtml 包含 Mermaid 长宽比保护、1:1/适宽/适配、拖拽平移与主题重绘逻辑", () => {
  const html = renderReviewHtml(
    {
      ...sampleInput,
      markdown: "# 架构\n\n```mermaid\nflowchart LR\n  A --> B --> C --> D\n```\n",
    },
    "tok-mermaid-ux",
    { mermaidScriptUrl: "/assets/mermaid.min.js?token=tok-mermaid-ux" },
  );
  // 禁用 Mermaid 默认 max-width 挤压，改由精确像素尺寸控制
  assert.match(html, /useMaxWidth:\s*false/);
  assert.match(html, /max-width:\s*none\s*!important/);
  assert.match(html, /measureAndNormalizeSvg/);
  assert.match(html, /computeInlineInitialScale/);
  assert.match(html, /computeModalInitialScale/);
  assert.match(html, /cloneSvgForModal/);
  assert.match(html, /attachDragPan/);
  assert.match(html, /rerenderMermaidDiagrams/);
  // 工具栏与全屏控制按钮
  assert.match(html, /mermaid-zoom-actual/);
  assert.match(html, /modal-zoom-actual/);
  assert.match(html, /modal-zoom-fit-width/);
  assert.match(html, /modal-zoom-fit/);
});
