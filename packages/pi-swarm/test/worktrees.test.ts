import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspace, createWorkspaceAsync, parseWorktrees, removeWorkspace, resetWorkspaceAsync, verifyWorkspace } from '../src/worktrees.ts';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, git } from './fixture.ts';

test('主仓与附加工作树返回相同分支，保留 locked 和带引号的路径', t => {
  const { repo, a, b } = fixture(t);
  git(repo, 'worktree', 'lock', b);
  for (const cwd of [repo, a]) {
    assert.deepEqual(parseWorktrees(git(cwd, 'worktree', 'list', '--porcelain', '-z')), {
      repoName: 'repo', worktrees: [{ directory: a, branch: 'feature/a' }, { directory: b, branch: 'feature/b' }],
    });
  }
});

test('开发目录隔离索引和文件，续派核对实际分支而非初始 HEAD', async t => {
  const { root, repo } = fixture(t);
  const dir = join(root, "user's work");
  const put = (cwd: string, value: string) => writeFileSync(join(cwd, 'file'), value);
  put(repo, 'base');
  git(repo, 'add', 'file');
  git(repo, 'commit', '-qm', 'baseline');
  put(repo, 'index');
  git(repo, 'add', 'file');
  put(repo, 'dirty');
  writeFileSync(join(repo, 'extra'), 'new');
  const status = git(repo, 'status', '--porcelain');
  const [api, web] = ['api', 'web'].map(name => createWorkspace(repo, 'team', name, 'HEAD', dir));
  for (const member of [api, web]) {
    assert.equal(member.mode, 'worktree');
    assert.equal(member.baseSha, git(repo, 'rev-parse', 'HEAD').trim());
    assert.equal(git(member.directory, 'status', '--porcelain'), '');
    assert.equal(git(member.directory, 'show', ':file'), 'base');
    await verifyWorkspace(member.directory, member);
  }
  put(api.directory, 'api');
  git(api.directory, 'add', 'file');
  put(web.directory, 'web');
  assert.equal(git(web.directory, 'show', ':file'), 'base');
  assert.equal(git(api.directory, 'show', ':file'), 'api');
  assert.equal(readFileSync(join(web.directory, 'file'), 'utf8'), 'web');
  assert.equal(git(repo, 'status', '--porcelain'), status);
  assert.equal(git(repo, 'show', ':file'), 'index');
  assert.equal(readFileSync(join(repo, 'file'), 'utf8'), 'dirty');
  git(api.directory, 'commit', '-qm', 'advance');
  await verifyWorkspace(api.directory, api);
  await assert.rejects(verifyWorkspace(web.directory, api), /目录/);
  git(api.directory, 'switch', '-qc', 'elsewhere');
  await assert.rejects(verifyWorkspace(api.directory, api), /分支/);
  mkdirSync(join(dir, 'team', 'taken'));
  assert.throws(() => createWorkspace(repo, 'team', 'taken', 'HEAD', dir), /目录/);
  assert.throws(() => createWorkspace(repo, 'team', 'api', 'HEAD', join(root, 'other')));
  for (const [cwd, base] of [[root, 'HEAD'], [repo, 'missing'], [repo, ' ']])
    assert.throws(() => createWorkspace(cwd, 'team', 'bad', base, dir));
});

test('裸仓、detached、prunable、非本地分支与缺失目录不可选', () => {
  const dir = process.cwd();
  const output = ['worktree /repo.git\0bare', `worktree ${dir}\0detached`,
    `worktree ${dir}\0branch refs/heads/a\0prunable stale`, `worktree ${dir}\0branch refs/remotes/origin/b`,
    `worktree ${dir}/missing-worktree\0branch refs/heads/c`, ''].join('\0\0');
  assert.deepEqual(parseWorktrees(output), { repoName: 'repo.git', worktrees: [] });
});

test('createWorkspaceAsync 复用忽略的 node_modules 且 removeWorkspace 支持清理与强删', async t => {
  const { root, repo } = fixture(t);
  const dir = join(root, 'wt');
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
  git(repo, 'add', '.gitignore');
  git(repo, 'commit', '-qm', 'ignore node_modules');
  mkdirSync(join(repo, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(repo, 'node_modules', 'pkg', 'index.js'), 'export const v = 1;\n');
  const ws = await createWorkspaceAsync(repo, 'team1', 'api', 'HEAD', dir);
  assert.equal(ws.mode, 'worktree');
  if (process.platform === 'darwin') {
    assert.equal(readFileSync(join(ws.directory, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'export const v = 1;\n');
    // 克隆的是独立目录，不污染 git status，且修改不影响主仓
    assert.equal(git(ws.directory, 'status', '--porcelain'), '');
    writeFileSync(join(ws.directory, 'node_modules', 'pkg', 'index.js'), 'export const v = 2;\n');
    assert.equal(readFileSync(join(repo, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'export const v = 1;\n');
  }
  // 存在未跟踪文件时非 force 拒绝删除，force=true 清理工作树和分支
  writeFileSync(join(ws.directory, 'dirty.txt'), 'unsaved');
  await assert.rejects(removeWorkspace(repo, ws), /dirty|untracked|modified/i);
  assert.equal(existsSync(ws.directory), true);
  const removed = await removeWorkspace(repo, ws, { force: true });
  assert.deepEqual(removed, { removedWorktree: true, removedBranch: true });
  assert.equal(existsSync(ws.directory), false);
  assert.doesNotMatch(git(repo, 'branch', '--list'), /pi\/team1\/api/);
});

test('resetWorkspaceAsync 安全重置干净工作树到新基线，拒绝脏工作树/未合入提交/共享目录', async t => {
  const { root, repo } = fixture(t);
  const dir = join(root, 'wt');
  writeFileSync(join(repo, 'app.txt'), 'v1\n');
  git(repo, 'add', 'app.txt');
  git(repo, 'commit', '-qm', 'v1');
  const ws = await createWorkspaceAsync(repo, 'team2', 'worker', 'HEAD', dir);
  assert.equal(ws.mode, 'worktree');

  // 主仓推进到 v2
  writeFileSync(join(repo, 'app.txt'), 'v2\n');
  git(repo, 'add', 'app.txt');
  git(repo, 'commit', '-qm', 'v2');
  const v2Sha = git(repo, 'rev-parse', 'HEAD').trim();

  // 脏工作树拒绝重置
  writeFileSync(join(ws.directory, 'dirty.txt'), 'wip');
  await assert.rejects(resetWorkspaceAsync(repo, ws, 'HEAD'), /未提交改动/);
  git(ws.directory, 'clean', '-fd');

  // 干净工作树可安全重置到 v2
  const updated = await resetWorkspaceAsync(repo, ws, 'HEAD');
  assert.equal(updated.mode, 'worktree');
  assert.equal(updated.baseSha, v2Sha);
  assert.equal(readFileSync(join(updated.directory, 'app.txt'), 'utf8'), 'v2\n');

  // 成员分支有未合入独有提交时拒绝重置
  writeFileSync(join(updated.directory, 'local.txt'), 'unmerged\n');
  git(updated.directory, 'add', 'local.txt');
  git(updated.directory, 'commit', '-qm', 'local-commit');
  await assert.rejects(resetWorkspaceAsync(repo, updated, 'HEAD'), /未合入提交/);

  // 共享目录拒绝重置
  await assert.rejects(resetWorkspaceAsync(repo, { mode: 'shared', directory: repo }, 'HEAD'), /共享目录/);
});
