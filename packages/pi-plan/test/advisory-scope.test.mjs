import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PI_EVENTS, queryWarpPolicy } from '../../pi-protocol/index.ts';
import { create } from '../src/state.ts';
import { createAdvisory } from '../src/runtime/advisory.ts';
import { registerWarpEvents } from '../src/runtime/warp-events.ts';
import { evaluateToolCall } from '../src/runtime/tool-guard.ts';

import { createApproval } from '../src/runtime/approval.ts';
import { createAcceptance } from '../src/runtime/acceptance.ts';
import { PlanSessionState } from '../src/runtime/session-state.ts';

const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => 'advisory' } };
const unsafe = ['bash', 'powershell', 'wiki_save', 'wiki_update', 'wiki_gc', 'wiki_raw_save', 'agent_close', 'codegraph'];

test('会诊和调研拒绝把本地写入、命令和管理工具作为额外工具', async () => {
  const p = create('查证', ctx.cwd, 'local');
  const { requestAdvisory } = createAdvisory({ session: {}, get: () => p, choices: {}, hasWarp: () => true });
  for (const mode of ['advisory', 'research']) for (const tool of unsafe) {
    await assert.rejects(requestAdvisory(ctx, { mode, tools: [tool] }), /仅限外部只读工具/, tool);
  }
});

test('恢复旧会诊授权时 Warp 仅透传外部工具', () => {
  const events = new EventEmitter();
  const advisoryGrant = { tools: new Set([...unsafe, 'web_search']), members: new Map() };
  registerWarpEvents({ pi: { events }, session: { current: {}, advisoryGrant } });
  assert.deepEqual(queryWarpPolicy(events).allowedTools, ['web_search']);
});

test('共享成员不信任派工中的本地工具授权', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'plan-advisory-'));
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => rmSync(dir, { recursive: true }));
  const events = new EventEmitter();
  events.on(PI_EVENTS.WARP_ASSIGNMENT, a => Object.assign(a, { mode: 'shared', allowedTools: [...unsafe, 'web_search'] }));
  const call = toolName => evaluateToolCall({ toolName, input: {} }, ctx, {
    pi: { events }, state: {}, managedMember: true, writer: { allows: () => false },
  });
  for (const tool of unsafe) assert.equal((await call(tool))?.block, true, tool);
  assert.equal(await call('web_search'), undefined);
});

for (const entry of ['done', 'accept', 'approveDesign']) {
  test(`在途会诊阻止 ${entry} 清除账本或修改状态`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'plan-pending-'));
    process.env.PI_CODING_AGENT_DIR = dir;
    t.after(() => rmSync(dir, { recursive: true }));
    const p = create('查证', ctx.cwd, 'local');
    if (entry === 'accept') {
      p.status = 'acceptance_pending';
      p.milestones = [{ name: '联调', evidence: '通过' }];
    }
    if (entry === 'approveDesign') {
      p.status = 'design_pending';
      p.documents.design = 'design.md';
    }
    const session = new PlanSessionState();
    session.current = p;
    session.advisoryGrant = { members: new Map([['reader', { status: 'dispatched' }]]) };
    const runtime = { session, choices: {}, get: () => session.current, update: (_, next) => { session.current = next; }, finish: () => {} };
    const actions = { ...createApproval(runtime), ...createAcceptance(runtime) };
    await assert.rejects(async () => actions[entry](ctx, entry === 'accept' ? { action: 'accept' } : p), /reader.*finish_advisory/);
    assert.equal(session.current, p);
    assert.deepEqual(session.pendingAdvisoryMembers(), ['reader']);
  });
}
