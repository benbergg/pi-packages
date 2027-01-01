import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { configFile, ContractSchema, decode, type Contract, type Edit } from './plan.ts';

export function git(dir: string, ...args: string[]) {
  return gitBytes(dir, ...args).toString('utf8');
}

export function gitBytes(dir: string, ...args: string[]) {
  return execFileSync('git', ['--literal-pathspecs', '-C', dir, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
}
export const head = (dir: string) => git(dir, 'rev-parse', 'HEAD').trim();
export const tree = (dir: string) => git(dir, 'write-tree').trim();
const split = (s: string) => s.split('\0').filter(Boolean);
export function changes(dir: string, base: string) {
  return [
    ...new Set([
      ...split(git(dir, 'diff', '--name-only', '--no-renames', '-z', base)),
      ...split(git(dir, 'ls-files', '--others', '--exclude-standard', '-z')),
    ]),
  ];
}

export function relativePath(path: string) {
  if (
    isAbsolute(path) ||
    /[\\\x00-\x1f]/.test(path) ||
    path.split('/').some((p) => !p || ['.', '..', '.git'].includes(p.toLowerCase()))
  ) {
    throw new Error(`非法相对路径：${path}`);
  }
}
export function checkedPath(root: string, path: string, allowed: string[]) {
  relativePath(path);
  if (!allowed.includes(path) || path === configFile) throw new Error(`未授权路径：${path}`);
  let target = realpathSync(root);
  for (const piece of path.split('/')) {
    target = join(target, piece);
    const st = lstatSync(target, { throwIfNoEntry: false });
    if (st?.isSymbolicLink() || (st?.isFile() && st.nlink > 1)) throw new Error(`不允许链接：${path}`);
  }
  return target;
}
export type Scope = { read: string[]; send: string[] };
export const fullScope: Scope = { read: ['.'], send: ['.'] };

export function permitted(scope: Scope, path: string) {
  const covers = (p: string) => p === '.' || path === p || path.startsWith(`${p}/`);
  return (
    scope.read.some(covers) &&
    scope.send.some(covers) &&
    !/(^|\/)(\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|credentials(?:\..*)?|secrets?(?:\..*)?|id_(rsa|ed25519)|.*\.(log|pem|key|p12|pfx))($|\/)/i.test(
      path,
    )
  );
}

export function requireScope(scope: Scope, paths: Iterable<string>) {
  for (const path of paths) {
    relativePath(path);
    if (!permitted(scope, path)) throw new Error(`未授权读取或外发：${path}。请调整范围或仅保留设计`);
  }
}

export function readConfig(repo: string, base: string) {
  const entry = git(repo, 'ls-tree', base, '--', configFile);
  if (!entry) return undefined;
  if (!entry.startsWith('100')) throw new Error(`${configFile} 必须是普通文件`);
  try {
    return decode(ContractSchema, git(repo, 'show', `${base}:${configFile}`));
  } catch (error) {
    throw new Error(`${configFile} 无效：${String(error)}`);
  }
}

export function readBase(repo: string, base: string, scope = fullScope) {
  const files = new Set(split(git(repo, 'ls-tree', '-rz', '--name-only', base)));
  const contract = readConfig(repo, base);
  const blockers: string[] = [];
  const sources: Record<string, string | null> = {};
  if (contract) {
    const ids = new Set<string>();
    const inputs = [...(contract.context ?? []), ...contract.probes.map((p) => p.script)];
    if (contract.vortex) inputs.push(contract.vortex.script);
    const paths = new Set([...contract.files, ...inputs]);
    requireScope(scope, [...paths, configFile]);
    for (const path of paths) {
      if (path === configFile || (inputs.includes(path) && contract.files.includes(path)))
        throw new Error(`检查或上下文文件不能同时可写：${path}`);
      if (files.has(path) && !git(repo, 'ls-tree', base, '--', path).startsWith('100'))
        throw new Error(`不是普通文件：${path}`);
      if (inputs.includes(path) && !files.has(path)) blockers.push(`基线缺少 ${path}`);
      sources[path] = files.has(path) ? git(repo, 'show', `${base}:${path}`) : null;
    }
    for (const p of contract.probes) {
      if (ids.has(p.id)) throw new Error(`检查编号重复：${p.id}`);
      ids.add(p.id);
    }
  }
  return { contract, blockers, sources: JSON.stringify(sources) };
}

export interface Site {
  repo: string;
  base: string;
  work: string;
  branch: string;
}
export interface Intent {
  parent: string;
  tree: string;
  commit?: string;
}

export function checkSite(site: Site) {
  const { repo, work, branch } = site;
  const common = (dir: string) =>
    realpathSync(git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim());
  if (
    realpathSync(git(work, 'rev-parse', '--show-toplevel').trim()) !== realpathSync(work) ||
    common(work) !== common(repo) ||
    git(work, 'symbolic-ref', 'HEAD').trim() !== `refs/heads/${branch}`
  )
    throw new Error('工作树归属不匹配');
}
export function prepare(site: Site, recovering: boolean) {
  const { work, repo, branch, base } = site;
  if (existsSync(work)) {
    if (!recovering) throw new Error('工作树路径已存在');
  } else {
    if (git(repo, 'branch', '--list', branch).trim()) {
      if (!recovering || git(repo, 'rev-parse', `refs/heads/${branch}`).trim() !== base)
        throw new Error('分支已存在，不能接管');
      // No --force: Git refuses a branch already checked out elsewhere.
      git(repo, 'worktree', 'add', work, branch);
    } else git(repo, 'worktree', 'add', '-b', branch, work, base);
  }
  checkSite(site);
}

export function apply(root: string, contract: Contract, edits: Edit[]) {
  const pending = new Map<string, string>();
  for (const { path, oldText, newText } of edits) {
    const file = checkedPath(root, path, contract.files);
    const current = pending.get(file) ?? (existsSync(file) ? readFileSync(file, 'utf8') : undefined);
    if (current === undefined && oldText === '') pending.set(file, newText);
    else {
      if (!oldText || current === undefined || current.split(oldText).length !== 2)
        throw new Error(`补丁未唯一匹配：${path}`);
      pending.set(
        file,
        current.replace(oldText, () => newText),
      );
    }
  }
  for (const [file, text] of pending) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
}

export function stage(site: Site, contract: Contract) {
  const { work, base } = site;
  checkSite(site);
  if (head(work) !== base) throw new Error('任务分支已移动');
  const paths = changes(work, base);
  if (!paths.length) throw new Error('没有可交付的改动');
  for (const path of paths) checkedPath(work, path, contract.files);
  git(work, 'add', '--', ...paths);
  if (git(work, 'diff', '--name-only') || git(work, 'ls-files', '--others', '--exclude-standard'))
    throw new Error('存在未暂存改动');
  return tree(work);
}

// Only disposable checkouts are removed. The user's repo and the task worktree are retained.
export async function snapshot<T>(
  site: Site,
  dir: string,
  candidate: string,
  run: (dir: string) => Promise<T>,
) {
  return checkout(site, dir, candidate, async () => {
    const result = await run(dir);
    if (
      tree(dir) !== candidate ||
      git(dir, 'diff', '--name-only') ||
      git(dir, 'ls-files', '--others', '--exclude-standard')
    ) {
      throw new Error('检查改写了受测工作树，证据无效');
    }
    return result;
  });
}

export async function checkout<T>(
  site: Site,
  dir: string,
  candidate: string,
  run: (dir: string) => Promise<T>,
) {
  git(site.repo, 'worktree', 'add', '--detach', dir, site.base);
  try {
    git(dir, 'read-tree', '--reset', '-u', candidate);
    return await run(dir);
  } finally {
    git(site.repo, 'worktree', 'remove', '--force', dir);
  }
}

export function reconcile(site: Site, intent: Intent) {
  checkSite(site);
  const actual = head(site.work);
  if (intent.commit && actual !== intent.commit) throw new Error('已记录的提交与现场不符');
  if (actual === intent.parent) return undefined;
  if (git(site.work, 'show', '-s', '--format=%P', actual).trim() !== intent.parent)
    throw new Error('分支历史不匹配');
  return { commit: actual, tree: git(site.work, 'rev-parse', 'HEAD^{tree}').trim() };
}
