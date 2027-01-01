import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Factory } from '../src/controller.ts';
import { git, head, readBase } from '../src/git.ts';
import { candidates, investigate } from '../src/research.ts';

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'factory-research-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'vortex');
  for (const folder of ['A', 'B', '.pi']) mkdirSync(join(repo, folder), { recursive: true });
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  const put = (path: string, text: string) => writeFileSync(join(repo, path), text);
  const commit = () => {
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'test: 调研基线');
    return head(repo);
  };
  put('A/value.ts', 'export const rows = 42;');
  put('B/private.ts', 'OUTSIDE_SENTINEL');
  put('A/.env', 'TOKEN_SENTINEL');
  symlinkSync('../B/private.ts', join(repo, 'A/link'));
  return { root, repo, put, commit };
}

test('按授权查找第 300 项后的源码，引用固定提交，不读取工作目录或链接', async (t) => {
  const { repo, put, commit } = fixture(t);
  for (let i = 0; i < 305; i++) put(`A/${i}.ts`, '');
  const base = commit();
  put('A/value.ts', 'DIRTY_SENTINEL');
  put('A/new.ts', 'UNTRACKED_SENTINEL');
  const scope = { read: ['A', 'B'], send: ['A'] };
  const received: string[] = [];
  const result = await investigate(repo, base, scope, '修复 rows', async (_, prompt) => {
    received.push(prompt);
    if (prompt.includes('export const rows = 42;')) return '{"done":true}';
    return '{"read":["A/value.ts"]}';
  });
  assert.match(result.sources, /export const rows = 42/);
  assert.ok(result.paths.includes('A/value.ts'));
  assert.doesNotMatch(received.join(''), /SENTINEL|A\/link|B\/private|A\/\.env/);
  await assert.rejects(
    investigate(repo, base, scope, '检查', async () => '{"read":["B/private.ts"]}'),
    /范围|授权/,
  );
});

test('源码中的 NUL 分隔符原样保留，混入二进制和超限文件不丢失同批证据', async (t) => {
  const { repo, put, commit } = fixture(t);
  const source = 'const key = `${tag}\0${name}`;';
  put('A/heal.ts', source);
  put('A/data.bin', 'BINARY_MARK\0payload');
  put('A/huge.ts', 'x'.repeat(100001));
  writeFileSync(join(repo, 'A/bad.ts'), Buffer.from([255, 0, 1]));
  const base = commit();
  const events: string[] = [];
  const state = { paths: [] as string[], rounds: 0, complete: false };
  const scope = { read: ['A'], send: ['A'] };
  const result = await investigate(
    repo,
    base,
    scope,
    '核查自愈',
    async () => JSON.stringify({ read: ['A/data.bin', 'A/heal.ts', 'A/huge.ts', 'A/bad.ts', 'A/value.ts'] }),
    1,
    undefined,
    { state, save() {}, event: (m) => events.push(m) },
  );
  assert.deepEqual(state.paths, ['A/heal.ts', 'A/value.ts']);
  assert.equal(JSON.parse(result.sources).files['A/heal.ts'], source);
  assert.doesNotMatch(result.sources, /BINARY_MARK|bad.ts|huge.ts/);
  assert.match(events.join(' '), /二进制/);
  assert.match(events.join(' '), /100000/);
  const restored = await investigate(
    repo,
    base,
    scope,
    '核查自愈',
    async () => assert.fail('恢复不应请求模型'),
    0,
    state.paths,
  );
  assert.deepEqual(restored.files, result.files);
});

test('仅选中不支持的文件时可在剩余轮次改选，越权仍整批拒绝', async (t) => {
  const { repo, put, commit } = fixture(t);
  put('A/data.bin', 'BINARY_MARK\0payload');
  const base = commit();
  const scope = { read: ['A'], send: ['A'] };
  let calls = 0;
  const result = await investigate(
    repo,
    base,
    scope,
    '调查',
    async (_, prompt) => {
      if (!calls++) return '{"read":["A/data.bin"]}';
      assert.match(prompt, /跳过/);
      assert.doesNotMatch(prompt, /BINARY_MARK/);
      return '{"read":["A/value.ts"]}';
    },
    2,
  );
  assert.deepEqual(result.paths, ['A/value.ts']);
  await assert.rejects(
    investigate(repo, base, scope, '调查', async () => '{"read":["A/data.bin","B/private.ts"]}'),
    /范围|授权/,
  );
});

test('仓库配置不能扩大读取或外发许可，缺必检不得悄悄跳过', (t) => {
  const { repo, put, commit } = fixture(t);
  put(
    '.pi/factory.json',
    JSON.stringify({
      budget: 8,
      files: ['A/value.ts'],
      probes: [{ id: 'r', script: 'B/private.ts', scenario: 's', before: 1, expected: 2 }],
    }),
  );
  const base = commit();
  for (const read of [['A'], ['A', 'B']]) {
    assert.throws(() => readBase(repo, base, { read, send: ['A'] }), /B\/private.ts/);
  }
});

test('非仓目录仅按用户允许的工作区匹配，保留不同工作树', (t) => {
  const { root, repo, commit } = fixture(t);
  commit();
  const other = join(root, 'vortex-lab');
  git(repo, 'worktree', 'add', '--detach', other, 'HEAD');
  const previous = process.env.PI_WIKI_GLOBAL_ROOT;
  process.env.PI_WIKI_GLOBAL_ROOT = join(root, 'wiki');
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WIKI_GLOBAL_ROOT;
    else process.env.PI_WIKI_GLOBAL_ROOT = previous;
  });
  const found = candidates(root, 'Vortex 翻页', root);
  assert.deepEqual(new Set(found.map((x) => x.repo)), new Set([repo, other]));
  const card = join(root, 'wiki/repos/vortex-extra');
  mkdirSync(card, { recursive: true });
  const extra = join(root, 'third');
  git(repo, 'worktree', 'add', '--detach', extra, 'HEAD');
  writeFileSync(join(card, '_overview.md'), `local_path: ${extra}`);
  assert.deepEqual(
    new Set(candidates(root, 'Vortex 翻页', root).map((c) => c.repo)),
    new Set([repo, other, extra]),
  );
  assert.throws(() => candidates(repo, '分析 ./does-not-exist'), /路径无效/);
});

test('统一扣额：研究不能消耗终审预留，暂停后不再发起请求', async (t) => {
  const { root, repo, commit } = fixture(t);
  const base = commit();
  const stop = new AbortController();
  const sent: string[] = [];
  const factory = new Factory(
    root,
    repo,
    'test/a',
    {
      async ask(role, _, __, charge) {
        charge();
        sent.push(role);
        return 'ok';
      },
      confirm: async () => true,
      progress() {},
    },
    stop.signal,
    undefined,
    { base, scope: { read: ['A'], send: ['A'] }, budget: 2 },
  );
  mkdirSync(factory.dir);
  await factory.ask('design', 'one');
  await assert.rejects(factory.ask('implement', 'two'), /预留/);
  await factory.ask('review', 'three');
  stop.abort();
  await assert.rejects(factory.ask('review', 'four'), /abort/i);
  assert.deepEqual(sent, ['design', 'review']);
  assert.equal(factory.task.used, sent.length);
});
