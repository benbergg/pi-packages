import fs from "node:fs";
import path from "node:path";
import {
  findGitRepoRoot,
  findLocalConfigPath,
  loadConfig,
  normalizeRepoName,
} from "./config.mjs";
import { parseScope, resolveScopeBaseDir } from "./entry.mjs";

export function detectCurrentRepo(cwd, config, preloaded = {}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const localFound = preloaded.localConfigPath
    ? { configPath: preloaded.localConfigPath, repoRoot: preloaded.localRepoRoot }
    : findLocalConfigPath(resolvedCwd, config.projectDir || ".wiki");

  const gitRoot = findGitRepoRoot(resolvedCwd);
  const repoRoot = localFound?.repoRoot || gitRoot || resolvedCwd;

  let rawRepo = preloaded.localRepoConfigName || null;
  if (!rawRepo && localFound?.configPath && fs.existsSync(localFound.configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(localFound.configPath, "utf8"));
      rawRepo = parsed.repo || parsed.project || null;
    } catch {
      // handled by loadConfig warnings
    }
  }
  if (!rawRepo) {
    rawRepo = path.basename(repoRoot);
  }

  const repo = normalizeRepoName(rawRepo, config);
  const localWikiRoot = path.join(repoRoot, config.projectDir || ".wiki");
  const hasLocalWiki = Boolean(localFound?.configPath && fs.existsSync(localFound.configPath));

  return {
    repo,
    repoRoot,
    hasLocalWiki,
    localWikiRoot,
  };
}

export function resolveLibraries({ cwd, config, preloaded } = {}) {
  const loaded = config
    ? { ...(preloaded || {}), config, warnings: preloaded?.warnings || [] }
    : loadConfig({ cwd });
  const cfg = loaded.config;
  const current = detectCurrentRepo(cwd, cfg, loaded);

  const globalRoot = path.resolve(cfg.globalRoot);
  const globalLib = {
    libKind: "global",
    rootDir: globalRoot,
    cacheDir: path.join(globalRoot, ".wiki"),
    indexPath: path.join(globalRoot, ".wiki", "index.json"),
    backupDir: path.join(globalRoot, ".wiki", "backup"),
    exists: fs.existsSync(globalRoot),
  };

  const localLib = current.hasLocalWiki
    ? {
        libKind: "local",
        repo: current.repo,
        repoRoot: current.repoRoot,
        rootDir: current.localWikiRoot,
        cacheDir: path.join(current.localWikiRoot, ".cache"),
        indexPath: path.join(current.localWikiRoot, ".cache", "index.json"),
        backupDir: path.join(current.localWikiRoot, ".cache", "backup"),
        exists: fs.existsSync(current.localWikiRoot),
      }
    : null;

  return {
    config: cfg,
    warnings: loaded.warnings || [],
    currentRepo: current.repo,
    repoRoot: current.repoRoot,
    hasLocalWiki: current.hasLocalWiki,
    global: globalLib,
    local: localLib,
  };
}

export function validateLibParam(lib, { allowAll = false } = {}) {
  if (lib === undefined || lib === null || lib === "") return null;
  const allowed = allowAll ? ["global", "local", "all"] : ["global", "local"];
  if (typeof lib !== "string" || !allowed.includes(lib)) {
    return `Invalid 'lib': '${String(lib)}'. Allowed: ${allowed.join(", ")}`;
  }
  return null;
}

/**
 * Determine write target library according to v3 routing rules (§4.2).
 */
