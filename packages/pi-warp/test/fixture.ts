import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';

export function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
}

export function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-warp-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const a = path.join(root, "a's worktree");
  const b = path.join(root, 'b');
  git(root, 'init', '-q', '-b', 'main', repo);
  git(repo, 'commit', '-qm', 'init', '--allow-empty');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature/a', a);
  git(repo, 'worktree', 'add', '-q', '-b', 'feature/b', b);
  return { root, repo, a, b };
}
