import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findMissingMilestones, isPlanStale, lintPlanDocument, lintReadability } from "../src/quality.ts";
import { create, localDocument, summary } from "../src/state.ts";

test("lintPlanDocument 拦截退化为设计摘要的计划（如缺少里程碑表、代码落点、验证命令和边界）", () => {
  const summaryStylePlan = [
    "## 目标和基线",
    "仅移除已开通公司角色持有的指定旧菜单授权，支持按批次增量补回。",
    "## 范围与接口",
    "- 后端 smartscene-voc-rate。沿用 POST /voc/permissions/legacy-roles/removals。",
    "## 实施顺序",
    "1. 先核实 GLOBAL 物理库写权限与表约束。",
    "2. 新增专用 Controller、Service 和 Mapper。",
    "3. 移除与恢复按公司分批。",
    "## 验证与交付",
    "- 服务测试：单开评价、单开会话、双开去重。",
    "- PostgreSQL 集成测试：删除集合与明细相等。",
  ].join("\n");

  const issues = lintPlanDocument(summaryStylePlan);
  assert.equal(issues.length, 4, issues.join("\n"));
  assert.ok(issues.some((x) => x.includes("里程碑")));
  assert.ok(issues.some((x) => x.includes("代码/配置落点")));
  assert.ok(issues.some((x) => x.includes("可执行验证命令")));
  assert.ok(issues.some((x) => x.includes("前置核对")));
});

test("lintPlanDocument 放行包含必选骨架的正式实施计划", () => {
  const validPlan = [
    "# 体验罗盘旧角色权限退役实施计划",
    "",
    "## 1. 前置核对与非目标红线",
    "- [待核实] 确认 GLOBAL 物理库写权限与 `banniu_global.sys_role_menu` 约束。",
    "- 非目标：不删角色或菜单，不改前端代码。",
    "",
    "## 2. 里程碑总览",
    "| 序号 | 里程碑 | 范围 | 通过证据 |",
    "|---|---|---|---|",
    "| 1 | 落地退役明细表与移除恢复接口 | Step 1–2 | 单测与 PG 集成测试通过 |",
    "",
    "## 3. 分步骤改动",
    "### Step 1：新增 Controller/Service/Mapper",
    "- `smartscene-voc-rate-service/src/main/java/.../VocLegacyRoleRetireService.java`",
    "",
    "## 4. 验证命令与回滚边界",
    "```bash",
    "mvn -pl smartscene-voc-rate-service -Dtest=VocLegacyRoleRetireServiceTest test",
    "```",
  ].join("\n");

  assert.deepEqual(lintPlanDocument(validPlan), []);
});

test("lintPlanDocument 放行验证矩阵形态的独立验证计划（verificationOnly）", () => {
  const verifyPlan = [
    "# 预发环境验收计划",
    "",
    "## 前置核对与回滚边界",
    "- [待核实] 预发账号与测试店铺已就绪，异常时立即停止不改线上数据。",
    "",
    "## 里程碑总览",
    "| 序号 | 里程碑 | 预期结果 |",
    "|---|---|---|",
    "| 1 | 预发单公司移除与恢复闭环 | 权限变化与明细一致 |",
    "",
    "## 验证矩阵",
    "| 场景 | 步骤 | 预期观察 |",
    "|---|---|---|",
    "| 单公司移除 | 调用移除接口 | 返回批次号且明细一致 |",
    "",
    "## 验证说明",
    "无本地自动命令，仅需测试环境人工联调核对。",
  ].join("\n");

  assert.deepEqual(lintPlanDocument(verifyPlan, { verificationOnly: true }), []);
});

test("findMissingMilestones 检查 propose.milestones 与计划正文对齐（忽略空白差异）", () => {
  const content = "## 里程碑总览\n| 1 | 统一分组查询 | Step 1 |\n| 2 | 导出复用查询 | Step 2 |";
  assert.deepEqual(findMissingMilestones(["统一分组查询", "导出 复用查询"], content), []);
  assert.deepEqual(findMissingMilestones(["统一分组查询", "列表同步改造"], content), ["列表同步改造"]);
});

test("isPlanStale 识别设计更新后计划未同步与接续导入的过期标记", () => {
  const p = create("目标", "/tmp/repo", "local");
  p.documents.design = "/tmp/design.md";
  p.documents.plan = "/tmp/plan.md";
  // 历史遗留无版本字段时不误报
  assert.equal(isPlanStale(p), false);

  p.designVersion = 1;
  p.planDesignVersion = 1;
  assert.equal(isPlanStale(p), false);

  p.designVersion = 2;
  assert.equal(isPlanStale(p), true);

  p.planDesignVersion = 2;
  assert.equal(isPlanStale(p), false);

  p.planStale = true;
  assert.equal(isPlanStale(p), true);
});

