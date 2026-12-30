import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { create, save } from '../src/state.ts';
import { decisionGuard, executionCandidate } from '../src/runtime/approval.ts';
import { PlanSessionState } from '../src/runtime/session-state.ts';

test('等待决定期间任务、文件正文、版本、目录、授权范围或磁盘记录变化均拒绝旧结果', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'plan-approval-'));
  process.env.PI_CODING_AGENT_DIR = cwd;
  const ctx = { cwd };
  const p = { ...create('目标', cwd, 'local'), documents: { design: join(cwd, 'design.md') }, grantSpec: { writeGlobs: ['src'] } };
  writeFileSync(p.documents.design, '初稿');
  save(p);
  const session = new PlanSessionState();
  session.focus(p);
  const candidate = executionCandidate(p);
  for (const change of [() => { p.grantSpec.writeGlobs.push('test'); }, () => { p.designVersion = 2; },
    () => writeFileSync(p.documents.design, '改稿'), () => { ctx.cwd = '/other'; },
    () => save({ ...p, scope: '换范围' }), () => session.focus(structuredClone(p))]) {
    const check = await decisionGuard(session, ctx, p);
    check();
    change();
    assert.throws(check, /规划已变化/);
  }
  assert.deepEqual(candidate.grantSpec.writeGlobs, ['src']);
});
