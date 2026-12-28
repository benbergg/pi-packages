import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { findGitRepoRoot } from "./config.mjs";
import { normalizePosix } from "./entry.mjs";
import {
  checkRepoGroundingDrift,
  createRepoIgnore,
  isContainedPath,
  isSensitiveFilePath,
  resolveRealRoot,
} from "./grounding.mjs";

const MAX_CHANGED_PATHS = 150;
const MAX_RECENT_COMMITS = 15;

const IGNORED_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".venv",
  "venv",
  "env",
  ".env",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".nox",
  ".eggs",
  "node_modules",
  "target",
  "build",
  "dist",
  "out",
  ".next",
  ".nuxt",
  ".gradle",
  ".idea",
  ".vscode",
  ".serena",
  ".superpowers",
  "logs",
  "log",
  "graphify-out",
  "nacos-data",
  "tmp",
  "temp",
  "coverage",
  ".cache",
  ".wiki",
  ".obsidian",
]);

const TEST_OR_EVAL_DIRS = new Set(["tests", "test", "eval", "evals", "test_cases", "fixtures", "__fixtures__"]);

const CODE_EXTS = new Set([".py", ".java", ".kt", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".go", ".rs"]);

const KNOWN_PY_STACK = [
  ["fastapi", "fastapi"],
  ["uvicorn", "uvicorn"],
  ["flask", "flask"],
  ["django", "django"],
  ["pydantic", "pydantic"],
  ["langgraph", "langgraph"],
  ["langchain", "langchain"],
  ["promptflow", "promptflow"],
  ["dashscope", "dashscope"],
  ["volcengine", "volcengine-ark"],
  ["ark", "volcengine-ark"],
  ["openai", "openai"],
  ["pymilvus", "milvus"],
  ["redis", "redis"],
  ["psycopg2", "postgresql"],
  ["psycopg", "postgresql"],
  ["asyncpg", "postgresql"],
  ["pymysql", "mysql"],
  ["mysqlclient", "mysql"],
  ["sqlalchemy", "sqlalchemy"],
  ["rocketmq", "rocketmq"],
  ["apscheduler", "apscheduler"],
  ["celery", "celery"],
  ["nacos", "nacos"],
  ["prometheus-client", "prometheus"],
  ["prometheus_client", "prometheus"],
  ["pytest", "pytest"],
  ["httpx", "httpx"],
  ["aiohttp", "aiohttp"],
  ["oss2", "aliyun-oss"],
  ["openpyxl", "openpyxl"],
  ["pandas", "pandas"],
];

function isIgnoredDirName(name) {
  return IGNORED_DIRS.has(name) || name.endsWith(".egg-info");
}

function readTextSafe(filePath, maxBytes = 256 * 1024) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    if (stat.size > maxBytes) {
      const fd = fs.openSync(filePath, "r");
      try {
        const buf = Buffer.alloc(maxBytes);
        const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
        return buf.subarray(0, bytesRead).toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
    }
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function uniquePush(arr, val, limit = 50) {
  if (!val) return;
  if (arr.length >= limit) return;
  if (!arr.includes(val)) arr.push(val);
}

function detectTargetInfo(absTarget) {
  const hasOwnGit = fs.existsSync(path.join(absTarget, ".git"));
  const gitRoot = findGitRepoRoot(absTarget);
  const hasRootManifest = [
    "pom.xml",
    "pyproject.toml",
    "requirements.txt",
    "package.json",
    "go.mod",
    "Cargo.toml",
  ].some((f) => fs.existsSync(path.join(absTarget, f)));

  if (!hasOwnGit && gitRoot && path.resolve(gitRoot) !== absTarget) {
    const parentRepo = path.basename(gitRoot);
    const submodulePath = normalizePosix(path.relative(gitRoot, absTarget));
    return {
      targetKind: "submodule",
      repoName: parentRepo,
      parentRepo,
      submodulePath,
      submoduleName: path.basename(absTarget),
    };
  }

  return {
    targetKind: hasOwnGit || hasRootManifest ? "repo" : "directory",
    repoName: path.basename(absTarget),
    parentRepo: null,
    submodulePath: null,
    submoduleName: null,
  };
}

function parsePythonManifests(rootDir) {
  const files = [];
  const deps = [];
  let pythonVersion = null;

  const reqCandidates = [];
  try {
    for (const d of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (d.isFile() && /^requirements.*\.txt$/i.test(d.name)) {
        reqCandidates.push(d.name);
      }
    }
  } catch {
    // ignore
  }
  reqCandidates.sort();

  for (const name of reqCandidates) {
    files.push(name);
    const raw = readTextSafe(path.join(rootDir, name), 128 * 1024);
    if (!raw) continue;
    for (const line of raw.split(/\r?\n/)) {
      const clean = line.replace(/#.*$/, "").trim();
      if (!clean || clean.startsWith("-")) continue;
      const m = /^([A-Za-z0-9_.-]+)/.exec(clean);
      if (m) uniquePush(deps, m[1].toLowerCase(), 150);
    }
  }

  const pyprojectPath = path.join(rootDir, "pyproject.toml");
  if (fs.existsSync(pyprojectPath)) {
    files.push("pyproject.toml");
    const raw = readTextSafe(pyprojectPath, 128 * 1024) || "";
    const pyVer = /requires-python\s*=\s*["']([^"']+)["']/i.exec(raw) || /python\s*=\s*["']([^"']+)["']/i.exec(raw);
    if (pyVer) pythonVersion = pyVer[1].trim();
    const depLines = raw.match(/["']([A-Za-z0-9_.-]+)(?:\[[^\]]+\])?\s*(?:[><=~!^][^"']*)?["']/g) || [];
    for (const tok of depLines) {
      const m = /^["']([A-Za-z0-9_.-]+)/.exec(tok);
      if (m && m[1].length >= 2) uniquePush(deps, m[1].toLowerCase(), 150);
    }
  }

  for (const extra of ["setup.py", "Pipfile", "poetry.lock", "pytest.ini", "Dockerfile", "Makefile"]) {
    if (fs.existsSync(path.join(rootDir, extra))) files.push(extra);
  }

  if (!pythonVersion && fs.existsSync(path.join(rootDir, "Dockerfile"))) {
    const df = readTextSafe(path.join(rootDir, "Dockerfile"), 32 * 1024) || "";
    const m = /^FROM\s+\S*python:([0-9.]+)/im.exec(df);
    if (m) pythonVersion = m[1];
  }

  const detectedStack = [];
  if (pythonVersion) {
    const shortVer = pythonVersion.replace(/^[^0-9]*/, "").split(".").slice(0, 2).join(".");
    uniquePush(detectedStack, shortVer ? `python${shortVer}` : "python3", 30);
  } else if (files.some((f) => f.includes("requirements") || f === "pyproject.toml" || f === "setup.py")) {
    uniquePush(detectedStack, "python3", 30);
  }

  for (const [needle, label] of KNOWN_PY_STACK) {
    if (deps.some((d) => d === needle || d.startsWith(`${needle}-`) || d.startsWith(`${needle}_`))) {
      uniquePush(detectedStack, label, 30);
    }
  }

  return {
    present: files.some((f) => f.startsWith("requirements") || f === "pyproject.toml" || f === "setup.py" || f === "Pipfile"),
    files,
    pythonVersion,
    dependencyCount: deps.length,
    detectedStack,
  };
}

const DEFAULT_SCAN_PROFILE = Object.freeze({
  internalMavenGroupPrefixes: ["com.bytenew", "com.banniuyun", "banniu", "wjb"],
  internalMavenArtifactPrefixes: ["bytenew", "banniu", "wjb", "smartscene", "biztable", "basic-engine"],
  internalGatewayPrefixes: ["banniu-", "wjb-", "bytenew-"],
  internalJavaEventListeners: ["ByteNewEventListener"],
  llmModelPrefixes: ["text-embedding-v", "qwen", "doubao", "deepseek"],
});

function escapeRegExpLiteral(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileScanProfile(rawProfile = null) {
  const merged = {
    internalMavenGroupPrefixes:
      Array.isArray(rawProfile?.internalMavenGroupPrefixes) && rawProfile.internalMavenGroupPrefixes.length
        ? rawProfile.internalMavenGroupPrefixes
        : DEFAULT_SCAN_PROFILE.internalMavenGroupPrefixes,
    internalMavenArtifactPrefixes:
      Array.isArray(rawProfile?.internalMavenArtifactPrefixes) && rawProfile.internalMavenArtifactPrefixes.length
        ? rawProfile.internalMavenArtifactPrefixes
        : DEFAULT_SCAN_PROFILE.internalMavenArtifactPrefixes,
    internalGatewayPrefixes:
      Array.isArray(rawProfile?.internalGatewayPrefixes) && rawProfile.internalGatewayPrefixes.length
        ? rawProfile.internalGatewayPrefixes
        : DEFAULT_SCAN_PROFILE.internalGatewayPrefixes,
    internalJavaEventListeners:
      Array.isArray(rawProfile?.internalJavaEventListeners)
        ? rawProfile.internalJavaEventListeners
        : DEFAULT_SCAN_PROFILE.internalJavaEventListeners,
    llmModelPrefixes:
      Array.isArray(rawProfile?.llmModelPrefixes) && rawProfile.llmModelPrefixes.length
        ? rawProfile.llmModelPrefixes
        : DEFAULT_SCAN_PROFILE.llmModelPrefixes,
  };

  const mavenGroupRe = new RegExp(`^(?:${merged.internalMavenGroupPrefixes.map(escapeRegExpLiteral).join("|")})`, "i");
  const mavenArtifactRe = new RegExp(`^(?:${merged.internalMavenArtifactPrefixes.map(escapeRegExpLiteral).join("|")})`, "i");
  const gwAlt = merged.internalGatewayPrefixes.map((p) => `${escapeRegExpLiteral(p)}[a-z0-9-]+`).join("|");
  const gatewayRe = new RegExp(`["'](\\/(?:${gwAlt})\\/[^"'\\s]{1,80})["']`, "g");
  const modelAlt = merged.llmModelPrefixes
    .map((p) => (p.endsWith("-v") ? `${escapeRegExpLiteral(p)}\\d+` : `${escapeRegExpLiteral(p)}[\\w.-]*`))
    .join("|");
  const modelRe = new RegExp(`\\b((?:${modelAlt}))\\b`, "gi");
  const baseJavaListeners = [
    "MessageListener",
    "OnsConsumer",
    "RocketMQListener",
    "MqPullMessageListener",
    "SimpleMessageHandler",
    ...merged.internalJavaEventListeners.map(escapeRegExpLiteral),
  ];
  const javaEventRe = new RegExp(`(?:${baseJavaListeners.join("|")}|Consumer\\b)`);

  return { mavenGroupRe, mavenArtifactRe, gatewayRe, modelRe, javaEventRe };
}

function parsePomXml(pomPath, compiledProfile = null) {
  const profile = compiledProfile || compileScanProfile();
  const raw = readTextSafe(pomPath, 256 * 1024);
  if (!raw) return null;
  const withoutComments = raw.replace(/<!--[\s\S]*?-->/g, "");
  const withoutParent = withoutComments.replace(/<parent>[\s\S]*?<\/parent>/i, "");
  const groupMatch = /<groupId>\s*([^<\s]+)\s*<\/groupId>/i.exec(withoutParent) ||
    /<groupId>\s*([^<\s]+)\s*<\/groupId>/i.exec(withoutComments);
  const artifactMatch = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/i.exec(withoutParent);
  const skipTestsMatch = /<skipTests>\s*(true|false)\s*<\/skipTests>/i.exec(withoutComments);

  const modules = [];
  const modsBlock = /<modules>([\s\S]*?)<\/modules>/i.exec(withoutComments);
  if (modsBlock) {
    const re = /<module>\s*([^<\s]+)\s*<\/module>/gi;
    let m;
    while ((m = re.exec(modsBlock[1])) !== null) {
      uniquePush(modules, m[1].trim(), 100);
    }
  }

  const internalDeps = [];
  const depRe = /<dependency>[\s\S]*?<groupId>\s*([^<\s]+)\s*<\/groupId>[\s\S]*?<artifactId>\s*([^<\s]+)\s*<\/artifactId>[\s\S]*?<\/dependency>/gi;
  let dm;
  while ((dm = depRe.exec(withoutComments)) !== null) {
    const gid = dm[1].trim();
    const aid = dm[2].trim();
    if (profile.mavenGroupRe.test(gid) || profile.mavenArtifactRe.test(aid)) {
      uniquePush(internalDeps, `${gid}:${aid}`, 40);
    }
  }

  return {
    groupId: groupMatch ? groupMatch[1].trim() : null,
    artifactId: artifactMatch ? artifactMatch[1].trim() : null,
    skipTestsDefault: skipTestsMatch ? skipTestsMatch[1].toLowerCase() === "true" : null,
    modules,
    internalDeps,
  };
}

function hasMainJavaSource(dirPath) {
  const srcMain = path.join(dirPath, "src", "main");
  if (!fs.existsSync(srcMain)) return false;
  let found = false;
  const walk = (d, depth) => {
    if (found || depth > 8) return;
    let ents;
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (e.isFile() && (e.name.endsWith(".java") || e.name.endsWith(".kt"))) {
        found = true;
        return;
      }
      if (e.isDirectory() && !isIgnoredDirName(e.name)) {
        walk(path.join(d, e.name), depth + 1);
      }
    }
  };
  walk(srcMain, 0);
  return found;
}

function parseMavenManifest(rootDir, compiledProfile = null) {
  const rootPomPath = path.join(rootDir, "pom.xml");
  if (!fs.existsSync(rootPomPath)) return { present: false };
  const rootPom = parsePomXml(rootPomPath, compiledProfile);
  if (!rootPom) return { present: false };

  const moduleTree = [];
  const allInternalDeps = [...rootPom.internalDeps];

  for (const modName of rootPom.modules) {
    const modDir = path.join(rootDir, modName);
    const modPom = parsePomXml(path.join(modDir, "pom.xml"), compiledProfile);
    const nested = [];
    if (modPom?.modules?.length) {
      for (const sub of modPom.modules) {
        const subRel = normalizePosix(`${modName}/${sub}`);
        const subDir = path.join(rootDir, subRel);
        const subPom = parsePomXml(path.join(subDir, "pom.xml"));
        const hasSrc = hasMainJavaSource(subDir);
        for (const d of subPom?.internalDeps || []) uniquePush(allInternalDeps, d, 60);
        nested.push({
          name: sub,
          path: subRel,
          groupId: subPom?.groupId || modPom.groupId || rootPom.groupId,
          artifactId: subPom?.artifactId || sub,
          hasMainSource: hasSrc,
          isEmptyContract: /(?:interfaces?|api|sdk)$/i.test(sub) && !hasSrc,
        });
      }
    }
    for (const d of modPom?.internalDeps || []) uniquePush(allInternalDeps, d, 60);
    const hasSrc = nested.length === 0 ? hasMainJavaSource(modDir) : false;
    moduleTree.push({
      name: modName,
      path: modName,
      groupId: modPom?.groupId || rootPom.groupId,
      artifactId: modPom?.artifactId || modName,
      hasMainSource: hasSrc,
      isEmptyContract: nested.length === 0 && /(?:interfaces?|api|sdk)$/i.test(modName) && !hasSrc,
      nestedModules: nested,
    });
  }

  return {
    present: true,
    isMultiModule: rootPom.modules.length > 0,
    groupId: rootPom.groupId,
    artifactId: rootPom.artifactId,
    skipTestsDefault: rootPom.skipTestsDefault,
    moduleCount: rootPom.modules.length,
    modules: moduleTree,
    internalDeps: allInternalDeps,
  };
}

function parseNodeManifest(rootDir) {
  const pkgPath = path.join(rootDir, "package.json");
  if (!fs.existsSync(pkgPath)) return { present: false };
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const workspaces = Array.isArray(pkg.workspaces)
      ? pkg.workspaces
      : Array.isArray(pkg.workspaces?.packages)
        ? pkg.workspaces.packages
        : [];
    const binEntries = [];
    if (typeof pkg.bin === "string") binEntries.push(pkg.bin);
    else if (pkg.bin && typeof pkg.bin === "object") {
      for (const [k, v] of Object.entries(pkg.bin)) {
        if (typeof v === "string") binEntries.push(`${k}:${v}`);
      }
    }
    const piMeta = pkg.pi && typeof pkg.pi === "object" ? pkg.pi : null;
    return {
      present: true,
      name: pkg.name || null,
      type: pkg.type || null,
      main: typeof pkg.main === "string" ? pkg.main : null,
      bin: binEntries.slice(0, 10),
      piExtensions: Array.isArray(piMeta?.extensions) ? piMeta.extensions : [],
      isMonorepo: workspaces.length > 0 || fs.existsSync(path.join(rootDir, "pnpm-workspace.yaml")),
      workspaces,
      scripts: Object.keys(pkg.scripts || {}),
      scriptMap: pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {},
      dependencies: Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }).slice(0, 40),
    };
  } catch {
    return { present: true, parseError: true };
  }
}

