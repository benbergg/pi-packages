import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Factory, type Host } from '../src/controller.ts';
import { git, head } from '../src/git.ts';

const plan = {
  subject: '修复加法',
  behavior: 'sum(1,2) 为 3',
  design: '改用加法',
  questions: [],
  steps: [{ id: 'one', goal: '加法', files: ['calc.mjs'], dependsOn: [], checks: ['sum'], done: '返回 3' }],
  checks: [{ id: 'sum', script: 'calc.test.mjs', test: 'sum', actual: -1, expected: 3 }],
};

test('无配置：查证后冻结检查，基线红灯、候选绿灯、批准后本地交付，不改原仓', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'factory-zero-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'calc');
  mkdirSync(repo);
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(join(repo, 'calc.mjs'), 'export const sum=(a,b)=>a-b;');
  writeFileSync(
    join(repo, 'calc.test.mjs'),
    `import {sum} from './calc.mjs';import test from 'node:test';import assert from 'node:assert/strict';test('sum',()=>assert.equal(sum(1,2),3))`,
  );
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'test: 复现加法错误');
  const base = head(repo);
  const calls: string[] = [];
  const host: Host = {
    async ask(role, prompt, _, charge) {
      charge();
      calls.push(role);
      if (prompt.startsWith('只读调查'))
        return prompt.includes('export const sum')
          ? '{"done":true}'
          : '{"read":["calc.mjs","calc.test.mjs"]}';
      if (role === 'design') {
        assert.match(prompt, /export const sum/);
        if (calls.length === 3) throw new Error('连接超时');
      }
      return JSON.stringify(
        {
          design: plan,
          challenge: { omissions: [], questions: [] },
          implement: { edits: [{ path: 'calc.mjs', oldText: 'a-b', newText: 'a+b' }] },
          review: { findings: [] },
        }[role],
      );
    },
    async confirm() {
      return true;
    },
    progress() {},
  };
  const open = (id?: string) =>
    new Factory(root, repo, 'test/a', host, t.signal, id, {
      base,
      scope: { read: ['.'], send: ['.'] },
      budget: 10,
    });
  const interrupted = open();
  await assert.rejects(interrupted.design('修复加法'), /连接超时/);
  const f = open(interrupted.task.id);
  const rev = await f.design('修复加法');
  assert.ok('plan' in rev);
  assert.equal(calls.length, 5, '恢复设计时从固定 SHA 重读，不重复请求模型调研');
  assert.deepEqual(rev.blockers, []);
  assert.deepEqual(rev.contract?.files, ['calc.mjs']);
  assert.equal(existsSync(f.task.site.work), false);
  const changed = structuredClone(rev);
  changed.contract!.probes[0].expected = { status: 'fail' };
  await assert.rejects(f.approve(1, 'verify', changed), /检查或方案已变化/);
  const narrow = new Factory(root, repo, 'test/a', host, t.signal, f.task.id, {
    base,
    scope: { read: ['.'], send: ['calc.mjs'] },
    budget: 10,
  });
  await assert.rejects(narrow.approve(1, 'verify'), /未授权读取或外发/);
  assert.equal(existsSync(f.task.site.work), false);
  await f.approve(1, 'verify', rev);
  assert.equal(head(f.task.site.work), base);
  const resumed = open(f.task.id);
  await resumed.approve(1, 'deliver');
  const receipt = JSON.parse(readFileSync(join(f.dir, 'receipt.json'), 'utf8'));
  assert.equal(receipt.commit, head(f.task.site.work));
  assert.equal(git(repo, 'diff', '--name-only', base, receipt.commit).trim(), 'calc.mjs');
  assert.equal(head(repo), base);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.equal(calls.filter((x) => x === 'implement').length, 1);
  assert.equal(resumed.task.used, calls.length);
  assert.equal(existsSync(join(repo, '.pi')), false);
});
