import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.mjs";
import { lintLibraries } from "../src/lint.mjs";

function writeDoc(root, relPath, content) {
  const abs = path.join(root, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

test("lintLibraries detects L001-L020 and fix=true safely backs up, moves/renames, rewrites wikilinks, and creates missing _overview.md", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-lint-"));
  const globalRoot = path.join(tmp, "wiki");
  const repoRoot = path.join(tmp, "svc-a");
  fs.mkdirSync(globalRoot, { recursive: true });
  fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });

  // 1. Misplaced file (L002) + title/filename mismatch (L007)
  writeDoc(
    globalRoot,
    "repos/svc-a/note/wrong-name.md",
    `---
title: 正确标题
type: design
scope: repo:svc-a
summary: 摘要
tags: [arch, svc-a]
status: active
created: 2026-12-20
updated: 2026-12-20
---

## 内容
正文。
`
  );

  // 2. Entry linking to wrong-name (should be rewritten on fix!) + broken link (L008) + missing literal path (L019)
  writeDoc(
    globalRoot,
    "repos/svc-a/howto/启动指南.md",
    `---
title: 启动指南
type: howto
scope: repo:svc-a
summary: 本地启动
tags: [setup, svc-a]
paths: [src/missing-file.ts]
status: active
created: 2026-12-20
updated: 2026-12-20
---

## 步骤
参考 [[wrong-name]] 和 [[不存在的条目]]。
`
  );

  // 3. Third entry so svc-a triggers L020 (>= 3 active entries without _overview.md) + deprecated without superseded_by (L018)
  writeDoc(
    globalRoot,
    "repos/svc-a/reference/配置表.md",
    `---
title: 配置表
type: reference
scope: repo:svc-a
summary: 配置项
tags: [config, svc-a]
status: active
created: 2026-12-20
updated: 2026-12-20
---

## 配置
key=value
`
  );

  writeDoc(
    globalRoot,
    "repos/svc-a/decision/旧决策.md",
    `---
title: 旧决策
type: decision
scope: repo:svc-a
summary: 已废弃
tags: [old, svc-a]
status: deprecated
created: 2026-12-01
updated: 2026-12-01
---

## 决策
旧方案。
`
  );

  // 4. Single-file dependency card (must NOT raise any errors/warnings when local_path exists)
  writeDoc(
    globalRoot,
    "repos/bytenew-biztable/_overview.md",
    `---
title: bytenew-biztable 项目概览
type: overview
scope: repo:bytenew-biztable
role: dependency
summary: 多维表引擎
tags: [biztable]
local_path: ${repoRoot}
status: active
created: 2026-12-20
updated: 2026-12-20
---

## 定位
多维表。
`
  );

  // 5. Stagnant archived task in workspace/active (L016)
  writeDoc(
    globalRoot,
    "workspace/active/20261219-01-旧任务/旧任务-任务卡.md",
    `---
task_id: 20261219-01-旧任务
title: 旧任务
status: archived
created: 2026-12-19
updated: 2026-12-19
---
`
  );

  const { config } = loadConfig({ cwd: repoRoot, overrides: { globalRoot } });
  const dry = lintLibraries({ cwd: repoRoot, config }, { fix: false });
  const ruleSet = new Set(dry.issues.map((i) => i.rule));
  assert.ok(ruleSet.has("L002"));
  assert.ok(ruleSet.has("L007"));
  assert.ok(ruleSet.has("L008"));
  assert.ok(ruleSet.has("L016"));
  assert.ok(ruleSet.has("L018"));
  assert.ok(ruleSet.has("L019"));
  assert.ok(ruleSet.has("L020"));

  // Single-file dependency card should have 0 issues
  assert.equal(dry.issues.filter((i) => i.path === "repos/bytenew-biztable/_overview.md").length, 0);

  // Run fix: true
  const fixedRes = lintLibraries({ cwd: repoRoot, config }, { fix: true });
  assert.ok(fixedRes.backupDir && fs.existsSync(fixedRes.backupDir));
  assert.equal(fs.existsSync(path.join(globalRoot, "repos/svc-a/design/正确标题.md")), true);
  assert.equal(fs.existsSync(path.join(globalRoot, "repos/svc-a/_overview.md")), true);
  assert.equal(fs.existsSync(path.join(globalRoot, "workspace/archive/2026-12/20261219-01-旧任务/旧任务-任务卡.md")), true);

  // Verify wikilink in 启动指南.md was automatically rewritten!
  const guide = fs.readFileSync(path.join(globalRoot, "repos/svc-a/howto/启动指南.md"), "utf8");
  assert.ok(guide.includes("[[正确标题]]") || guide.includes("[[repos/svc-a/design/正确标题]]"));
  assert.equal(guide.includes("[[wrong-name]]"), false);

  // Re-run lint: L002, L007, L016, L020 should all be gone!
  const after = lintLibraries({ cwd: repoRoot, config }, { fix: false });
  const afterRules = new Set(after.issues.map((i) => i.rule));
  assert.equal(afterRules.has("L002"), false);
  assert.equal(afterRules.has("L007"), false);
  assert.equal(afterRules.has("L016"), false);
  assert.equal(afterRules.has("L020"), false);
});
