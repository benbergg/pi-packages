import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { create, list, type Kind, type Plan } from "./state.ts";
import type { Choices } from "./choice.ts";

const tasks = Type.Object({
  tasks: Type.Array(
    Type.Object({
      taskId: Type.String(),
      title: Type.String(),
      docs: Type.Record(Type.String(), Type.String()),
    }),
  ),
});
const written = Type.Object({ taskId: Type.String(), docPath: Type.String() });
export function capability(pi: ExtensionAPI) {
  const write = pi.getAllTools().find((t) => t.name === "wiki_task_write");
  if (!write) return "absent";
  const schema = write.parameters;
  if (
    !(
      "properties" in schema &&
      schema.properties &&
      typeof schema.properties === "object" &&
      "bindSession" in schema.properties
    )
  )
    return "legacy";
  const active = pi.getActiveTools();
  return ["wiki_task_write", "wiki_get", "wiki_task_list"].every((t) => active.includes(t))
    ? "ready"
    : "disabled";
}
export function requireWiki(pi: ExtensionAPI) {
  if (capability(pi) !== "ready")
    throw new Error("Wiki 不可用：请启用支持 bindSession 的 pi-wiki。未切换到本地副本。");
}

export async function wiki(ctx: ExtensionToolContext, name: string, args: object) {
  const { result, isError } = await ctx.executeTool(name, args, { signal: ctx.signal });
  const content = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
  const details: unknown = result.details;
  if (isError || (details && typeof details === "object" && "ok" in details && details.ok === false))
    throw new Error(content);
  return { content, details };
}
const closePreview = Type.Object({
  recommendedActions: Type.Array(Type.Record(Type.String(), Type.Unknown())),
  conflicts: Type.Optional(Type.Array(Type.Object({target: Type.String(), docs: Type.Array(Type.String())}))),
});

export function coordinates(taskId: string, actions: readonly Record<string, unknown>[], suggested = false) {
  return actions.map(a => {
    const rawDocs = Array.isArray(a.sourceDocs) ? a.sourceDocs : [a.sourceDoc];
    const sourceDocs = [...rawDocs].map(String).sort();
    const base = { taskId, action: a.action, sourceDoc: a.sourceDoc, sourceDocs };
    if (a.action === "skip") return base;
    if (a.action === "create") return { ...base, lib: (a.lib as string) || "global", scope: suggested ? a.suggestedScope : a.scope,
      type: suggested ? a.suggestedType : a.type, title: suggested ? a.suggestedTitle : a.title };
    return { ...base, targetPath: a.targetPath, section: ((suggested ? a.suggestedSection : a.section) as string) || undefined,
      expectedMtimeMs: (suggested ? a.targetMtimeMs : a.expectedMtimeMs) ?? undefined,
      sectionMode: a.action === "merge" ? (a.sectionMode as string) || "append" : undefined, supersededBy: a.supersededBy || undefined };
  }).map(a => JSON.stringify(a)).sort().join("\n");
}

export async function previewClose(ctx: ExtensionToolContext, taskId: string) {
  const { details } = await wiki(ctx, "wiki_task_close_preview", {taskId});
  if (!Value.Check(closePreview, details)) throw new Error("未取得归档建议，请重新预览");
  return details;
}

export async function resolveClose(ctx: ExtensionToolContext, taskId: string, choices: Choices, details: Awaited<ReturnType<typeof previewClose>>) {
  let actions = details.recommendedActions;
  for (const {target, docs} of details.conflicts ?? []) {
    if (!ctx.hasUI) return;
    const choice = await choices.choose(ctx, `目标冲突：${target}\n${docs.join("\n")}`, ["合并为一页", "分别命名", "暂缓"]);
    const group = actions.filter(a => docs.includes(String(a.sourceDoc)));
    if (choice === "合并为一页") {
      group[0].sourceDocs = docs;
      actions = actions.filter(a => !group.slice(1).includes(a));
    } else if (choice === "分别命名") {
      for (const a of group) {
        const title = await ctx.ui.input(`条目标题：${a.sourceDoc}`, undefined, {signal: ctx.signal});
        if (!title?.trim()) return;
        a.suggestedTitle = title.trim();
      }
    } else return;
  }
  return describeClose(taskId, actions);
}