function parseGoManifest(rootDir) {
  const goModPath = path.join(rootDir, "go.mod");
  if (!fs.existsSync(goModPath)) return { present: false };
  const raw = readTextSafe(goModPath, 32 * 1024) || "";
  const modMatch = /^module\s+(\S+)/m.exec(raw);
  const goVer = /^go\s+(\S+)/m.exec(raw);
  return {
    present: true,
    module: modMatch ? modMatch[1] : null,
    goVersion: goVer ? goVer[1] : null,
  };
}

function extractYamlTopKeys(raw) {
  const keys = [];
  for (const line of String(raw || "").split(/\r?\n/)) {
    if (!line || /^\s/.test(line) || line.trim().startsWith("#")) continue;
    const m = /^([A-Za-z0-9_.-]+)\s*:/.exec(line);
    if (m) uniquePush(keys, m[1], 30);
  }
  return keys;
}

function collectFilesAndDirs(rootDir, { maxFiles = 2000, maxDepth = 12, ignore = null, realRoot = null } = {}) {
  const codeFiles = [];
  const testFiles = [];
  const configFiles = [];
  const mapperXmlFiles = [];
  const prismaFiles = [];
  const dagFiles = [];
  const ignoredDirsPresent = [];
  const skippedSensitiveCount = { count: 0 };
  const skippedSymlinkCount = { count: 0 };
  const topDirStats = new Map(); // topDir -> { codeCount, testCount, pyCount, javaCount, children: Map<sub, count> }
  const deadPycacheDirs = [];
  const effectiveRealRoot = realRoot || resolveRealRoot(rootDir);
  let truncated = false;

  const isDeadPycacheDir = (absDir) => {
    try {
      const ents = fs.readdirSync(absDir, { withFileTypes: true });
      if (ents.length === 0) return false;
      return ents.every((e) => e.isDirectory() && e.name === "__pycache__");
    } catch {
      return false;
    }
  };

  const walk = (absDir, relPrefix, depth, inTestTree) => {
    if (depth > maxDepth || codeFiles.length + testFiles.length >= maxFiles) {
      if (codeFiles.length + testFiles.length >= maxFiles) truncated = true;
      return;
    }
    let ents;
    try {
      ents = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const d of ents) {
      const rel = normalizePosix(relPrefix ? `${relPrefix}/${d.name}` : d.name);
      const abs = path.join(absDir, d.name);

      if (d.isSymbolicLink()) {
        if (!isContainedPath(effectiveRealRoot, abs, { allowDir: true })) {
          skippedSymlinkCount.count++;
          continue;
        }
        // Skip symlinks during static walk to prevent cycles or alias traversal
        skippedSymlinkCount.count++;
        continue;
      }

      if (d.isDirectory()) {
        if (isIgnoredDirName(d.name)) {
          if (depth === 0) uniquePush(ignoredDirsPresent, d.name, 30);
          continue;
        }
        if (d.name.startsWith(".")) {
          if (depth === 0) uniquePush(ignoredDirsPresent, d.name, 30);
          continue;
        }
        if (ignore?.ignores(rel, true) && !ignore.mayHaveUnignoredDescendant?.(rel)) {
          if (depth === 0) uniquePush(ignoredDirsPresent, `${d.name} (ignored)`, 30);
          continue;
        }
        if (depth <= 2 && isDeadPycacheDir(abs)) {
          uniquePush(deadPycacheDirs, rel, 20);
          continue;
        }
        const childInTest = inTestTree || TEST_OR_EVAL_DIRS.has(d.name.toLowerCase());
        walk(abs, rel, depth + 1, childInTest);
        continue;
      }

      if (!d.isFile()) continue;
      if (isSensitiveFilePath(rel)) {
        skippedSensitiveCount.count++;
        continue;
      }
      if (ignore?.ignores(rel, false)) continue;
      const lowerName = d.name.toLowerCase();
      const ext = path.extname(lowerName);

      if (lowerName === "flow.dag.yaml" || lowerName === "flow.dag.yml") {
        dagFiles.push(rel);
      }

      if (
        (depth <= 2 && /^(?:config|settings|application|bootstrap).*\.(?:ya?ml|properties|toml|ini|json)$/i.test(lowerName)) ||
        /src\/main\/resources\/(?:application|bootstrap)[^/]*\.(?:ya?ml|properties)$/i.test(rel)
      ) {
        if (!inTestTree && !/\/test\//i.test(rel)) {
          configFiles.push({ relPath: rel, absPath: abs });
        }
      }

      if (
        ext === ".xml" &&
        !inTestTree &&
        !/\/test\//i.test(rel) &&
        mapperXmlFiles.length < 500 &&
        lowerName !== "pom.xml" &&
        !/^(?:log4j|logback|spring|dubbo|assembly|checkstyle|pmd|findbugs|mybatis-config)/i.test(lowerName)
      ) {
        mapperXmlFiles.push({ relPath: rel, absPath: abs });
      }

      if (ext === ".prisma" && !inTestTree && prismaFiles.length < 40) {
        prismaFiles.push({ relPath: rel, absPath: abs });
      }

      if (!CODE_EXTS.has(ext)) continue;

      const isTestFile =
        inTestTree ||
        /^test_.*\.py$/i.test(lowerName) ||
        /.*_test\.py$/i.test(lowerName) ||
        /Test\.java$/.test(d.name) ||
        /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(lowerName);

      const parts = rel.split("/");
      const top = parts.length > 1 ? parts[0] : "(root)";
      if (!topDirStats.has(top)) {
        topDirStats.set(top, { codeCount: 0, testCount: 0, pyCount: 0, javaCount: 0, children: new Map() });
      }
      const st = topDirStats.get(top);
      if (isTestFile) {
        st.testCount++;
        testFiles.push({ relPath: rel, absPath: abs, ext });
      } else {
        st.codeCount++;
        if (ext === ".py") st.pyCount++;
        if (ext === ".java") st.javaCount++;
        if (parts.length > 2) {
          const child = parts[1];
          st.children.set(child, (st.children.get(child) || 0) + 1);
        }
        codeFiles.push({ relPath: rel, absPath: abs, ext });
      }
    }
  };

  walk(rootDir, "", 0, false);

  const dirSummary = [...topDirStats.entries()]
    .map(([name, st]) => ({
      name,
      codeFiles: st.codeCount,
      testFiles: st.testCount,
      pyFiles: st.pyCount,
      javaFiles: st.javaCount,
      subDirs: [...st.children.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 12)
        .map(([sub, count]) => ({ name: sub, codeFiles: count })),
    }))
    .sort((a, b) => b.codeFiles - a.codeFiles || a.name.localeCompare(b.name));

  return {
    codeFiles,
    testFiles,
    configFiles,
    mapperXmlFiles,
    prismaFiles,
    dagFiles,
    ignoredDirsPresent,
    skippedSensitiveCount: skippedSensitiveCount.count,
    skippedSymlinkCount: skippedSymlinkCount.count,
    dirSummary,
    deadPycacheDirs,
    truncated,
  };
}

