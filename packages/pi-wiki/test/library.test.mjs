import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.mjs";
import { initLocalWiki, resolveLibraries, resolveWriteTarget } from "../src/library.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("loadConfig merges global and local configs and falls back safely on bad JSON", () => {
  const tmp = makeTempDir("pi-wiki-cfg-");
  const globalCfg = path.join(tmp, "global.json");
  fs.writeFileSync(globalCfg, "{ broken json", "utf8");

  const repoDir = path.join(tmp, "my-service");
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });

  const loaded = loadConfig({ cwd: repoDir, globalConfigPath: globalCfg });
  assert.equal(loaded.warnings.length, 1);
  assert.equal(loaded.config.staleDays, 90);

  fs.writeFileSync(
    globalCfg,
    JSON.stringify({ staleDays: 60, repoAliases: { "my-service": "order-service" } }),
    "utf8"
  );
  const loaded2 = loadConfig({ cwd: repoDir, globalConfigPath: globalCfg });
  assert.equal(loaded2.warnings.length, 0);
  assert.equal(loaded2.config.staleDays, 60);

  const libs = resolveLibraries({ cwd: repoDir, config: loaded2.config, preloaded: loaded2 });
  assert.equal(libs.currentRepo, "order-service");
  assert.equal(libs.local, null);
});

test("resolveWriteTarget defaults to global wiki and refuses uninitialized local wiki", () => {
  const tmp = makeTempDir("pi-wiki-route-");
  const globalRoot = path.join(tmp, "wiki-global");
  fs.mkdirSync(globalRoot, { recursive: true });

  const repoDir = path.join(tmp, "bytenew-smartscene");
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });

  const { config } = loadConfig({ cwd: repoDir, overrides: { globalRoot } });

  // Default route writes to global repos/bytenew-smartscene, never polluting business repo
  const autoTarget = resolveWriteTarget({ cwd: repoDir, config });
  assert.equal(autoTarget.libKind, "global");
  assert.equal(autoTarget.scope, "repo:bytenew-smartscene");
  assert.equal(autoTarget.baseDir, "repos/bytenew-smartscene");
  assert.equal(fs.existsSync(path.join(repoDir, ".wiki")), false);

  // Explicit local without init throws helpful error
  assert.throws(
    () => resolveWriteTarget({ cwd: repoDir, config, lib: "local" }),
    /init-local/
  );

  // After explicit initLocalWiki, local routing works and cache is under .wiki/.cache
  initLocalWiki(repoDir, { repo: "bytenew-smartscene" });
  const loadedAfter = loadConfig({ cwd: repoDir, overrides: { globalRoot } });
  const localTarget = resolveWriteTarget({
    cwd: repoDir,
    config: loadedAfter.config,
    preloaded: loadedAfter,
  });
  assert.equal(localTarget.libKind, "local");
  assert.equal(localTarget.lib.cacheDir, path.join(repoDir, ".wiki", ".cache"));

  // domain:* always routes to global even when local wiki exists
  const domainTarget = resolveWriteTarget({
    cwd: repoDir,
    config: loadedAfter.config,
    preloaded: loadedAfter,
    scope: "domain:voc-tagging",
  });
  assert.equal(domainTarget.libKind, "global");
  assert.equal(domainTarget.baseDir, "domains/voc-tagging");
});
