import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { type Factory, store, type Revision, type Task } from './controller.ts';
import { git, relativePath, snapshot, type Site } from './git.ts';
import { runProbe } from './verification.ts';

type Spec = { id: string; readOnly: boolean; dependsOn: string[]; script?: string };
type Unit = Spec & {
  repo: string;
  base: string;
  version: number;
  state: string;
  tree?: string;
  commit?: string;
  evidence?: string;
  joint?: string;
};
const valid = /^[0-9a-f-]{12}$/;
export function groupPlan(input: string) {
  const pending = new Map<string, Spec>();
  for (const token of input.trim().split(/\s+/)) {
    const match = /^(@?)([a-f0-9-]{12})(?::([a-f0-9,-]+)(?:=(.+))?)?$/.exec(token);
    if (!match) throw new Error('用法：group 上游ID 下游ID:上游ID=joint.mjs；只读仓以 @ID 声明');
    const [, prefix, id, deps, check] = match;
    const dependsOn = deps?.split(',') ?? [];
    if (pending.has(id) || new Set(dependsOn).size !== dependsOn.length)
      throw new Error('交付单元或依赖重复');
    if (prefix && deps) throw new Error('只读依赖不能指定交付步骤');
    const script = deps ? (check ?? 'joint.mjs') : undefined;
    if (script) relativePath(script);
    pending.set(id, { id, readOnly: !!prefix, dependsOn, script });
  }
  if (pending.size < 2 || ![...pending.values()].some((u) => !u.readOnly))
    throw new Error('需要至少两个仓，且至少一个主写仓');
  const sorted: Spec[] = [];
  while (pending.size) {
    const unit = [...pending.values()].find((u) =>
      u.dependsOn.every((dep) => sorted.some((s) => s.id === dep)),
    );
    if (!unit) throw new Error('依赖缺失或循环');
    sorted.push(unit);
    pending.delete(unit.id);
  }
  return sorted;
}

function load<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8'));
}
export class Group {
  readonly kind = 'group';
  id = randomUUID().slice(0, 12);
  phase = '待批准';
  reason?: string;
  units: Unit[];
  constructor(root: string, input: string) {
    const repos = new Set<string>();
    this.units = groupPlan(input).map((spec) => {
      const task = load<Task>(join(root, spec.id, 'task.json'));
      if (!task.site || task.id !== spec.id) throw new Error(`需要已选仓的单仓任务：${spec.id}`);
      const { repo, base } = task.site;
      if (repos.has(repo)) throw new Error(`同仓任务请合并：${repo}`);
      repos.add(repo);
      return { ...spec, repo, base, version: task.version, state: spec.readOnly ? '只读基线' : '待核实' };
    });
    mkdirSync(join(root, this.id), { mode: 0o700 });
    store(join(root, this.id, 'task.json'), this);
  }
  static resume(root: string, id: string) {
    if (!valid.test(id)) throw new Error('无效任务编号');
    const g = load<Group>(join(root, id, 'task.json'));
    if (g.kind !== 'group' || g.id !== id) throw new Error('不是跨仓任务');
    return g;
  }
}
export function groupStatus(g: Group) {
  return [
    `${g.id} · 跨仓 · ${g.phase}`,
    g.reason?.slice(0, 160),
    ...g.units.map(
      (u) => `${u.id} · ${basename(u.repo)} · ${u.state} · ${(u.commit ?? u.base).slice(0, 10)}`,
    ),
    g.phase === '已交付' ? '' : `/factory resume ${g.id} 核对逐仓权限及现场`,
  ]
    .filter(Boolean)
    .join('\n');
}

export function unitReview(unit: Unit, f: Factory) {
  const t = f.task;
  if (
    unit.base !== t.site.base ||
    unit.repo !== t.site.repo ||
    unit.id !== t.id ||
    (!unit.readOnly && t.version !== unit.version)
  )
    throw new Error(`${unit.id} 基线或方案已变化，请重新组单`);
  if (unit.readOnly) return;
  if (t.pending || t.currentResearch || !t.version) throw new Error(`${unit.id} 尚未完成设计`);
  const rev = f.revision();
  if (!rev.contract || rev.blockers.length) throw new Error(`${unit.id} 缺少单仓开工前提`);
  if (unit.script && rev.contract.files.includes(unit.script))
    throw new Error('组合检查不可同时作为产品可写文件');
  return rev;
}

function receipt(unit: Unit, f: Factory) {
  const r = load<Site & { tree: string; commit: string; version: number; evidence: string }>(
    join(f.dir, 'receipt.json'),
  );
  if (
    r.version !== unit.version ||
    r.repo !== unit.repo ||
    r.base !== unit.base ||
    r.commit !== f.task.delivery?.commit ||
    git(unit.repo, 'rev-parse', `${r.commit}^{tree}`).trim() !== r.tree
  )
    throw new Error(`${unit.id} 回执与实际提交不符`);
  Object.assign(unit, { commit: r.commit, tree: r.tree, evidence: r.evidence, state: '已交付' });
}

