import fs from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import path from 'node:path';

export interface Worktree {
  directory: string;
  branch: string;
}

export type Workspace = { directory: string; mode: 'shared' } |
  (Worktree & { mode: 'worktree'; baseSha: string });

const run = promisify(execFile);

async function gitAsync(cwd: string, ...args: string[]) {
  const { stdout } = await run('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

export function resolveCommit(cwd: string, base: string) {
  return gitAsync(cwd, 'rev-parse', '--verify', '--end-of-options', `${base}^{commit}`);
}

export interface WorktreeBootstrapConfig {
  cloneDirs?: string[];
  copyFiles?: string[];
}

function isSafeRelativePath(rel: string): boolean {
  if (!rel || path.isAbsolute(rel)) return false;
  const normalized = path.posix.normalize(rel.replace(/\\/g, '/'));
  return normalized !== '.' && normalized !== '..' && !normalized.startsWith('../');
}

export function loadWorktreeBootstrapConfig(repoRoot: string): WorktreeBootstrapConfig | undefined {
  const cfgPath = path.join(repoRoot, '.pi-warp', 'worktree.json');
  if (!fs.existsSync(cfgPath)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as WorktreeBootstrapConfig;
    const clean = (list: unknown): string[] =>
      Array.isArray(list)
        ? list
            .filter((v): v is string => typeof v === 'string' && isSafeRelativePath(v.trim()))
            .map((v) => v.trim())
        : [];
    return {
      cloneDirs: clean(parsed.cloneDirs),
      copyFiles: clean(parsed.copyFiles),
    };
  } catch {
    return undefined;
  }
}

async function cowCloneDir(src: string, dst: string): Promise<boolean> {
  const stat = fs.lstatSync(src, { throwIfNoEntry: false });
  if (!stat?.isDirectory() || stat.isSymbolicLink() || fs.existsSync(dst)) return false;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    if (process.platform === 'darwin') {
      await run('cp', ['-cR', src, dst]);
      return true;
    }
    if (process.platform === 'linux') {
      await run('cp', ['-a', '--reflink=always', src, dst]);
      return true;
    }
  } catch {
    fs.rmSync(dst, { recursive: true, force: true });
  }
  return false;
}

/** 对被 .gitignore 忽略的顶层 node_modules 或 .pi-warp/worktree.json 声明的依赖目录/本地文件做 CoW 克隆与复制，失败则静默跳过。 */
export async function cloneIgnoredDeps(repoRoot: string, worktreeDir: string): Promise<boolean> {
  const config = loadWorktreeBootstrapConfig(repoRoot);
  let anyChanged = false;

  const cloneTargets = config?.cloneDirs?.length ? config.cloneDirs : ['node_modules'];
  for (const rel of cloneTargets) {
    if (!isSafeRelativePath(rel)) continue;
    const src = path.join(repoRoot, rel);
    const dst = path.join(worktreeDir, rel);
    if (!config?.cloneDirs?.length) {
      try {
        await run('git', ['check-ignore', '-q', rel], { cwd: repoRoot });
      } catch {
        continue;
      }
    }
    if (await cowCloneDir(src, dst)) anyChanged = true;
  }

  for (const rel of config?.copyFiles ?? []) {
    if (!isSafeRelativePath(rel)) continue;
    const src = path.join(repoRoot, rel);
    const dst = path.join(worktreeDir, rel);
    try {
      const stat = fs.lstatSync(src, { throwIfNoEntry: false });
      if (!stat?.isFile() || fs.existsSync(dst)) continue;
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      anyChanged = true;
    } catch {
      /* ignore copy failures */
    }
  }

  return anyChanged;
}

export function createWorkspace(cwd: string, team: string, name: string, base?: string,
  root = path.join(homedir(), '.warp', 'worktrees')): Workspace {
  if (base === undefined) return { mode: 'shared', directory: fs.realpathSync(cwd) };
  if (!base.trim()) throw new Error('base 不能为空');
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  const baseSha = git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`);
  const directory = path.join(root, team, name);
  const branch = `pi/${team}/${name}`;
  if (fs.existsSync(directory)) throw new Error(`目录已存在：${directory}`);
  git('worktree', 'add', '-b', branch, directory, baseSha);
  return { mode: 'worktree', directory: fs.realpathSync(directory), branch, baseSha };
}

export async function createWorkspaceAsync(cwd: string, team: string, name: string, base?: string,
  root = path.join(homedir(), '.warp', 'worktrees')): Promise<Workspace> {
  if (base === undefined) return { mode: 'shared', directory: fs.realpathSync(cwd) };
  if (!base.trim()) throw new Error('base 不能为空');
  const [repoRoot, baseSha] = await Promise.all([
    gitAsync(cwd, 'rev-parse', '--show-toplevel'),
    resolveCommit(cwd, base),
  ]);
  const directory = path.join(root, team, name);
  const branch = `pi/${team}/${name}`;
  if (fs.existsSync(directory)) throw new Error(`目录已存在：${directory}`);
  await gitAsync(cwd, 'worktree', 'add', '-b', branch, directory, baseSha);
  const realDir = fs.realpathSync(directory);
  await cloneIgnoredDeps(fs.realpathSync(repoRoot), realDir);
  return { mode: 'worktree', directory: realDir, branch, baseSha };
}

export async function removeWorkspace(cwd: string, workspace: Workspace, { force = false } = {}) {
  if (workspace.mode === 'shared') return { removedWorktree: false, removedBranch: false };
  let removedWorktree = false;
  let removedBranch = false;
  if (fs.existsSync(workspace.directory)) {
    const args = ['worktree', 'remove', ...(force ? ['--force'] : []), workspace.directory];
    await gitAsync(cwd, ...args);
    removedWorktree = true;
    try { fs.rmdirSync(path.dirname(workspace.directory)); } catch {}
  }
  try {
    await gitAsync(cwd, 'branch', force ? '-D' : '-d', workspace.branch);
    removedBranch = true;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (!/not found/i.test(msg)) throw error;
  }
  return { removedWorktree, removedBranch };
}

export async function resetWorkspaceAsync(cwd: string, workspace: Workspace, base: string): Promise<Workspace> {
  if (workspace.mode !== 'worktree') throw new Error('共享目录成员不支持切换基线');
  if (!base.trim()) throw new Error('base 不能为空');
  await verifyWorkspace(workspace.directory, workspace);
  const newBaseSha = await gitAsync(cwd, 'rev-parse', '--verify', '--end-of-options', `${base}^{commit}`);
  const status = await gitAsync(workspace.directory, 'status', '--porcelain');
  if (status) throw new Error('工作树存在未提交改动，无法重置基线；请先集成成果或清理改动');
  const unmerged = await gitAsync(workspace.directory, 'rev-list', '--count', `${newBaseSha}..HEAD`);
  if (Number(unmerged) > 0) throw new Error('成员分支存在未合入提交，无法重置基线');
  if (newBaseSha !== workspace.baseSha) {
    await gitAsync(workspace.directory, 'reset', '--hard', newBaseSha);
  }
  return { ...workspace, baseSha: newBaseSha };
}

export async function verifyWorkspace(cwd: string, workspace: Workspace) {
  if (fs.realpathSync(cwd) !== workspace.directory) throw new Error('成员目录不匹配');
  if (workspace.mode === 'shared') return;
  const root = await run('git', ['rev-parse', '--show-toplevel'], { cwd });
  const ref = await run('git', ['symbolic-ref', 'HEAD'], { cwd });
  if (fs.realpathSync(root.stdout.trimEnd()) !== workspace.directory || ref.stdout.trimEnd() !== `refs/heads/${workspace.branch}`)
    throw new Error('工作树目录或分支已变化');
}

/** git worktree list --porcelain -z：首条是主工作树或裸仓。 */
export function parseWorktrees(output: string) {
  const [main, ...records] = output.split('\0\0');
  const repoName = path.basename(main.split('\0', 1)[0].slice('worktree '.length));
  const worktrees: Worktree[] = [];
  for (const record of records) {
    const [location, ...fields] = record.split('\0');
    const ref = fields.find(field => field.startsWith('branch refs/heads/'));
    if (!ref || fields.some(field => field === 'prunable' || field.startsWith('prunable '))) continue;
    const directory = location.slice('worktree '.length);
    if (fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
      worktrees.push({ directory, branch: ref.slice('branch refs/heads/'.length) });
    }
  }
  return { repoName, worktrees };
}
