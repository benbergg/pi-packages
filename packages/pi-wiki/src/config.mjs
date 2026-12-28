import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_CONFIG = Object.freeze({
  globalRoot: "/Users/lg/workspace/Knowledge-Library/pi-wiki",
  projectDir: ".wiki",
  defaultWriteTarget: "global",
  knownDomains: {},
  repoAliases: {},
  repoRoutes: {},
  synonyms: {},
  readonlyLegacyRoots: [],
  guardRepoDocsWrite: true,
  mdGuardMode: "block",
  mdGuardAllowRepos: [],
  mdGuardAllowPaths: [],
  staleDays: 90,
  staleTaskDays: 14,
  staleDraftDays: 14,
  trashDeprecatedDays: 90,
  codeDriftDays: 7,
  maxResults: 10,
  similarityThreshold: 0.65,
  autoUpdateMoc: true,
  autoAppendLog: true,
  usageLogEnabled: true,
  usageLogMaxBytes: 5 * 1024 * 1024,
  autoInjectProjectContext: true,
  contextMaxEntries: 8,
  contextMaxChars: 900,
  remindEnabled: true,
  remindMinDevToolCalls: 6,
  remindMinResearchToolCalls: 10,
  remindMinTotalToolCalls: 12,
  remindMaxPerSession: 2,
  remindMinGap: 5,
  scanProfile: {
    internalMavenGroupPrefixes: ["com.bytenew", "com.banniuyun", "banniu", "wjb"],
    internalMavenArtifactPrefixes: ["bytenew", "banniu", "wjb", "smartscene", "biztable", "basic-engine"],
    internalGatewayPrefixes: ["banniu-", "wjb-", "bytenew-"],
    internalJavaEventListeners: ["ByteNewEventListener"],
    llmModelPrefixes: ["text-embedding-v", "qwen", "doubao", "deepseek"],
  },
  exclude: [".wiki", ".cache", ".obsidian", "node_modules", ".git", "workspace", "raw"],
});

export function defaultGlobalConfigPath() {
  if (process.env.PI_WIKI_CONFIG) {
    return path.resolve(process.env.PI_WIKI_CONFIG);
  }
  return path.join(os.homedir(), ".pi", "agent", "pi-wiki.json");
}

function readJsonFileSafe(filePath, warnings) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      warnings.push(`Config at ${filePath} is not a JSON object; ignoring.`);
      return null;
    }
    return parsed;
  } catch (err) {
    warnings.push(`Failed to parse config at ${filePath}: ${err.message}; using defaults.`);
    return null;
  }
}

export function findGitRepoRoot(startDir) {
  if (!startDir) return null;
  let dir = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(dir, ".git"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function findLocalConfigPath(startDir, projectDir = ".wiki") {
  if (!startDir) return null;
  let dir = path.resolve(startDir);
  const gitRoot = findGitRepoRoot(dir);
  while (true) {
    const candidate = path.join(dir, projectDir, "config.json");
    if (fs.existsSync(candidate)) {
      return { configPath: candidate, repoRoot: dir };
    }
    if (gitRoot && dir === gitRoot) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function mergeConfig(base, override) {
  if (!override) return { ...base };
  const merged = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (v === undefined) continue;
    if (k === "knownDomains" || k === "repoAliases" || k === "repoRoutes" || k === "synonyms") {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        merged[k] = { ...(base[k] || {}), ...v };
      }
      continue;
    }
    if (k === "exclude" || k === "readonlyLegacyRoots" || k === "mdGuardAllowRepos" || k === "mdGuardAllowPaths") {
      if (Array.isArray(v)) merged[k] = [...v];
      continue;
    }
    merged[k] = v;
  }
  return merged;
}

export function normalizeRepoName(rawName, config = DEFAULT_CONFIG) {
  if (!rawName) return null;
  const trimmed = String(rawName).trim();
  if (!trimmed) return null;
  const alias = config.repoAliases?.[trimmed];
  return alias ? String(alias).trim() : trimmed;
}

/**
 * Load & merge default -> global -> local config.
 * @param {{ cwd?: string, globalConfigPath?: string, overrides?: Record<string, any> }} [options]
 */
export function loadConfig(options = {}) {
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const warnings = [];
  let config = {
    ...DEFAULT_CONFIG,
    knownDomains: { ...DEFAULT_CONFIG.knownDomains },
    repoAliases: { ...DEFAULT_CONFIG.repoAliases },
    repoRoutes: { ...DEFAULT_CONFIG.repoRoutes },
    synonyms: { ...DEFAULT_CONFIG.synonyms },
    readonlyLegacyRoots: [...DEFAULT_CONFIG.readonlyLegacyRoots],
    mdGuardAllowRepos: [...DEFAULT_CONFIG.mdGuardAllowRepos],
    mdGuardAllowPaths: [...DEFAULT_CONFIG.mdGuardAllowPaths],
    exclude: [...DEFAULT_CONFIG.exclude],
  };

  const globalCfgPath = options.globalConfigPath || defaultGlobalConfigPath();
  const globalOverride = readJsonFileSafe(globalCfgPath, warnings);
  if (globalOverride) {
    config = mergeConfig(config, globalOverride);
  }

  const localFound = findLocalConfigPath(cwd, config.projectDir);
  let localConfigPath = null;
  let localRepoConfigName = null;
  if (localFound) {
    localConfigPath = localFound.configPath;
    const localOverride = readJsonFileSafe(localConfigPath, warnings);
    if (localOverride) {
      if (typeof localOverride.repo === "string" && localOverride.repo.trim()) {
        localRepoConfigName = localOverride.repo.trim();
      } else if (typeof localOverride.project === "string" && localOverride.project.trim()) {
        localRepoConfigName = localOverride.project.trim();
      }
      config = mergeConfig(config, localOverride);
    }
  }

  if (process.env.PI_WIKI_GLOBAL_ROOT && !options.overrides?.globalRoot) {
    config.globalRoot = path.resolve(process.env.PI_WIKI_GLOBAL_ROOT);
  }

  if (options.overrides) {
    config = mergeConfig(config, options.overrides);
  }

  return {
    config,
    warnings,
    globalConfigPath: globalCfgPath,
    localConfigPath,
    localRepoRoot: localFound?.repoRoot || null,
    localRepoConfigName,
  };
}
