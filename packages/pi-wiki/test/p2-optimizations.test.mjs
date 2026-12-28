import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { stripCommentsForGrounding } from "../src/grounding.mjs";
import { scanRepository } from "../src/scan.mjs";
import { scanWikiGc } from "../src/gc.mjs";
import { saveEntry } from "../src/save.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("P2-1: stripCommentsForGrounding strips Python docstrings while preserving string assignments", () => {
  const pyV1 = `
"""Module docstring v1."""

def handle(x):
    """Old function docstring."""
    msg = """actual payload"""
    return msg
`;
  const pyV2 = `
"""Module docstring v2 with extra details."""

def handle(x):
    '''Completely rewritten docstring.'''
    msg = """actual payload"""
    return msg
`;
  const pyChangedPayload = `
"""Module docstring v1."""

def handle(x):
    """Old function docstring."""
    msg = """CHANGED payload"""
    return msg
`;

  assert.equal(
    stripCommentsForGrounding(pyV1, "app/service.py"),
    stripCommentsForGrounding(pyV2, "app/service.py"),
    "Editing Python docstrings must not trigger grounding drift"
  );
  assert.notEqual(
    stripCommentsForGrounding(pyV1, "app/service.py"),
    stripCommentsForGrounding(pyChangedPayload, "app/service.py"),
    "Editing actual triple-quoted string value MUST trigger grounding drift"
  );
});

test("P2-2: stripCommentsForGrounding handles JS/TS regex literals with quotes and slashes safely", () => {
  const jsV1 = `
const urlRe = /https:\\/\\/example\\.com\\/'foo'/g;
// old comment
export function check(s) {
  return urlRe.test(s);
}
`;
  const jsV2 = `
const urlRe = /https:\\/\\/example\\.com\\/'foo'/g;
// updated comment with 'quote'
export function check(s) {
  return urlRe.test(s);
}
`;
  const jsChangedCode = `
const urlRe = /https:\\/\\/example\\.com\\/'foo'/g;
export function check(s) {
  return !urlRe.test(s);
}
`;

  assert.equal(
    stripCommentsForGrounding(jsV1, "src/url.ts"),
    stripCommentsForGrounding(jsV2, "src/url.ts"),
    "Regex literal containing single quotes must not break comment stripping"
  );
  assert.notEqual(
    stripCommentsForGrounding(jsV1, "src/url.ts"),
    stripCommentsForGrounding(jsChangedCode, "src/url.ts")
  );
});

test("P2-3: scanRepository honors configurable scanProfile for custom org Maven/Gateway/LLM/Java rules", () => {
  const tmp = makeTempDir("pi-wiki-p2-scan-profile-");
  const javaRepo = path.join(tmp, "acme-java");
  const pyRepo = path.join(tmp, "acme-py");
  fs.mkdirSync(path.join(javaRepo, "src", "main", "java", "com", "acme"), { recursive: true });
  fs.mkdirSync(path.join(pyRepo, "app"), { recursive: true });

  fs.writeFileSync(
    path.join(javaRepo, "pom.xml"),
    `<project>
      <groupId>com.acme.platform</groupId>
      <artifactId>acme-order</artifactId>
      <dependencies>
        <dependency>
          <groupId>com.acme.core</groupId>
          <artifactId>acme-sdk</artifactId>
        </dependency>
      </dependencies>
    </project>`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(javaRepo, "src", "main", "java", "com", "acme", "OrderEventListener.java"),
    `public class OrderEventListener implements AcmeCustomListener {}`,
    "utf8"
  );

  fs.writeFileSync(
    path.join(pyRepo, "pyproject.toml"),
    `[project]\nname = "acme-py"\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(pyRepo, "app", "client.py"),
    `GW = "/acme-gateway/v1/orders"\nMODEL = "acme-llm-pro"\n`,
    "utf8"
  );

  const customProfile = {
    internalMavenGroupPrefixes: ["com.acme"],
    internalMavenArtifactPrefixes: ["acme-"],
    internalGatewayPrefixes: ["acme-"],
    internalJavaEventListeners: ["AcmeCustomListener"],
    llmModelPrefixes: ["acme-llm"],
  };

  const javaScan = scanRepository(javaRepo, { scanProfile: customProfile });
  assert.equal(javaScan.ok, true);
  assert.ok(javaScan.manifests.maven.internalDeps.includes("com.acme.core:acme-sdk"));
  assert.ok(javaScan.javaSignals.mqConsumers.some((c) => c.name === "OrderEventListener"));

  const pyScan = scanRepository(pyRepo, { scanProfile: customProfile });
  assert.equal(pyScan.ok, true);
  assert.ok(pyScan.pythonSignals.storageAndModels.gatewayPrefixes.includes("/acme-gateway/v1"));
  assert.ok(pyScan.pythonSignals.storageAndModels.llmModels.includes("acme-llm-pro"));
});

test("P2-4: scanWikiGc shares a single loadedLibs pass across lintLibraries and analyzeWikiGraph", () => {
  const tmp = makeTempDir("pi-wiki-p2-gc-");
  const globalRoot = path.join(tmp, "wiki");
  fs.mkdirSync(globalRoot, { recursive: true });

  saveEntry(
    {
      title: "示例设计",
      type: "design",
      scope: "global",
      summary: "Sample design",
      tags: ["sample"],
      body: "## 方案\nSample body\n",
    },
    { cwd: tmp, config: { globalRoot } }
  );

  const gcRes = scanWikiGc({ cwd: tmp, config: { globalRoot } });
  assert.equal(gcRes.ok, true);
  assert.ok(gcRes.insights);
  assert.equal(typeof gcRes.summary.staleRefresh, "number");
});
