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
  fullScope,
  permitted,
  readConfig,
  requireScope,
  type Scope,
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
  inferredContract,
  projectInputs,
  order,
  propose,
  type Ask,
  type Contract,
  type Plan,
  type Role,
  type Checkpoint,
  type Study,
  type Purpose,
  type Selection,
} from './plan.ts';
import { measure } from './verification.ts';
import type { ProgressEvent } from './progress.ts';
import { investigate, type Inquiry } from './research.ts';
import { directorMinimum, runResearch, type DirectorState } from './director.ts';
import { recoverTeam } from './assignments.ts';
import type { Assignment, Crew } from './experts.ts';
import { consult, panelMinimum, type Panel, type PanelHost, type PanelResult } from './experts.ts';
import { proposal, trial } from './experiment.ts';
import type { Settings } from './vortex.ts';

export type Mode = 'design' | 'verify' | 'deliver';
export interface Revision {
  version: number;
  base?: string;
  runtime?: { node: string; version: string };
  goal: string;
  plan: Plan;
  blockers: string[];
  local: string[];
  contract?: Contract;
  sources?: string[];
  supplementalSources?: string[];
  experts?: PanelResult;
}
export interface Intake {
  id: string;
  goal: string;
  phase: '待选仓' | '已暂停' | '阻塞';
  reason?: string;
  used?: number;
  requests?: Task['requests'];
  budget?: number;
  selected?: { repo: string; base: string; route: Selection };
  previous?: string;
}
export interface Task {
  goal?: string;
  intent?: Purpose;
  currentResearch?: string;
  originalGoal?: string;
  previous?: string;
  scope?: Scope;
  id: string;
  site: Site;
  version: number;
  model: string;
  panel?: Panel;
  requests?: { model: string; api?: string; role: string; member?: string; attempt?: string }[];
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
  experiment?: {
    round: number;
    best: string;
    incomplete: boolean;
    feedback?: string;
    baselineOps?: number;
    reached?: boolean;
  };
  failed?: string[];
  approval?: { version: number; mode: Mode };
  delivery?: Intent;
  evidence?: string;
  current?: string;
  pending?: {
    goal: string;
    expected?: unknown[];
    evidence?: { scope: Scope; paths: string[] };
    experts?: PanelResult & { scope: Scope };
    scope?: Scope;
    inquiry?: Inquiry;
    director?: DirectorState;
    draft?: Checkpoint;
    audited?: Study;
    extra?: Inquiry;
    supplemented?: boolean;
    dispute?: NonNullable<Study['audit']['dispute']> | '已质疑';
  };
}
export type Pending = NonNullable<Task['pending']>;
export type ResearchFile = Study & { pending: Pending; reason?: string; base: string; scope: Scope };
export function purpose(t: Task): Purpose | undefined {
  if (t.intent) return t.intent;
  if (t.version || t.prepared || t.delivery) return 'delivery';
  const goal = t.pending?.goal ?? t.goal ?? '';
  if (
    /规划|调研|研究|路线图|分析|roadmap|research/i.test(goal) &&
    !/并实施|并开发|并实现|提交代码/.test(goal)
  )
    return 'research';
  if (/修复|实现|开发|交付|fix\b/i.test(goal)) return 'delivery';
}
export function reusable(p: Pending, scope: Scope, panel?: Panel): Pending {
  const same =
    isDeepStrictEqual(scope, p.scope ?? p.evidence?.scope ?? p.experts?.scope) &&
    isDeepStrictEqual(panel, p.experts?.panel);
  if (same) {
    if (p.director?.team) recoverTeam(p.director.team);
    return p;
  }
  const paths = p.evidence?.paths.filter((path) => permitted(scope, path));
  return {
    goal: p.goal,
    expected: p.expected,
    director: p.director && !panel ? { paths: [],
      team: p.director.team && { ...p.director.team, jobs: [] } } : undefined,
    supplemented: p.supplemented || !!p.extra,
    evidence: paths?.length ? { scope, paths } : undefined,
  };
}
export function minimumRequests(intent: Purpose, configured: boolean, panel?: Panel, p?: Pending) {
  const delivery = intent === 'delivery';
  if (!delivery && p?.director) return directorMinimum(p.director);
  if (
    !delivery &&
    panel &&
    p?.audited?.audit.dispute &&
    !p.audited.audit.evidenceRequests.length &&
    !p.dispute
  )
    return 4;
  if (p?.extra || p?.audited?.audit.evidenceRequests.length) {
    if (p.extra?.inFlight) return 0;
    const updates = panel ? (delivery ? 4 : (p.audited?.audit.reassess?.length ?? 2)) : 0;
    return (p.extra?.complete ? 0 : 2 - (p.extra?.rounds ?? 0)) + updates + 2 + (delivery ? 2 : 0);
  }
  return panelMinimum(
    configured,
    !!p?.evidence,
    p?.experts?.reports,
    delivery,
    !!p?.draft?.candidate,
    !!panel,
    delivery || (!!p?.dispute && p.dispute !== '已质疑'),
  );
}
export interface Host {
  event?: (event: ProgressEvent) => void;
  panel?: PanelHost;
  crew?: Crew;
  api?: string;
  ask: (role: Role, prompt: string, signal: AbortSignal, charge: () => void) => Promise<string>;
  confirm: (check: string, tree: string, evidence: string, signal: AbortSignal) => Promise<boolean>;
  progress: (message: string) => void;
}
export function store(path: string, value: unknown) {
  writeFileSync(`${path}.tmp`, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}
function load<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function related(local: string[], contract: Contract) {
  const inputs = new Set([configFile, ...projectInputs(contract)]);
  return local.some((path) => inputs.has(path));
}

export class Factory {
  dir: string;
  task: Task;
  host: Host;
  signal: AbortSignal;
  finalTrialUsed = false;
  readonly research?: {
    scope: Scope;
    base: string;
    budget: number;
    previous?: string;
    panel?: Panel;
    intent?: Purpose;
  };

  constructor(
    root: string,
    repo: string,
    model: string,
    host: Host,
    signal: AbortSignal,
    id = randomUUID().slice(0, 12),
    research?: Factory['research'],
  ) {
    if (!/^[0-9a-f-]{12}$/.test(id)) throw new Error('无效任务编号');
    this.dir = join(root, id);
    this.host = host;
    this.signal = signal;
    this.research = research;
    const file = join(this.dir, 'task.json');
    const saved = existsSync(file) ? load<Task | Intake>(file) : undefined;
    if (saved && 'site' in saved) {
      this.task = saved;
      if (
        saved.site.repo !== repo ||
        saved.model !== model ||
        (research && saved.site.base !== research.base)
      )
        throw new Error('请在原仓库使用原模型恢复');
      if (research) {
        if (saved.pending) saved.pending = reusable(saved.pending, research.scope, research.panel);
        saved.intent = research.intent ?? purpose(saved) ?? 'delivery';
        saved.panel = research.panel;
        saved.scope = research.scope;
        saved.budget = research.budget;
      }
    } else {
      const base = research?.base ?? head(repo);
      const contract = readConfig(repo, base);
      this.task = {
        id,
        version: 0,
        phase: '待调研',
        model,
        intent: research?.intent,
        used: saved?.used ?? 0,
        requests: saved?.requests,
        budget: research?.budget ?? contract?.budget ?? 6,
        scope: research?.scope,
        panel: research?.panel,
        previous: research?.previous,
        site: { repo, base, work: join(this.dir, 'work'), branch: `fix/factory-${id}` },
        done: [],
        prepared: false,
        attempt: 0,
      };
    }
  }

  emit(
    stage: ProgressEvent['stage'],
    action: ProgressEvent['action'],
    summary: string,
    extra: Partial<ProgressEvent> = {},
  ) {
    this.host.event?.({ stage, action, summary, at: new Date().toISOString(), ...extra });
  }
  save(phase = this.task.phase) {
    const changed = this.task.phase !== phase;
    this.task.phase = phase;
    store(join(this.dir, 'task.json'), this.task);
    this.host.progress(
      `${this.task.used}/${this.task.budget} 次 · ${this.task.id} · ${phase}${this.task.current ? ' · ' + this.task.current : ''}`,
    );
    if (changed)
      this.emit('task', phase === '阻塞' ? 'block' : phase === '已暂停' ? 'pause' : 'complete', phase);
  }
  status() {
    const t = this.task;
    const last = t.requests?.at(-1);
    const stage =
      t.phase === '设计与反查' && last?.member && t.pending?.experts
        ? `专家 ${last.member} ${last.role === 'proposal' ? '独立提案' : '交叉质疑'} ${Object.keys(t.pending.experts.reports).filter((k) => k.startsWith(last.role + ':')).length}/2`
        : t.phase;
    return (
      `${t.id} · ${stage} · v${t.version} · ${t.used}/${t.budget} 次请求` +
      (t.current ? ` · ${t.current}` : '') +
      (t.reason ? `\n${t.reason}` : '') +
      (t.delivery?.commit ? `\n${t.site.branch} @ ${t.delivery.commit}` : '') +
      (t.evidence ? `\n证据：${t.evidence}` : '')
    );
  }
  researchProgress(summary: string, job?: Assignment) {
    this.emit('research', 'read', summary, job ? {
      assignment: { taskId: job.taskId, attempt: job.attempt, model: job.model, status: job.status,
        used: job.used, maxRequests: job.maxRequests },
    } : {});
  }
  charge(role: string, member?: 'A' | 'B', attempt?: string, job?: Assignment) {
    this.signal.throwIfAborted();
    const t = this.task;
    const reserved = this.research && t.intent !== 'research' && role !== 'review' ? 1 : 0;
    if (t.used >= t.budget - reserved)
      throw new Error(reserved ? '剩余额度已预留给复验，请恢复后调整上限' : '模型请求额度已用尽');
    const model = job?.model ?? (member === 'B' ? t.panel!.second : t.model);
    const extra = t.pending?.extra;
    if (extra && !extra.complete && role === 'design') extra.inFlight = true;
    (t.requests ??= []).push({ model, api: this.host.api, role, member: job?.taskId ?? member,
      attempt: job ? String(job.attempt) : attempt });
    t.used++;
    this.save();
    if (job) this.researchProgress(`${job.taskId}#${job.attempt} · ${model} · ${job.used}/${job.maxRequests}`, job);
  }
  ask: Ask = async (role, prompt) => {
    const stage =
      role === 'challenge'
        ? 'audit'
        : role === 'review'
          ? 'verify'
          : role === 'implement'
            ? 'implement'
            : this.task.pending?.extra
              ? 'supplement'
              : this.task.pending?.inquiry || this.task.pending?.director
                ? 'research'
                : 'synthesis';
    const labels = {
      audit: '独立反查',
      verify: '终审',
      implement: `实施 ${this.task.current ?? ''}`,
      supplement: '定向补证',
      research: '只读调查',
      synthesis: '综合方案',
    };
    this.emit(stage, 'start', labels[stage]);
    const raw = await this.host.ask(role, prompt, this.signal, () => this.charge(role));
    this.signal.throwIfAborted();
    return raw;
  };
  revision(): Revision {
    if (!this.task.version || this.task.pending || this.task.currentResearch) throw new Error('尚无有效交付方案');
    return load(join(this.dir, `review-${this.task.version}.json`));
  }

  async design(goal: string, expected?: unknown[]): Promise<Revision | ResearchFile> {
    const t = this.task;
    if (t.delivery) throw new Error('存在提交记录，先核实提交状态');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (t.phase === '已交付') throw new Error('任务已交付');
    if (t.intent === 'research') t.originalGoal ??= t.goal ?? goal;
    t.goal = goal;
    const scope = t.scope ?? fullScope;
    const pending: Pending =
      t.pending?.goal === goal && isDeepStrictEqual(expected, t.pending.expected)
        ? t.pending
        : { goal, expected };
    const experts = t.panel && (pending.experts ??= { panel: t.panel, scope, reports: {} });
    pending.scope = scope;
    t.pending = pending;
    const intent = t.intent ?? 'delivery';
    delete t.approval;
    delete t.reason;
    this.save('设计与反查');
    const { repo, base } = t.site;
    const { contract: configured, blockers, sources } = readBase(repo, base, t.scope);
    let contract: Contract | undefined = configured;
    if (experts && experts.panel.second === t.model) throw new Error('多模型研究需要两种不同模型');
    const minimum = minimumRequests(intent, !!contract, t.panel, pending);
    if (this.research && minimum > t.budget - t.used)
      throw new Error(
        `至少需 ${minimum} 次请求，剩余 ${t.budget - t.used} 次，差 ${minimum - t.budget + t.used} 次`,
      );
    const finish = (study: Study, reason?: string): ResearchFile => {
      const record = { ...study, pending, scope, base, reason };
      const artifact = `research-${randomUUID()}.json`;
      store(join(this.dir, artifact), record);
      t.currentResearch = artifact;
      delete t.pending;
      t.reason = reason;
      this.save(
        intent === 'delivery'
          ? '交付待补证'
          : study.audit.questions.length
            ? '待决策'
            : !study.result.candidates.length
              ? '待补证'
              : reason
                ? '阶段建议'
                : '研究完成',
      );
      this.emit('audit', 'complete', t.phase, { artifact });
      return record;
    };
    if (intent === 'research' && pending.director && !experts) {
      const study = await runResearch({
        repo, base, scope, goal, state: pending.director, ask: this.ask,
        host: this.host.crew && { ...this.host.crew, primary: t.model, signal: this.signal, runId: t.id,
          charge: job => this.charge(job.mode, undefined, undefined, job) },
        remaining: () => t.budget - t.used,
        save: () => this.save(pending.director?.awaiting ? '待决策' : t.phase),
        event: (summary, job) => this.researchProgress(summary, job),
      });
      const { audit } = study;
      const reason = audit.questions.length ? '需要明确业务选择'
        : audit.omissions.length || audit.evidenceRequests.length ? '核验仍有异议，候选仅供参考'
        : pending.director.candidate?.coverage.some(c => c.status === 'open') ? '仍有目标尚未查证'
        : undefined;
      return finish(study, reason);
    }
    const rounds = Math.min(4, t.budget - t.used - minimum + 1);
    const read = async (state: Inquiry, count: number) =>
      investigate(repo, base, scope, goal, this.ask, count, undefined, {
        state,
        save: () => this.save(),
        event: (message) => this.emit(state.supplement ? 'supplement' : 'research', 'read', message),
      });
    let evidence =
      contract && !pending.evidence
        ? undefined
        : pending.evidence
          ? await investigate(repo, base, scope, goal, this.ask, 0, pending.evidence.paths)
          : await read((pending.inquiry ??= { paths: [], rounds: 0, complete: false }), rounds);
    if (evidence && !pending.evidence) {
      pending.evidence = { scope, paths: evidence.paths };
      delete pending.inquiry;
      this.save();
    }
    const local = changes(repo, base);
    if (expected && contract) {
      if (!Array.isArray(expected) || expected.length !== contract.probes.length)
        throw new Error('需为每个检查提供一个预期结果');
      contract.probes.forEach((p, i) => {
        p.expected = expected[i];
      });
    }
    const baseFiles: Record<string, string | null> = JSON.parse(sources);
    const documents = () => ({ ...baseFiles, ...evidence?.files });
    const collect = async () => {
      const proposalsOnly = intent === 'research' && (!pending.dispute || pending.dispute === '已质疑');
      if (
        experts &&
        (['A', 'B'] as const).some(
          (m) => !experts.reports[`proposal:${m}`] || (!proposalsOnly && !experts.reports[`challenge:${m}`]),
        )
      ) {
        if (!this.host.panel) throw new Error('Swarm 专家协调不可用');
        await consult({
          task: t.id,
          proposalsOnly,
          dispute: pending.dispute,
          goal,
          base,
          files: documents(),
          event: (stage, member, action, attempt) => {
            const opinion = experts.reports[`${stage}:${member}`];
            const artifact = opinion ? `report-${attempt}-${stage}-${member}.json` : undefined;
            if (artifact && this.host.event) store(join(this.dir, artifact), opinion);
            this.emit(stage, action, `专家 ${member} · ${stage === 'proposal' ? '提案' : '质疑'}`, {
              attempt,
              member,
              artifact,
            });
          },
          scope,
          panel: experts.panel,
          primary: t.model,
          host: this.host.panel!,
          signal: this.signal,
          reports: experts.reports,
          charge: (stage, member, attempt) => this.charge(stage, member, attempt),
          progress: (text) =>
            this.host.progress(`${t.used}/${t.budget} 次 · ${t.id} · ${proposalsOnly ? '独立提案' : text}`),
          save: () => this.save(),
          archiveLate: (attempt, stage, member, raw) =>
            store(join(this.dir, `late-${attempt}-${stage}-${member}.json`), { raw }),
        });
      }
    };
    const study = intent === 'delivery' && t.currentResearch
      ? load<ResearchFile>(join(this.dir, t.currentResearch)) : undefined;
    const handoff = study && study.base === base && isDeepStrictEqual(study.scope, scope)
      ? study.result.handoff : undefined;
    const reserve = intent === 'delivery' ? 2 : 0;
    let outcome;
    for (;;) {
      if (!pending.audited) await collect();
      const files = documents();
      outcome =
        pending.audited ??
        (await draft(this.ask, goal, JSON.stringify({ base, files, handoff }), contract, experts?.reports, {
          intent,
          paths: Object.keys(files).filter((p) => files[p] !== null),
          checkpoint: (pending.draft ??= { round: 0 }),
          save: () => this.save(),
          remaining: () => (this.research ? t.budget - t.used - reserve : Infinity),
          event: (m) => this.emit('synthesis', 'correct', m),
        }));
      this.signal.throwIfAborted();
      if ('plan' in outcome) break;
      const study: Study = outcome;
      const { audit, result } = study;
      pending.audited = study;
      if (audit.questions.length) return finish(study, '需要明确业务选择');
      if (!audit.evidenceRequests.length || pending.supplemented) {
        if (intent === 'research' && experts && audit.dispute && !audit.evidenceRequests.length) {
          if (pending.dispute || (experts.reports['challenge:A'] && experts.reports['challenge:B']))
            return finish(study, `仍有${audit.dispute}分歧，暂不裁定`);
          if (t.budget - t.used < 4)
            return finish(study, `${audit.dispute}分歧尚未核实，定向质疑与裁决需 4 次`);
          pending.dispute = audit.dispute;
          delete pending.audited;
          pending.draft = {
            round: 0,
            feedback: `结合双方质疑裁决${audit.dispute}分歧，核对遗漏和原稿：${JSON.stringify(study)}`,
          };
          this.save();
          this.emit('challenge', 'start', `定向质疑：${audit.dispute}`);
          continue;
        }
        if (audit.omissions.length) return finish(study, '反查有未解决的遗漏');
        return finish(
          study,
          audit.evidenceRequests.length || !result.candidates.length ? '尚缺证据' : undefined,
        );
      }
      if (pending.extra?.inFlight) {
        pending.supplemented = true;
        delete pending.extra;
        return finish(study, '补证传输已中止，未取得有效结果');
      }
      if (!pending.extra) {
        const needed = minimumRequests(intent, !!contract, t.panel, pending);
        if (t.budget - t.used < needed)
          return finish(study, `补证至少预留 ${needed} 次，差 ${needed - t.budget + t.used} 次`);
        pending.extra = {
          paths: Object.keys(files).filter((p) => files[p] !== null),
          rounds: 0,
          complete: false,
          supplement: audit.evidenceRequests,
        };
        this.save();
      }
      this.emit('supplement', 'start', '定向补证');
      evidence = await read(pending.extra, 2);
      const added = evidence.paths.filter((p) => !(p in files));
      pending.supplemented = true;
      delete pending.extra;
      if (!added.length && (!audit.omissions.length || pending.draft!.round >= 2))
        return finish(study, '未取得新增证据');
      pending.evidence = { scope, paths: evidence.paths };
      if (experts && added.some((path) => permitted({ read: scope.read, send: experts.panel.send }, path))) {
        const affected =
          intent === 'research' ? (audit.reassess ?? (['A', 'B'] as const)) : (['A', 'B'] as const);
        for (const member of affected) delete experts.reports[`proposal:${member}`];
        if (affected.length) {
          delete experts.reports['challenge:A'];
          delete experts.reports['challenge:B'];
          if (pending.dispute) pending.dispute = '已质疑';
        }
      }
      delete pending.audited;
      pending.draft = {
        round: added.length ? 0 : pending.draft!.round,
        feedback: `根据本轮取证核对原稿及反查，说明哪些建议改变、哪些仍待核实。${JSON.stringify(study)}`,
      };
      this.save();
    }
    const { plan, omissions } = outcome;
    if (evidence && !configured) {
      if (plan.checks) {
        const files = [...new Set(plan.steps.flatMap((s) => s.files))];
        try {
          for (const file of files)
            if (!evidence.paths.includes(file)) throw new Error(`未取证的可写文件：${file}`);
          const inferred = inferredContract(files, evidence.paths, plan.checks, t.budget);
          order(plan, inferred);
          contract = inferred;
        } catch (error) {
          blockers.push(String(error));
        }
      } else blockers.push('需选择已有检查入口或准备独立检查');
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
    const rev: Revision = {
      version: t.version + 1,
      base,
      runtime: { node: process.execPath, version: process.version },
      goal,
      plan,
      contract,
      local,
      sources: configured ? undefined : evidence?.paths,
      supplementalSources: configured ? evidence?.paths.filter((path) => !(path in baseFiles)) : undefined,
      experts,
      blockers: [...blockers, ...omissions, ...plan.questions],
    };
    store(join(this.dir, `review-${rev.version}.json`), rev);
    delete t.currentResearch;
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

  async approve(
    version: number,
    mode: Mode,
    displayed?: Revision,
    defer?: (tree: string, commit: () => Promise<void>) => void,
  ) {
    const t = this.task;
    const disk = load<Task>(join(this.dir, 'task.json'));
    if (
      disk.pending ||
      disk.currentResearch ||
      !version ||
      disk.version !== version ||
      t.version !== version ||
      disk.phase !== t.phase ||
      disk.used !== t.used
    )
      throw new Error('评审已过期');
    const rev = this.revision();
    if (displayed && JSON.stringify(rev) !== JSON.stringify(displayed))
      throw new Error('检查或方案已变化，请重新评审');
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
    if (rev.base && rev.base !== t.site.base) throw new Error('任务基线已变化，请重新评审');
    if (rev.runtime && (rev.runtime.node !== process.execPath || rev.runtime.version !== process.version))
      throw new Error('Node 运行环境已变化，请恢复原环境或重新设计');
    if (t.scope)
      requireScope(t.scope, [
        ...projectInputs(c),
        ...(rev.sources ?? [configFile]),
        ...(rev.supplementalSources ?? []),
      ]);
    const steps = order(rev.plan, c);
    if (
      t.intent === 'delivery' &&
      !t.delivery &&
      steps.filter((s) => !t.done.includes(s.id)).length + 1 > t.budget - t.used
    )
      throw new Error('实施与终审额度不足');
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
    if (defer || mode === 'verify') {
      if (stage(site, c) !== candidate) throw new Error('候选已变化');
      this.save('阶段验证通过，未提交');
      defer?.(candidate, () => this.commitCandidate(candidate, rev, c));
      return;
    }
    await this.commitCandidate(candidate, rev, c);
  }

  private async commitCandidate(candidate: string, rev: Revision, c: Contract) {
    const t = this.task,
      { site } = t;
    this.signal.throwIfAborted();
    if (t.approval?.mode !== 'deliver' || t.version !== rev.version || stage(site, c) !== candidate)
      throw new Error('候选已变化或缺少交付批准');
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
    const retry = (id: string, results: Awaited<ReturnType<typeof measure>>) => {
      const remaining = steps.filter(
        (s) => s.id !== id && !t.done.includes(s.id) && !t.failed?.includes(s.id),
      ).length;
      if (t.intent === 'delivery' && t.budget - t.used < remaining + 2)
        throw new Error(`补修额度不足，需为其余 ${remaining} 个步骤及终审预留请求`);
      return this.retry(id, results);
    };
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
        if (t.checking === step.id && !retry(step.id, existing)) continue;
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
        if (!retry(step.id, results)) break;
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
    while (!state.reached && state.round < config.rounds && t.used + 1 < t.budget) {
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
        : { status: 'rejected' as const, reason: '功能检查失败' };
      state.feedback = JSON.stringify({ verdict, diff: git(site.repo, 'diff', state.best, candidate) });
      state.incomplete = previouslyIncomplete || verdict.status === 'unverified';
      if (verdict.status === 'accepted' || verdict.status === 'retained') {
        if ('operations' in config && verdict.status === 'retained') {
          state.baselineOps ??= verdict.controlMin;
          state.reached =
            verdict.candidateMax * 100 <= state.baselineOps * (100 - config.operations.targetPercent);
        }
        state.best = candidate;
      }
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
      for (const r of results)
        this.emit(
          'verify',
          r.pass ? 'complete' : 'fail',
          `${phase === 'before' ? '基线' : '候选'} · ${r.id} · ${r.pass ? '通过' : '未通过'}`,
        );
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
      const result = await trial(t.site, c.vortex, base, candidate, folder, this.signal, true);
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
    this.emit('commit', 'complete', `${t.site.branch} @ ${actual.commit.slice(0, 10)}`);
  }
}