test("lintReadability 检测超长文本墙、表格单元格过载与多状态散文堆砌", () => {
  const crampedDoc = [
    "## 4. 接口与执行",
    "",
    "| 文件 | 改动 |",
    "|---|---|",
    `| \`Service.java\` | ${"按公司串行执行并校验差集、预记明细、写后回读、区分明确失败与未决中断，保留预生成 ID 与已完成轮次计数并输出未执行公司列表。".repeat(4)} |`,
    "",
    "HTTP 200/code=0 表示已返回执行报告，必须看 data.status：正常 SUCCEEDED、部分失败 PARTIAL_FAILURE 或全部失败 FAILED、存在未决 UNKNOWN、中途遇冲突 CONFLICT；失败附 reason（COMPANY_READ_FAILED、SOURCE_MISMATCH、WRITE_FAILED、WRITE_UNKNOWN、LEDGER_ERROR）；400/1001 参数错误，403/403 无运维授权，409/409 首次活动索引冲突，415 非 JSON 请求，503/503 依赖不可用。超时未收到报告先查活动台账，不认定回滚，也不要直接重跑。",
  ].join("\n");

  const warnings = lintReadability(crampedDoc);
  assert.equal(warnings.length, 3, warnings.join("\n"));
  assert.ok(warnings.some((w) => w.includes("超长文本段落") && w.includes("「4. 接口与执行」")));
  assert.ok(warnings.some((w) => w.includes("超长单元格") && w.includes("「4. 接口与执行」")));
  assert.ok(warnings.some((w) => w.includes("状态/错误码") && w.includes("「4. 接口与执行」")));
});

test("lintReadability 对结构化示例与代码块不误报", () => {
  const refactoringExample = readFileSync(new URL("../examples/design/refactoring.md", import.meta.url), "utf8");
  const integrationExample = readFileSync(new URL("../examples/design/integration.md", import.meta.url), "utf8");
  assert.deepEqual(lintReadability(refactoringExample), []);
  assert.deepEqual(lintReadability(integrationExample), []);

  const codeBlockWithStatuses = [
    "## 样例",
    "```json",
    '{"statuses":["SUCCEEDED","FAILED","UNKNOWN","CONFLICT","PARTIAL_FAILURE","SKIPPED"]}',
    "```",
    "",
    "| 状态 | 说明 |",
    "|---|---|",
    "| `SUCCEEDED` / `FAILED` / `UNKNOWN` / `CONFLICT` | 已整理为表格，不触发散文告警 |",
  ].join("\n");
  assert.deepEqual(lintReadability(codeBlockWithStatuses), []);
});

test("summary 截断过长里程碑证据避免系统提示词膨胀", () => {
  const p = create("目标", "/tmp/repo", "local");
  p.status = "executing";
  p.milestones = [{ name: "M1", evidence: "已验证通过：".repeat(50) }];
  const text = summary(p);
  const line = text.split("\n").find((l) => l.includes("M1")) ?? "";
  assert.ok(line.endsWith("…"));
  assert.ok(line.length < 220);
});

test("localDocument 未创建文档友好返回，支持 ### 章节原地替换且严格模式禁止静默追加", async (t) => {
  const prevDir = process.env.PI_CODING_AGENT_DIR;
  const dir = mkdtempSync(join(tmpdir(), "pi-plan-localdoc-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevDir;
    rmSync(dir, { recursive: true, force: true });
  });

  const p = create("章节替换测试", dir, "local");
  // 未创建文档读取不抛 ENOENT
  const emptyRead = await localDocument(p, "research");
  assert.equal(emptyRead, "当前规划尚未创建 research 文档。");

  // 写入包含 ## 和 ### 的设计文档
  await localDocument(
    p,
    "design",
    [
      "# 方案",
      "",
      "## 3. 目标架构",
      "",
      "### 3.1 模块与数据归属",
      "",
      "旧 3.1 内容",
      "",
      "### 3.2 拟选与拒绝规则",
      "",
      "保留 3.2 内容",
      "",
      "## 4. 验证",
      "",
      "保留 4 内容",
    ].join("\n"),
  );

  // 原地替换 ### 3.1，保留 ### 层级且不破坏 3.2 与 4，不文末追加 ## 3.1
  await localDocument(p, "design", "新 3.1 内容", "3.1 模块与数据归属", { strictSection: true });
  const updated = await localDocument(p, "design");
  assert.match(updated, /### 3\.1 模块与数据归属\n\n新 3\.1 内容/);
  assert.doesNotMatch(updated, /旧 3\.1 内容/);
  assert.doesNotMatch(updated, /^## 3\.1 模块与数据归属/m);
  assert.match(updated, /### 3\.2 拟选与拒绝规则\n\n保留 3\.2 内容/);
  assert.match(updated, /## 4\. 验证\n\n保留 4 内容/);

  // 严格模式下找不到章节应抛错并提示现有章节
  await assert.rejects(
    () => localDocument(p, "design", "内容", "不存在的章节", { strictSection: true }),
    /找不到章节：不存在的章节（现有章节：.*3\.1 模块与数据归属/,
  );
});