export function describeClose(taskId: string, actions: Record<string, unknown>[]) {
  const ops = coordinates(taskId, actions, true);
  const content = actions.map(a => {
    const sources = Array.isArray(a.sourceDocs) ? a.sourceDocs.join("、") : a.sourceDoc;
    if (a.action === "skip") return `仅归档：${sources}`;
    if (a.action === "create") return `新建 ${a.lib ?? "global"}/${a.suggestedScope}/${a.suggestedType}/${a.suggestedTitle} ← ${sources}`;
    if (a.action === "supersede") return `废弃 ${a.targetPath}${a.supersededBy ? `，替代为 ${a.supersededBy}` : ""} ← ${sources}`;
    return `合并到 ${a.targetPath}${a.suggestedSection ? ` #${a.suggestedSection}` : ""} ← ${sources}`;
  }).join("\n");
  return { ops, content: content || "仅归档，不写入正式知识库" };
}

async function activeTasks(ctx: ExtensionToolContext) {
  const { details } = await wiki(ctx, "wiki_task_list", { status: "active" });
  if (!Value.Check(tasks, details)) throw new Error("Wiki 未返回任务列表");
  return details.tasks;
}
export async function planningFiles(ctx: ExtensionToolContext, p: Plan) {
  if (p.storage === 'local' || !p.taskId) return Object.entries(p.documents)
    .filter(([key]) => key === 'plan' || key === 'design').map(([kind, path]) => ({kind, path, primary: true}));
  const task = (await activeTasks(ctx)).find(t => t.taskId === p.taskId);
  if (!task) throw new Error('关联 Wiki 任务不在活跃列表');
  return Object.entries(task.docs).filter(([key]) => /^(plan|design)(?:_\d+)?$/.test(key))
    .map(([key, file]) => ({kind: key.split('_')[0], path: `workspace/active/${task.taskId}/${file}`, primary: !key.includes('_')}));
}

export async function checkDocumentCoverage(ctx: ExtensionToolContext, p: Plan) {
  const change = p.changes?.at(-1);
  if (!change || change.proposed || change.target === 'patch' || (!p.hasExecuted && !p.milestones.some(m => m.evidence || m.outcome))) return;
  const files = await planningFiles(ctx, p);
  const missing = files.filter(f => !change.documents.some(d => d.docPath === f.path));
  if (missing.length) throw new Error('正式重议请先用 checkpoint(docImpact) 补登记章节或 unchangedReason：' + missing.map(f => f.path).join('、'));
}