export function resolveWriteTarget({ scope, lib, cwd, config, preloaded } = {}) {
  const libErr = validateLibParam(lib, { allowAll: false });
  if (libErr) {
    throw new Error(libErr);
  }
  const env = resolveLibraries({ cwd, config, preloaded });
  const effectiveScope = scope || (env.currentRepo ? `repo:${env.currentRepo}` : "global");
  const parsedScope = parseScope(effectiveScope);
  if (!parsedScope) {
    throw new Error(`Invalid scope: '${effectiveScope}'. Expected 'global', 'repo:<name>', or 'domain:<name>'.`);
  }

  let targetKind = "global";

  if (lib === "local") {
    if (parsedScope.kind !== "repo") {
      throw new Error(`Cannot write scope '${parsedScope.raw}' to local project wiki; only 'repo:<name>' is allowed in local wiki.`);
    }
    if (!env.local) {
      throw new Error(
        `Project local wiki is not initialized for '${env.repoRoot}'. Run '/wiki init-local' first to avoid polluting the repository.`
      );
    }
    targetKind = "local";
  } else if (lib === "global") {
    targetKind = "global";
  } else {
    // Auto route
    if (parsedScope.kind === "repo") {
      const routeOverride = env.config.repoRoutes?.[parsedScope.name];
      if (
        env.local &&
        parsedScope.name === env.currentRepo &&
        (routeOverride === "local" || routeOverride !== "global")
      ) {
        // Explicit .wiki/config.json presence opts into local unless repoRoutes pins global
        targetKind = "local";
      } else if (routeOverride === "local" && env.local && parsedScope.name === env.currentRepo) {
        targetKind = "local";
      } else {
        targetKind = "global";
      }
    } else {
      // global and domain:* always live in global wiki
      targetKind = "global";
    }
  }

  const targetLib = targetKind === "local" ? env.local : env.global;
  if (!targetLib.exists) {
    throw new Error(
      `Global wiki root does not exist: '${targetLib.rootDir}'. Please create it first (e.g. mkdir -p "${targetLib.rootDir}").`
    );
  }

  const baseDir = resolveScopeBaseDir(parsedScope.raw, targetKind);
  return {
    env,
    scope: parsedScope.raw,
    parsedScope,
    libKind: targetKind,
    lib: targetLib,
    baseDir,
  };
}

/**
 * Explicitly initialize a local project wiki at <repoRoot>/.wiki/
 */
export function initLocalWiki(repoRoot, { repo, projectDir = ".wiki", configOverrides = {} } = {}) {
  const absRoot = path.resolve(repoRoot);
  const wikiDir = path.join(absRoot, projectDir);
  fs.mkdirSync(wikiDir, { recursive: true });

  const configPath = path.join(wikiDir, "config.json");
  const repoName = repo || path.basename(absRoot);
  const payload = {
    repo: repoName,
    ...configOverrides,
  };
  fs.writeFileSync(configPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");

  const gitignorePath = path.join(wikiDir, ".gitignore");
  const existingIgnore = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, "utf8") : "";
  if (!existingIgnore.split("\n").some((l) => l.trim() === ".cache/")) {
    const nextIgnore = existingIgnore
      ? `${existingIgnore.trimEnd()}\n.cache/\n`
      : ".cache/\n";
    fs.writeFileSync(gitignorePath, nextIgnore, "utf8");
  }

  return { wikiDir, configPath, gitignorePath, repo: repoName };
}

/**
 * Detect overview logical module directory drift without false-positiving on
 * single-app business-domain modules (e.g. Python services) or non-ASCII labels.
 */
