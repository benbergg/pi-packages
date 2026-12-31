import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { verifyWorkspace, type Workspace } from './worktrees.ts';

type Development = Extract<Workspace, { mode: 'worktree' }>;
type Change = { name: string; path: string; kind: string; fromPath?: string; conflict?: string };
export type ApplyOptions = { allowDelete?: boolean; threeWay?: boolean; detectRenames?: boolean };
const options = ['--no-optional-locks', '--literal-pathspecs', '-c', 'diff.relative=false'];
const diffBase = ['diff', '--no-ext-diff', '--no-textconv'];
const diff = [...diffBase, '--no-renames'];

function spawnGit(cwd: string, args: string[], input?: Buffer): Promise<{ status: number | null; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...options, ...args], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8') }));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

async function git(cwd: string, ...args: string[]) {
  const result = await spawnGit(cwd, args);
  if (result.status !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} exited with code ${result.status}`);
  return result.stdout.toString('utf8');
}
async function paths(cwd: string, ...args: string[]) {
  return (await git(cwd, ...args)).split('\0').filter(Boolean);
}

async function changed(work: Development, detectRenames = false) {
  const diffArgs = detectRenames ? [...diffBase, '-M'] : diff;
  const [entries, untracked, unmerged] = await Promise.all([
    paths(work.directory, ...diffArgs, '--name-status', '-z', work.baseSha, '--'),
    paths(work.directory, 'ls-files', '--others', '--exclude-standard', '-z'),
    paths(work.directory, 'ls-files', '--unmerged', '-z'),
  ]);
  const files = new Map<string, { kind: string; fromPath?: string }>();
  for (let i = 0; i < entries.length; ) {
    const rawStatus = entries[i++];
    if (detectRenames && rawStatus.startsWith('R')) {
      const fromPath = entries[i++];
      const toPath = entries[i++];
      if (toPath) files.set(toPath, { kind: 'R', fromPath });
    } else {
      const filePath = entries[i++];
      if (filePath) files.set(filePath, { kind: rawStatus });
    }
  }
  for (const path of untracked) files.set(path, { kind: files.has(path) ? 'T' : 'A' });
  for (const path of unmerged) files.set(path.slice(path.indexOf('\t') + 1), { kind: 'U' });
  return files;
}

export async function inspectMemberCommits(work: Development): Promise<string[]> {
  try {
    const out = await git(work.directory, 'log', '--oneline', `${work.baseSha}..HEAD`);
    return out.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

// 不跟随父目录符号链接，也不把嵌套仓库或子模块当普通文件复制。
function fileKind(root: string, path: string) {
  let dir = root;
  const parts = path.split('/');
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part);
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return 'missing';
    if (!stat.isDirectory() || lstatSync(join(dir, '.git'), { throwIfNoEntry: false })) return 'other';
  }
  const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
  return !stat ? 'missing' : stat.isFile() ? 'file' : 'other';
}

export async function inspectChanges(cwd: string, members: ReadonlyMap<string, Workspace>, applyOpts?: ApplyOptions) {
  const root = realpathSync(cwd);
  if (root !== realpathSync((await git(root, 'rev-parse', '--show-toplevel')).trimEnd())) throw new Error('请在主工作区仓库根目录操作');
  const entries = [...members].filter((entry): entry is [string, Development] => entry[1].mode === 'worktree');
  const worktrees = new Map<string, Development>(entries);
  const [unstaged, staged, perWorktree] = await Promise.all([
    paths(root, ...diff, '--name-only', '-z', 'HEAD', '--'),
    paths(root, ...diff, '--cached', '--name-only', '-z', 'HEAD', '--'),
    Promise.all(entries.map(async ([name, work]) => {
      await verifyWorkspace(work.directory, work);
      const [divergedList, fileMap] = await Promise.all([
        paths(root, ...diff, '--name-only', '-z', work.baseSha, 'HEAD', '--'),
        changed(work, Boolean(applyOpts?.detectRenames)),
      ]);
      return { name, work, diverged: new Set(divergedList), fileMap };
    })),
  ]);
  const changes: Change[] = [];
  const owners = new Map<string, string[]>();
  const dirty = new Set([...unstaged, ...staged]);
  for (const { name, work, diverged, fileMap } of perWorktree) {
    for (const [path, { kind, fromPath }] of fileMap) {
      const change: Change = { name, path, kind, ...(fromPath ? { fromPath } : {}) };
      changes.push(change);
      const names = owners.get(path) ?? [];
      names.push(name);
      owners.set(path, names);
      if (kind === 'D') {
        if (!applyOpts?.allowDelete) change.conflict = '删除仅提示';
        else if (dirty.has(path) || diverged.has(path) || fileKind(root, path) !== 'file')
          change.conflict = '主工作区与基线不一致或路径被占用';
      } else if (kind === 'R' && fromPath) {
        if (fileKind(work.directory, path) !== 'file') {
          change.conflict = '非普通文件或未解决冲突';
        } else if (
          dirty.has(fromPath) ||
          dirty.has(path) ||
          diverged.has(fromPath) ||
          diverged.has(path) ||
          fileKind(root, fromPath) !== 'file' ||
          fileKind(root, path) !== 'missing'
        ) {
          change.conflict = '主工作区与基线不一致或路径被占用';
        }
      } else if (!['A', 'M'].includes(kind) || fileKind(work.directory, path) !== 'file') {
        change.conflict = '非普通文件或未解决冲突';
      } else {
        const allowDiverged = Boolean(applyOpts?.threeWay && kind === 'M');
        if (dirty.has(path) || (!allowDiverged && diverged.has(path)) || fileKind(root, path) !== (kind === 'A' ? 'missing' : 'file'))
          change.conflict = '主工作区与基线不一致或路径被占用';
      }
    }
  }
  // 两个新增路径也可能互斥，例如 api 创建 config，web 创建 config/app.json。
  const byPath = new Map(changes.map(change => [change.path, change]));
  for (const change of changes) {
    const names = owners.get(change.path)!;
    if (names.length > 1) change.conflict = `多成员改动：${names.join('、')}`;
    for (let i = change.path.indexOf('/'); i !== -1; i = change.path.indexOf('/', i + 1)) {
      const parent = byPath.get(change.path.slice(0, i));
      if (!parent || parent.kind === 'D') continue;
      change.conflict ??= `路径冲突：${parent.name} 的 ${parent.path}`;
      parent.conflict ??= `路径冲突：${change.name} 的 ${change.path}`;
    }
  }
  return { root, worktrees, changes };
}

async function patchFor(work: Development, file: Change, detectRenames = false) {
  const baseArgs = detectRenames && file.kind === 'R' ? [...diffBase, '-M'] : diff;
  const args = [...baseArgs, '--binary', '--full-index', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'];
  const cwd = work.directory;
  if (file.kind === 'R' && file.fromPath) {
    const result = await spawnGit(cwd, [...args, work.baseSha, '--', file.fromPath, file.path]);
    if (result.status !== 0 || !result.stdout.length) throw new Error(`无法生成重命名差异：${file.fromPath} -> ${file.path} ${result.stderr}`);
    return result.stdout;
  }
  const untracked = file.kind === 'A' && !(await git(cwd, 'ls-files', '-z', '--', file.path));
  const result = await spawnGit(cwd, [...args, ...(untracked ? ['--no-index', '--', '/dev/null', file.path] : [work.baseSha, '--', file.path])]);
  if (result.status !== (untracked ? 1 : 0) || !result.stdout.length) throw new Error(`无法生成差异：${file.path} ${result.stderr}`);
  return result.stdout;
}

export async function previewChanges(view: Awaited<ReturnType<typeof inspectChanges>>, name: string, selected: string[], applyOpts?: ApplyOptions) {
  const work = view.worktrees.get(name);
  if (!work) throw new Error('请选择已绑定的独立工作树成员');
  if (!selected.length || new Set(selected).size !== selected.length) throw new Error('请选择不重复的文件路径');
  const files = selected.map(path => {
    const file = view.changes.find(c => c.name === name && c.path === path);
    if (!file) throw new Error(`不在当前变更清单中：${path}`);
    if (!['A', 'M', 'D', 'R'].includes(file.kind) || (file.kind !== 'D' && fileKind(work.directory, path) !== 'file'))
      throw new Error(`仅支持普通文件差异：${path}`);
    return file;
  });
  const patch = Buffer.concat(await Promise.all(files.map(file => patchFor(work, file, Boolean(applyOpts?.detectRenames)))));
  const conflict = files.find(file => file.conflict);
  let dryRunError: string | undefined;
  if (!conflict && !applyOpts?.threeWay) {
    const check = await spawnGit(view.root, ['apply', '--check', '--whitespace=nowarn', '-'], patch);
    if (check.status !== 0) {
      dryRunError = check.stderr.trim() || 'git apply --check 预检失败';
    }
  }
  const flags = {
    allowDelete: Boolean(applyOpts?.allowDelete),
    threeWay: Boolean(applyOpts?.threeWay),
    detectRenames: Boolean(applyOpts?.detectRenames),
  };
  // 绑定成员、目标、选项、明确选择和完整补丁，写入前重新生成，避免应用预览之后的新内容。
  const previewId = (conflict || dryRunError)
    ? undefined
    : createHash('sha256').update(JSON.stringify([view.root, work, selected, flags])).update(patch).digest('hex');
  return { files, patch, previewId, ...(dryRunError ? { dryRunError } : {}) };
}

export async function applyChanges(root: string, preview: Awaited<ReturnType<typeof previewChanges>>, previewId: string, applyOpts?: ApplyOptions) {
  const conflict = preview.files.find(file => file.conflict);
  if (conflict) throw new Error(`${conflict.path}：${conflict.conflict}`);
  if (preview.previewId !== previewId) throw new Error('预览已变化，请重新预览');
  const args = applyOpts?.threeWay ? ['apply', '--3way', '--whitespace=nowarn', '-'] : ['apply', '--whitespace=nowarn', '-'];
  const result = await spawnGit(root, args, preview.patch);
  if (result.status !== 0) {
    const detail = result.stderr.trim() || `git apply exited with code ${result.status}`;
    if (applyOpts?.threeWay) throw new Error(`3-way 合并存在冲突或失败：${detail}`);
    throw new Error(detail);
  }
}
