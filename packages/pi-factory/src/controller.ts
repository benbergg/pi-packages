import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import {
  apply,
  changes,
  checkedPath,
  git,
  head,
  prepare,
  readBase,
  reconcile,
  snapshot,
  stage,
  type Intent,
  type Site,
} from './git.ts';
import {
  configFile,
  draft,
  inspect,
  order,
  propose,
  type Ask,
  type Contract,
  type Plan,
  type Role,
} from './plan.ts';
import { measure } from './verification.ts';
import { proposal, trial } from './experiment.ts';
import type { Settings } from './vortex.ts';

export type Mode = 'design' | 'verify' | 'deliver';
export interface Revision {
  version: number;
  goal: string;
  plan: Plan;
  blockers: string[];
  local: string[];
  contract?: Contract;
}
interface Task {
  id: string;
  site: Site;
  version: number;
  model: string;
  phase: string;
  reason?: string;
  used: number;
  budget: number;
  prepared: boolean;
  baseline?: string;
  done: string[];
  attempt: number;
  feedback?: string;
  checking?: string;
  experiment?: { round: number; best: string; incomplete: boolean; feedback?: string };
  failed?: string[];
  approval?: { version: number; mode: Mode };
  delivery?: Intent;
  evidence?: string;
  current?: string;
  pending?: { goal: string; expected?: unknown[] };
}
export interface Host {
  ask: (role: Role, prompt: string, signal: AbortSignal, charge: () => void) => Promise<string>;
  confirm: (check: string, tree: string, evidence: string, signal: AbortSignal) => Promise<boolean>;
  progress: (message: string) => void;
}
function store(path: string, value: unknown) {
  writeFileSync(`${path}.tmp`, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}
function load<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function related(local: string[], contract: Contract) {
  const inputs = new Set([
    configFile,
    ...contract.files,
    ...(contract.context ?? []),
    ...contract.probes.map((p) => p.script),
    ...(contract.vortex ? [contract.vortex.script] : []),
  ]);
  return local.some((path) => inputs.has(path));
}

export class Factory {
  dir: string;
  task: Task;
  host: Host;
  signal: AbortSignal;
  finalTrialUsed = false;

  constructor(
    root: string,
    repo: string,
    model: string,
    host: Host,
    signal: AbortSignal,
    id = randomUUID().slice(0, 12),
  ) {
    if (!/^[0-9a-f-]{12}$/.test(id)) throw new Error('无效任务编号');
    this.dir = join(root, id);
    this.host = host;
    this.signal = signal;
    const file = join(this.dir, 'task.json');
    if (existsSync(file)) {
      this.task = load<Task>(file);
      if (this.task.site.repo !== repo || this.task.model !== model)
        throw new Error('请在原仓库使用原模型恢复');
    } else {
      const base = head(repo);
      const { contract } = readBase(repo, base);
      this.task = {
        id,
        version: 0,
        phase: '待调研',
        model,
        used: 0,
        budget: contract?.budget ?? 6,
        site: { repo, base, work: join(this.dir, 'work'), branch: `fix/factory-${id}` },
        done: [],
        prepared: false,
        attempt: 0,
      };
    }
  }

  save(phase = this.task.phase) {
    this.task.phase = phase;
    store(join(this.dir, 'task.json'), this.task);
    this.host.progress(this.status());
  }
  status() {
    const t = this.task;
    return (
      `${t.id} · ${t.phase} · v${t.version} · ${t.used}/${t.budget} 次请求` +
      (t.current ? ` · ${t.current}` : '') +
      (t.reason ? `\n${t.reason}` : '') +
      (t.delivery?.commit ? `\n${t.site.branch} @ ${t.delivery.commit}` : '') +
      (t.evidence ? `\n证据：${t.evidence}` : '')
    );
  }
  ask: Ask = (role, prompt) =>
    this.host.ask(role, prompt, this.signal, () => {
      this.signal.throwIfAborted();
      if (this.task.used >= this.task.budget) throw new Error('模型请求额度已用尽');
      this.task.used++;
      this.save();
    });
  revision(): Revision {
    return load(join(this.dir, `review-${this.task.version}.json`));
  }

  async design(goal: string, expected?: unknown[]) {
    const t = this.task;
    if (t.delivery) throw new Error('存在提交记录，先核实提交状态');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (t.phase === '已交付') throw new Error('任务已交付');
    t.pending = { goal, expected };
    delete t.approval;
    delete t.reason;
    this.save('设计与反查');
    const { repo, base } = t.site;
    const { contract, blockers, sources } = readBase(repo, base);
    const local = changes(repo, base);
    if (expected && contract) {
      if (!Array.isArray(expected) || expected.length !== contract.probes.length)
        throw new Error('需为每个检查提供一个预期结果');
      contract.probes.forEach((p, i) => {
        p.expected = expected[i];
      });
    }
    if (contract?.vortex && contract.probes.some((p) => !isDeepStrictEqual(p.before, p.expected)))
      blockers.push('性能任务必须保持功能判据不变');
    if (
      contract &&
      !contract.vortex &&
      !contract.probes.some((p) => !isDeepStrictEqual(p.before, p.expected))
    )
      blockers.push('缺少能在基线复现的差异');
    if (contract && related(local, contract)) {
      blockers.push('任务相关文件存在本地差异；如需续做，请先提供包含目标改动的基线并重新建任务');
    }
    const { plan, omissions } = await draft(this.ask, goal, sources, contract);
    this.signal.throwIfAborted();
    const rev: Revision = {
      version: t.version + 1,
      goal,
      plan,
      contract,
      local,
      blockers: [...blockers, ...omissions, ...plan.questions],
    };
    store(join(this.dir, `review-${rev.version}.json`), rev);
    t.version = rev.version;
    delete t.pending;
    t.done = [];
    delete t.failed;
    t.attempt = 0;
    delete t.checking;
    delete t.experiment;
    delete t.baseline;
    delete t.feedback;
    delete t.current;
    delete t.evidence;
    this.save('待对齐');
    return rev;
  }

  async approve(version: number, mode: Mode) {
    const t = this.task;
    const disk = load<Task>(join(this.dir, 'task.json'));
    if (
      disk.pending ||
      !version ||
      disk.version !== version ||
      t.version !== version ||
      disk.phase !== t.phase ||
      disk.used !== t.used
    )
      throw new Error('评审已过期');
    const rev = this.revision();
    if (rev.version !== version || t.phase === '已交付' || t.phase === '设计与反查')
      throw new Error('版本不可执行');
    this.signal.throwIfAborted();
    if (mode === 'design') {
      delete t.approval;
      this.save('仅确认设计');
      return;
    }
    const c = rev.contract;
    if (!c || rev.blockers.length) throw new Error('缺少开工前提');
    const steps = order(rev.plan, c);
    const { site } = t;
    const local = changes(site.repo, site.base);
    if (related(local, c)) throw new Error('批准前本地相关文件已变化');
    if (t.delivery && mode !== 'deliver') throw new Error('已有提交意图，请核对提交状态');
    this.finalTrialUsed = false;
    t.approval = { version, mode };
    delete t.reason;
    const recovering = t.prepared;
    if (!recovering && (existsSync(site.work) || git(site.repo, 'branch', '--list', site.branch).trim()))
      throw new Error('工作树或分支已存在，不能接管');
    t.prepared = true;
    this.save('准备');
    prepare(site, recovering);
    store(join(this.dir, 'plan.json'), { version, steps });
    if (t.delivery) {
      const actual = reconcile(site, t.delivery);
      if (actual) return this.recordCommit(actual, rev, c);
      if (stage(site, c) !== t.delivery.tree) throw new Error('待提交内容变化，请核实现场');
      delete t.delivery;
    }
    if (head(site.work) !== site.base) throw new Error('工作分支偏离基线');
    if (!t.baseline) {
      const baseTree = git(site.work, 'rev-parse', 'HEAD^{tree}').trim();
      const result = await this.verify(baseTree, c.probes, 'before');
      if (!result.every((r) => r.pass)) throw new Error('基线未复现约定行为，停止实施');
      t.baseline = t.evidence;
      this.save('基线已复现');
    }
    if (c.vortex) await this.optimize(rev, c, c.vortex);
    else await this.implement(rev, c, steps);
    const candidate = stage(site, c);
    await this.finalChecks(rev, c, candidate);
    if (stage(site, c) !== candidate) throw new Error('候选已变化');
    if (mode === 'verify') {
      this.save('阶段验证通过，未提交');
      return;
    }
    this.signal.throwIfAborted();
    t.delivery = { parent: site.base, tree: candidate };
    this.save('提交');
    git(
      site.work,
      'commit',
      '-m',
      `${c.vortex ? 'perf' : 'fix'}: ${rev.plan.subject.split('\n')[0].slice(0, 46)}`,
    );
    const actual = reconcile(site, t.delivery);
    if (!actual) throw new Error('未生成提交');
    await this.recordCommit(actual, rev, c);
  }

  async implement(rev: Revision, c: Contract, steps: Plan['steps']) {
    const t = this.task;
    const { site } = t;
    // Re-check completed dependencies on resume; an interrupted worktree is not an immutable snapshot.
    if (t.done.length && !t.delivery) {
      const previous = steps.filter((s) => t.done.includes(s.id));
      const results = await this.verify(
        stage(site, c),
        c.probes.filter((p) => previous.some((s) => s.checks.includes(p.id))),
        'expected',
      );
      t.done = [];
      for (const step of previous) {
        if (
          step.dependsOn.every((id) => t.done.includes(id)) &&
          step.checks.every((id) => results.some((r) => r.id === id && r.pass))
        )
          t.done.push(step.id);
      }
    }
    for (const step of steps) {
      if (t.done.includes(step.id) || t.failed?.includes(step.id)) continue;
      if (!step.dependsOn.every((id) => t.done.includes(id))) continue;
      t.current = step.id;
      this.save('实施');
      const checks = c.probes.filter((p) => step.checks.includes(p.id));
      // Resume an interrupted edit by observing the current tree before asking for another patch.
      if (changes(site.work, site.base).length) {
        const existing = await this.verify(stage(site, c), checks, 'expected');
        if (existing.every((r) => r.pass)) {
          this.complete(step.id);
          continue;
        }
        if (t.checking === step.id && !this.retry(step.id, existing)) continue;
      }
      while (true) {
        const sources = Object.fromEntries(
          [...step.files, ...(c.context ?? [])].map((p) => {
            const file = checkedPath(site.work, p, [...step.files, ...(c.context ?? [])]);
            return [p, existsSync(file) ? readFileSync(file, 'utf8') : null];
          }),
        );
        const edits = await propose(this.ask, step, {
          goal: rev.goal,
          design: rev.plan.design,
          checks,
          sources,
          feedback: t.feedback,
        });
        this.signal.throwIfAborted();
        apply(site.work, c, edits);
        t.checking = step.id;
        const results = await this.verify(stage(site, c), checks, 'expected');
        if (results.every((r) => r.pass)) break;
        if (!this.retry(step.id, results)) break;
      }
      if (!t.failed?.includes(step.id)) this.complete(step.id);
    }
    if (t.done.length !== steps.length) {
      throw new Error(
        `未完成：${steps
          .filter((s) => !t.done.includes(s.id))
          .map((s) => s.id)
          .join('、')}。补修未取得进展或已达限额，不能交付`,
      );
    }
  }

  async optimize(rev: Revision, c: Contract, config: Settings) {
    const t = this.task,
      { site } = t;
    const base = git(site.repo, 'rev-parse', `${site.base}^{tree}`).trim();
    const state: NonNullable<Task['experiment']> = (t.experiment ??= {
      round: 0,
      best: base,
      incomplete: false,
    });
    while (state.round < config.rounds && t.used + 1 < t.budget) {
      this.signal.throwIfAborted();
      const dir = join(this.dir, 'experiments', `v${rev.version}`, String(++state.round));
      mkdirSync(dir, { recursive: true });
      const previouslyIncomplete = state.incomplete;
      state.incomplete = true;
      this.save(`实验 ${state.round}/${config.rounds}`);
      const candidate = await proposal(
        site,
        c,
        rev.plan,
        rev.goal,
        this.ask,
        state.best,
        dir,
        state.feedback,
        this.signal,
      );
      const checks = await this.verify(candidate, c.probes, 'expected');
      const verdict = checks.every((r) => r.pass)
        ? await trial(site, config, state.best, candidate, dir, this.signal)
        : { status: 'rejected', reason: '功能检查失败' };
      state.feedback = JSON.stringify({ verdict, diff: git(site.repo, 'diff', state.best, candidate) });
      state.incomplete = previouslyIncomplete || verdict.status === 'unverified';
      if (verdict.status === 'accepted') state.best = candidate;
      this.save(`实验 ${state.round}：${verdict.reason}`);
    }
    if (state.best === base) throw new Error(!state.round || state.incomplete ? '实验未验证' : '实验未达标');
    if (changes(site.work, site.base).length) {
      if (stage(site, c) !== state.best) throw new Error('实验工作树已变化');
    } else {
      const paths = git(site.repo, 'diff', '--name-only', '--no-renames', '-z', base, state.best)
        .split('\0')
        .filter(Boolean);
      for (const path of paths) checkedPath(site.work, path, c.files);
      git(site.work, 'restore', '--source', state.best, '--worktree', '--', ...paths);
    }
    if (stage(site, c) !== state.best) throw new Error('实验候选不匹配');
  }

  retry(id: string, results: Awaited<ReturnType<typeof measure>>) {
    const t = this.task;
    delete t.checking;
    const feedback = JSON.stringify(
      results.filter((r) => !r.pass).map(({ id, actual, expected }) => ({ id, actual, expected })),
    );
    if (t.attempt >= 2 || t.feedback === feedback) {
      (t.failed ??= []).push(id);
      delete t.current;
      delete t.feedback;
      t.attempt = 0;
      this.save('补修停止');
      return false;
    }
    t.feedback = feedback;
    t.attempt++;
    this.save('补修');
    return true;
  }

  complete(id: string) {
    delete this.task.checking;
    this.task.done.push(id);
    delete this.task.current;
    delete this.task.feedback;
    this.task.attempt = 0;
    this.save('局部验证通过');
  }

  async verify(candidate: string, checks: Contract['probes'], phase: 'before' | 'expected') {
    const t = this.task;
    const folder = join(this.dir, 'evidence', `v${t.version}`, candidate, randomUUID());
    mkdirSync(folder, { recursive: true });
    t.evidence = folder;
    this.save(phase === 'before' ? '基线复现' : '验证');
    try {
      const results = await snapshot(t.site, join(folder, 'checkout'), candidate, (dir) =>
        measure(dir, checks, phase, this.signal, folder),
      );
      store(join(folder, 'result.json'), { phase, candidate, results });
      return results;
    } catch (error) {
      store(join(folder, 'result.json'), {
        phase,
        candidate,
        status: this.signal.aborted ? 'aborted' : 'unverified',
        reason: String(error),
      });
      throw error;
    }
  }

  async finalChecks(rev: Revision, c: Contract, candidate: string) {
    const t = this.task;
    const results = await this.verify(candidate, c.probes, 'expected');
    if (results.some((r) => !r.pass)) throw new Error('最终候选未通过全部检查');
    const folder = t.evidence!;
    if (c.vortex) {
      const base = git(t.site.repo, 'rev-parse', `${t.site.base}^{tree}`).trim();
      if (this.finalTrialUsed) throw new Error('提交树已变，本次复验额度已用完，请重新批准复验');
      this.finalTrialUsed = true;
      const result = await trial(t.site, c.vortex, base, candidate, folder, this.signal);
      if (result.status !== 'accepted') throw new Error(`实验最终复验 ${result.status}：${result.reason}`);
    }
    this.save('独立复核');
    const diff = git(t.site.work, 'diff', t.site.base, candidate);
    const review = await inspect(this.ask, { goal: rev.goal, plan: rev.plan, diff, results });
    store(join(folder, 'review.json'), review);
    if (review.findings.length) throw new Error(`存在待核实反例：${JSON.stringify(review.findings)}`);
    for (const [index, check] of (c.manual ?? []).entries()) {
      const approved = await this.host.confirm(check, candidate, folder, this.signal);
      store(join(folder, `manual-${index}.json`), { check, candidate, version: rev.version, approved });
      if (!approved) throw new Error(`未确认：${check}`);
    }
    this.signal.throwIfAborted();
  }

  async recordCommit(actual: { commit: string; tree: string }, rev: Revision, c: Contract) {
    const t = this.task;
    const intent = t.delivery!;
    intent.commit = actual.commit;
    if (actual.tree !== intent.tree) {
      this.save('提交树变化，待复核');
      const paths = git(t.site.repo, 'diff', '--no-renames', '--name-only', '-z', t.site.base, actual.commit)
        .split('\0')
        .filter(Boolean);
      if (paths.some((p) => !c.files.includes(p))) throw new Error('提交包含范围外改动');
      await this.finalChecks(rev, c, actual.tree);
      if (reconcile(t.site, intent)?.tree !== actual.tree) throw new Error('复核期间提交已变化');
    }
    store(join(this.dir, 'receipt.json'), {
      ...actual,
      ...t.site,
      version: rev.version,
      evidence: t.evidence,
      baseline: t.baseline,
    });
    this.save('已交付');
  }
}