export async function checkWiki(ctx: ExtensionToolContext) {
  const plans = list().filter(p => p.taskId && p.cwd === ctx.cwd);
  if (!plans.length) return "当前目录没有关联 Wiki 的活跃规划";
  const active = await activeTasks(ctx);
  return plans.map(p => {
    const task = active.find(t => t.taskId === p.taskId);
    const id = p.id.slice(0, 8);
    if (!task) return `${id}：原任务不在活跃列表，请核对是否归档或迁移`;
    const files = Object.values(task.docs).map(file => `workspace/active/${task.taskId}/${file}`);
    const missing = Object.keys(p.documents).filter(k => !files.includes(p.documents[k]));
    return `${id}：${missing.length ? `任务清单未列出 ${missing.join("、")}` : "任务及关联文档清单一致"}`;
  }).join("\n");
}
export function referencesTask(p: Plan) {
  return p.storage === "wiki" && !p.taskId && /(?:workspace\/active\/|^|[\s`「：:])\d{8}-\d{2,}-\S/u.test(p.goal);
}

export async function pickWiki(ctx: ExtensionToolContext, { selectTask }: Choices, base?: Plan, wikiRoot?: string) {
  const items = await activeTasks(ctx);
  const matches = base ? items.filter(t => base.goal.includes(t.taskId)) : items;
  if (base && !matches.length) throw new Error("指定的 Wiki 任务不在活跃列表，请核对任务 ID，未新建任务");
  if (!matches.length) return;
  const selected = base && matches.length === 1 ? matches[0].taskId
    : await selectTask(ctx, "接续 Wiki 任务", matches.map(t => t.taskId));
  const task = items.find((t) => t.taskId === selected);
  if (!task) return;
  const existing = list().find((p) => p.taskId === selected);
  if (existing) return existing;
  const p = base ? structuredClone(base) : create(task.title, ctx.cwd, "wiki");
  p.taskId = task.taskId;
  p.taskName = task.title;
  for (const [key, file] of Object.entries(task.docs))
    p.documents[key] = `workspace/active/${task.taskId}/${file}`;
  if (wikiRoot && p.documents.design && p.documents.plan) {
    try {
      const designPath = join(wikiRoot, p.documents.design);
      const planPath = join(wikiRoot, p.documents.plan);
      if (existsSync(designPath) && existsSync(planPath) && statSync(designPath).mtimeMs > statSync(planPath).mtimeMs + 1000) {
        p.planStale = true;
      }
    } catch {
      /* ignore stat errors on virtual or remote paths */
    }
  }
  if (p.documents.design && !p.questions.length) p.status = "design_pending";
  p.next = "先读已有任务卡与相关文档，再从尚未解决的问题继续。";
  return p;
}

export class WikiWriter {
  private pending?: { parent: string; taskId?: string; kind: Kind };
  allows(e: ToolCallEvent) {
    const request = this.pending;
    if (!request || e.parentToolCallId !== request.parent || e.toolName !== "wiki_task_write") return false;
    return (
      e.input.bindSession === false &&
      e.input.taskId === request.taskId &&
      e.input.docType === request.kind &&
      (request.taskId !== undefined || e.input.forceNew === true)
    );
  }
  async write(
    ctx: ExtensionToolContext,
    parent: string,
    p: Plan,
    kind: Kind,
    content: string,
    section?: string,
    separateTitle?: string,
    existing?: { path: string; primary: boolean },
  ) {
    this.pending = { parent, kind, taskId: p.taskId };
    try {
      const target = p.taskId
        ? { taskId: p.taskId }
        : { forceNew: true, taskName: p.taskName };
      const suffix = kind === "design" ? "技术方案" : kind === "plan" ? "实施计划" : undefined;
      const planFile = kind === "plan" && p.documents.plan?.split("/").at(-1);
      let title: string | undefined = separateTitle || (planFile ? planFile.replace(/\.md$/, "") : undefined) ||
        (suffix && p.taskName && !p.documents[kind] ? `${p.taskName}-${suffix}` : undefined);
      if (existing) {
        title = existing.primary ? undefined : existing.path.split('/').at(-1)?.replace(/\.md$/, '');
        // 次级文档必须已是 sanitizeFilename 的稳定输出，否则 Wiki 会分配新文件。
        if (!existing.primary && (!title || title.length > 80 || /[\s/\\:*?"<>|#\[\]^\x00-\x1f\x7f]|--|^[.-]|[.-]$/.test(title)))
          throw new Error(`无法精确定位 Wiki 文档：${existing.path}`);
      }
      const { details } = await wiki(ctx, "wiki_task_write", {
        ...target,
        bindSession: false,
        docType: kind,
        ...(title ? { title } : {}),
        content,
        ...(section ? { section } : { overwrite: true }),
      });
      if (!Value.Check(written, details) || (p.taskId && details.taskId !== p.taskId))
        throw new Error(`Wiki 未返回正确的文档引用：${JSON.stringify(details)}`);
      if (existing) {
        if (details.docPath !== existing.path) throw new Error(`Wiki 写入目标不符：${details.docPath}`);
        return details.docPath;
      }
      p.taskId = details.taskId;
      p.documents[kind] = details.docPath;
      return details.docPath;
    } finally {
      this.pending = undefined;
    }
  }
}
