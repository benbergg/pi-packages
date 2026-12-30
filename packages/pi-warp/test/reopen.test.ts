import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import register from '../index.ts';
import { listManagedTabConfigs, tabConfigsDir } from '../src/install.ts';
import { fixture, git } from './fixture.ts';

function setup(t: TestContext) {
  const trees = fixture(t);
  const home = process.env.HOME;
  process.env.HOME = trees.root;
  t.after(() => {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
  });
  const dir = tabConfigsDir(trees.root);
  let command: Parameters<ExtensionAPI['registerCommand']>[1];
  const api: Pick<ExtensionAPI, 'on' | 'registerTool' | 'registerMessageRenderer' | 'registerCommand' | 'exec'> = {
    on() { return () => {}; },
    registerTool() {},
    registerMessageRenderer() {},
    registerCommand(name, spec) {
      if (name === 'warp-team' || name === 'warp-ctl') return;
      assert.equal(name, 'warp-tab');
      command = spec;
    },
    async exec(file, args, options) {
      assert.equal(file, 'git');
      assert.deepEqual(args, ['worktree', 'list', '--porcelain', '-z']);
      const { status, stdout, stderr } = spawnSync(file, args, { cwd: options?.cwd, encoding: 'utf8' });
      assert.notEqual(status, null);
      return { code: status!, stdout, stderr, killed: false, truncated: false };
    },
  };
  register(api as ExtensionAPI);
  async function run(args: string, cwd = trees.repo, branch = 'feature/a', hasUI = true) {
    const messages: string[] = [];
    await command.handler(args, {
      cwd, hasUI,
      ui: {
        notify(message: string) { messages.push(message); },
        async select(_title: string, items: string[]) {
          if (!branch) return undefined;
          const selected = items.find(item => item.startsWith(`${branch} — `));
          assert.ok(selected);
          return selected;
        },
      },
    } as ExtensionCommandContext);
    return messages.join('\n');
  }
  return { ...trees, dir, run };
}

test('reopen 从主仓和附加工作树复用入口，list/remove 不影响其他文件和改动', async t => {
  const { dir, repo, a, b, run } = setup(t);
  fs.mkdirSync(dir, { recursive: true });
  const manual = path.join(dir, 'manual.toml');
  fs.writeFileSync(manual, 'name = "manual"');
  const draft = path.join(a, 'draft');
  fs.writeFileSync(draft, 'unfinished');
  const before = git(repo, 'worktree', 'list', '--porcelain');
  assert.match(await run('reopen'), /已写入/);
  const [entry] = listManagedTabConfigs(dir);
  assert.equal(entry.name, `repo · feature/a · ${a}`);
  const file = path.join(dir, entry.file);
  fs.utimesSync(file, 1, 1);
  assert.match(await run('reopen', a), /已复用/);
  assert.equal(fs.statSync(file).mtimeMs, 1000);
  assert.match(await run('reopen', a, 'feature/b'), /已写入/);
  assert.equal(listManagedTabConfigs(dir).length, 2);
  const list = await run('list');
  assert.ok(list.includes(entry.file) && list.includes(`repo · feature/b · ${b}`));
  assert.match(await run(`remove ${entry.file}`), /已删除/);
  assert.deepEqual(listManagedTabConfigs(dir).map(item => item.name), [`repo · feature/b · ${b}`]);
  assert.equal(fs.readFileSync(manual, 'utf8'), 'name = "manual"');
  assert.equal(fs.readFileSync(draft, 'utf8'), 'unfinished');
  assert.equal(git(repo, 'worktree', 'list', '--porcelain'), before);
});

test('reopen 缺失目录不创建；取消、不可用及非法输入不写入', async t => {
  const { root, repo, dir, a, b, run } = setup(t);
  assert.match(await run('reopen'), /目录不存在/);
  assert.equal(fs.existsSync(dir), false);
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(await run('reopen', repo, ''), '');
  assert.match(await run('reopen', repo, 'feature/a', false), /交互模式/);
  assert.match(await run('reopen --force'), /不接受参数/);
  assert.match(await run('reopen extra'), /不接受参数/);
  assert.match(await run('reopen', root), /读取 Git 工作树失败/);
  git(a, 'branch', '-m', '{{repo}}');
  assert.match(await run('reopen', repo, '{{repo}}'), /模板变量/);
  git(a, 'switch', '-q', '--detach');
  git(b, 'switch', '-q', '--detach');
  assert.match(await run('reopen'), /没有可重开/);
  assert.deepEqual(fs.readdirSync(dir), []);
});
