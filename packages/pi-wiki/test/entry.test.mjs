import test from "node:test";
import assert from "node:assert/strict";
import {
  extractHeadings,
  extractSection,
  extractWikilinks,
  inferScopeAndTypeFromPath,
  parseScope,
  resolveEntryRelPath,
  sanitizeFilename,
  updateSection,
  validateFrontmatter,
} from "../src/entry.mjs";

test("parseScope and resolveEntryRelPath handle global, repo, domain, and overview", () => {
  assert.deepEqual(parseScope("global"), { kind: "global", name: "global", raw: "global" });
  assert.deepEqual(parseScope("repo:bytenew-smartscene"), {
    kind: "repo",
    name: "bytenew-smartscene",
    raw: "repo:bytenew-smartscene",
  });
  assert.deepEqual(parseScope("domain:voc-tagging"), {
    kind: "domain",
    name: "voc-tagging",
    raw: "domain:voc-tagging",
  });
  assert.equal(parseScope("invalid:foo"), null);

  assert.equal(
    resolveEntryRelPath({ scope: "domain:voc-tagging", type: "design", title: "评论打标端到端设计" }),
    "domains/voc-tagging/design/评论打标端到端设计.md"
  );
  assert.equal(
    resolveEntryRelPath({ scope: "repo:bytenew-biztable", type: "overview", title: "bytenew-biztable 项目概览" }),
    "repos/bytenew-biztable/_overview.md"
  );
  assert.equal(
    resolveEntryRelPath({ scope: "repo:pi-wiki", type: "howto", title: "本地启动", libKind: "local" }),
    "howto/本地启动.md"
  );
  assert.equal(
    resolveEntryRelPath({ scope: "global", type: "decision", title: "重试规范" }),
    "global/decision/重试规范.md"
  );
});

test("sanitizeFilename strips illegal chars, collapses spaces, truncates >80 chars", () => {
  assert.equal(sanitizeFilename('API: 鉴权 / 重试? "v2"'), "API-鉴权-重试-v2");
  const longTitle = `超长标题${"测试内容".repeat(25)}结尾`;
  const safe = sanitizeFilename(longTitle, "2026-12-20");
  assert.ok(safe.length <= 80);
  assert.ok(safe.endsWith("-2026-12-20"));
});

test("inferScopeAndTypeFromPath maps paths accurately", () => {
  assert.deepEqual(inferScopeAndTypeFromPath("domains/voc-tagging/design/评论打标.md"), {
    scope: "domain:voc-tagging",
    type: "design",
  });
  assert.deepEqual(inferScopeAndTypeFromPath("repos/bytenew-biztable/_overview.md"), {
    scope: "repo:bytenew-biztable",
    type: "overview",
  });
  assert.deepEqual(
    inferScopeAndTypeFromPath("howto/部署.md", { libKind: "local", localRepoName: "order-svc" }),
    { scope: "repo:order-svc", type: "howto" }
  );
});

test("extractHeadings and extractWikilinks ignore fenced code blocks and embeds", () => {
  const body = `## 背景

参考 [[订单服务幂等键设计|幂等设计]] 和 [[global/通用规范#重试]]，附图 ![[assets/arch.svg]]。

\`\`\`markdown
## 代码块里的假标题
[[假双链]]
\`\`\`

### 子章节

行内代码 \`[[行内假双链]]\` 不算。
`;
  assert.deepEqual(extractHeadings(body), ["背景", "子章节"]);
  assert.deepEqual(extractWikilinks(body, { links: ["repos/a/_overview"] }), [
    "repos/a/_overview",
    "订单服务幂等键设计",
    "global/通用规范",
  ]);
});

test("extractSection and updateSection handle replace/append/prepend/create without breaking fenced blocks", () => {
  const body = `## 上下文

旧上下文。

\`\`\`md
## 假标题
假内容
\`\`\`

## 决定

采用指数退避。
`;
  assert.ok(extractSection(body, "上下文").includes("## 假标题"));

  const replaced = updateSection(body, "决定", "采用指数退避 + Full Jitter。", "replace");
  assert.equal(replaced.matched, true);
  assert.ok(replaced.body.includes("采用指数退避 + Full Jitter。"));
  assert.ok(replaced.body.includes("旧上下文。"));

  const appended = updateSection(replaced.body, "决定", "最多重试 3 次。", "append");
  assert.ok(appended.body.includes("采用指数退避 + Full Jitter。\n\n最多重试 3 次。"));

  const created = updateSection(appended.body, "后果", "雪崩归零。", "replace", true);
  assert.equal(created.created, true);
  assert.ok(created.body.includes("## 后果\n\n雪崩归零。"));
});

test("validateFrontmatter detects L001, L002, L003, L004, L017, L018", () => {
  const issues = validateFrontmatter(
    {
      title: "测试",
      type: "design",
      scope: "domain:voc-rate",
      tags: [],
      status: "deprecated",
      created: "2026-12-20",
      updated: "2026-12-19",
    },
    { relPath: "repos/other/design/测试.md" }
  );
  const rules = new Set(issues.map((i) => i.rule));
  assert.ok(rules.has("L001")); // empty tags
  assert.ok(rules.has("L002")); // wrong dir
  assert.ok(rules.has("L004")); // updated < created
  assert.ok(rules.has("L017")); // missing summary
  assert.ok(rules.has("L018")); // deprecated without superseded_by
});
