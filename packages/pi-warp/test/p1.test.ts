import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyChanges, inspectChanges, inspectMemberCommits, previewChanges } from '../src/changes.ts';
import { createWorkspaceAsync, loadWorktreeBootstrapConfig, removeWorkspace, type Workspace } from '../src/worktrees.ts';
import { fixture, git } from './fixture.ts';

test('p1: worktree bootstrap clones configured dirs and copies local env files safely', async (t) => {
  const { repo } = fixture(t);
  const wtRoot = mkdtempSync(join(tmpdir(), 'pi-warp-wt-'));
  t.after(() => rmSync(wtRoot, { recursive: true, force: true }));

  mkdirSync(join(repo, '.pi-warp'), { recursive: true });
  mkdirSync(join(repo, '.venv', 'bin'), { recursive: true });
  writeFileSync(join(repo, '.venv', 'bin', 'python'), 'fake-python');
  writeFileSync(join(repo, '.env.local'), 'SECRET=local-only\n');
  writeFileSync(
    join(repo, '.pi-warp', 'worktree.json'),
    JSON.stringify({
      cloneDirs: ['.venv', '../escape', '/abs/path'],
      copyFiles: ['.env.local', '../outside.env'],
    }),
  );

  const cfg = loadWorktreeBootstrapConfig(repo);
  assert.deepEqual(cfg, { cloneDirs: ['.venv'], copyFiles: ['.env.local'] });

  const ws = await createWorkspaceAsync(repo, 'team1', 'pyworker', 'HEAD', wtRoot);
  t.after(async () => {
    await removeWorkspace(repo, ws, { force: true }).catch(() => {});
  });

  assert.equal(ws.mode, 'worktree');
  assert.equal(readFileSync(join(ws.directory, '.env.local'), 'utf8'), 'SECRET=local-only\n');
  assert.equal(existsSync(join(ws.directory, '.venv', 'bin', 'python')), true);
});

test('p1: changes.ts supports detectRenames and inspectMemberCommits', async (t) => {
  const { repo } = fixture(t);
  const wtRoot = mkdtempSync(join(tmpdir(), 'pi-warp-wt-'));
  t.after(() => rmSync(wtRoot, { recursive: true, force: true }));

  writeFileSync(join(repo, 'old-name.ts'), 'export const value = 42;\n');
  git(repo, 'add', 'old-name.ts');
  git(repo, 'commit', '-qm', 'add old-name');

  const ws = await createWorkspaceAsync(repo, 'team2', 'refactor', 'HEAD', wtRoot);
  t.after(async () => {
    await removeWorkspace(repo, ws, { force: true }).catch(() => {});
  });
  assert.equal(ws.mode, 'worktree');

  git(ws.directory, 'mv', 'old-name.ts', 'new-name.ts');
  git(ws.directory, 'commit', '-qm', 'rename old-name to new-name');

  const commits = await inspectMemberCommits(ws);
  assert.equal(commits.length, 1);
  assert.match(commits[0], /rename old-name to new-name/);

  const members = new Map<string, Workspace>([['refactor', ws]]);
  const view = await inspectChanges(repo, members, { detectRenames: true });
  const renamed = view.changes.find(c => c.path === 'new-name.ts');
  assert.ok(renamed);
  assert.equal(renamed.kind, 'R');
  assert.equal(renamed.fromPath, 'old-name.ts');
  assert.equal(renamed.conflict, undefined);

  const preview = await previewChanges(view, 'refactor', ['new-name.ts'], { detectRenames: true });
  assert.ok(preview.previewId);
  assert.equal(preview.dryRunError, undefined);

  await applyChanges(view.root, preview, preview.previewId!, { detectRenames: true });
  assert.equal(existsSync(join(repo, 'old-name.ts')), false);
  assert.equal(readFileSync(join(repo, 'new-name.ts'), 'utf8'), 'export const value = 42;\n');
});