function scanPythonSignals(
  rootDir,
  collected,
  { maxFileBytes = 256 * 1024, maxItems = 40, scanProfile = null, _compiledProfile = null } = {}
) {
  const profile = _compiledProfile || compileScanProfile(scanProfile);
  const pyFiles = collected.codeFiles.filter((f) => f.ext === ".py");
  const entrypoints = [];
  const httpRoutes = [];
  const routerMounts = [];
  const mqTopics = [];
  const mqGroups = [];
  const mqTags = [];
  const mqHubFiles = [];
  const scheduledJobs = [];
  const langgraphWorkflows = [];
  const baseClassMap = new Map(); // base -> Set(subclasses)
  const milvusCollections = [];
  const milvusSchemas = [];
  const vectorDims = [];
  const dbTables = [];
  const sqlTableMap = new Map(); // lowerKey -> { table, model, orm, engine, file, source, pk, columnsCount }
  const dbEngines = []; // { varName, engine, file, configKey }
  const engineVarToDialect = new Map(); // varName -> dialect
  const redisKeys = []; // { pattern, file }
  const redisKeySeen = new Set();
  const pydanticModels = []; // { name, file }
  const workflowStates = []; // { name, file, kind }
  const llmModels = [];
  const nacosServices = [];
  const gatewayPrefixes = [];
  const envSwitches = [];
  const hubCandidates = []; // { file, score, reasons }

  const inferDialectFromText = (txt) => {
    const s = String(txt || "").toLowerCase();
    if (/postgres|psycopg|asyncpg|pg[-_]|pg\b/.test(s)) return "postgresql";
    if (/mysql|pymysql|mariadb/.test(s)) return "mysql";
    if (/sqlite/.test(s)) return "sqlite";
    if (/mongo|pymongo|motor/.test(s)) return "mongodb";
    if (/oracle|cx_oracle/.test(s)) return "oracle";
    if (/mssql|pyodbc/.test(s)) return "mssql";
    return null;
  };

  const recordSqlTable = ({ table, model = null, orm = null, engine = null, file = null, source = "orm", pk = null, columnsCount = 0 }) => {
    const clean = normalizeSqlTableToken(table);
    if (!clean) return;
    const fullKey = clean.toLowerCase();
    const bareKey = fullKey.split(".").pop();
    const existing = sqlTableMap.get(fullKey) || sqlTableMap.get(bareKey);
    if (existing) {
      if (!existing.table.includes(".") && clean.includes(".")) {
        sqlTableMap.delete(bareKey);
        existing.table = clean;
        sqlTableMap.set(fullKey, existing);
      }
      if (source === "orm" && existing.source !== "orm") {
        existing.source = "orm";
        if (model) existing.model = model;
        if (orm) existing.orm = orm;
        if (file) existing.file = file;
        if (pk) existing.pk = pk;
        if (columnsCount) existing.columnsCount = columnsCount;
      } else {
        if (!existing.model && model) existing.model = model;
        if (!existing.orm && orm) existing.orm = orm;
        if (!existing.pk && pk) existing.pk = pk;
        if (!existing.columnsCount && columnsCount) existing.columnsCount = columnsCount;
      }
      if (!existing.engine && engine) existing.engine = engine;
      return;
    }
    sqlTableMap.set(fullKey, {
      table: clean,
      model,
      orm,
      engine,
      file,
      source,
      pk,
      columnsCount,
    });
  };

  const normalizeRedisPattern = (rawPat) => {
    const cleaned = String(rawPat || "")
      .trim()
      .replace(/\{([^}]+)\}/g, (_m, inner) => {
        const parts = inner.split(/[.\[]/).filter(Boolean);
        const last = (parts[parts.length - 1] || inner).replace(/[\]'":].*$/, "").trim();
        return `{${last || "id"}}`;
      });
    return cleaned;
  };

  const configSummaries = [];
  for (const cfg of collected.configFiles) {
    if (!/\.(?:ya?ml|ini|toml)$/i.test(cfg.relPath)) continue;
    const raw = readTextSafe(cfg.absPath, 128 * 1024);
    if (!raw) continue;
    const topKeys = /\.(?:ya?ml)$/i.test(cfg.relPath) ? extractYamlTopKeys(raw) : [];
    configSummaries.push({ file: cfg.relPath, topKeys });

    // Extract safe structural names from config YAML (never extract secrets/keys/passwords)
    const collRe = /(?:collection|tag_collection|milvus_collection)[A-Za-z0-9_]*\s*:\s*["']?([a-zA-Z][a-zA-Z0-9_-]{3,60})["']?/gi;
    let m;
    while ((m = collRe.exec(raw)) !== null) uniquePush(milvusCollections, m[1], 25);

    const topicRe = /\btopic\s*:\s*["']?([A-Z][A-Z0-9_]{3,60})["']?/g;
    while ((m = topicRe.exec(raw)) !== null) uniquePush(mqTopics, m[1], 25);

    const groupRe = /\b(GID_[A-Za-z0-9_-]{3,60})\b/g;
    while ((m = groupRe.exec(raw)) !== null) uniquePush(mqGroups, m[1], 20);
  }

  // Keep raw file contents for a light second-pass engine resolution if needed
  const fileRawCache = [];

  for (const f of pyFiles) {
    const raw = readTextSafe(f.absPath, maxFileBytes);
    if (!raw) continue;
    const noFullComments = raw.replace(/^\s*#.*$/gm, "");
    fileRawCache.push({ file: f.relPath, raw: noFullComments });

    let hubScore = 0;
    const hubReasons = [];

    // 1. Entrypoints & FastAPI / Flask app
    const hasFastApi = /\bFastAPI\s*\(/.test(noFullComments);
    const hasUvicorn = /\buvicorn\.run\s*\(/.test(noFullComments);
    const hasMainGuard = /if\s+__name__\s*==\s*["']__main__["']/.test(noFullComments);
    const isLikelyEntryName = /^(?:src\/)?(?:app|main|server|run|wsgi|asgi)\.py$/i.test(f.relPath);
    if (hasFastApi || hasUvicorn || isLikelyEntryName) {
      const portMatch = /port\s*=\s*(\d{4,5})/.exec(noFullComments);
      entrypoints.push({
        file: f.relPath,
        framework: hasFastApi ? "fastapi" : /\bFlask\s*\(/.test(noFullComments) ? "flask" : null,
        port: portMatch ? Number(portMatch[1]) : null,
        hasMain: hasMainGuard || hasUvicorn,
      });
      hubScore += 10;
      hubReasons.push("entrypoint");
    }

    // 2. FastAPI / APIRouter prefix & HTTP routes
    const routerPrefixMatch = /APIRouter\s*\([^)]*prefix\s*=\s*["']([^"']+)["']/.exec(noFullComments);
    const routerPrefix = routerPrefixMatch ? routerPrefixMatch[1] : "";

    const mountRe = /\.include_router\s*\(\s*([A-Za-z0-9_.]+)(?:[^)]*prefix\s*=\s*["']([^"']+)["'])?/g;
    let rm;
    while ((rm = mountRe.exec(noFullComments)) !== null) {
      routerMounts.push({ file: f.relPath, router: rm[1], prefix: rm[2] || "" });
    }

    const routeRe = /@[A-Za-z0-9_.]+\.(get|post|put|delete|patch|api_route)\s*\(\s*["']([^"']+)["']/gi;
    let rtm;
    let routeCountInFile = 0;
    while ((rtm = routeRe.exec(noFullComments)) !== null) {
      routeCountInFile++;
      const method = rtm[1].toUpperCase();
      const subPath = rtm[2];
      const fullPath = routerPrefix && !subPath.startsWith(routerPrefix)
        ? `${routerPrefix.replace(/\/$/, "")}/${subPath.replace(/^\//, "")}`
        : subPath;
      if (httpRoutes.length < maxItems * 2) {
        httpRoutes.push({ method, path: fullPath, file: f.relPath });
      }
    }
    if (routeCountInFile > 0) {
      hubScore += Math.min(6, routeCountInFile);
      hubReasons.push(`${routeCountInFile} routes`);
    }

    // 3. MQ consumers, topics, groups, dispatch keys
    const isMqFile =
      /(?:^|\/)mq\/|(?:^|\/)[^/]*(?:consumer|mq_client|mq_handler|rocketmq|ons_client)[^/]*\.py$/i.test(f.relPath) ||
      /\b(?:RocketMQClient|PushConsumer|ONSClient|get_supported_tags|message_listener)\b/.test(noFullComments);
    if (isMqFile) {
      let mqBranches = 0;
      const dispatchRe = /\b(?:businessType|business_type|replyModel|reply_model|replyType|reply_type)\b/g;
      const dm = noFullComments.match(dispatchRe);
      if (dm) mqBranches = dm.length;

      mqHubFiles.push({ file: f.relPath, dispatchHits: mqBranches });
      hubScore += 6 + Math.min(8, Math.floor(mqBranches / 3));
      hubReasons.push("mq");

      const gidRe = /\b(GID_[A-Za-z0-9_-]{3,60})\b/g;
      let gm;
      while ((gm = gidRe.exec(noFullComments)) !== null) uniquePush(mqGroups, gm[1], 20);

      const tagListRe = /get_supported_tags[\s\S]{0,200}?return\s*\[([^\]]+)\]/g;
      let tm;
      while ((tm = tagListRe.exec(noFullComments)) !== null) {
        for (const s of tm[1].match(/["']([^"']+)["']/g) || []) {
          uniquePush(mqTags, s.slice(1, -1), 30);
        }
      }
      const topicConstRe = /\b(?:TOPIC|topic)\s*=\s*["']([A-Z][A-Z0-9_]{3,60})["']/g;
      while ((tm = topicConstRe.exec(noFullComments)) !== null) uniquePush(mqTopics, tm[1], 25);

      // consumer.subscribe("TOPIC", "TAG") or consumer.subscribe(["TOPIC1", "TOPIC2"])
      const pySubStrRe = /\.subscribe\s*\(\s*["']([A-Za-z0-9_.:-]{3,80})["'](?:\s*,\s*["']([^"']+)["'])?/g;
      while ((tm = pySubStrRe.exec(noFullComments)) !== null) {
        uniquePush(mqTopics, tm[1], 25);
        if (tm[2] && tm[2] !== "*") {
          for (const part of tm[2].split("||")) {
            const c = part.trim();
            if (c && c !== "*") uniquePush(mqTags, c, 30);
          }
        }
      }
      const pySubListRe = /\.subscribe\s*\(\s*\[([^\]]+)\]/g;
      while ((tm = pySubListRe.exec(noFullComments)) !== null) {
        for (const s of tm[1].match(/["']([^"']+)["']/g) || []) {
          uniquePush(mqTopics, s.slice(1, -1), 25);
        }
      }
    }

    // 4. Scheduled jobs (APScheduler / Celery)
    if (/\b(?:BackgroundScheduler|AsyncIOScheduler|BlockingScheduler|add_job|scheduled_job|celery\.task|shared_task)\b|@[A-Za-z0-9_.]+\.task\b/.test(noFullComments)) {
      const jobRe = /add_job\s*\(\s*([A-Za-z0-9_.]+)([^)]*)\)/g;
      let jm;
      let matchedJob = false;
      while ((jm = jobRe.exec(noFullComments)) !== null) {
        matchedJob = true;
        const scheduleHint = (jm[2] || "").replace(/\s+/g, " ").trim().slice(0, 80);
        scheduledJobs.push({ file: f.relPath, target: jm[1], detail: scheduleHint });
      }
      const celeryRe = /@(?:[A-Za-z0-9_.]+\.task|shared_task)(?:\s*\(([^)]*)\))?\s*(?:\n\s*@[A-Za-z0-9_.()=,"'\s]+)*\n\s*(?:async\s+)?def\s+([A-Za-z0-9_]+)/g;
      while ((jm = celeryRe.exec(noFullComments)) !== null) {
        matchedJob = true;
        const decoArgs = jm[1] || "";
        const nameMatch = /\bname\s*=\s*["']([^"']+)["']/.exec(decoArgs);
        const taskLabel = nameMatch ? nameMatch[1] : jm[2];
        scheduledJobs.push({
          file: f.relPath,
          target: taskLabel,
          detail: nameMatch ? `celery task (${jm[2]})` : "celery task",
        });
      }
      if (!matchedJob) {
        scheduledJobs.push({ file: f.relPath, target: "(scheduler)", detail: "scheduler/celery detected" });
      }
      hubScore += 4;
      hubReasons.push("scheduler");
    }

    // 5. LangGraph / Workflow & Base class families + Pydantic / State separation
    if (/\bStateGraph\s*\(/.test(noFullComments)) {
      const clsMatch = /class\s+([A-Za-z0-9_]+)\b/.exec(noFullComments);
      langgraphWorkflows.push({ file: f.relPath, className: clsMatch ? clsMatch[1] : null });
    }

    // 5a. Parse top-level classes once for ORM models, Pydantic DTOs, Workflow States & Base* families
    const fileSchemaMatch =
      /\.metadata\.schema\s*=\s*["']([^"']+)["']/.exec(noFullComments) ||
      /\bMetaData\s*\([^)]*schema\s*=\s*["']([^"']+)["']/.exec(noFullComments);
    const fileDefaultSchema = fileSchemaMatch ? fileSchemaMatch[1].trim() : null;

    const topClassHeaders = [];
    const topClassRe = /^class\s+([A-Za-z0-9_]+)\s*(?:\(([^)]*)\))?\s*:/gm;
    let chm;
    while ((chm = topClassRe.exec(noFullComments)) !== null) {
      topClassHeaders.push({
        name: chm[1],
        basesRaw: (chm[2] || "").trim(),
        startIdx: chm.index,
        bodyStart: chm.index + chm[0].length,
      });
    }

    let ormHitInFile = false;
    for (let i = 0; i < topClassHeaders.length; i++) {
      const cls = topClassHeaders[i];
      const nextStart = i + 1 < topClassHeaders.length ? topClassHeaders[i + 1].startIdx : noFullComments.length;
      const clsBody = noFullComments.slice(cls.bodyStart, nextStart);
      const basesList = cls.basesRaw
        .split(",")
        .map((b) => b.trim())
        .filter(Boolean);
      const firstBase = basesList[0] || "";

      // SQLAlchemy / SQLModel ORM class
      const tblNameMatch = /__tablename__\s*=\s*["']([^"']+)["']/.exec(clsBody);
      const isSqlModelTable = /\bSQLModel\b/.test(cls.basesRaw) && /\btable\s*=\s*True\b/.test(cls.basesRaw);
      if (tblNameMatch || isSqlModelTable) {
        ormHitInFile = true;
        const rawTbl = tblNameMatch ? tblNameMatch[1].trim() : cls.name.toLowerCase();
        const tableArgsSchema = /__table_args__[\s\S]{0,200}?["']schema["']\s*:\s*["']([^"']+)["']/.exec(clsBody);
        const schema = (tableArgsSchema ? tableArgsSchema[1].trim() : null) || fileDefaultSchema;
        const fullTbl = schema && !rawTbl.includes(".") ? `${schema}.${rawTbl}` : rawTbl;
        const colMatches = clsBody.match(/\b(?:Column|mapped_column)\s*\(/g) || [];
        const pkMatch = /^\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=\n]+)?=\s*(?:Column|mapped_column|Field)\s*\([^\n]*primary_key\s*=\s*True/m.exec(clsBody);
        recordSqlTable({
          table: fullTbl,
          model: cls.name,
          orm: isSqlModelTable ? "sqlmodel" : "sqlalchemy",
          engine: inferDialectFromText(noFullComments),
          file: f.relPath,
          source: "orm",
          pk: pkMatch ? pkMatch[1] : null,
          columnsCount: colMatches.length,
        });
        continue;
      }

      // Django / Tortoise / Peewee ORM class
      if (/(?:\bmodels\.Model\b|\bTortoiseModel\b|\bpeewee\.Model\b)/.test(cls.basesRaw)) {
        const metaBlock = /^\s+class\s+Meta\s*:([\s\S]{0,400})/m.exec(clsBody);
        const dbTblMatch = metaBlock && /\b(?:db_table|table)\s*=\s*["']([^"']+)["']/.exec(metaBlock[1]);
        ormHitInFile = true;
        recordSqlTable({
          table: dbTblMatch ? dbTblMatch[1].trim() : cls.name.toLowerCase(),
          model: cls.name,
          orm: /\bTortoise/.test(cls.basesRaw) ? "tortoise" : /\bpeewee/.test(cls.basesRaw) ? "peewee" : "django",
          engine: inferDialectFromText(noFullComments),
          file: f.relPath,
          source: "orm",
        });
        continue;
      }

      // TypedDict / Workflow State
      if (basesList.some((b) => /(?:^|\.)TypedDict$/.test(b))) {
        if (workflowStates.length < 40) {
          workflowStates.push({ name: cls.name, file: f.relPath, kind: "TypedDict" });
        }
        continue;
      }

      // Pydantic BaseModel (separate DTO vs State; do NOT pollute Base* domain families)
      if (basesList.some((b) => /(?:^|\.)BaseModel$/.test(b))) {
        if (/State$/.test(cls.name)) {
          if (workflowStates.length < 40) {
            workflowStates.push({ name: cls.name, file: f.relPath, kind: "BaseModelState" });
          }
        } else if (pydanticModels.length < 80) {
          pydanticModels.push({ name: cls.name, file: f.relPath });
        }
        continue;
      }

      // Domain Base* subclass families (BaseCollector, BaseAgent, BaseMilvusService, etc.)
      if (/^Base[A-Za-z0-9_]+$/.test(firstBase)) {
        if (!baseClassMap.has(firstBase)) baseClassMap.set(firstBase, new Set());
        baseClassMap.get(firstBase).add(cls.name);
      }
    }

    if (ormHitInFile) {
      hubScore += 6;
      hubReasons.push("orm-model");
    }

    if (/^class\s+Base[A-Za-z0-9_]+/m.test(noFullComments) || /(?:^|\/)config\.py$/i.test(f.relPath)) {
      hubScore += 5;
      hubReasons.push(/(?:^|\/)config\.py$/i.test(f.relPath) ? "config" : "base-class");
    }

    // 6. DB Engines / Connection pools
    let hasDbEngineInFile = false;
    const createEngineRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*=\s*create_engine\s*\(([\s\S]{0,450}?)\)/g;
    let em;
    while ((em = createEngineRe.exec(noFullComments)) !== null) {
      const varName = em[1];
      const args = em[2];
      const dialect = inferDialectFromText(args) || inferDialectFromText(varName) || "sql";
      hasDbEngineInFile = true;
      engineVarToDialect.set(varName, dialect);
      if (!dbEngines.some((e) => e.file === f.relPath && e.engine === dialect && e.varName === varName)) {
        dbEngines.push({ varName, engine: dialect, file: f.relPath, configKey: null });
      }
    }
    const dbCfgRe = /config(?:_data)?\s*(?:\[\s*["']db["']\s*\]|\.get\(\s*["']db["']\s*\))\s*\[\s*["']([^"']+)["']\s*\]/g;
    while ((em = dbCfgRe.exec(noFullComments)) !== null) {
      const cfgKey = em[1];
      const dialect = inferDialectFromText(cfgKey);
      if (dialect && !dbEngines.some((e) => e.file === f.relPath && e.configKey === cfgKey)) {
        const matched = dbEngines.find((e) => e.file === f.relPath && e.engine === dialect && !e.configKey);
        if (matched) matched.configKey = cfgKey;
        else {
          hasDbEngineInFile = true;
          dbEngines.push({ varName: null, engine: dialect, file: f.relPath, configKey: cfgKey });
        }
      }
    }
    if (!hasDbEngineInFile && /\b(?:psycopg2\.connect|pymysql\.connect|asyncpg\.create_pool|SimpleConnectionPool|ThreadedConnectionPool|get_db_session)\b/.test(noFullComments)) {
      const isPoolFile = /(?:^|\/)(?:db|database|exec_engine|pool)\.py$/i.test(f.relPath);
      if (isPoolFile) {
        hasDbEngineInFile = true;
        if (/postgres|psycopg|asyncpg/i.test(noFullComments)) {
          dbEngines.push({ varName: null, engine: "postgresql", file: f.relPath, configKey: null });
        }
        if (/mysql|pymysql/i.test(noFullComments)) {
          dbEngines.push({ varName: null, engine: "mysql", file: f.relPath, configKey: null });
        }
      }
    }
    if (hasDbEngineInFile) {
      hubScore += 8;
      hubReasons.push("db-engine");
    }

    // 7. Raw SQL tables inside string literals & explicit table_name attributes (NO noisy bare voc_*/t_* scan)
    // Match all triple-quoted strings (even short docstrings) to preserve quote parity
    const sqlLitRe = /"""([\s\S]*?)"""|'''([\s\S]*?)'''|"([^"\n]{12,500})"|'([^'\n]{12,500})'/g;
    let slm;
    while ((slm = sqlLitRe.exec(noFullComments)) !== null) {
      const lit = slm[1] || slm[2] || slm[3] || slm[4] || "";
      if (lit.length < 12 || lit.length > 6000) continue;
      if (!/\b(?:SELECT\s+[\s\S]{1,500}?\bFROM|INSERT\s+INTO|UPDATE\s+[`"\[]?[A-Za-z_][A-Za-z0-9_.]+[`"\]]?\s+SET|DELETE\s+FROM)\b/i.test(lit)) {
        continue;
      }
      const cleanedSql = lit
        .replace(/\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\b/gi, " ")
        .replace(/\bON\s+CONFLICT[\s\S]{0,80}?\bDO\s+UPDATE\b/gi, " ")
        .replace(/\bON\s+DUPLICATE\s+KEY\s+UPDATE\b/gi, " ")
        .replace(/\b(?:SUBSTRING|EXTRACT|TRIM)\s*\([^)]*\)/gi, " ");
      const sqlTblRe = /\b(?:FROM|INTO|UPDATE|JOIN)\s+([`"\[]?[A-Za-z_][A-Za-z0-9_$.{}-]{1,80}[`"\]]?)/gi;
      let stm;
      while ((stm = sqlTblRe.exec(cleanedSql)) !== null) {
        const tbl = normalizeSqlTableToken(stm[1]);
        if (tbl && !/^(?:information_schema|pg_catalog)\b/i.test(tbl)) {
          recordSqlTable({
            table: tbl,
            engine: inferDialectFromText(noFullComments),
            file: f.relPath,
            source: "sql",
          });
        }
      }
    }

    const explicitTblRe = /\b(?:table|table_name|TABLE_NAME)\s*[:=]\s*["']([a-zA-Z_][a-zA-Z0-9_]*\.[a-zA-Z0-9_]{2,60}|t_[a-z0-9_]{3,50})["']/g;
    let etm;
    while ((etm = explicitTblRe.exec(noFullComments)) !== null) {
      recordSqlTable({
        table: etm[1],
        engine: inferDialectFromText(noFullComments),
        file: f.relPath,
        source: "literal",
      });
    }

    // 8. Milvus collections & FieldSchema extraction
    const fileDimConsts = new Map();
    const dimConstRe = /\b(_?[A-Z][A-Z0-9_]*DIM[A-Z0-9_]*)\s*[:=]\s*(?:[^#\n]*?\b(\d{3,4})\b)/g;
    let mm;
    while ((mm = dimConstRe.exec(noFullComments)) !== null) {
      const val = Number(mm[2]);
      if (val >= 64 && val <= 8192) {
        fileDimConsts.set(mm[1], val);
        uniquePush(vectorDims, val, 12);
      }
    }

    const dimRe = /\b(?:dim|dimension|EXPECTED_DIM|_EXPECTED_DIM)\s*[:=]\s*(\d{3,4})\b/g;
    while ((mm = dimRe.exec(noFullComments)) !== null) uniquePush(vectorDims, Number(mm[1]), 12);

    const filePrimaryColls = [];
    const collConstRe = /\b(_?(?:[A-Z][A-Z0-9_]*_)?COLLECTION_NAME)\s*[:=]\s*(?:[^#\n]*?["']([a-zA-Z][a-zA-Z0-9_-]{3,60})["'])/g;
    while ((mm = collConstRe.exec(noFullComments)) !== null) {
      const varName = mm[1];
      const collName = mm[2];
      if (/^(?:collection|tag_collection|milvus_collection|default)$/i.test(collName)) continue;
      if (!/OLD_/i.test(varName)) {
        uniquePush(filePrimaryColls, collName, 10);
        uniquePush(milvusCollections, collName, 25);
      }
    }

    const milvusCollRe = /collection_name\s*[:=]\s*["']([a-zA-Z][a-zA-Z0-9_-]{3,60})["']/g;
    while ((mm = milvusCollRe.exec(noFullComments)) !== null) {
      if (!/^(?:collection|default)$/i.test(mm[1])) {
        uniquePush(filePrimaryColls, mm[1], 10);
        uniquePush(milvusCollections, mm[1], 25);
      }
    }

    const cfgCollFallbackRe = /\.get\(\s*["'](?:collection|tag_collection|milvus_collection)["']\s*,\s*["']([a-zA-Z][a-zA-Z0-9_-]{3,60})["']\s*\)/g;
    while ((mm = cfgCollFallbackRe.exec(noFullComments)) !== null) {
      uniquePush(filePrimaryColls, mm[1], 10);
      uniquePush(milvusCollections, mm[1], 25);
    }

    if (/\bFieldSchema\s*\(/.test(noFullComments)) {
      const fsRe = /FieldSchema\s*\(([^)]+)\)/g;
      let fsm;
      let primaryKey = null;
      let partitionKey = null;
      let vectorField = null;
      let vectorDim = null;
      const scalarFields = [];
      let totalFields = 0;

      while ((fsm = fsRe.exec(noFullComments)) !== null) {
        const args = fsm[1];
        const fName = /name\s*=\s*["']([^"']+)["']/.exec(args)?.[1] || null;
        const fType = /dtype\s*=\s*DataType\.([A-Z0-9_]+)/.exec(args)?.[1] || null;
        if (!fName) continue;
        totalFields++;
        if (/is_primary\s*=\s*True/.test(args)) primaryKey = fName;
        if (/partition_key\s*=\s*True/.test(args)) partitionKey = fName;
        if (fType && /VECTOR/.test(fType)) {
          vectorField = fName;
          const dimMatch = /\bdim\s*=\s*(\d+|[A-Za-z_][A-Za-z0-9_]*)/.exec(args);
          if (dimMatch) {
            const rawDim = dimMatch[1];
            const parsedDim = /^\d+$/.test(rawDim) ? Number(rawDim) : fileDimConsts.get(rawDim) || null;
            if (parsedDim) {
              vectorDim = parsedDim;
              uniquePush(vectorDims, parsedDim, 12);
            }
          }
        } else {
          scalarFields.push(fName);
        }
      }

      const indexType = /["']index_type["']\s*:\s*["']([A-Z0-9_]+)["']/.exec(noFullComments)?.[1] || null;
      const metricType = /["']metric_type["']\s*:\s*["']([A-Z0-9_]+)["']/.exec(noFullComments)?.[1] || null;
      const partitionPrefix = /partition_prefix\s*=\s*["']([^"']+)["']/.exec(noFullComments)?.[1] || null;
      const schemaCollName = filePrimaryColls[0] || path.posix.basename(f.relPath, ".py");

      if (totalFields > 0) {
        milvusSchemas.push({
          collection: schemaCollName,
          file: f.relPath,
          vectorField,
          dim: vectorDim,
          primaryKey,
          partitionKey,
          partitionPrefix,
          indexType,
          metricType,
          fieldCount: totalFields,
          scalarFields: scalarFields.slice(0, 12),
        });
        hubScore += 7;
        hubReasons.push("milvus-schema");
      }
    }

    // 9. Redis stateful contract keys
    const REDIS_CONFIG_KEYS = new Set([
      "host", "port", "password", "database", "db", "timeout", "socket_timeout",
      "max_connections", "ssl", "decode_responses", "encoding", "username", "url",
      "ttl", "expire", "redis", "enabled", "prefix",
    ]);
    const touchesRedis =
      /\b(?:redis_client|StrictRedis|Redis\s*\(|RedisSaver|AsyncRedisSaver|get_redis|aioredis|import\s+redis)\b/.test(noFullComments) ||
      /(?:^|\/)(?:redis|session|lock)/i.test(f.relPath);
    if (touchesRedis) {
      const redisOpRe = /\b([A-Za-z_][A-Za-z0-9_]*)\.(?:setex|set|get|hget|hset|delete|exists|incr|expire)\s*\(\s*f?["']([a-zA-Z][a-zA-Z0-9_:{}<>.-]{2,80})["']/g;
      while ((mm = redisOpRe.exec(noFullComments)) !== null) {
        const receiver = mm[1];
        if (!/(?:redis|client|cache|conn|session)/i.test(receiver) || /(?:config|cfg|conf|settings|opts|params)/i.test(receiver)) {
          continue;
        }
        const pat = normalizeRedisPattern(mm[2]);
        if (pat && !REDIS_CONFIG_KEYS.has(pat.toLowerCase()) && !redisKeySeen.has(pat) && redisKeys.length < 20) {
          redisKeySeen.add(pat);
          redisKeys.push({ pattern: pat, file: f.relPath });
        }
      }
      const redisVarRe = /\b(?:[a-z0-9_]*_)?(?:key|prefix)\s*=\s*f?["']([a-zA-Z][a-zA-Z0-9_:{}<>.-]{3,80})["']/gi;
      while ((mm = redisVarRe.exec(noFullComments)) !== null) {
        const pat = normalizeRedisPattern(mm[1]);
        if (
          pat &&
          /[_:{]/.test(pat) &&
          !REDIS_CONFIG_KEYS.has(pat.toLowerCase()) &&
          !/^(?:api_key|access_key|secret_key|master_key|partition_key|unique_key|primary_key|routing_key)$/i.test(pat) &&
          !redisKeySeen.has(pat) &&
          redisKeys.length < 20
        ) {
          redisKeySeen.add(pat);
          redisKeys.push({ pattern: pat, file: f.relPath });
        }
      }
    }

    // 10. Models, Nacos, Gateway, Env switches
    const modelRe = new RegExp(profile.modelRe.source, profile.modelRe.flags);
    while ((mm = modelRe.exec(noFullComments)) !== null) {
      const norm = mm[1].toLowerCase();
      if (norm.length >= 6 && !/^(?:qwen_?llm|qwen_?api|doubao_?api|doubao_?llm|qwen_?key|doubao_?key)$/i.test(norm)) {
        uniquePush(llmModels, norm, 20);
      }
    }

    const nacosRe = /register_service|service_name\s*[:=]\s*["']([a-zA-Z0-9_-]{4,50})["']/g;
    while ((mm = nacosRe.exec(noFullComments)) !== null) {
      if (mm[1]) uniquePush(nacosServices, mm[1], 10);
    }

    const gwRe = new RegExp(profile.gatewayRe.source, profile.gatewayRe.flags);
    while ((mm = gwRe.exec(noFullComments)) !== null) {
      const prefix = mm[1].split("/").slice(0, 3).join("/");
      uniquePush(gatewayPrefixes, prefix, 15);
    }

    const envRe = /os\.(?:getenv|environ\.get)\(\s*["']([A-Z][A-Z0-9_]{2,40})["']/g;
    while ((mm = envRe.exec(noFullComments)) !== null) uniquePush(envSwitches, mm[1], 20);

    if (hubScore >= 5) {
      hubCandidates.push({ file: f.relPath, score: hubScore, reasons: hubReasons });
    }
  }

  // Second pass: resolve SQL table engine bindings using discovered create_engine variable names
  const uniqueEngineDialects = [...new Set(dbEngines.map((e) => e.engine).filter(Boolean))];
  for (const tbl of sqlTableMap.values()) {
    if (!tbl.engine && tbl.file) {
      const cached = fileRawCache.find((c) => c.file === tbl.file);
      if (cached) {
        for (const [varName, dialect] of engineVarToDialect.entries()) {
          const bindRe = new RegExp(`\\b(?:bind\\s*=\\s*|import\\s+[^\\n]*\\b)${varName}\\b`);
          if (bindRe.test(cached.raw)) {
            tbl.engine = dialect;
            break;
          }
        }
        // Fallback: schema-qualified (e.g. banniu_global) when PostgreSQL is configured
        if (!tbl.engine && tbl.table.includes(".") && uniqueEngineDialects.includes("postgresql")) {
          tbl.engine = "postgresql";
        } else if (!tbl.engine && uniqueEngineDialects.length === 1) {
          tbl.engine = uniqueEngineDialects[0];
        }
      }
    }
    uniquePush(dbTables, tbl.table, 40);
  }

  const sqlTables = [...sqlTableMap.values()].sort((a, b) => a.table.localeCompare(b.table));

  // Group PromptFlow DAG dirs
  const promptflowDirs = collected.dagFiles.map((p) => path.posix.dirname(p)).sort();

  // Base class families with >= 2 subclasses
  const baseClassFamilies = [...baseClassMap.entries()]
    .filter(([, subs]) => subs.size >= 2)
    .map(([base, subs]) => ({
      base,
      count: subs.size,
      subclasses: [...subs].sort().slice(0, 15),
    }))
    .sort((a, b) => b.count - a.count);

  // Test directories & static pytest command suggestions
  const pyTestDirCounts = new Map();
  for (const tf of collected.testFiles) {
    if (tf.ext !== ".py") continue;
    const dir = path.posix.dirname(tf.relPath);
    // Roll up nested test folders to their nearest tests/ root
    const m = /^(.+?\/tests?)(?:\/|$)/i.exec(dir);
    const key = m ? m[1] : dir;
    pyTestDirCounts.set(key, (pyTestDirCounts.get(key) || 0) + 1);
  }
  const hasVenv = fs.existsSync(path.join(rootDir, ".venv", "bin", "python"));
  const pytestBin = hasVenv ? ".venv/bin/python -m pytest" : "pytest";
  const testSuites = [...pyTestDirCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([dir, files]) => ({ dir, testFiles: files, command: `${pytestBin} ${dir} -q` }));

  // Deduplicate repetitive flow/* basenames in hubCandidates so data/config hubs are never crowded out
  hubCandidates.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  const selectedHubs = [];
  const flowBaseCounts = new Map();
  for (const h of hubCandidates) {
    if (selectedHubs.length >= 10) break;
    if (h.file.startsWith("flow/")) {
      const base = path.posix.basename(h.file);
      const cnt = flowBaseCounts.get(base) || 0;
      if (cnt >= 1) continue;
      flowBaseCounts.set(base, cnt + 1);
    }
    selectedHubs.push(h);
  }
  mqHubFiles.sort((a, b) => b.dispatchHits - a.dispatchHits || a.file.localeCompare(b.file));

  return {
    entrypoints: entrypoints.slice(0, 10),
    configSummaries: configSummaries.slice(0, 10),
    httpRoutes: httpRoutes.slice(0, maxItems),
    totalHttpRoutes: httpRoutes.length,
    routerMounts: routerMounts.slice(0, 20),
    mq: {
      hubFiles: mqHubFiles.slice(0, 8),
      topics: mqTopics,
      groups: mqGroups,
      tags: mqTags,
    },
    scheduledJobs: scheduledJobs.slice(0, 15),
    workflowFamilies: {
      promptflowDagCount: promptflowDirs.length,
      promptflowDirs: promptflowDirs.slice(0, 25),
      langgraphCount: langgraphWorkflows.length,
      langgraphWorkflows: langgraphWorkflows.slice(0, 20),
      baseClassFamilies,
    },
    dataModels: {
      engines: dbEngines.slice(0, 12),
      sqlTables: sqlTables.slice(0, 40),
      milvusSchemas: milvusSchemas.slice(0, 15),
      redisKeys: redisKeys.slice(0, 20),
      pydanticModelCount: pydanticModels.length,
      pydanticModelSamples: pydanticModels.slice(0, 12),
      workflowStateCount: workflowStates.length,
      workflowStateSamples: workflowStates.slice(0, 12),
    },
    storageAndModels: {
      milvusCollections,
      vectorDims,
      dbTables,
      llmModels,
      nacosServices,
      gatewayPrefixes,
      envSwitches,
    },
    testSuites,
    suggestedReads: selectedHubs.map((h) => ({ file: h.file, reasons: h.reasons })),
  };
}

const SQL_TABLE_STOPWORDS = new Set([
  "select",
  "where",
  "set",
  "values",
  "dual",
  "table",
  "tables",
  "from",
  "into",
  "join",
  "inner",
  "left",
  "right",
  "outer",
  "on",
  "as",
  "and",
  "or",
  "not",
  "null",
  "true",
  "false",
  "case",
  "when",
  "then",
  "else",
  "end",
  "limit",
  "offset",
  "order",
  "group",
  "having",
  "union",
  "all",
  "distinct",
  "exists",
  "skip",
  "nowait",
  "locked",
  "of",
  "information_schema",
  "pg_catalog",
]);

function normalizeSqlTableToken(rawTok) {
  if (!rawTok) return null;
  let tok = String(rawTok).trim().replace(/^[`"\[]+|[`"\],;()]+$/g, "");
  if (!tok || tok.length < 2) return null;
  // Drop pure placeholder variables like ${tableName} or #{tbl}, but allow prefix+${suffix} like trade_${dbId}
  if (/^[$#]\{[^}]+\}$/.test(tok)) return null;
  // Drop trailing alias punctuation
  if (!/^[A-Za-z_][A-Za-z0-9_$.{}-]*$/.test(tok)) return null;
  const bare = tok.includes(".") ? tok.split(".").pop() : tok;
  if (!bare || bare.length < 2) return null;
  if (SQL_TABLE_STOPWORDS.has(tok.toLowerCase()) || SQL_TABLE_STOPWORDS.has(bare.toLowerCase())) {
    return null;
  }
  return tok;
}

function scanJavaSignals(
  rootDir,
  collected,
  maven,
  { maxFileBytes = 256 * 1024, scanProfile = null, _compiledProfile = null } = {}
) {
  const javaProfile = _compiledProfile || compileScanProfile(scanProfile);
  const javaFiles = collected.codeFiles.filter((f) => f.ext === ".java" || f.ext === ".kt");
  const services = [];
  const rpcInterfaces = [];
  const dubboImplTargets = new Map(); // iface -> Set(implClassName)
  const dubboServices = [];
  const dubboReferences = [];
  const feignClients = [];
  const controllers = [];
  const httpRoutes = [];
  const mqConsumers = [];
  const mqTopics = [];
  const mqGroups = [];
  const mqTags = [];
  const jobs = [];
  const datasources = [];
  const hubCandidates = [];
  // module -> { datasources: Set<string>, tables: Map<lowerTable, { table, entity, engine, source }> }
  const moduleDataMap = new Map();

  const ensureModuleData = (modPrefix) => {
    if (!moduleDataMap.has(modPrefix)) {
      moduleDataMap.set(modPrefix, { datasources: new Set(), tables: new Map() });
    }
    return moduleDataMap.get(modPrefix);
  };

  const recordTable = (modPrefix, { table, entity = null, engine = "sql", source = "annotation" }) => {
    const clean = normalizeSqlTableToken(table);
    if (!clean) return;
    const mod = ensureModuleData(modPrefix);
    const bareKey = clean.toLowerCase().split(".").pop();
    const fullKey = clean.toLowerCase();
    const existing = mod.tables.get(fullKey) || mod.tables.get(bareKey);
    if (existing) {
      // Prefer schema-qualified table name & annotation entity over XML-only hit
      if (!existing.table.includes(".") && clean.includes(".")) {
        mod.tables.delete(bareKey);
        existing.table = clean;
        mod.tables.set(fullKey, existing);
      }
      if (!existing.entity && entity) existing.entity = entity;
      if (source === "annotation" && existing.source !== "annotation") {
        existing.source = "annotation";
        if (entity) existing.entity = entity;
      }
      return;
    }
    mod.tables.set(fullKey, { table: clean, entity, engine, source });
  };

  for (const cfg of collected.configFiles) {
    if (!/(?:application|bootstrap)/i.test(cfg.relPath)) continue;
    const raw = readTextSafe(cfg.absPath, 64 * 1024);
    if (!raw) continue;
    const nameMatch =
      /spring\.application\.name\s*[:=]\s*([^\s#]+)/i.exec(raw) ||
      /application:\s*\n\s+name:\s*([^\s#]+)/i.exec(raw);
    const portMatch =
      /server\.port\s*[:=]\s*(\d{2,5})/i.exec(raw) ||
      /server:\s*\n\s+port:\s*(\d{2,5})/i.exec(raw);
    if (nameMatch) {
      const modPrefix = cfg.relPath.split("/src/")[0] || ".";
      if (!services.some((s) => s.module === modPrefix && s.serviceName === nameMatch[1])) {
        services.push({
          module: modPrefix,
          serviceName: nameMatch[1].replace(/^["']|["']$/g, ""),
          port: portMatch ? Number(portMatch[1]) : null,
          configFile: cfg.relPath,
        });
      }
    }
    // Extract MQ group / topic constants from Spring config files (skipping ${...} placeholders)
    let cm;
    const cfgGidRe = /\b(GID_[A-Za-z0-9_-]{3,60})\b/g;
    while ((cm = cfgGidRe.exec(raw)) !== null) uniquePush(mqGroups, cm[1], 25);
    const cfgTopicRe = /\b(?:ons|mq|rocketmq)[^:\n]{0,40}topic\s*[:=]\s*["']?([A-Za-z0-9_.:-]{3,80})["']?/gi;
    while ((cm = cfgTopicRe.exec(raw)) !== null) {
      if (!cm[1].includes("$") && !cm[1].includes("{")) uniquePush(mqTopics, cm[1], 30);
    }
  }

  for (const f of javaFiles) {
    const raw = readTextSafe(f.absPath, maxFileBytes);
    if (!raw) continue;

    // Strip block & line comments only for active annotation checks
    const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    const modPrefix = f.relPath.split("/src/")[0] || ".";
    let hubScore = 0;
    const hubReasons = [];

    if (/@SpringBootApplication\b/.test(stripped)) {
      hubScore += 10;
      hubReasons.push("entrypoint");
    }

    if (/(?:interfaces?|api|sdk)(?:\/|$)/i.test(modPrefix)) {
      const ifRe = /\bpublic\s+interface\s+([A-Za-z0-9_]+)/g;
      let im;
      while ((im = ifRe.exec(stripped)) !== null) {
        rpcInterfaces.push({ module: modPrefix, name: im[1], file: f.relPath });
      }
    }

    if (/@(?:DubboService|org\.apache\.dubbo\.config\.annotation\.DubboService)\b/.test(stripped)) {
      const implRe = /\bclass\s+([A-Za-z0-9_]+)[^{]*\bimplements\s+([A-Za-z0-9_,\s<>]+)/;
      const m = implRe.exec(stripped);
      if (m) {
        const implClass = m[1];
        const ifaces = [];
        for (const iface of m[2].split(",")) {
          const clean = iface.replace(/<[^>]+>/g, "").trim();
          if (clean) {
            ifaces.push(clean);
            if (!dubboImplTargets.has(clean)) dubboImplTargets.set(clean, new Set());
            dubboImplTargets.get(clean).add(implClass);
          }
        }
        dubboServices.push({ module: modPrefix, implClass, interfaces: ifaces, file: f.relPath });
        hubScore += 7;
        hubReasons.push("dubbo-service");
      }
    }

    // @DubboReference downstream RPC calls
    const dubboRefRe = /@DubboReference(?:\s*\([^)]*\))?\s+(?:private|protected|public)?\s*(?:final\s+)?([A-Za-z0-9_<>]+)\s+[A-Za-z0-9_]+\s*;/g;
    let drm;
    while ((drm = dubboRefRe.exec(stripped)) !== null) {
      const iface = drm[1].replace(/<[^>]+>/g, "").trim();
      if (iface && !dubboReferences.some((r) => r.interface === iface && r.module === modPrefix)) {
        dubboReferences.push({ module: modPrefix, interface: iface, file: f.relPath });
      }
    }

    // @FeignClient HTTP downstream clients
    const feignRe = /@FeignClient\s*\(([^)]+)\)\s*(?:public\s+)?interface\s+([A-Za-z0-9_]+)/g;
    let fm;
    while ((fm = feignRe.exec(stripped)) !== null) {
      const args = fm[1];
      const nameMatch = /(?:name|value)\s*=\s*["']([^"']+)["']/.exec(args) || /^\s*["']([^"']+)["']/.exec(args);
      const pathMatch = /\bpath\s*=\s*["']([^"']+)["']/.exec(args);
      feignClients.push({
        module: modPrefix,
        client: fm[2],
        serviceName: nameMatch ? nameMatch[1] : fm[2],
        basePath: pathMatch ? pathMatch[1] : "",
        file: f.relPath,
      });
      hubScore += 5;
      hubReasons.push("feign-client");
    }

    if (/@(?:RestController|Controller)\b/.test(stripped)) {
      const clsMatch = /\bclass\s+([A-Za-z0-9_]+)/.exec(stripped);
      const classHeader = clsMatch ? stripped.slice(0, clsMatch.index) : stripped;
      const reqMatch = /@RequestMapping\s*\(\s*(?:(?:value|path)\s*=\s*)?\{?\s*["']([^"']+)["']/.exec(classHeader);
      const basePath = reqMatch ? reqMatch[1] : "";
      if (clsMatch) {
        controllers.push({ module: modPrefix, name: clsMatch[1], basePath, file: f.relPath });
      }
      // Method-level Spring MVC routes
      const classBody = clsMatch ? stripped.slice(clsMatch.index) : "";
      const methodRouteRe = /@(Get|Post|Put|Delete|Patch|Request)Mapping\s*\(([^)]*)\)/g;
      let mrm;
      let routeHits = 0;
      while ((mrm = methodRouteRe.exec(classBody)) !== null) {
        const verb = mrm[1] === "Request" ? "ANY" : mrm[1].toUpperCase();
        const args = mrm[2];
        const pMatch = /(?:(?:value|path)\s*=\s*)?\{?\s*["']([^"']*)["']/.exec(args);
        const subPath = pMatch ? pMatch[1] : "";
        const joined = `${basePath.replace(/\/$/, "")}/${subPath.replace(/^\//, "")}`.replace(/\/+/g, "/") || "/";
        routeHits++;
        if (httpRoutes.length < 120) {
          httpRoutes.push({ module: modPrefix, method: verb, path: joined, file: f.relPath });
        }
      }
      hubScore += 5 + Math.min(4, routeHits);
      hubReasons.push(routeHits > 0 ? `controller(${routeHits} routes)` : "controller");
    }

    const hasMqAnnotation = /@(?:ONS|OnsConsumer|RocketMQMessageListener|RocketMQConsumer|EnableRocketMqMessageSend)\b/.test(
      stripped
    );
    const isMqConsumerClass =
      (hasMqAnnotation || javaProfile.javaEventRe.test(stripped)) &&
      (hasMqAnnotation || /Consumer|Listener/i.test(path.basename(f.relPath)));
    if (isMqConsumerClass) {
      const clsMatch = /\bclass\s+([A-Za-z0-9_]+)/.exec(stripped);
      if (clsMatch) mqConsumers.push({ module: modPrefix, name: clsMatch[1], file: f.relPath });
      hubScore += 7;
      hubReasons.push("mq-consumer");
    }

    const hasMqProducerCall = /\b(?:rocketMQTemplate|mqProducer|onsProducer|producer)\s*\.\s*(?:syncSend|asyncSend|convertAndSend|sendOneWay|sendMessage|send)\s*\(/.test(
      stripped
    );
    const isMqSignalFile =
      isMqConsumerClass ||
      hasMqAnnotation ||
      hasMqProducerCall ||
      /(?:^|\/)(?:mq|ons|rocketmq)\/|Consumer|Listener|Producer|Mq|Ons/i.test(f.relPath) ||
      /\bGID_[A-Za-z0-9_-]{3,60}\b/.test(stripped);
    if (isMqSignalFile) {
      const pushTagExpr = (rawExpr) => {
        for (const part of String(rawExpr || "").split("||")) {
          const clean = part.trim();
          if (clean && clean !== "*" && clean.length <= 80 && !clean.includes("${")) {
            uniquePush(mqTags, clean, 30);
          }
        }
      };

      // Producer calls: rocketMQTemplate.syncSend("TOPIC:TAG", ...) or send("TOPIC", ...)
      const prodRe = /\.(?:syncSend|asyncSend|convertAndSend|sendOneWay|sendMessage|send)\s*\(\s*["']([A-Za-z0-9_.:-]{3,120})["']/g;
      let pm;
      while ((pm = prodRe.exec(stripped)) !== null) {
        const dest = pm[1];
        if (dest.includes("${")) continue;
        const colonIdx = dest.indexOf(":");
        if (colonIdx > 0) {
          uniquePush(mqTopics, dest.slice(0, colonIdx), 30);
          pushTagExpr(dest.slice(colonIdx + 1));
        } else {
          uniquePush(mqTopics, dest, 30);
        }
      }

      // Annotation attributes: @RocketMQMessageListener / @ONS / @OnsConsumer / @EnableRocketMqMessageSend
      const mqAnnoRe = /@(?:RocketMQMessageListener|ONS|OnsConsumer|RocketMQConsumer|EnableRocketMqMessageSend)\s*\(([^)]+)\)/g;
      let am;
      while ((am = mqAnnoRe.exec(stripped)) !== null) {
        const args = am[1];
        const tMatch = /\btopic\s*=\s*["']([^"']+)["']/.exec(args);
        if (tMatch && !tMatch[1].includes("${")) uniquePush(mqTopics, tMatch[1], 30);
        const gMatch = /\b(?:consumerGroup|group|producerGroup|value)\s*=\s*["'](GID_[^"']+|[^"']+)["']/.exec(args);
        if (gMatch && !gMatch[1].includes("${") && (/\b(?:consumerGroup|group|producerGroup)\s*=/.test(args) || gMatch[1].startsWith("GID_"))) {
          uniquePush(mqGroups, gMatch[1], 25);
        }
        const tagMatch = /\b(?:selectorExpression|tags?|subExpression)\s*=\s*["']([^"']+)["']/.exec(args);
        if (tagMatch) pushTagExpr(tagMatch[1]);
      }

      // GID_* consumer/producer groups
      const gidRe = /\b(GID_[A-Za-z0-9_-]{3,60})\b/g;
      let gm;
      while ((gm = gidRe.exec(stripped)) !== null) uniquePush(mqGroups, gm[1], 25);

      // Static/field TOPIC & TAG constants
      const topicConstRe = /\b(?:[A-Z0-9_]*_)?TOPIC(?:_[A-Z0-9_]+)?\s*=\s*["']([A-Za-z0-9_.:-]{3,80})["']/g;
      let tm2;
      while ((tm2 = topicConstRe.exec(stripped)) !== null) {
        if (!tm2[1].includes("${")) uniquePush(mqTopics, tm2[1], 30);
      }
      const tagConstRe = /\b(?:[A-Z0-9_]*_)?TAGS?(?:_[A-Z0-9_]+)?\s*=\s*["']([A-Za-z0-9_.:| -]{2,80})["']/g;
      while ((tm2 = tagConstRe.exec(stripped)) !== null) pushTagExpr(tm2[1]);

      // consumer.subscribe("TOPIC", "TAG1 || TAG2")
      const subRe = /\.subscribe\s*\(\s*["']([A-Za-z0-9_.:-]{3,80})["']\s*,\s*["']([^"']+)["']/g;
      while ((tm2 = subRe.exec(stripped)) !== null) {
        if (!tm2[1].includes("${")) uniquePush(mqTopics, tm2[1], 30);
        pushTagExpr(tm2[2]);
      }
    }

    const xxlRe = /@XxlJob\s*\(\s*["']([^"']+)["']\s*\)/g;
    let xm;
    while ((xm = xxlRe.exec(stripped)) !== null) {
      jobs.push({ module: modPrefix, name: xm[1], kind: "xxl-job", file: f.relPath });
      hubScore += 4;
      if (!hubReasons.includes("job")) hubReasons.push("job");
    }

    // Spring @Scheduled jobs
    const schedRe = /@Scheduled\s*\(([^)]*)\)\s*(?:public|protected|private)?\s*(?:[A-Za-z0-9_<>,\s]+)\s+([A-Za-z0-9_]+)\s*\(/g;
    while ((xm = schedRe.exec(stripped)) !== null) {
      const spec = xm[1].replace(/\s+/g, " ").trim().slice(0, 60);
      jobs.push({ module: modPrefix, name: xm[2], kind: "spring-scheduled", detail: spec, file: f.relPath });
      hubScore += 4;
      if (!hubReasons.includes("scheduled")) hubReasons.push("scheduled");
    }

    // MyBatis SQL annotations (@Select/@Insert/@Update/@Delete)
    const mbSqlAnnoRe = /@(?:Select|Insert|Update|Delete)\s*\(([\s\S]{1,800}?)\)/g;
    let mbs;
    while ((mbs = mbSqlAnnoRe.exec(stripped)) !== null) {
      const lits = mbs[1].match(/["']([^"']+)["']/g) || [];
      const joinedSql = lits.map((s) => s.slice(1, -1)).join(" ")
        .replace(/\bON\s+DUPLICATE\s+KEY\s+UPDATE\b/gi, " ")
        .replace(/\b(?:SUBSTRING|EXTRACT|TRIM)\s*\([^)]*\)/gi, " ");
      const sqlTblRe = /\b(?:FROM|INTO|UPDATE|JOIN)\s+([`"\[]?[A-Za-z_][A-Za-z0-9_$.{}-]{1,80}[`"\]]?)/gi;
      let stm;
      while ((stm = sqlTblRe.exec(joinedSql)) !== null) {
        const tbl = normalizeSqlTableToken(stm[1]);
        if (tbl) {
          recordTable(modPrefix, { table: tbl, entity: null, engine: "sql", source: "mybatis-annotation" });
        }
      }
    }

    // @DS("...") dynamic datasource annotations
    const dsRe = /@DS\s*\(\s*["']([^"']+)["']\s*\)/g;
    let dm;
    while ((dm = dsRe.exec(stripped)) !== null) {
      uniquePush(datasources, dm[1], 20);
      ensureModuleData(modPrefix).datasources.add(dm[1]);
    }

    // MyBatis-Plus @TableName / JPA @Table / MongoDB @Document -> physical table <-> Entity/DO
    const clsNameMatch = /\bclass\s+([A-Za-z0-9_]+)\b/.exec(stripped);
    const entityClass = clsNameMatch ? clsNameMatch[1] : null;

    const tblNameRe = /@TableName\s*\(([^)]+)\)/g;
    let tm;
    while ((tm = tblNameRe.exec(stripped)) !== null) {
      const args = tm[1];
      const valMatch = /(?:value\s*=\s*)?["']([^"']+)["']/.exec(args);
      const schemaMatch = /schema\s*=\s*["']([^"']+)["']/.exec(args);
      if (valMatch) {
        const tbl = schemaMatch && !valMatch[1].includes(".")
          ? `${schemaMatch[1]}.${valMatch[1]}`
          : valMatch[1];
        recordTable(modPrefix, { table: tbl, entity: entityClass, engine: "sql", source: "annotation" });
      }
    }

    const jpaTblRe = /@Table\s*\(([^)]+)\)/g;
    while ((tm = jpaTblRe.exec(stripped)) !== null) {
      const args = tm[1];
      const nameMatch = /name\s*=\s*["']([^"']+)["']/.exec(args);
      const schemaMatch = /schema\s*=\s*["']([^"']+)["']/.exec(args);
      if (nameMatch) {
        const tbl = schemaMatch && !nameMatch[1].includes(".")
          ? `${schemaMatch[1]}.${nameMatch[1]}`
          : nameMatch[1];
        recordTable(modPrefix, { table: tbl, entity: entityClass, engine: "sql", source: "annotation" });
      }
    }

    const mongoDocRe = /@Document\s*\(([^)]+)\)/g;
    while ((tm = mongoDocRe.exec(stripped)) !== null) {
      const args = tm[1];
      const collMatch = /(?:collection\s*=\s*|value\s*=\s*)?["']([^"']+)["']/.exec(args);
      if (collMatch) {
        recordTable(modPrefix, { table: collMatch[1], entity: entityClass, engine: "mongo", source: "annotation" });
      }
    }

    if (hubScore >= 5) {
      hubCandidates.push({ file: f.relPath, score: hubScore, reasons: hubReasons });
    }
  }

  // MyBatis Mapper XML static table extraction (critical for legacy XML-driven repos like wjb-base-data)
  for (const xf of collected.mapperXmlFiles || []) {
    const raw = readTextSafe(xf.absPath, maxFileBytes);
    if (!raw || !/<mapper\b/i.test(raw)) continue;
    const modPrefix = xf.relPath.split("/src/")[0] || ".";
    const cleaned = raw
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<!\[CDATA\[|\]\]>/g, " ");

    // Infer primary mapped DO/Entity from resultMap type="..."
    const rmMatch = /<resultMap\b[^>]*\btype\s*=\s*["']([^"']+)["']/i.exec(cleaned);
    const xmlEntity = rmMatch ? rmMatch[1].split(".").pop() : null;

    // Strip XML tags (<update id="..."> etc.), ON DUPLICATE KEY UPDATE clauses, and SQL functions using FROM <col>
    const sqlOnly = cleaned
      .replace(/<[^>]+>/g, " ")
      .replace(/\bON\s+DUPLICATE\s+KEY\s+UPDATE\b/gi, " ")
      .replace(/\b(?:SUBSTRING|EXTRACT|TRIM)\s*\([^)]*\)/gi, " ");

    const sqlRe = /\b(?:FROM|INTO|UPDATE|JOIN)\s+([`"\[]?[A-Za-z_][A-Za-z0-9_$.{}-]{1,80}[`"\]]?)/gi;
    let sm;
    const foundInXml = new Set();
    while ((sm = sqlRe.exec(sqlOnly)) !== null) {
      const tbl = normalizeSqlTableToken(sm[1]);
      if (tbl && !foundInXml.has(tbl.toLowerCase())) {
        foundInXml.add(tbl.toLowerCase());
        recordTable(modPrefix, {
          table: tbl,
          entity: foundInXml.size === 1 ? xmlEntity : null,
          engine: "sql",
          source: "xml",
        });
      }
    }
  }

  const dataModelsByModule = [...moduleDataMap.entries()]
    .map(([mod, info]) => ({
      module: mod,
      datasources: [...info.datasources].sort(),
      tables: [...info.tables.values()].sort((a, b) => a.table.localeCompare(b.table)),
    }))
    .filter((m) => m.tables.length > 0 || m.datasources.length > 0)
    .sort((a, b) => b.tables.length - a.tables.length || a.module.localeCompare(b.module));

  const totalTables = dataModelsByModule.reduce((sum, m) => sum + m.tables.length, 0);

  const annotatedInterfaces = rpcInterfaces.map((item) => {
    const impls = dubboImplTargets.get(item.name);
    return {
      ...item,
      hasDubboService: Boolean(impls && impls.size > 0),
      ...(impls && impls.size > 0 ? { implementations: [...impls].sort() } : {}),
    };
  });

  hubCandidates.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));

  const buildCommands = [];
  if (maven?.present) {
    const firstSvc = services[0]?.module && services[0].module !== "." ? services[0].module : null;
    if (firstSvc) {
      buildCommands.push(`mvn -pl ${firstSvc} -am test-compile`);
      const testFlag = maven.skipTestsDefault ? " -DskipTests=false" : "";
      buildCommands.push(`mvn -pl ${firstSvc} -am${testFlag} -Dtest=SomeTest test`);
    } else {
      buildCommands.push(maven.skipTestsDefault ? "mvn test -DskipTests=false" : "mvn test");
    }
  }

  return {
    services: services.slice(0, 20),
    rpcInterfaces: annotatedInterfaces.slice(0, 60),
    totalRpcInterfaces: annotatedInterfaces.length,
    dubboServices: dubboServices.slice(0, 40),
    dubboReferences: dubboReferences.slice(0, 40),
    feignClients: feignClients.slice(0, 30),
    controllersCount: controllers.length,
    controllersSample: controllers.slice(0, 20),
    httpRoutes: httpRoutes.slice(0, 60),
    totalHttpRoutes: httpRoutes.length,
    mqConsumers: mqConsumers.slice(0, 25),
    mq: {
      topics: mqTopics,
      groups: mqGroups,
      tags: mqTags,
    },
    jobs: jobs.slice(0, 30),
    dataModels: {
      totalTables,
      datasources,
      byModule: dataModelsByModule.slice(0, 30),
    },
    buildCommands,
    suggestedReads: hubCandidates.slice(0, 10).map((h) => ({ file: h.file, reasons: h.reasons })),
  };
}

function scanNodeTsSignals(rootDir, collected, nodeManifest, { maxFileBytes = 256 * 1024, maxItems = 40 } = {}) {
  const jsTsFiles = collected.codeFiles.filter((f) =>
    [".ts", ".tsx", ".js", ".mjs", ".cjs"].includes(f.ext)
  );
  const entrypoints = [];
  const httpRoutes = [];
  const registeredTools = [];
  const registeredCommands = [];
  const queues = [];
  const prismaModels = [];
  const envSwitches = [];
  const hubCandidates = [];

  // Extract Prisma data models (model Foo { ... @@map("table_name") })
  for (const pf of collected.prismaFiles || []) {
    const raw = readTextSafe(pf.absPath, maxFileBytes);
    if (!raw) continue;
    const modelRe = /\bmodel\s+([A-Za-z0-9_]+)\s*\{([\s\S]*?)\n\}/g;
    let pm;
    let modelHits = 0;
    while ((pm = modelRe.exec(raw)) !== null) {
      modelHits++;
      const modelName = pm[1];
      const body = pm[2];
      const mapMatch = /@@map\s*\(\s*["']([^"']+)["']\s*\)/.exec(body);
      prismaModels.push({
        model: modelName,
        table: mapMatch ? mapMatch[1] : modelName,
        file: pf.relPath,
      });
    }
    if (modelHits > 0) {
      hubCandidates.push({ file: pf.relPath, score: 8, reasons: [`prisma(${modelHits} models)`] });
    }
  }

  const manifestEntryTargets = new Set();
  if (nodeManifest?.main) manifestEntryTargets.add(normalizePosix(nodeManifest.main.replace(/^\.\//, "")));
  for (const b of nodeManifest?.bin || []) {
    const p = b.includes(":") ? b.split(":").slice(1).join(":") : b;
    manifestEntryTargets.add(normalizePosix(p.replace(/^\.\//, "")));
  }

  for (const f of jsTsFiles) {
    const raw = readTextSafe(f.absPath, maxFileBytes);
    if (!raw) continue;

    let hubScore = 0;
    const hubReasons = [];

    const isEntryName = /^(?:src\/|extensions\/[^/]+\/|scripts\/)?(?:index|main|cli|server|app)\.[cm]?[jt]sx?$/i.test(
      f.relPath
    );
    const isManifestEntry = manifestEntryTargets.has(f.relPath);
    const hasHttpServer = /\b(?:express|fastify|Hono|Koa|createServer|NestFactory\.create)\s*\(/.test(raw);
    if (isEntryName || isManifestEntry || hasHttpServer) {
      entrypoints.push({
        file: f.relPath,
        kind: hasHttpServer ? "http-server" : isManifestEntry ? "manifest-entry" : "entrypoint",
      });
      hubScore += isManifestEntry ? 10 : 7;
      hubReasons.push(hasHttpServer ? "http-server" : "entrypoint");
    }

    // Express / Fastify / Hono / Koa routes
    const routeRe = /\b[A-Za-z0-9_$.]+\.(get|post|put|delete|patch|all)\s*\(\s*["'`]([^"'`\n]{1,120})["'`]/gi;
    let rm;
    let routeCount = 0;
    while ((rm = routeRe.exec(raw)) !== null) {
      const routePath = rm[2];
      if (!routePath.startsWith("/")) continue;
      routeCount++;
      if (httpRoutes.length < maxItems * 2) {
        httpRoutes.push({ method: rm[1].toUpperCase(), path: routePath, file: f.relPath });
      }
    }
    // NestJS decorators
    const nestCtrl = /@Controller\s*\(\s*["']([^"']*)["']\s*\)/.exec(raw);
    const nestBase = nestCtrl ? `/${nestCtrl[1].replace(/^\/|\/$/g, "")}` : "";
    const nestRouteRe = /@(Get|Post|Put|Delete|Patch)\s*\(\s*(?:["']([^"']*)["'])?\s*\)/g;
    while ((rm = nestRouteRe.exec(raw)) !== null) {
      routeCount++;
      const sub = (rm[2] || "").replace(/^\//, "");
      const fullPath = `${nestBase}/${sub}`.replace(/\/+/g, "/");
      if (httpRoutes.length < maxItems * 2) {
        httpRoutes.push({ method: rm[1].toUpperCase(), path: fullPath, file: f.relPath });
      }
    }
    if (routeCount > 0) {
      hubScore += Math.min(7, routeCount + 2);
      hubReasons.push(`${routeCount} routes`);
    }

    // Pi / MCP / CLI tools & commands
    const toolRe = /registerTool\s*\(\s*\{[\s\S]{0,160}?name\s*:\s*["']([^"']+)["']/g;
    let tm;
    let toolHits = 0;
    while ((tm = toolRe.exec(raw)) !== null) {
      toolHits++;
      uniquePush(registeredTools, tm[1], 40);
    }
    const mcpToolRe = /\.tool\s*\(\s*["']([A-Za-z0-9_.-]+)["']/g;
    while ((tm = mcpToolRe.exec(raw)) !== null) {
      toolHits++;
      uniquePush(registeredTools, tm[1], 40);
    }
    if (toolHits > 0) {
      hubScore += 6 + Math.min(4, toolHits);
      hubReasons.push(`${toolHits} tools`);
    }

    const cmdRe = /(?:registerCommand|\.command)\s*\(\s*["']([^"']+)["']/g;
    let cmdHits = 0;
    while ((tm = cmdRe.exec(raw)) !== null) {
      cmdHits++;
      uniquePush(registeredCommands, tm[1], 30);
    }
    if (cmdHits > 0) {
      hubScore += 4;
      hubReasons.push("cli-commands");
    }

    // Export density & config hub
    const exportMatches = raw.match(/\bexport\s+(?:async\s+)?(?:function|class|const)\s+/g) || [];
    if (exportMatches.length >= 4) {
      hubScore += Math.min(5, Math.floor(exportMatches.length / 2));
      hubReasons.push(`${exportMatches.length} exports`);
    }
    if (/(?:^|\/)(?:config|runtime|router|store|index)\.[cm]?[jt]s$/i.test(f.relPath)) {
      hubScore += 4;
      hubReasons.push("core-hub");
    }

    // BullMQ Queue / Worker detection
    const bullRe = /\bnew\s+(Queue|Worker)\s*\(\s*["'`]([^"'`\n]{1,80})["'`]/g;
    let bm;
    let bullHits = 0;
    while ((bm = bullRe.exec(raw)) !== null) {
      bullHits++;
      const qKind = bm[1].toLowerCase();
      const qName = bm[2];
      if (!queues.some((q) => q.name === qName && q.kind === qKind)) {
        queues.push({ name: qName, kind: qKind, file: f.relPath });
      }
    }
    if (bullHits > 0) {
      hubScore += 5;
      hubReasons.push("bullmq");
    }

    const envRe = /process\.env\.([A-Z][A-Z0-9_]{2,40})\b/g;
    let em;
    while ((em = envRe.exec(raw)) !== null) {
      uniquePush(envSwitches, em[1], 20);
    }

    if (hubScore >= 5) {
      hubCandidates.push({ file: f.relPath, score: hubScore, reasons: hubReasons });
    }
  }

  hubCandidates.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));

  const pkgManager = fs.existsSync(path.join(rootDir, "pnpm-lock.yaml"))
    ? "pnpm"
    : fs.existsSync(path.join(rootDir, "yarn.lock"))
      ? "yarn"
      : "npm";
  const staticCommands = [];
  for (const sc of ["typecheck", "build", "lint", "test"]) {
    if (nodeManifest?.scripts?.includes(sc)) {
      staticCommands.push(sc === "test" && pkgManager === "npm" ? "npm test" : `${pkgManager} run ${sc}`);
    }
  }

  return {
    entrypoints: entrypoints.slice(0, 12),
    httpRoutes: httpRoutes.slice(0, maxItems),
    totalHttpRoutes: httpRoutes.length,
    registeredTools,
    registeredCommands,
    queues: queues.slice(0, 30),
    dataModels: {
      prismaModels: prismaModels.slice(0, 60),
    },
    envSwitches,
    staticCommands,
    suggestedReads: hubCandidates.slice(0, 8).map((h) => ({ file: h.file, reasons: h.reasons })),
  };
}

function joinGoRoutePrefix(prefix, subPath) {
  if (!prefix) return subPath;
  const p = prefix.replace(/\/+$/, "");
  const s = subPath.replace(/^\/+/, "");
  if (!s) return p || "/";
  return `${p}/${s}`.replace(/\/+/g, "/");
}

function scanGoSignals(rootDir, collected, { maxFileBytes = 256 * 1024, maxItems = 40 } = {}) {
  const goFiles = collected.codeFiles.filter((f) => f.ext === ".go");
  const entrypoints = [];
  const httpRoutes = [];
  const grpcServices = [];
  const gormModels = [];
  const envSwitches = [];
  const hubCandidates = [];

  for (const f of goFiles) {
    const raw = readTextSafe(f.absPath, maxFileBytes);
    if (!raw) continue;
    const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

    let hubScore = 0;
    const hubReasons = [];

    if (/\bfunc\s+main\s*\(\s*\)/.test(stripped)) {
      entrypoints.push({ file: f.relPath });
      hubScore += 10;
      hubReasons.push("main");
    }

    // Track Gin / Echo / Fiber router Group("/api/v1") prefix bindings (including chained/nested groups)
    const groupPrefixes = new Map(); // varName -> resolved prefix
    const groupAssignRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*:?=\s*([A-Za-z_][A-Za-z0-9_]*)\s*\.Group\s*\(\s*"([^"\n]{1,120})"/g;
    let gam;
    while ((gam = groupAssignRe.exec(stripped)) !== null) {
      const childVar = gam[1];
      const parentVar = gam[2];
      const seg = gam[3];
      const parentPrefix = groupPrefixes.get(parentVar) || "";
      groupPrefixes.set(childVar, joinGoRoutePrefix(parentPrefix, seg));
    }

    const routeRe = /\b([A-Za-z_][A-Za-z0-9_]*)\.(GET|POST|PUT|DELETE|PATCH|HandleFunc|Handle)\s*\(\s*"([^"\n]{1,120})"/g;
    let rm;
    let routeCount = 0;
    while ((rm = routeRe.exec(stripped)) !== null) {
      routeCount++;
      const recv = rm[1];
      const method = rm[2].toUpperCase();
      const rawPath = rm[3];
      const prefix = groupPrefixes.get(recv) || "";
      const fullPath = prefix && !rawPath.startsWith(prefix) ? joinGoRoutePrefix(prefix, rawPath) : rawPath;
      if (httpRoutes.length < maxItems * 2) {
        httpRoutes.push({ method, path: fullPath, file: f.relPath });
      }
    }
    if (routeCount > 0) {
      hubScore += Math.min(7, routeCount + 2);
      hubReasons.push(`${routeCount} routes`);
    }

    // GORM TableName() & AutoMigrate(&Model{})
    const gormTblRe = /\bfunc\s*\(\s*(?:[A-Za-z0-9_]+\s+)?\*?([A-Za-z0-9_]+)\s*\)\s*TableName\s*\(\s*\)\s*string\s*\{[\s\S]{0,120}?return\s*"([^"]+)"/g;
    let gtm;
    let gormHits = 0;
    while ((gtm = gormTblRe.exec(stripped)) !== null) {
      gormHits++;
      gormModels.push({ model: gtm[1], table: gtm[2], source: "TableName", file: f.relPath });
    }
    const autoMigRe = /\.AutoMigrate\s*\(([^)]+)\)/g;
    while ((gtm = autoMigRe.exec(stripped)) !== null) {
      const refs = gtm[1].match(/&?\s*([A-Za-z0-9_.]+)\s*\{\s*\}/g) || [];
      for (const r of refs) {
        const mName = r.replace(/[&{}\s]/g, "").split(".").pop();
        if (mName && !gormModels.some((gm) => gm.model === mName)) {
          gormHits++;
          gormModels.push({ model: mName, table: mName.toLowerCase(), source: "AutoMigrate", file: f.relPath });
        }
      }
    }
    if (gormHits > 0) {
      hubScore += 6;
      hubReasons.push("gorm-model");
    }

    const grpcRe = /\bRegister([A-Za-z0-9_]+Server)\s*\(/g;
    let gm;
    while ((gm = grpcRe.exec(stripped)) !== null) {
      uniquePush(grpcServices, gm[1], 25);
      hubScore += 5;
      hubReasons.push("grpc");
    }

    if (/(?:^|\/)(?:router|server|config|app|wire|bootstrap)\.go$/i.test(f.relPath)) {
      hubScore += 5;
      hubReasons.push("core-hub");
    }

    const envRe = /os\.(?:Getenv|LookupEnv)\(\s*"([A-Z][A-Z0-9_]{2,40})"\s*\)/g;
    let em;
    while ((em = envRe.exec(stripped)) !== null) uniquePush(envSwitches, em[1], 20);

    if (hubScore >= 5) {
      hubCandidates.push({ file: f.relPath, score: hubScore, reasons: hubReasons });
    }
  }

  hubCandidates.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));

  return {
    entrypoints: entrypoints.slice(0, 12),
    httpRoutes: httpRoutes.slice(0, maxItems),
    totalHttpRoutes: httpRoutes.length,
    grpcServices,
    dataModels: {
      gormModels: gormModels.slice(0, 40),
    },
    envSwitches,
    staticCommands: ["go test ./...", "go build ./..."],
    suggestedReads: hubCandidates.slice(0, 8).map((h) => ({ file: h.file, reasons: h.reasons })),
  };
}

function runGitSafe(cwd, args) {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function isIgnoredRelPath(relPath, ignore) {
  const norm = normalizePosix(relPath);
  if (!norm) return true;
  if (isSensitiveFilePath(norm)) return true;
  const parts = norm.split("/");
  for (let i = 0; i < parts.length - 1; i++) {
    if (isIgnoredDirName(parts[i]) || parts[i].startsWith(".")) return true;
  }
  if (ignore?.ignores(norm, false)) return true;
  return false;
}

function parsePorcelainPaths(rawOutput) {
  const paths = [];
  for (const line of String(rawOutput || "").split(/\r?\n/)) {
    if (line.length < 4) continue;
    let p = line.slice(3).trim();
    if (p.includes(" -> ")) {
      p = p.split(" -> ").pop().trim();
    }
    if (p.startsWith('"') && p.endsWith('"')) {
      p = p.slice(1, -1);
    }
    if (p) paths.push(normalizePosix(p));
  }
  return paths;
}

function mapChangedPathsToModules(changedPaths, { existingModules = [], existingPaths = [], grounding = null, groundingDrift = null } = {}) {
  const affected = new Set();

  if (groundingDrift?.affectedSections?.length) {
    for (const s of groundingDrift.affectedSections) affected.add(s);
  }

  for (const p of changedPaths) {
    const norm = normalizePosix(p);
    const gEntry = grounding?.files?.[norm];
    if (gEntry?.sections?.length) {
      for (const s of gEntry.sections) affected.add(s);
    }
    const lowerP = norm.toLowerCase();
    for (const mod of existingModules) {
      const mLower = String(mod || "").trim().toLowerCase();
      if (!mLower) continue;
      if (
        lowerP === mLower ||
        lowerP.startsWith(`${mLower}/`) ||
        lowerP.startsWith(`${mLower}-`) ||
        lowerP.includes(`/${mLower}/`)
      ) {
        affected.add(mod);
      }
    }
  }

  // If no explicit module matched but existingPaths match a changed file, note general overview review
  const matchedExistingPaths = [];
  for (const rawEp of existingPaths || []) {
    const clean = normalizePosix(String(rawEp || "").replace(/^\S+?:/, "").replace(/\/\*\*$/, "").replace(/\*.*$/, ""));
    if (!clean) continue;
    if (changedPaths.some((cp) => cp === clean || cp.startsWith(`${clean}/`))) {
      uniquePush(matchedExistingPaths, rawEp, 15);
    }
  }

  return {
    affectedModules: [...affected].sort(),
    matchedExistingPaths,
  };
}

function scanGitDelta(absTarget, targetInfo, collected, ignore, options = {}) {
  const {
    sinceCommit = null,
    forceFull = false,
    existingModules = [],
    existingPaths = [],
    grounding = null,
  } = options;

  const gitRoot = findGitRepoRoot(absTarget);
  const groundingDrift = grounding ? checkRepoGroundingDrift(absTarget, grounding) : null;

  const normalizeGitRel = (p) => {
    const norm = normalizePosix(p);
    if (!norm) return null;
    if (targetInfo.submodulePath) {
      const prefix = `${targetInfo.submodulePath}/`;
      if (!norm.startsWith(prefix)) return null;
      return norm.slice(prefix.length);
    }
    return norm;
  };

  if (!gitRoot) {
    let updateStatus = "initial";
    if (forceFull) updateStatus = "full_review";
    else if (grounding) {
      updateStatus = groundingDrift?.drifted?.length > 0 ? "incremental" : "noop";
    }
    return {
      isGitRepo: false,
      headCommit: null,
      shortHead: null,
      baseCommit: sinceCommit || grounding?.sourceCommit || null,
      baseCommitValid: false,
      updateStatus,
      changedPaths: [],
      changedPathCount: 0,
      changedPathsTruncated: false,
      dirtyCount: 0,
      recentCommits: [],
      affectedModules: groundingDrift?.affectedSections || [],
      matchedExistingPaths: [],
      groundingDrift,
    };
  }

  const headRaw = runGitSafe(gitRoot, ["rev-parse", "HEAD"]);
  const headCommit = headRaw ? headRaw.trim() : null;
  const shortHead = headCommit ? headCommit.slice(0, 12) : null;

  const dirtyRaw = runGitSafe(gitRoot, ["status", "--porcelain", "--untracked-files=all"]);
  const dirtyPaths = parsePorcelainPaths(dirtyRaw)
    .map(normalizeGitRel)
    .filter((p) => p && !isIgnoredRelPath(p, ignore));

  const effectiveBase = sinceCommit || grounding?.sourceCommit || null;
  let resolvedBase = null;
  let baseCommitValid = false;
  if (effectiveBase && headCommit) {
    const verified = runGitSafe(gitRoot, ["rev-parse", "--verify", `${effectiveBase}^{commit}`]);
    if (verified && verified.trim()) {
      resolvedBase = verified.trim();
      baseCommitValid = true;
    }
  }

  const allChangedSet = new Set(dirtyPaths);
  const recentCommits = [];

  if (baseCommitValid && headCommit && resolvedBase !== headCommit) {
    const diffOut = runGitSafe(gitRoot, ["diff", "--name-only", `${resolvedBase}..HEAD`]);
    for (const line of String(diffOut || "").split(/\r?\n/)) {
      const rel = normalizeGitRel(line.trim());
      if (rel && !isIgnoredRelPath(rel, ignore)) {
        allChangedSet.add(rel);
      }
    }

    const logOut = runGitSafe(gitRoot, [
      "log",
      `--format=%h\t%s`,
      "-n",
      String(MAX_RECENT_COMMITS),
      `${resolvedBase}..HEAD`,
    ]);
    for (const line of String(logOut || "").split(/\r?\n/)) {
      if (!line.trim()) continue;
      const tab = line.indexOf("\t");
      if (tab > 0) {
        recentCommits.push({ sha: line.slice(0, tab), subject: line.slice(tab + 1).trim() });
      }
    }
  }

  const allChanged = [...allChangedSet].sort();
  const changedPathCount = allChanged.length;
  const changedPathsTruncated = changedPathCount > MAX_CHANGED_PATHS;
  const changedPaths = allChanged.slice(0, MAX_CHANGED_PATHS);

  const { affectedModules, matchedExistingPaths } = mapChangedPathsToModules(allChanged, {
    existingModules,
    existingPaths,
    grounding,
    groundingDrift,
  });

  const hasGroundingDrift = Boolean(groundingDrift && groundingDrift.drifted.length > 0);
  let updateStatus = "initial";
  if (forceFull) {
    updateStatus = "full_review";
  } else if (!effectiveBase && !grounding) {
    updateStatus = "initial";
  } else if (effectiveBase && !baseCommitValid) {
    updateStatus = "full_review";
  } else if (changedPathCount === 0 && !hasGroundingDrift) {
    updateStatus = "noop";
  } else if (
    changedPathCount > MAX_CHANGED_PATHS &&
    collected.codeFiles.length > 0 &&
    changedPathCount / collected.codeFiles.length > 0.5
  ) {
    updateStatus = "full_review";
  } else {
    updateStatus = "incremental";
  }

  return {
    isGitRepo: true,
    headCommit,
    shortHead,
    baseCommit: resolvedBase || effectiveBase,
    shortBase: (resolvedBase || effectiveBase) ? String(resolvedBase || effectiveBase).slice(0, 12) : null,
    baseCommitValid,
    updateStatus,
    changedPaths,
    changedPathCount,
    changedPathsTruncated,
    dirtyCount: dirtyPaths.length,
    recentCommits,
    affectedModules,
    matchedExistingPaths,
    groundingDrift,
  };
}

/**
 * Fast, zero-dependency, read-only static repository reconnaissance for /wiki-onboard.
 * Never executes code, builds, or tests.
 */
export function scanRepository(targetPath, options = {}) {
  const absTarget = path.resolve(targetPath || process.cwd());
  if (!fs.existsSync(absTarget)) {
    return { ok: false, error: `Target path does not exist: ${absTarget}` };
  }
  const stat = fs.statSync(absTarget);
  if (!stat.isDirectory()) {
    return { ok: false, error: `Target path is not a directory: ${absTarget}` };
  }

  const startedAt = Date.now();
  const targetInfo = detectTargetInfo(absTarget);
  const hasCodegraph = fs.existsSync(path.join(absTarget, ".codegraph"));
  const ignore = createRepoIgnore(absTarget);
  const realRoot = resolveRealRoot(absTarget);

  let readmeStatus = "missing";
  const readmePath = path.join(absTarget, "README.md");
  if (fs.existsSync(readmePath)) {
    const rStat = fs.statSync(readmePath);
    readmeStatus = rStat.size === 0 ? "empty" : `present (${rStat.size} bytes)`;
  }

  const compiledProfile = compileScanProfile(options.scanProfile);
  const scanOpts = { ...options, _compiledProfile: compiledProfile };
  const maven = parseMavenManifest(absTarget, compiledProfile);
  const python = parsePythonManifests(absTarget);
  const node = parseNodeManifest(absTarget);
  const go = parseGoManifest(absTarget);

  // Fast path: evaluate Git + grounding delta BEFORE walking/parsing the entire repository.
  // When updateStatus === "noop", return immediately without scanning code files or running extractors.
  let earlyGitDelta = null;
  if (!options.forceFull && (options.sinceCommit || options.grounding)) {
    earlyGitDelta = scanGitDelta(absTarget, targetInfo, { codeFiles: [] }, ignore, options);
    if (earlyGitDelta.updateStatus === "noop") {
      let projectKind = "unknown";
      if (maven.present && maven.isMultiModule) projectKind = "java-maven-multi";
      else if (maven.present) projectKind = "java-maven-single";
      else if (python.present) projectKind = "python-app";
      else if (node.present && node.isMonorepo) projectKind = "node-monorepo";
      else if (node.present) projectKind = "node-app";
      else if (go.present) projectKind = "go-app";

      const recommendedLayout =
        projectKind === "java-maven-multi" || projectKind === "node-monorepo"
          ? "multi-module-3level"
          : "single-app-2level";

      return {
        ok: true,
        noopShortCircuited: true,
        durationMs: Date.now() - startedAt,
        targetPath: absTarget,
        ...targetInfo,
        projectKind,
        recommendedLayout,
        hasCodegraph,
        readmeStatus,
        ignoreFilesLoaded: ignore.loadedFiles,
        skippedSensitiveCount: 0,
        skippedSymlinkCount: 0,
        counts: {
          codeFiles: 0,
          testFiles: 0,
          pythonFiles: 0,
          javaFiles: 0,
          jsTsFiles: 0,
          goFiles: 0,
          truncated: false,
        },
        ignoredDirsPresent: [],
        deadPycacheDirs: [],
        dirSummary: [],
        manifests: { maven, python, node, go },
        gitDelta: earlyGitDelta,
        pythonSignals: null,
        javaSignals: null,
        nodeSignals: null,
        goSignals: null,
      };
    }
  }

  const collected = collectFilesAndDirs(absTarget, { ...options, ignore, realRoot });
  const gitDelta = earlyGitDelta
    ? earlyGitDelta.changedPathCount > MAX_CHANGED_PATHS &&
      collected.codeFiles.length > 0 &&
      earlyGitDelta.changedPathCount / collected.codeFiles.length > 0.5
      ? { ...earlyGitDelta, updateStatus: "full_review" }
      : earlyGitDelta
    : scanGitDelta(absTarget, targetInfo, collected, ignore, options);

  const pyCount = collected.codeFiles.filter((f) => f.ext === ".py").length;
  const javaCount = collected.codeFiles.filter((f) => f.ext === ".java" || f.ext === ".kt").length;
  const jsTsCount = collected.codeFiles.filter((f) => [".ts", ".tsx", ".js", ".mjs", ".cjs"].includes(f.ext)).length;
  const goCount = collected.codeFiles.filter((f) => f.ext === ".go").length;

  let projectKind = "unknown";
  if (maven.present && maven.isMultiModule) projectKind = "java-maven-multi";
  else if (maven.present) projectKind = "java-maven-single";
  else if (python.present || (pyCount > 0 && pyCount >= javaCount && pyCount >= jsTsCount)) projectKind = "python-app";
  else if (node.present && node.isMonorepo) projectKind = "node-monorepo";
  else if (node.present) projectKind = "node-app";
  else if (go.present || goCount > 0) projectKind = "go-app";
  else if (javaCount > 0) projectKind = "java-app";

  const recommendedLayout =
    projectKind === "java-maven-multi" || projectKind === "node-monorepo"
      ? "multi-module-3level"
      : "single-app-2level";

  const pythonSignals =
    pyCount > 0 || python.present ? scanPythonSignals(absTarget, collected, scanOpts) : null;
  const javaSignals =
    javaCount > 0 || maven.present ? scanJavaSignals(absTarget, collected, maven, scanOpts) : null;
  const nodeSignals =
    jsTsCount > 0 || node.present ? scanNodeTsSignals(absTarget, collected, node, scanOpts) : null;
  const goSignals =
    goCount > 0 || go.present ? scanGoSignals(absTarget, collected, scanOpts) : null;

  const durationMs = Date.now() - startedAt;

  return {
    ok: true,
    durationMs,
    targetPath: absTarget,
    ...targetInfo,
    projectKind,
    recommendedLayout,
    hasCodegraph,
    readmeStatus,
    ignoreFilesLoaded: ignore.loadedFiles,
    skippedSensitiveCount: collected.skippedSensitiveCount,
    skippedSymlinkCount: collected.skippedSymlinkCount,
    counts: {
      codeFiles: collected.codeFiles.length,
      testFiles: collected.testFiles.length,
      pythonFiles: pyCount,
      javaFiles: javaCount,
      jsTsFiles: jsTsCount,
      goFiles: goCount,
      truncated: collected.truncated,
    },
    ignoredDirsPresent: collected.ignoredDirsPresent,
    deadPycacheDirs: collected.deadPycacheDirs,
    dirSummary: collected.dirSummary.slice(0, 18),
    manifests: { maven, python, node, go },
    gitDelta,
    pythonSignals,
    javaSignals,
    nodeSignals,
    goSignals,
  };
}

/**
 * Render a compact, high-signal Markdown brief for LLM consumption during /wiki-onboard.
 */
export function formatScanReport(res) {
  if (!res?.ok) return `Error: ${res?.error || "Scan failed"}`;

  const lines = [
    `# Repo Static Scan: ${res.repoName}${res.submodulePath ? ` / ${res.submodulePath}` : ""}`,
    `- Path: \`${res.targetPath}\` (${res.targetKind}) | Kind: \`${res.projectKind}\` | Recommended layout: \`${res.recommendedLayout}\``,
    `- Files: ${res.counts.codeFiles} code (${res.counts.pythonFiles} py, ${res.counts.javaFiles} java, ${res.counts.jsTsFiles} js/ts, ${res.counts.goFiles} go), ${res.counts.testFiles} tests${res.counts.truncated ? " [truncated]" : ""} | Scan time: ${res.durationMs}ms`,
    `- .codegraph: ${res.hasCodegraph ? "YES (prefer codegraph symbol lookup)" : "no"} | README.md: ${res.readmeStatus}`,
  ];

  if (res.ignoredDirsPresent.length > 0) {
    lines.push(`- Skipped/artifact dirs: ${res.ignoredDirsPresent.join(", ")}`);
  }
  if (res.ignoreFilesLoaded?.length > 0) {
    lines.push(`- Ignore rules active: ${res.ignoreFilesLoaded.join(", ")}`);
  }
  if (res.deadPycacheDirs.length > 0) {
    lines.push(`- Dead __pycache__-only dirs: ${res.deadPycacheDirs.join(", ")}`);
  }

  // Incremental / Git baseline & grounding drift section
  if (res.gitDelta) {
    const gd = res.gitDelta;
    lines.push("", "## Incremental Update Status");
    lines.push(
      `- Status: \`${gd.updateStatus}\` | HEAD: \`${gd.shortHead || "(none)"}\`${gd.shortBase ? ` | Base: \`${gd.shortBase}\` (${gd.baseCommitValid ? "valid" : "unreachable"})` : ""}${gd.dirtyCount ? ` | Working tree dirty: ${gd.dirtyCount}` : ""}`
    );
    if (gd.updateStatus === "noop") {
      lines.push(
        "- **CLEAN NO-OP**: No meaningful source changes since last onboard baseline and all grounded hub files match. Skip reading files and report up-to-date."
      );
    } else if (gd.updateStatus === "incremental") {
      lines.push(
        `- Changed paths: ${gd.changedPathCount} total${gd.changedPathsTruncated ? ` (showing first ${gd.changedPaths.length}; run \`git diff --name-only ${gd.shortBase}..HEAD\` for full list)` : ""}`
      );
      if (gd.affectedModules?.length) {
        lines.push(`- Likely affected modules/sections: ${gd.affectedModules.join(", ")}`);
      }
      if (gd.groundingDrift?.drifted?.length) {
        lines.push("- Drifted grounded hub files (recheck current source, do NOT auto-retract):");
        for (const d of gd.groundingDrift.drifted.slice(0, 15)) {
          lines.push(`  - \`${d.file}\` [${d.status}]${d.sections?.length ? ` -> sections: ${d.sections.join(", ")}` : ""}`);
        }
      }
      if (gd.recentCommits?.length) {
        lines.push("- Recent commits since baseline (hints only — verify against current code):");
        for (const c of gd.recentCommits.slice(0, 12)) {
          lines.push(`  - \`${c.sha}\` ${c.subject}`);
        }
      }
      if (gd.changedPaths.length) {
        lines.push(`- Changed files sample: ${gd.changedPaths.slice(0, 30).map((p) => `\`${p}\``).join(", ")}${gd.changedPaths.length > 30 ? `, ... (+${gd.changedPaths.length - 30} more)` : ""}`);
      }
    } else if (gd.updateStatus === "full_review" && gd.baseCommit && !gd.baseCommitValid) {
      lines.push(`- Base commit \`${gd.shortBase}\` is unreachable (rebased/shallow clone); full review recommended.`);
    }
  }

  // Directory skeleton
  if (res.dirSummary.length > 0) {
    lines.push("", "## Top Directories");
    for (const d of res.dirSummary.slice(0, 14)) {
      const subStr = d.subDirs.length
        ? ` -> [${d.subDirs.slice(0, 8).map((s) => `${s.name}(${s.codeFiles})`).join(", ")}${d.subDirs.length > 8 ? ", ..." : ""}]`
        : "";
      lines.push(`- \`${d.name}\`: ${d.codeFiles} code, ${d.testFiles} test${subStr}`);
    }
  }

  // Python section
  if (res.manifests.python?.present || res.pythonSignals) {
    const py = res.manifests.python;
    const sig = res.pythonSignals;
    lines.push("", "## Python Profile");
    if (py?.files?.length) lines.push(`- Manifests: ${py.files.join(", ")} (${py.dependencyCount} deps)`);
    if (py?.detectedStack?.length) lines.push(`- Detected stack: ${py.detectedStack.join(", ")}`);

    if (sig) {
      if (sig.entrypoints.length) {
        lines.push(
          `- Entrypoints: ${sig.entrypoints.map((e) => `\`${e.file}\`${e.framework ? `(${e.framework})` : ""}${e.port ? `:${e.port}` : ""}`).join(", ")}`
        );
      }
      if (sig.configSummaries.length) {
        lines.push(
          `- Config files: ${sig.configSummaries.map((c) => `\`${c.file}\`${c.topKeys.length ? ` [keys: ${c.topKeys.slice(0, 10).join(", ")}]` : ""}`).join(" | ")}`
        );
      }
      if (sig.totalHttpRoutes > 0) {
        lines.push(`- HTTP routes (${sig.totalHttpRoutes}):`);
        for (const r of sig.httpRoutes.slice(0, 25)) {
          lines.push(`  - \`${r.method} ${r.path}\` (${r.file})`);
        }
        if (sig.totalHttpRoutes > 25) lines.push(`  - ... (+${sig.totalHttpRoutes - 25} more)`);
      }
      if (sig.mq.hubFiles.length || sig.mq.topics.length || sig.mq.groups.length) {
        lines.push(
          `- MQ: topics=[${sig.mq.topics.join(", ") || "-"}] | groups=[${sig.mq.groups.join(", ") || "-"}] | tags=[${sig.mq.tags.join(", ") || "-"}]`
        );
        if (sig.mq.hubFiles.length) {
          lines.push(
            `  - MQ hub files: ${sig.mq.hubFiles.slice(0, 6).map((h) => `\`${h.file}\`${h.dispatchHits ? ` (dispatchHits=${h.dispatchHits})` : ""}`).join(", ")}`
          );
        }
      }
      if (sig.scheduledJobs.length) {
        lines.push(
          `- Scheduled jobs: ${sig.scheduledJobs.slice(0, 8).map((j) => `\`${j.target}\` (${j.file})`).join(", ")}`
        );
      }
      const wf = sig.workflowFamilies;
      if (wf.promptflowDagCount || wf.langgraphCount || wf.baseClassFamilies.length) {
        lines.push("- Repetitive workflow/class families (SAMPLE 1-2, do NOT read every sibling):");
        if (wf.promptflowDagCount) {
          lines.push(`  - PromptFlow DAGs (${wf.promptflowDagCount}): ${wf.promptflowDirs.slice(0, 15).join(", ")}${wf.promptflowDagCount > 15 ? ", ..." : ""}`);
        }
        if (wf.langgraphCount) {
          lines.push(`  - LangGraph workflows (${wf.langgraphCount}): ${wf.langgraphWorkflows.slice(0, 12).map((w) => w.className ? `${w.className} (${w.file})` : w.file).join(", ")}`);
        }
        for (const fam of wf.baseClassFamilies.slice(0, 6)) {
          lines.push(`  - \`${fam.base}\` subclasses (${fam.count}): ${fam.subclasses.slice(0, 10).join(", ")}${fam.count > 10 ? ", ..." : ""}`);
        }
      }
      const dm = sig.dataModels;
      if (dm) {
        const hasAnyDataModel =
          dm.engines?.length ||
          dm.sqlTables?.length ||
          dm.milvusSchemas?.length ||
          dm.redisKeys?.length;
        if (hasAnyDataModel) {
          lines.push("- Data models & storage (write physical table/collection first, ORM class in parens):");
          if (dm.engines?.length) {
            lines.push(
              `  - DB engines: ${dm.engines
                .map((e) => `${e.engine}${e.configKey ? `[${e.configKey}]` : ""}${e.varName ? `(${e.varName})` : ""} @ \`${e.file}\``)
                .join(" | ")}`
            );
          }
          if (dm.sqlTables?.length) {
            lines.push(`  - SQL tables / ORM models (${dm.sqlTables.length}):`);
            for (const t of dm.sqlTables.slice(0, 18)) {
              const meta = [t.model, t.orm, t.engine, t.columnsCount ? `${t.columnsCount} cols` : null].filter(Boolean).join(", ");
              lines.push(`    - \`${t.table}\`${meta ? ` (${meta})` : ""} — \`${t.file}\``);
            }
            if (dm.sqlTables.length > 18) lines.push(`    - ... (+${dm.sqlTables.length - 18} more)`);
          }
          if (dm.milvusSchemas?.length) {
            lines.push(`  - Milvus collections & schemas (${dm.milvusSchemas.length}):`);
            for (const m of dm.milvusSchemas.slice(0, 10)) {
              const parts = [
                m.vectorField ? `vec=\`${m.vectorField}\`` : null,
                m.dim ? `dim=${m.dim}` : null,
                m.partitionKey ? `partition_key=\`${m.partitionKey}\`` : m.partitionPrefix ? `partition=\`${m.partitionPrefix}*\`` : null,
                m.indexType || m.metricType ? `index=${[m.indexType, m.metricType].filter(Boolean).join("/")}` : null,
                m.fieldCount ? `${m.fieldCount} fields` : null,
              ].filter(Boolean);
              lines.push(`    - \`${m.collection}\` (${parts.join(", ")}) — \`${m.file}\``);
            }
          }
          if (dm.redisKeys?.length) {
            lines.push(
              `  - Redis stateful keys (${dm.redisKeys.length}): ${dm.redisKeys
                .slice(0, 10)
                .map((r) => `\`${r.pattern}\` (${r.file})`)
                .join(", ")}`
            );
          }
        }
        if (dm.pydanticModelCount || dm.workflowStateCount) {
          lines.push(
            `- Non-storage Python models (do NOT treat as DB tables): Pydantic BaseModel=${dm.pydanticModelCount}, Workflow/TypedDict State=${dm.workflowStateCount}`
          );
        }
      }
      const sm = sig.storageAndModels;
      const smParts = [];
      if (sm.milvusCollections.length) smParts.push(`milvus=[${sm.milvusCollections.join(", ")}]`);
      if (sm.vectorDims.length) smParts.push(`dims=[${sm.vectorDims.join(", ")}]`);
      if (sm.dbTables.length) smParts.push(`tables=[${sm.dbTables.slice(0, 12).join(", ")}]`);
      if (sm.llmModels.length) smParts.push(`models=[${sm.llmModels.slice(0, 10).join(", ")}]`);
      if (sm.nacosServices.length) smParts.push(`nacos=[${sm.nacosServices.join(", ")}]`);
      if (sm.gatewayPrefixes.length) smParts.push(`gateway=[${sm.gatewayPrefixes.join(", ")}]`);
      if (sm.envSwitches.length) smParts.push(`env=[${sm.envSwitches.slice(0, 10).join(", ")}]`);
      if (smParts.length) lines.push(`- Storage/Models/Infra: ${smParts.join(" | ")}`);

      if (sig.testSuites.length) {
        lines.push("- Static test suites (DO NOT run during onboard):");
        for (const t of sig.testSuites.slice(0, 6)) {
          lines.push(`  - \`${t.command}\` (${t.testFiles} test files)`);
        }
      }
      if (sig.suggestedReads.length) {
        lines.push("", "## Suggested Hub Files to Read First (parallel read, skip tests/eval/prompts)");
        for (const h of sig.suggestedReads.slice(0, 10)) {
          lines.push(`- \`${h.file}\` (${h.reasons.join(", ")})`);
        }
      }
    }
  }

  // Java Maven section
  if (res.manifests.maven?.present) {
    const mv = res.manifests.maven;
    const js = res.javaSignals;
    lines.push("", "## Maven / Java Profile");
    lines.push(
      `- Root POM: \`${mv.groupId || "?"}:${mv.artifactId || "?"}\` | modules=${mv.moduleCount} | skipTestsDefault=${String(mv.skipTestsDefault)}`
    );
    for (const m of mv.modules.slice(0, 20)) {
      const sub = m.nestedModules.length
        ? ` -> {${m.nestedModules.map((s) => `${s.name}${s.isEmptyContract ? " [EMPTY]" : ""}`).join(", ")}}`
        : m.isEmptyContract
          ? " [EMPTY]"
          : "";
      lines.push(`  - \`${m.name}\`${m.groupId && m.groupId !== mv.groupId ? ` (groupId=${m.groupId})` : ""}${sub}`);
    }
    if (mv.internalDeps.length) {
      lines.push(`- Internal deps: ${mv.internalDeps.slice(0, 20).join(", ")}`);
    }
    if (js) {
      if (js.services.length) {
        lines.push(
          `- Services: ${js.services.map((s) => `\`${s.serviceName}\`${s.port ? `:${s.port}` : ""} (${s.module})`).join(", ")}`
        );
      }
      if (js.totalRpcInterfaces > 0) {
        const active = js.rpcInterfaces.filter((i) => i.hasDubboService);
        const nonDubbo = js.rpcInterfaces.filter((i) => !i.hasDubboService);
        lines.push(`- Contract interfaces (${js.totalRpcInterfaces} total: ${active.length} @DubboService, ${nonDubbo.length} non-Dubbo):`);
        if (active.length) lines.push(`  - Active Dubbo: ${active.slice(0, 25).map((i) => `${i.name}(${path.posix.basename(i.module)})`).join(", ")}`);
        if (nonDubbo.length) lines.push(`  - Non-Dubbo/Legacy: ${nonDubbo.slice(0, 15).map((i) => `${i.name}(${path.posix.basename(i.module)})`).join(", ")}`);
      }
      if (js.controllersCount) lines.push(`- Controllers: ${js.controllersCount} total${js.totalHttpRoutes ? ` (${js.totalHttpRoutes} routes)` : ""}`);
      if (js.feignClients?.length) {
        lines.push(`- FeignClients (${js.feignClients.length}): ${js.feignClients.slice(0, 12).map((c) => `${c.client}->${c.serviceName}`).join(", ")}`);
      }
      if (js.dubboReferences?.length) {
        lines.push(`- DubboReferences (${js.dubboReferences.length}): ${js.dubboReferences.slice(0, 15).map((r) => r.interface).join(", ")}`);
      }
      if (js.mqConsumers.length) lines.push(`- MQ Consumers (${js.mqConsumers.length}): ${js.mqConsumers.slice(0, 12).map((c) => c.name).join(", ")}`);
      if (js.mq && (js.mq.topics.length || js.mq.groups.length || js.mq.tags.length)) {
        lines.push(
          `- MQ: topics=[${js.mq.topics.join(", ") || "-"}] | groups=[${js.mq.groups.join(", ") || "-"}] | tags=[${js.mq.tags.join(", ") || "-"}]`
        );
      }
      if (js.jobs.length) lines.push(`- Scheduled/XXL-Jobs (${js.jobs.length}): ${js.jobs.slice(0, 12).map((j) => `${j.name}(${j.kind})`).join(", ")}`);
      if (js.dataModels?.datasources?.length) {
        lines.push(`- Data sources (@DS): ${js.dataModels.datasources.join(", ")}`);
      }
      if (js.dataModels?.totalTables > 0) {
        lines.push(
          `- Data models / physical tables (${js.dataModels.totalTables} across ${js.dataModels.byModule.length} modules; write physical table first with Entity/DO in parens):`
        );
        for (const dm of js.dataModels.byModule.slice(0, 18)) {
          if (dm.tables.length === 0) continue;
          const dsTag = dm.datasources.length ? ` [@DS: ${dm.datasources.join(", ")}]` : "";
          const shown = dm.tables
            .slice(0, 10)
            .map((t) => {
              const engPrefix = t.engine === "mongo" ? "mongo:" : "";
              return `\`${engPrefix}${t.table}\`${t.entity ? `(${t.entity})` : ""}`;
            })
            .join(", ");
          const extra = dm.tables.length > 10 ? `, ... (+${dm.tables.length - 10} more)` : "";
          lines.push(`  - \`${dm.module}\`${dsTag}: ${shown}${extra}`);
        }
      }
      if (js.buildCommands.length) lines.push(`- Static build/test commands: ${js.buildCommands.map((c) => `\`${c}\``).join(" | ")}`);
      if (js.suggestedReads?.length) {
        lines.push("", "## Suggested Hub Files to Read First (Java)");
        for (const h of js.suggestedReads.slice(0, 10)) {
          lines.push(`- \`${h.file}\` (${h.reasons.join(", ")})`);
        }
      }
    }
  }

  // Node / TS profile
  if (res.manifests.node?.present || res.nodeSignals) {
    const nd = res.manifests.node;
    const ns = res.nodeSignals;
    lines.push("", "## Node / TS Profile");
    if (nd?.present) {
      lines.push(
        `- package.json: \`${nd.name || "?"}\` | workspaces=${nd.workspaces?.length || 0} | scripts=[${(nd.scripts || []).join(", ")}]`
      );
      if (nd.bin?.length) lines.push(`- Bin entries: ${nd.bin.join(", ")}`);
      if (nd.piExtensions?.length) lines.push(`- Pi extensions: ${nd.piExtensions.join(", ")}`);
    }
    if (ns) {
      if (ns.entrypoints.length) {
        lines.push(`- Entrypoints: ${ns.entrypoints.map((e) => `\`${e.file}\` (${e.kind})`).join(", ")}`);
      }
      if (ns.totalHttpRoutes > 0) {
        lines.push(`- HTTP routes (${ns.totalHttpRoutes}):`);
        for (const r of ns.httpRoutes.slice(0, 20)) {
          lines.push(`  - \`${r.method} ${r.path}\` (${r.file})`);
        }
      }
      if (ns.registeredTools.length) {
        lines.push(`- Registered tools (${ns.registeredTools.length}): ${ns.registeredTools.slice(0, 20).join(", ")}`);
      }
      if (ns.registeredCommands.length) {
        lines.push(`- Registered commands: ${ns.registeredCommands.slice(0, 15).join(", ")}`);
      }
      if (ns.queues?.length) {
        lines.push(`- Queues / Workers (BullMQ): ${ns.queues.slice(0, 15).map((q) => `${q.name}(${q.kind})`).join(", ")}`);
      }
      if (ns.dataModels?.prismaModels?.length) {
        lines.push(
          `- Prisma data models (${ns.dataModels.prismaModels.length}): ${ns.dataModels.prismaModels
            .slice(0, 15)
            .map((m) => `\`${m.table}\`(${m.model})`)
            .join(", ")}`
        );
      }
      if (ns.envSwitches.length) {
        lines.push(`- Env vars: ${ns.envSwitches.slice(0, 12).join(", ")}`);
      }
      if (ns.staticCommands.length) {
        lines.push(`- Static commands (DO NOT run during onboard): ${ns.staticCommands.map((c) => `\`${c}\``).join(" | ")}`);
      }
      if (ns.suggestedReads.length) {
        lines.push("", "## Suggested Hub Files to Read First (Node/TS)");
        for (const h of ns.suggestedReads.slice(0, 8)) {
          lines.push(`- \`${h.file}\` (${h.reasons.join(", ")})`);
        }
      }
    }
  }

  // Go profile
  if (res.manifests.go?.present || res.goSignals) {
    const go = res.manifests.go;
    const gs = res.goSignals;
    lines.push("", "## Go Profile");
    if (go?.present) {
      lines.push(`- go.mod: \`${go.module || "?"}\` (go ${go.goVersion || "?"})`);
    }
    if (gs) {
      if (gs.entrypoints.length) {
        lines.push(`- Entrypoints: ${gs.entrypoints.map((e) => `\`${e.file}\``).join(", ")}`);
      }
      if (gs.totalHttpRoutes > 0) {
        lines.push(`- HTTP routes (${gs.totalHttpRoutes}):`);
        for (const r of gs.httpRoutes.slice(0, 20)) {
          lines.push(`  - \`${r.method} ${r.path}\` (${r.file})`);
        }
      }
      if (gs.grpcServices.length) {
        lines.push(`- gRPC services: ${gs.grpcServices.slice(0, 15).join(", ")}`);
      }
      if (gs.dataModels?.gormModels?.length) {
        lines.push(
          `- GORM data models (${gs.dataModels.gormModels.length}): ${gs.dataModels.gormModels
            .slice(0, 15)
            .map((m) => `\`${m.table}\`(${m.model})`)
            .join(", ")}`
        );
      }
      if (gs.envSwitches.length) {
        lines.push(`- Env vars: ${gs.envSwitches.slice(0, 12).join(", ")}`);
      }
      if (gs.staticCommands.length) {
        lines.push(`- Static commands (DO NOT run during onboard): ${gs.staticCommands.map((c) => `\`${c}\``).join(" | ")}`);
      }
      if (gs.suggestedReads.length) {
        lines.push("", "## Suggested Hub Files to Read First (Go)");
        for (const h of gs.suggestedReads.slice(0, 8)) {
          lines.push(`- \`${h.file}\` (${h.reasons.join(", ")})`);
        }
      }
    }
  }

  return lines.join("\n");
}