async function joint(dir: string, u: Unit, units: Unit[], jobs: Map<string, Factory>) {
  if (!u.script) return;
  const script = u.script;
  const downstream = jobs.get(u.id)!;
  const participants = [u, ...u.dependsOn.map((id) => units.find((p) => p.id === id)!)];
  const trees = participants.map((p) => ({ id: p.id, repo: p.repo, tree: p.tree }));
  const entry = git(u.repo, 'ls-tree', u.base, '--', script);
  if (!entry.startsWith('100')) throw new Error(`组合未验证：基线缺少普通文件 ${script}`);
  const key = {
    trees,
    script,
    blob: entry.split(/\s+/)[2],
    node: process.execPath,
    version: process.version,
    platform: process.platform,
    arch: process.arch,
  };
  if (u.joint) {
    const prev = load<{ key: unknown; pass: boolean }>(join(u.joint, 'result.json'));
    if (prev.pass && isDeepStrictEqual(key, prev.key)) return;
  }
  const folder = join(dir, 'joint', u.id, randomUUID());
  mkdirSync(folder, { recursive: true });
  const result = join(folder, 'result.json');
  store(result, { key, pass: false });
  u.joint = folder;
  const paths = trees.map(({ id, tree }, i) => ({ id, tree, dir: join(folder, String(i)) }));
  async function run(index: number): Promise<unknown> {
    if (index === paths.length)
      return runProbe(paths[0].dir, script, downstream.signal, join(folder, 'output.json'), [
        JSON.stringify(paths.slice(1)),
      ]);
    const p = paths[index];
    return snapshot(jobs.get(p.id)!.task.site, p.dir, p.tree!, () => run(index + 1));
  }
  let actual: unknown;
  try {
    if (git(u.repo, 'rev-parse', `${u.tree}:${script}`).trim() !== key.blob)
      throw new Error('组合检查已变化');
    actual = await run(0);
  } catch (error) {
    store(result, { key, pass: false, error: String(error) });
    throw new Error(`组合未验证：${String(error)}`, { cause: error });
  }
  store(result, { key, pass: actual === true, actual });
  if (actual !== true) throw new Error(`组合检查失败：${u.id} · ${folder}`);
}

export async function runGroup(
  root: string,
  g: Group,
  jobs: Map<string, Factory>,
  mode: 'verify' | 'deliver',
  progress: (text: string, action: 'start' | 'complete' | 'pause' | 'block') => void,
  displayed?: Map<string, Revision>,
) {
  const dir = join(root, g.id);
  const save = (phase: string, action: Parameters<typeof progress>[1] = 'complete') => {
    g.phase = phase;
    store(join(dir, 'task.json'), g);
    progress(`${g.id} · ${phase}`, action);
  };
  const commits = new Map<string, () => Promise<void>>();
  let current: Unit | undefined;
  delete g.reason;
  try {
    for (const u of g.units) unitReview(u, jobs.get(u.id)!);
    for (const u of g.units) {
      current = u;
      const f = jobs.get(u.id)!;
      f.signal.throwIfAborted();
      if (u.readOnly) {
        u.tree = git(u.repo, 'rev-parse', `${u.base}^{tree}`).trim();
        continue;
      }
      if (f.task.phase !== '已交付') {
        save(`独立验证 ${u.id}`, 'start');
        await f.approve(u.version, mode, displayed?.get(u.id), (tree, commit) => {
          u.tree = tree;
          u.state = '独立验证通过';
          u.evidence = f.task.evidence;
          commits.set(u.id, commit);
        });
      }
      if (f.task.phase === '已交付') receipt(u, f);
      save(`已核实 ${u.id}`);
    }
    for (const u of g.units) {
      current = u;
      if (!u.script) continue;
      save(`组合验证 ${u.id}`, 'start');
      await joint(dir, u, g.units, jobs);
      save(`组合验证通过 ${u.id}`);
    }
    if (mode === 'verify') {
      save('组合验证通过，未新增提交');
      return;
    }
    for (const u of g.units) {
      current = u;
      const submit = commits.get(u.id);
      if (!submit) continue;
      u.state = '待提交';
      save(`提交 ${u.id}`, 'start');
      await submit();
      receipt(u, jobs.get(u.id)!);
      save(`已提交 ${u.id}`);
      for (const dependent of g.units.filter((p) => p.id === u.id || p.dependsOn.includes(u.id))) {
        current = dependent;
        await joint(dir, dependent, g.units, jobs);
      }
    }
    store(join(dir, 'receipt.json'), { id: g.id, units: g.units });
    save('已交付');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const detail = message.startsWith('Command failed: git ') ? message.trim().split('\n').at(-1) : message;
    g.reason = `${current?.id ?? ''} ${detail}`;
    if (current && !current.readOnly && !current.commit) {
      const job = jobs.get(current.id)!;
      if (job.task.delivery?.commit) current.state = `已提交待复核 ${job.task.delivery.commit.slice(0, 10)}`;
      if (job.task.phase !== '已交付' && job.task.phase !== '阶段验证通过，未提交') {
        job.task.reason = message;
        job.save(job.signal.aborted ? '已暂停' : '阻塞');
      }
    }
    save(
      g.units.some((u) => u.commit)
        ? '部分完成'
        : current && jobs.get(current.id)?.signal.aborted
          ? '已暂停'
          : '阻塞',
      current && jobs.get(current.id)?.signal.aborted ? 'pause' : 'block',
    );
    throw error;
  }
}
