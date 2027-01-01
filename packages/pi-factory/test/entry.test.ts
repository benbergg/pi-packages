import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { registerFactory } from '../extensions/factory.ts';

test('无需模型或 Git 即可查看任务；旧任务 pending 恢复暂缓不请求、不改原记录', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'factory-entry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const id = 'aa012345-abc';
  mkdirSync(join(root, id));
  const file = join(root, id, 'task.json');
  const original = JSON.stringify({
    id,
    phase: '已暂停',
    pending: { goal: 'Vortex 分页' },
    version: 0,
    used: 2,
    budget: 6,
    model: 'test/a',
    site: { repo: join(root, 'wrong'), base: '123', work: join(root, 'absent') },
  });
  writeFileSync(file, original);
  const notes: string[] = [];
  let run!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  const pi = {
    on() {},
    registerEntryRenderer() {},
    registerCommand(_: string, cmd: { handler: typeof run }) {
      run = cmd.handler;
    },
  };
  const send = t.mock.fn(async () => {
    throw new Error('未授权');
  });
  registerFactory(pi as unknown as ExtensionAPI, root, send);
  const ctx = {
    hasUI: true,
    cwd: root,
    isIdle: () => true,
    ui: {
      notify: (text: string) => {
        notes.push(text);
      },
      setStatus() {},
      select: async (title: string) => {
        notes.push(title);
        return '暂缓';
      },
    },
  } as unknown as ExtensionCommandContext;
  await run('list', ctx);
  assert.match(notes.at(-1)!, /aa012345-abc.*已暂停/s);
  await run(`status ${id}`, ctx);
  assert.match(notes.at(-1)!, /Vortex 分页/);
  await run(`resume ${id}`, ctx);
  assert.match(notes.at(-1)!, /wrong/);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(readFileSync(file, 'utf8'), original);
  await run('从非仓目录发起研究', ctx);
  assert.equal(readdirSync(root).length, 2);
  ctx.ui.select = async (_, actions) => (actions.includes('以原目标重新选仓') ? '以原目标重新选仓' : '暂缓');
  await run(`resume ${id}`, ctx);
  const linked = readdirSync(root)
    .map((dir) => JSON.parse(readFileSync(join(root, dir, 'task.json'), 'utf8')))
    .find((task) => task.previous === id);
  assert.equal(linked.goal, 'Vortex 分页');
  assert.equal(linked.phase, '待选仓');
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.equal(send.mock.callCount(), 0);
});
