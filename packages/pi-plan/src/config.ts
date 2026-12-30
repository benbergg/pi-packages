import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { root } from "./state.ts";

export const ADVISOR_DELIVERABLES = ["candidates", "contract-audit", "verification-eval", "redteam"] as const;
export const MAX_ADVISORS = 5;
export const REVIEW_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReviewThinkingLevel = (typeof REVIEW_THINKING_LEVELS)[number];

export interface DeepReviewModelConfig {
  model?: string;
  provider?: string;
  thinking?: ReviewThinkingLevel;
}

export interface PlanSettings {
  wiki?: boolean;
  reviewLaunchMode?: "split" | "headless";
  reviewModel?: string;
  reviewProvider?: string;
  reviewThinking?: ReviewThinkingLevel;
  wikiGlobalRoot?: string;
  readOnlyMcpServers?: string[];
  readOnlyMcpNamespaces?: string[];
  readOnlyMcpTools?: string[];
}

export interface ProjectPlanConfig {
  readOnlyMcpServers?: string[];
  readOnlyMcpNamespaces?: string[];
  readOnlyMcpTools?: string[];
}

export function settingsPath(): string {
  return join(root(), "settings.json");
}

export function readPlanSettings(): PlanSettings {
  const file = settingsPath();
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as PlanSettings;
  } catch {
    return {};
  }
}

export function readProjectPlanConfig(cwd?: string): ProjectPlanConfig {
  if (!cwd) return {};
  const file = join(cwd, ".pi-plan", "config.json");
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as ProjectPlanConfig;
  } catch {
    return {};
  }
}

export function resolveReviewModelConfig(settings = readPlanSettings()): DeepReviewModelConfig {
  return {
    ...(settings.reviewModel ? { model: settings.reviewModel } : {}),
    ...(settings.reviewProvider ? { provider: settings.reviewProvider } : {}),
    ...(settings.reviewThinking ? { thinking: settings.reviewThinking } : {}),
  };
}

function findLocalWikiGlobalRoot(cwd?: string): string | undefined {
  if (!cwd) return undefined;
  let dir = resolve(cwd);
  while (true) {
    const candidate = join(dir, ".wiki", "config.json");
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { globalRoot?: unknown };
        if (typeof parsed.globalRoot === "string" && parsed.globalRoot.trim()) {
          return parsed.globalRoot.trim();
        }
      } catch {
        /* ignore malformed local wiki config */
      }
      return undefined;
    }
    if (existsSync(join(dir, ".git"))) return undefined;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function resolveWikiGlobalRoot(cwd?: string): string {
  if (process.env.PI_WIKI_GLOBAL_ROOT?.trim()) return process.env.PI_WIKI_GLOBAL_ROOT.trim();
  const fromLocal = findLocalWikiGlobalRoot(cwd);
  if (fromLocal) return fromLocal;
  const cfgPath = process.env.PI_WIKI_CONFIG || join(getAgentDir(), "pi-wiki.json");
  if (existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as { globalRoot?: unknown };
      if (typeof parsed.globalRoot === "string" && parsed.globalRoot.trim()) return parsed.globalRoot.trim();
    } catch {
      /* ignore malformed wiki config */
    }
  }
  const fromSettings = readPlanSettings().wikiGlobalRoot?.trim();
  if (fromSettings) return fromSettings;
  return join(getAgentDir(), "pi-wiki");
}

async function resolvePiWikiPackageGlobalRoot(cwd?: string): Promise<string | undefined> {
  const candidates: string[] = [];
  const sibling = new URL("../../pi-wiki/src/config.mjs", import.meta.url);
  if (existsSync(sibling)) candidates.push(sibling.href);
  candidates.push("pi-wiki/src/config.mjs");
  for (const spec of candidates) {
    try {
      const mod = (await import(spec)) as {
        loadConfig?: (opts?: { cwd?: string }) => { config?: { globalRoot?: unknown } };
      };
      const loaded = mod.loadConfig?.(cwd ? { cwd } : undefined);
      const gr = loaded?.config?.globalRoot;
      if (typeof gr === "string" && gr.trim()) return gr.trim();
    } catch {
      /* pi-wiki package not resolvable from this specifier */
    }
  }
  return undefined;
}

export async function resolveWikiDocPath(
  docPath: string,
  cwd?: string,
): Promise<{ absPath?: string; checked: string[] }> {
  if (isAbsolute(docPath)) {
    return existsSync(docPath) ? { absPath: docPath, checked: [docPath] } : { checked: [docPath] };
  }
  const roots: string[] = [];
  const addRoot = (r?: string) => {
    if (!r) return;
    const norm = resolve(r);
    if (!roots.includes(norm)) roots.push(norm);
  };
  addRoot(resolveWikiGlobalRoot(cwd));
  addRoot(await resolvePiWikiPackageGlobalRoot(cwd));

  const checked: string[] = [];
  for (const r of roots) {
    const absPath = join(r, docPath);
    checked.push(absPath);
    if (existsSync(absPath)) return { absPath, checked };
    if (docPath.startsWith("workspace/active/")) {
      const rest = docPath.slice("workspace/active/".length);
      const archiveDir = join(r, "workspace", "archive");
      if (existsSync(archiveDir)) {
        try {
          for (const entry of readdirSync(archiveDir, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const archived = join(archiveDir, entry.name, rest);
            if (existsSync(archived)) return { absPath: archived, checked: [...checked, archived] };
          }
        } catch {
          /* ignore archive scan errors */
        }
      }
    }
  }
  return { checked };
}

export function loadExtraReadOnlyMcp(cwd?: string): {
  servers: Set<string>;
  namespaces: string[];
  tools: Set<string>;
} {
  const globalCfg = readPlanSettings();
  const projectCfg = readProjectPlanConfig(cwd);
  const clean = (arr?: unknown): string[] =>
    Array.isArray(arr) ? arr.filter((v): v is string => typeof v === "string" && Boolean(v.trim())).map((v) => v.trim()) : [];
  return {
    servers: new Set([...clean(globalCfg.readOnlyMcpServers), ...clean(projectCfg.readOnlyMcpServers)]),
    namespaces: [...new Set([...clean(globalCfg.readOnlyMcpNamespaces), ...clean(projectCfg.readOnlyMcpNamespaces)])],
    tools: new Set([...clean(globalCfg.readOnlyMcpTools), ...clean(projectCfg.readOnlyMcpTools)]),
  };
}