export function detectOverviewModuleDrifts(localRoot, entry) {
  if (!localRoot || !fs.existsSync(localRoot)) return [];
  const modules = Array.isArray(entry?.modules) ? entry.modules : [];
  if (modules.length === 0) return [];

  let topDirs = [];
  let rootFiles = [];
  try {
    const entries = fs.readdirSync(localRoot, { withFileTypes: true });
    topDirs = entries.filter((d) => d.isDirectory() && !d.name.startsWith(".")).map((d) => d.name);
    rootFiles = entries.filter((d) => d.isFile()).map((d) => d.name.toLowerCase());
  } catch {
    return [];
  }

  // Also collect depth-2 subdirs for nested multi-module repos (e.g. wjb-base-user/wjb-app-user)
  const SKIP_NESTED_PARENTS = new Set([
    "node_modules",
    "target",
    "build",
    "dist",
    "out",
    "src",
    "test",
    "tests",
    "docs",
    "scripts",
    "config",
    "resources",
    "bin",
    "vendor",
    "venv",
    "__pycache__",
  ]);
  const candidateDirs = [...topDirs];
  for (const td of topDirs) {
    if (SKIP_NESTED_PARENTS.has(td.toLowerCase())) continue;
    try {
      const subEntries = fs.readdirSync(path.join(localRoot, td), { withFileTypes: true });
      for (const sd of subEntries) {
        if (sd.isDirectory() && !sd.name.startsWith(".") && !SKIP_NESTED_PARENTS.has(sd.name.toLowerCase())) {
          candidateDirs.push(sd.name);
        }
      }
    } catch {
      // ignore unreadable subdir
    }
  }

  // Non-ASCII or whitespace labels (e.g. "契约与HTTP接入") are display names, not physical directories.
  const isPathLikeMod = (m) => /^[A-Za-z0-9._/-]+$/.test(m);
  const pathLikeMods = modules.map((m) => String(m || "").trim()).filter((m) => m && isPathLikeMod(m));
  if (pathLikeMods.length === 0) return [];

  const matchesDir = (mod) => {
    if (mod.includes("/")) {
      return fs.existsSync(path.join(localRoot, mod));
    }
    const modLower = mod.toLowerCase();
    return (
      candidateDirs.some((d) => {
        const dl = d.toLowerCase();
        return dl === modLower || dl.startsWith(`${modLower}-`);
      }) || fs.existsSync(path.join(localRoot, mod))
    );
  };

  const matched = pathLikeMods.filter(matchesDir);
  const missing = pathLikeMods.filter((m) => !matchesDir(m));
  if (missing.length === 0) return [];

  // Determine single-app vs multi-module repo and whether `entry.paths` grounds valid physical directories.
  const hasExplicitSlashMod = pathLikeMods.some((m) => m.includes("/"));
  if (!hasExplicitSlashMod && topDirs.length > 0) {
    const hasMavenMultiModules = (() => {
      if (!rootFiles.includes("pom.xml")) return false;
      try {
        const pom = fs.readFileSync(path.join(localRoot, "pom.xml"), "utf8");
        return /<modules>\s*[\s\S]*?<module>/i.test(pom);
      } catch {
        return false;
      }
    })();

    const isSingleAppRepo =
      !hasMavenMultiModules &&
      (rootFiles.some((f) =>
        [
          "pyproject.toml",
          "requirements.txt",
          "setup.py",
          "pipfile",
          "poetry.lock",
          "app.py",
          "main.py",
          "go.mod",
          "cargo.toml",
          "package.json",
        ].includes(f)
      ) ||
        topDirs.some((d) => d.toLowerCase() === "src"));

    const entryPaths = Array.isArray(entry?.paths) ? entry.paths : [];
    const groundedPathBases = entryPaths
      .map((raw) => {
        const s = String(raw || "").trim().replace(/\\/g, "/");
        const colonIdx = s.indexOf(":");
        const rel = colonIdx > 0 && !s.startsWith("/") ? s.slice(colonIdx + 1) : s;
        return rel.replace(/\/?\*\*.*$/, "").replace(/\/?\*.*$/, "").replace(/^\/+|\/+$/g, "");
      })
      .filter(Boolean);
    const hasValidPathsOnDisk =
      groundedPathBases.length > 0 &&
      groundedPathBases.every((base) => fs.existsSync(path.join(localRoot, base)));

    // Exempt logical business-domain modules (no physical 1:1 dir) on:
    // 1) single-app repos when no modules match dirs OR entry.paths grounds valid dirs (avoids false positives
    //    when 1 business module name happens to coincide with a folder like `workflow`/`api`);
    // 2) multi-module repos when NONE match dirs AND entry.paths grounds valid dirs.
    if (matched.length === 0 && (isSingleAppRepo || hasValidPathsOnDisk)) {
      return [];
    }
    if (isSingleAppRepo && hasValidPathsOnDisk) {
      return [];
    }
  }

  return missing.map((mod) => ({
    kind: "module",
    ref: mod,
    message: `Overview module drift: module '${mod}' no longer matches any directory under '${localRoot}'`,
  }));
}
