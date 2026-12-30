import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { checkWriteCapability } from '../src/governance.ts';

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createEditTool } from '@earendil-works/pi-coding-agent';
import { tmpdir } from 'node:os';
import { create } from '../src/state.ts';
import { evaluateToolCall } from '../src/runtime/tool-guard.ts';
import { formatCapabilityGrant } from '../src/capability.ts';

const cwd = process.cwd();
test('路径授权按 Pi 文件工具解析家目录、file URL 与绝对路径', () => {
  const grant = { forbiddenPaths: ['private/**'] };
  for (const path of ['~/outside.txt', pathToFileURL(join(cwd, '../outside.txt')).href, join(cwd, '../outside.txt')]) {
    assert.match(checkWriteCapability(cwd, path, grant), /工作目录.*之外/, path);
  }
  const url = pathToFileURL(join(cwd, 'private/a b.txt')).href;
  assert.match(checkWriteCapability(cwd, url, grant), /禁止修改路径/);
  assert.equal(checkWriteCapability(cwd, url, { writeGlobs: ['private/**'] }), undefined);
});

function guard(t, policy, tools, cwd = process.cwd()) {
  const grantSpec = typeof policy === 'string' ? { externalPolicy: policy } : policy;
  const dir = mkdtempSync(join(tmpdir(), 'plan-security-'));
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => rmSync(dir, { recursive: true }));
  const current = create('核查', cwd, 'local');
  const state = { current, executing: Boolean(grantSpec) };
  if (tools) state.researchGrant = { cwd, tools: new Set(tools) };
  if (grantSpec) {
    current.status = 'executing';
    state.grant = { cwd, grantSpec };
  }
  const ctx = { cwd, sessionManager: { getSessionId: () => 'guard' } };
  return (toolName, input = {}) => evaluateToolCall({ toolName, input }, ctx, { state, writer: { allows: () => false } });
}

for (const spec of [{ forbiddenPaths: ['Private Files/**'] }, { writeGlobs: ['Private\u00a0Files/**', 'public/**'] }]) {
  test(`edit 检查 Pi 实际命中的替代拼写：${Object.keys(spec)[0]}`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'plan-edit-'));
    t.after(() => rmSync(dir, { recursive: true }));
    mkdirSync(join(dir, 'Private Files'));
    const file = join(dir, 'Private Files/config.json');
    writeFileSync(file, 'before');
    const input = { path: 'Private\u00a0Files/config.json', edits: [{ oldText: 'before', newText: 'after' }] };
    await createEditTool(dir).execute('edit', input);
    assert.equal(readFileSync(file, 'utf8'), 'after');
    const call = guard(t, spec, undefined, dir);
    assert.equal((await call('edit', input))?.block, true);
    assert.equal(await call('write', { path: input.path }), undefined);
    for (const tool of ['write', 'edit']) assert.equal(await call(tool, { path: 'public/config.json' }), undefined);
  });
}

test('none 先于只读放行，覆盖网关、命名空间和直接工具', async t => {
  const call = guard(t, 'none');
  for (const tool of ['mcp', 'mcp__vortex', 'mcp__vortex__vortex_extract', 'vortex_extract', 'query_logs']) {
    assert.equal((await call(tool, { tool: 'vortex_extract' }))?.block, true, tool);
  }
  assert.equal(await call('read'), undefined);
});

for (const policy of [undefined, 'readonly']) {
  test(`${policy ?? '规划'} 不放行管理操作和含写能力的 Vortex 子工具`, async t => {
    const call = guard(t, policy);
    assert.equal((await call('mcp', { action: 'install' }))?.block, true);
    for (const name of ['vortex_file_upload', 'vortex_evaluate', 'vortex_fill', 'vortex_unknown']) {
      for (const tool of ['mcp', 'mcp__vortex', `mcp__vortex__${name}`, name]) {
        assert.equal((await call(tool, { tool: name }))?.block, true, tool);
      }
    }
    assert.equal(await call('mcp__vortex', { tool: 'vortex_extract' }), undefined);
    assert.equal(await call('mcp', { tool: 'query_logs' }), undefined);
  });
}

for (const policy of [undefined, 'readonly']) {
  test(`${policy ?? '临时研究授权'} 不允许 MCP 取消后台任务`, async t => {
    const call = guard(t, policy, policy ? undefined : ['mcp']);
    const cancelTask = 'vortex/task-id';
    assert.equal((await call('mcp', { server: 'vortex', cancelTask }))?.block, true);
    assert.equal((await call('mcp', { cancelTask }))?.block, true);
    assert.equal(await call('mcp', { server: 'vortex' }), undefined);
  });
}

test('临时研究授权不能打开网关管理动作或 Vortex 写工具', async t => {
  const call = guard(t, undefined, ['mcp', 'mcp__vortex']);
  assert.equal((await call('mcp', { action: 'install' }))?.block, true);
  assert.equal((await call('mcp', { tool: 'vortex_file_upload' }))?.block, true);
  assert.equal((await call('mcp__vortex', { tool: 'vortex_file_upload' }))?.block, true);
  assert.equal(await call('mcp__vortex', { tool: 'vortex_extract' }), undefined);
});

test('面板不把预算预警描述成逐次硬限额', () => {
  const label = formatCapabilityGrant({ externalPolicy: 'budgeted', maxCostUsd: 5, maxExternalCalls: 10 });
  assert.match(label, /预警/);
  assert.doesNotMatch(label, /上限/);
});
