import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionCommandContext,
} from '@earendil-works/pi-coding-agent';
import {
  Factory,
  purpose,
  reusable,
  store,
  type Intake,
  type Revision,
  type Task,
  type ResearchFile,
} from '../src/controller.ts';
import { AwaitingDecision } from '../src/director.ts';
import { Group, groupStatus, runGroup, unitReview } from '../src/group.ts';
import { git, readConfig, reconcile, type Scope } from '../src/git.ts';
import { metric } from '../src/vortex.ts';
import { authorize, locate, identity, prefixes } from '../src/routing.ts';
import { monitor, registerProgress, historyText, studyText, readTimeline } from '../src/progress.ts';
import { request, supported } from '../src/session.ts';
import { PI_EVENTS, type FactorySnapshot, queryFactoryTeam, queryModels, queryResearchTeam } from 'pi-protocol';

export function summary(f: Factory, rev: Revision) {
  const { site, budget, used, model } = f.task;
  const related = rev.local.filter((p) => rev.contract?.files.includes(p));
  return [
    `Factory ${f.task.id} · v${rev.version} · ${rev.plan.subject}`,
    rev.plan.behavior,
    `${site.repo} @ ${site.base.slice(0, 10)} → ${site.branch}`,
    `${model} · 剩余 ${budget - used} 次请求 · 可写 ${rev.contract?.files.length ?? 0} 个文件`,
    ...(rev.local.length
      ? [
          `本地差异不带入：${rev.local.length} 项${related.length ? ` · ${related.slice(0, 2).join('、')}` : ''}`,
        ]
      : []),
    ...(rev.blockers.length ? [`待解决 ${rev.blockers.length} 项：${rev.blockers[0].slice(0, 150)}`] : []),
  ].join('\n');
}

export function details(rev: Revision) {
  return [
    rev.goal,
    rev.plan.design,
    '实施计划',
    ...rev.plan.steps.map(
      (s) =>
        `${s.id} · ${s.goal}（依赖 ${s.dependsOn.join(', ') || '无'}）\n${s.files.join('、')} → ${s.done} · 检查 ${s.checks.join(', ')}`,
    ),
    ...rev.blockers.map((b) => `待解决：${b}`),
    ...rev.local.map((p) => `未带入：${p}`),
  ].join('\n\n');
}

function execution(rev: Revision) {
  const c = rev.contract!;
  return [
    `可写：${c.files.join('、')}`,
    ...(rev.runtime
      ? [`${rev.runtime.node} ${rev.runtime.version} · cwd 为基线或候选快照 · 继承本机环境`]
      : []),
    ...c.probes.map((p) => {
      const cmd =
        'source' in p ? 'node <任务目录中的独立检查>' : `node ${'test' in p ? '--test ' : ''}${p.script}`;
      return `${p.id} · ${cmd} · ${p.scenario}\n${JSON.stringify(p.before)} → ${JSON.stringify(p.expected)}`;
    }),
    ...(c.vortex
      ? [
          `Vortex · ${c.vortex.script} · 最多 ${c.vortex.rounds} 轮 + 最终复验 1 次 · 预热 ${c.vortex.warmup} 对再测 ${c.vortex.pairs} 对 AB/BA · ${metric(c.vortex)}且行为不变`,
          JSON.stringify(c.vortex.expected),
        ]
      : []),
    ...(c.manual ?? []).map((s) => `人工验收：${s}`),
    '脚本和 Git hooks 以本机权限运行，可访问文件和网络。工厂不推送、不合并。',
  ].join('\n');
}

async function pages(ctx: ExtensionCommandContext, text: string, signal: AbortSignal) {
  const width = Math.max(12, Math.floor(((process.stdout.columns ?? 80) - 6) / 2));
  const height = Math.max(3, (process.stdout.rows ?? 24) - 15);
  const lines = text.split('\n').flatMap((line) => {
    const chars = Array.from(line);
    const parts: string[] = [];
    for (let i = 0; i < chars.length; i += width) parts.push(chars.slice(i, i + width).join(''));
    return parts.length ? parts : [''];
  });
  for (let i = 0; i < lines.length; ) {
    const next = i + height < lines.length;
    const action = await ctx.ui.select(
      `${Math.floor(i / height) + 1}/${Math.ceil(lines.length / height)}\n${lines.slice(i, i + height).join('\n')}`,
      [next ? '下一页' : '阅读完毕', ...(i ? ['上一页'] : []), '返回评审'],
      { signal },
    );
    if (action === '阅读完毕') return true;
    if (action !== '下一页' && action !== '上一页') return false;
    i += action === '下一页' ? height : -height;
  }
  return false;
}

async function review(ctx: ExtensionCommandContext, f: Factory, rev: Revision | ResearchFile) {
  while (!f.signal.aborted) {
    if ('result' in rev) return;
    const submit = rev.contract?.manual?.length
      ? '批准开发，指定项人工验收后本地提交'
      : rev.contract?.vortex
        ? '批准有界实验，达标后本地提交'
        : '批准自动修复并本地提交';
    const verify = '批准至阶段验证，不提交';
    const options = ['查看设计、任务及差异', '查看证据与检查'];
    if (rev.experts) options.push('查看独立提案与交叉质疑');
    if (!f.task.delivery) {
      options.push('修改预期');
      if (rev.contract && !rev.sources) options.push('修改检查预期值');
      if (rev.sources) options.push('选择已有检查入口', '准备独立检查');
      options.push('只确认设计');
    }
    if (!rev.blockers.length && rev.contract) options.push('核对执行授权');
    options.push('暂缓');
    const answer = await ctx.ui.select(summary(f, rev), options, { signal: f.signal });
    if (answer === options[0]) {
      await pages(ctx, details(rev), f.signal);
    } else if (answer === options[1]) {
      const evidence = [...(rev.sources ?? rev.contract?.context ?? []), ...(rev.supplementalSources ?? [])];
      await pages(
        ctx,
        [
          f.task.site.base,
          ...evidence,
          rev.contract ? execution(rev) : '尚无可执行检查',
          ...(rev.contract?.probes.flatMap((p) => ('source' in p ? [p.source] : [])) ?? []),
        ].join('\n'),
        f.signal,
      );
    } else if (answer === '查看独立提案与交叉质疑' && rev.experts) {
      await pages(
        ctx,
        [
          `A：${f.task.model} · B：${rev.experts.panel.second}`,
          ...Object.entries(rev.experts.reports).map(
            ([key, r]) =>
              `${key}\n${r.proposal}\n反例：${r.risk}\n验证：${r.verify}\n${r.evidence.map((e) => `${e.path}：${e.quote}`).join('\n')}`,
          ),
        ].join('\n\n'),
        f.signal,
      );
    } else if (answer === '选择已有检查入口' || answer === '准备独立检查') {
      const input = await ctx.ui.input(
        answer === '选择已有检查入口' ? '已有 Node 测试路径及目标用例' : '要独立观察的行为及预期',
        undefined,
        { signal: f.signal },
      );
      if (input?.trim()) rev = await f.design(`${rev.goal}\n用户指定${answer}：${input}`);
    } else if (answer === '修改预期') {
      const change = await ctx.ui.input('哪些预期需要改变？', undefined, { signal: f.signal });
      if (change?.trim())
        rev = await f.design(
          `${rev.goal}\n用户修订：${change}`,
          rev.contract?.probes.map((p) => p.expected),
        );
    } else if (answer === '修改检查预期值' && rev.contract) {
      const checks = rev.contract.probes;
      const original = JSON.stringify(
        checks.map((p) => p.expected),
        null,
        2,
      );
      const input = await ctx.ui.editor(
        `按 ${checks.map((p) => p.id).join('、')} 顺序填写预期 JSON 数组，保存后重新评审`,
        original,
      );
      if (!input || input === original) continue;
      const values: unknown = JSON.parse(input);
      if (!Array.isArray(values) || values.length !== checks.length) throw new Error('请逐项填写预期值');
      const change = await ctx.ui.input('本次预期变化的业务原因？', undefined, { signal: f.signal });
      if (change?.trim()) rev = await f.design(`${rev.goal}\n用户修订：${change}`, values);
    } else if (answer === '只确认设计') return f.approve(rev.version, 'design', rev);
    else if (answer === '核对执行授权') {
      const scripts = rev.contract!.probes.flatMap((p) =>
        'source' in p ? [`${p.id} · 独立检查源码（将在本机执行）\n${p.source}`] : [],
      );
      if (scripts.length && !(await pages(ctx, scripts.join('\n'), f.signal))) continue;
      const info = `${summary(f, rev)}\n${execution(rev)}`;
      const width = Math.max(12, (process.stdout.columns ?? 80) - 6);
      const long =
        info.split('\n').reduce((n, line) => n + Math.max(1, Math.ceil((line.length * 2) / width)), 0) >
        (process.stdout.rows ?? 24) - 14;
      if (long && !(await pages(ctx, info, f.signal))) continue;
      const mode = await ctx.ui.select(
        long ? `任务 ${f.task.id} · v${rev.version} · 按以上范围执行` : info,
        [...(f.task.delivery ? [] : [verify]), submit, '暂缓'],
        { blockedKind: 'permission', signal: f.signal },
      );
      if (mode === submit || mode === verify)
        return f.approve(rev.version, mode === submit ? 'deliver' : 'verify', rev);
      return;
    } else return;
  }
}

export function claim(root: string, id: string) {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, 'owner.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    db.close();
    if (error instanceof Error && 'errcode' in error && error.errcode === 5)
      throw new Error('该任务正在另一会话中运行');
    throw error;
  }
  return () => db.close();
}

const validId = /^[0-9a-f-]{12}$/;
function load(root: string, id: string): Task | Intake | Group {
  const path = join(root, id, 'task.json');
  if (!validId.test(id) || !existsSync(path)) throw new Error('找不到该任务');
  return JSON.parse(readFileSync(path, 'utf8'));
}
function describe(t: Task | Intake | Group) {
  if ('kind' in t) return groupStatus(t);
  const next = `/factory resume ${t.id}`;
  if (!('site' in t))
    return [`${t.id} · ${t.phase} · ${t.goal}`, t.reason, `已用 ${t.used ?? 0} 次 · ${next} 继续定位`]
      .filter(Boolean)
      .join('\n');
  const awaiting = t.pending?.director?.awaiting;
  const action = t.delivery ? '核对提交'
    : awaiting ? '回答业务问题'
    : t.pending ? '确认后继续调研'
    : !t.currentResearch ? '核对方案与权限'
    : t.phase === '待决策' ? '回答业务问题'
    : t.phase === '阶段建议' ? '查看建议或继续补证' : '查看研究或继续开发';
  return [
    `${t.id} · ${t.phase} · v${t.version} · ${t.used}/${t.budget} 次请求`,
    t.goal ?? t.pending?.goal,
    awaiting?.question,
    ...(awaiting?.options.map(o => `${o.outcome}：${o.impact}`) ?? []),
    `${t.site.repo} @ ${t.site.base.slice(0, 10)} · ${t.model}`,
    t.reason,
    t.evidence,
    t.delivery?.commit,
    t.phase === '已交付' ? undefined : `${next} ${action}`,
  ]
    .filter(Boolean)
    .join('\n');
}

async function showRecords(ctx: ExtensionCommandContext, dir: string, task: Task | Intake | Group) {
  const events = readTimeline(dir);
  const study =
    'site' in task && task.currentResearch
      ? readFileSync(join(dir, task.currentResearch), 'utf8')
      : undefined;
  if (!events.length && !study) return;
  const artifacts = new Map<string, string>();
  for (const e of events) {
    if (!e.artifact || ('currentResearch' in task && e.artifact === task.currentResearch)) continue;
    artifacts.set(`${artifacts.size + 1} · ${e.member ? e.summary : '历史研究报告'} · ${e.at}`, e.artifact);
  }
  const choice = await ctx.ui.select('本地记录 · 只读', [
    '查看时间线',
    ...(study ? ['查看研究报告'] : []),
    ...artifacts.keys(),
    '返回',
  ]);
  if (!choice || choice === '返回') return;
  const text =
    choice === '查看时间线'
      ? historyText(dir)
      : choice === '查看研究报告'
        ? studyText(JSON.parse(study!))
        : JSON.stringify(JSON.parse(readFileSync(join(dir, artifacts.get(choice)!), 'utf8')), null, 2);
  await pages(ctx, text, new AbortController().signal);
}

async function groupPermission(
  ctx: ExtensionCommandContext,
  repo: string,
  base: string,
  model: string,
  old: Task,
) {
  const title = `${repo} @ ${base.slice(0, 10)} · ${model}`;
  const full = '全部受支持的基线文本';
  const custom = '指定可读和可外发的路径';
  const prior = '沿用原范围并重新确认';
  const choice = await ctx.ui.select(
    `${title}\n允许本地解析 .pi/factory.json；下一步确认发送范围。`,
    [...(old?.scope ? [prior] : []), full, custom, '暂缓'],
    { blockedKind: 'permission' },
  );
  if (!choice || choice === '暂缓') return;
  let scope: Scope = { read: ['.'], send: ['.'] };
  if (choice === prior && old?.scope) scope = old.scope;
  if (choice === custom) {
    const read = await ctx.ui.input('可读目录或文件，逗号分隔，. 表示整仓');
    if (!read) return;
    const send = await ctx.ui.input('其中可发送给当前模型的路径，逗号分隔');
    if (!send) return;
    scope = { read: prefixes(read), send: prefixes(send) };
  }
  const config = readConfig(repo, base);
  const used = old?.used ?? 0;
  const limit = config?.budget ?? 20;
  let budget = old?.budget ?? config?.budget ?? 10;
  for (;;) {
    const answer = await ctx.ui.select(
      [
        title,
        `读取：${scope.read.join('、')}；发送：与 ${scope.send.join('、')} 的交集`,
        ...(config ? ['需允许发送 .pi/factory.json 中的执行约定及所列文件。'] : []),
        '使用原主模型核实单元方案',
        '发送目标、获批源码与相关检查材料，恢复时含原方案；不执行脚本或写入项目。',
        `调研最多 4 次 · 设计与反查 2–4 次 · 实施按步骤 · 预留终审 1 次`,
        `已用 ${used}/${budget} 次，剩余 ${budget - used} 次；次数不等于费用。`,
      ].join('\n'),
      ['批准研究与材料发送', '调整请求上限', '暂缓'],
      { blockedKind: 'permission' },
    );
    if (answer === '批准研究与材料发送') return { base, scope, budget };
    if (answer !== '调整请求上限') return;
    const input = await ctx.ui.input(`任务总请求上限（已用 ${used}，最多 ${limit}）`);
    if (!input) return;
    const value = Number(input);
    if (!Number.isInteger(value) || value < Math.max(1, used) || value > limit)
      throw new Error('请求上限超出范围');
    budget = value;
  }
}

import { registerObserver } from '../src/observer.ts';

export default function factory(pi: ExtensionAPI) {
  registerFactory(pi, join(getAgentDir(), 'pi-factory'), request);
}

export function registerFactory(pi: ExtensionAPI, root: string, send: typeof request) {
  registerProgress(pi);
  registerObserver(pi.events);
  let active: { stop: AbortController; done: Promise<void> } | undefined;
  let lastId: string | undefined;
  pi.events?.on?.(PI_EVENTS.FACTORY_SNAPSHOT, data => {
    const snapshot = data as FactorySnapshot;
    Object.assign(snapshot, { available: true, active: !!active, rootDir: root, lastTaskId: lastId });
    if (!lastId) return;
    const t = load(root, lastId);
    snapshot.task = { id: t.id, phase: t.phase, reason: t.reason, ...('kind' in t ? { kind: t.kind } : {
      goal: t.goal, used: t.used, budget: t.budget, ...('site' in t ? {
        kind: 'task' as const, version: t.version, intent: t.intent, model: t.model, repo: t.site.repo,
        branch: t.site.branch, base: t.site.base, commit: t.delivery?.commit, evidence: t.evidence,
        currentResearch: t.currentResearch,
      } : { kind: 'intake' as const }),
    }) };
    snapshot.recentTimeline = readTimeline(join(root, lastId)).slice(-12);
  });
  pi.on('session_shutdown', async () => {
    active?.stop.abort();
    await active?.done;
  });
  function create(goal: string, previous?: string): Intake {
    const intake: Intake = { id: randomUUID().slice(0, 12), goal, phase: '待选仓', previous };
    mkdirSync(join(root, intake.id), { recursive: true, mode: 0o700 });
    store(join(root, intake.id, 'task.json'), intake);
    return intake;
  }
  async function groupReview(ctx: ExtensionCommandContext, group: Group, stop: AbortController) {
    const releases: (() => void)[] = [];
    const view = monitor(pi, ctx, join(root, group.id), group.id);
    const progress: Parameters<typeof runGroup>[4] = (text, action) => view.event('task', action, text);
    const jobs = new Map<string, Factory>();
    const reviews = new Map<string, Revision>();
    const scope = [
      '按依赖顺序验证各任务，组合检查在下游快照运行，参数为上游快照的 JSON 数组。只读仓不建分支。',
      '所有检查可读取参与仓的完整本地快照，以本机权限运行；不向模型发送组合结果。提交不具备跨仓原子性，失败保留已完成提交。',
    ];
    try {
      for (const u of group.units) releases.push(claim(root, u.id));
      for (const u of group.units) {
        const t = load(root, u.id);
        if (!('site' in t)) throw new Error(`无效单元 ${u.id}`);
        const pending = !u.readOnly && t.phase !== '已交付';
        const model = pending
          ? ctx.modelRegistry.getAvailable().find((m) => `${m.provider}/${m.id}` === t.model && supported(m))
          : undefined;
        if (pending && !model) throw new Error(`${u.id} 原模型不可用：${t.model}`);
        const grant = pending ? await groupPermission(ctx, u.repo, u.base, t.model, t) : undefined;
        if (pending && !grant) return;
        const f = new Factory(
          root,
          u.repo,
          t.model,
          {
            api: model?.api,
            progress: view.status,
            event: (e) => view.emit({ ...e, unit: u.id }),
            ask: (role, prompt, signal, charge) => {
              if (!model || !grant) throw new Error('没有单元模型授权');
              return send(u.repo, model, role, prompt, signal, charge);
            },
            confirm: (check, tree, evidence, signal) =>
              ctx.ui.confirm(check, `${tree}\n${evidence}`, { signal }),
          },
          stop.signal,
          u.id,
          grant && { ...grant, panel: t.panel },
        );
        jobs.set(u.id, f);
        const rev = unitReview(u, f);
        scope.push(
          `${u.id} · ${u.repo} @ ${u.base.slice(0, 10)} · ${u.readOnly ? '只读基线' : pending ? `${t.site.branch} · v${t.version}` : `沿用提交 ${t.delivery?.commit}`}`,
        );
        if (!rev) continue;
        reviews.set(u.id, rev);
        if (pending)
          scope.push(
            rev.goal,
            rev.plan.design,
            execution(rev),
            ...rev.contract!.probes.flatMap((p) => ('source' in p ? [p.source] : [])),
          );
        if (u.script) {
          scope.push(`依赖：${u.dependsOn.join(', ')} · node ${u.script} · stdout 必须为 JSON true`);
          const entry = git(u.repo, 'ls-tree', u.base, '--', u.script);
          scope.push(
            entry.startsWith('100')
              ? git(u.repo, 'show', `${u.base}:${u.script}`)
              : '缺少组合检查，只能记录独立验证结果',
          );
        }
      }
      if (!(await pages(ctx, scope.join('\n'), stop.signal))) return;
      const verify = '批准跨仓验证，不新增提交',
        deliver = '批准逐仓本地提交并按实际树复验';
      const action = await ctx.ui.select(
        `${group.id} · ${group.units.length} 仓 · 不推送、不合并、不自动回滚`,
        [verify, deliver, '暂缓'],
        { signal: stop.signal, blockedKind: 'permission' },
      );
      if (action !== verify && action !== deliver) return;
      try {
        await runGroup(root, group, jobs, action === verify ? 'verify' : 'deliver', progress, reviews);
      } catch (error) {
        throw new Error(groupStatus(group), { cause: error });
      }
    } finally {
      for (const release of releases.reverse()) release();
      view.close();
      view.note(groupStatus(group).split('\n')[0]);
    }
  }
  pi.registerCommand('factory', {
    description: '研发工厂 · [--experts] <目标> | group | list | status [id] | pause | resume <id>',
    async handler(args, ctx) {
      const text = args.trim();
      let release: (() => void) | undefined;
      try {
        if (text === 'list' || (text === 'status' && !lastId)) {
          const tasks = existsSync(root)
            ? readdirSync(root).filter((id) => validId.test(id) && existsSync(join(root, id, 'task.json')))
            : [];
          return ctx.ui.notify(
            tasks.length
              ? tasks.map((id) => describe(load(root, id)).split('\n')[0]).join('\n') +
                  '\n/factory status <id> 查看详情'
              : '无当前任务，使用 /factory <目标>',
          );
        }
        if (text === 'status' || text.startsWith('status ')) {
          const job = load(root, text.slice(6).trim() || lastId!);
          ctx.ui.notify(describe(job) + ('kind' in job ? `\n记录：${join(root, job.id)}` : ''));
          if (ctx.hasUI) await showRecords(ctx, join(root, job.id), job);
          return;
        }
        if (text === 'pause') {
          if (!active) return ctx.ui.notify('没有运行中的任务');
          active.stop.abort();
          await active.done;
          return;
        }
        if (text === 'group')
          return ctx.ui.notify(
            '先为各仓生成方案，使用 /factory group A B:A=joint.mjs（将 A、B 换成任务编号）；@A 为只读基线，多个依赖用逗号分隔。组合脚本读取 JSON.parse(process.argv[2]) 的 [{id,tree,dir}]，从 dir 读取依赖，成功输出 true。',
          );
        if (!text || text === 'resume' || text === 'help')
          return ctx.ui.notify(
            '/factory <目标> · group · list · status [id] · pause · resume <id>\n确认研究与发送范围后自动定位项目、分配专家；/factory --experts <目标> 启用双模型研究。设计确认不包含执行授权。',
          );
        if (!ctx.hasUI || !ctx.isIdle() || active) return ctx.ui.notify('需要空闲的交互会话', 'warning');
        const id = /^resume\s+(.+)$/.exec(text)?.[1];
        let task = id
          ? load(root, id)
          : text.startsWith('group ')
            ? new Group(root, text.slice(6))
            : create(text);
        lastId = task.id;
        if ('kind' in task) {
          if (task.phase === '已交付') return ctx.ui.notify(groupStatus(task));
          const choice = await ctx.ui.select(
            `${groupStatus(task)}\n核对时读取所列本地方案与组合脚本，未批准不执行。`,
            ['核对逐仓授权', '暂缓'],
            { blockedKind: 'permission' },
          );
          if (choice !== '核对逐仓授权') return;
          const unlock = claim(root, task.id);
          release = unlock;
          const group = Group.resume(root, task.id);
          if (group.phase === '已交付') return ctx.ui.notify(groupStatus(group));
          const stop = new AbortController();
          release = undefined;
          const done = Promise.resolve()
            .then(() => groupReview(ctx, group, stop))
            .then(
              () => ctx.ui.notify(groupStatus(group)),
              (error) => ctx.ui.notify(error instanceof Error ? error.message : String(error), 'error'),
            )
            .finally(() => {
              unlock();
              active = undefined;
              ctx.ui.setStatus('factory', undefined);
            });
          active = { stop, done };
          return;
        }
        let answered = false;
        if ('site' in task) {
          if (task.delivery) reconcile(task.site, task.delivery);
          if (task.phase === '已交付') return ctx.ui.notify(describe(task));
          const director = task.pending?.director;
          const question = director?.awaiting;
          if (!task.delivery && director && question) {
            const options = question.options.map((o, i) => `${i + 1}. ${o.outcome} · ${o.impact}`);
            const choice = await ctx.ui.select(`${question.question}\n回答不改变授权；改变目标请另起调查。`,
              [...options, '补充其他答案', '按原目标重新调查', '暂缓']);
            if (!choice || choice === '暂缓') return;
            if (choice === '按原目标重新调查') task = create(task.originalGoal ?? task.pending!.goal, task.id);
            else {
              const answer = choice === '补充其他答案' ? await ctx.ui.input(question.question) : options.find(o => o === choice);
              if (!answer?.trim()) return;
              (director.answers ??= []).push({ question: question.question, answer, related: question.related });
              delete director.awaiting;
              answered = true;
            }
          } else if (task.currentResearch && !task.pending && !task.delivery) {
            const study: ResearchFile = JSON.parse(
              readFileSync(join(root, task.id, task.currentResearch), 'utf8'),
            );
            const debate =
              task.intent === 'research' &&
              task.panel &&
              study.audit.dispute &&
              !study.pending.dispute &&
              !study.audit.evidenceRequests.length &&
              !study.audit.questions.length &&
              !study.pending.experts?.reports['challenge:A'];
            const action = await ctx.ui.select([describe(task), ...study.audit.questions].join('\n'), [
              '查看研究报告',
              '查看专家意见',
              study.audit.questions.length ? '回答业务问题' : debate ? '继续核实分歧' : '继续补充调查',
              '按原目标重新调查',
              '基于研究成果实施开发',
              '暂缓',
            ]);
            if (!action || action === '暂缓') return;
            if (action === '查看研究报告' || action === '查看专家意见') {
              await pages(
                ctx,
                action === '查看研究报告'
                  ? studyText(study)
                  : JSON.stringify(study.pending.director?.team?.jobs ?? study.pending.experts?.reports ?? {}, null, 2),
                new AbortController().signal,
              );
              return;
            }
            if (action === '按原目标重新调查') {
              task = create(task.originalGoal ?? study.pending.goal, task.id);
            } else if (action === '基于研究成果实施开发') {
              const goal = await ctx.ui.input('明确实施方向与预期行为');
              if (!goal?.trim()) return;
              task.intent = 'delivery';
              task.goal = goal;
              task.pending = { goal };
              delete task.approval;
            } else if (study.audit.questions.length && study.pending.director) {
              const question = study.audit.questions.join('\n');
              const answer = await ctx.ui.input(question);
              if (!answer?.trim()) return;
              const state = study.pending.director;
              (state.answers ??= []).push({ question, answer, related: [] });
              delete state.candidate;
              delete state.audit;
              task.pending = study.pending;
              answered = true;
            } else if (debate) {
              task.pending = study.pending;
            } else if (
              study.audit.questions.length ||
              study.pending.supplemented ||
              !study.audit.evidenceRequests.length
            ) {
              const change = await ctx.ui.input(
                [...study.audit.questions, '请补充业务选择、新证据位置或新的调查目标'].join('\n'),
              );
              if (!change?.trim()) return;
              task.goal = `${study.pending.goal}\n补充调查：${change}`;
              const team = study.pending.director?.team;
              task.pending = { goal: task.goal, director: study.pending.director ? { paths: [],
                team: team && { ...team, jobs: [] } } : undefined };
            } else {
              ctx.ui.notify(
                `待查：${study.audit.evidenceRequests.join('；')}\n已读：${study.pending.evidence?.paths.join('、') ?? '项目合同'} · 剩余 ${task.budget - task.used} 次`,
              );
              task.pending = study.pending;
            }
          } else {
            const draft = task.pending?.draft;
            const exhausted = draft && !draft.candidate && draft.round >= 2;
            const choice = await ctx.ui.select(describe(task), [
              ...(!exhausted ? ['继续原任务'] : []),
              ...(task.pending ? ['补充目标后重新设计'] : []),
              ...(task.pending && purpose(task) === 'research' ? ['按原目标重新调查'] : []),
              ...(!task.prepared && !task.delivery && !existsSync(task.site.work)
                ? ['以原目标重新选仓']
                : []),
              '暂缓',
            ]);
            if (!choice || choice === '暂缓') return;
            if (choice === '按原目标重新调查') {
              task = create(task.originalGoal ?? task.pending!.goal, task.id);
            } else if (choice === '补充目标后重新设计') {
              const change = await ctx.ui.input('补充需求或指定证据位置，将按新目标重新调查与设计');
              if (!change?.trim()) return;
              task.goal = `${task.pending!.goal}\n补充：${change}`;
              const team = task.pending!.director?.team;
              task.pending = { goal: task.goal, expected: task.pending!.expected,
                director: task.pending!.director ? { paths: [], team: team && { ...team, jobs: [] } } : undefined };
            } else if (choice === '以原目标重新选仓') {
              if (!task.goal && !task.pending?.goal && !task.version) throw new Error('缺少原目标，请重新发起研究');
              const goal =
                task.goal ??
                task.pending?.goal ??
                (
                  JSON.parse(
                    readFileSync(join(root, task.id, `review-${task.version}.json`), 'utf8'),
                  ) as Revision
                ).goal;
              task = create(goal, task.id);
            }
          }
        }
        if (!('site' in task) && !task.selected && task.phase === '阻塞') {
          const change = await ctx.ui.input('补充项目标识或明确路径，留空按原目标重试');
          if (change === undefined) return;
          if (change.trim()) task.goal += ` ${change.trim()}`;
        }
        const taskId = (lastId = task.id);
        ctx.ui.notify(`${taskId} · ${join(root, taskId)}`);
        release = claim(root, taskId);
        const old = 'site' in task ? task : undefined;
        if (old && !old.pending && !old.version) throw new Error('尚无有效交付版本，请按原目标重新调查');
        if (!ctx.modelRegistry) return ctx.ui.notify('继续研究需要可用模型', 'warning');
        if (old && !purpose(old)) {
          const action = await ctx.ui.select('旧任务目标不明确，确认本次目标', [
            '仅研究',
            '形成开发方案',
            '暂缓',
          ]);
          if (!action || action === '暂缓') return;
          old.intent = action === '仅研究' ? 'research' : 'delivery';
        }
        const open = queryFactoryTeam(pi.events);
        const openResearch = queryResearchTeam(pi.events);
        const query = queryModels(pi.events);
        const grant = await authorize(ctx, task, !!open, query, !!openResearch);
        if (!grant) return;
        if (answered && old?.pending && (!isDeepStrictEqual(old.pending.scope, grant.scope) ||
          (old.pending.director?.team && !isDeepStrictEqual(old.pending.director.team.shared, grant.shared))))
          throw new Error('材料范围已变化，不能复用原问题和回答。请按原目标重新调查。');
        const stop = new AbortController();
        const unlock = release;
        release = undefined;
        const dir = join(root, taskId),
          file = join(dir, 'task.json');
        const start = async () => {
          const view = monitor(pi, ctx, dir, taskId);
          let job: Factory | undefined;
          try {
            view.status(`${task.used ?? 0}/${grant.budget} 次 · ${taskId}`);
            if (!old) view.event('route', 'start', '定位仓库与专家');
            const selected =
              'site' in task ? undefined : await locate(ctx, file, task, grant, send, stop.signal);
            stop.signal.throwIfAborted();
            const { repo, base } = selected ?? old!.site;
            const route = selected?.route;
            const model = grant.router;
            const other = grant.downgrade ? undefined : (route?.second?.model ?? old?.panel?.second);
            const second =
              other && ctx.modelRegistry.getAvailable().find((m) => supported(m) && identity(m) === other);
            if (other && !second) throw new Error('专家 B 不可用');
            const panel = grant.downgrade
              ? undefined
              : route?.second
                ? {
                    second: route.second.model,
                    send: grant.shared,
                    focus: { A: route.primary.focus, B: route.second.focus },
                  }
                : old?.panel && { ...old.panel, send: grant.shared };
            const dynamic = grant.dynamic && (route?.intent ?? old?.intent) === 'research';
            const scopes = Object.fromEntries(grant.available.map(id => [id, id === identity(model) ? grant.scope : {
              read: grant.scope.read,
              send: grant.scope.send.flatMap(a => grant.shared.flatMap(b =>
                a === '.' || b === a || b.startsWith(a + '/') ? [b] : b === '.' || a.startsWith(b + '/') ? [a] : [])),
            }]));
            const config = readConfig(repo, base);
            const budget = Math.min(grant.budget, config?.budget ?? 20);
            if ((task.used ?? 0) > budget) throw new Error('已用请求超出项目额度');
            if (route)
              view.event(
                'route',
                'complete',
                `${repo} @ ${base.slice(0, 10)} · ${identity(model)}：${route.primary.focus}${other ? ' · ' + other + '：' + panel?.focus?.B : ''} · ${route.reason}`,
              );
            else view.event('task', 'resume', '恢复原基线与授权');
            job = new Factory(
              root,
              repo,
              identity(model),
              {
                event: view.emit,
                crew: dynamic && openResearch && query ? {
                  open: openResearch, scopes,
                  candidates: async () => (await query({})).eligible.filter(c => grant.available.includes(`${c.provider}/${c.model}`)),
                  send: (member, prompt, signal, charge) => {
                    const target = ctx.modelRegistry.getAvailable().find(m => supported(m) && identity(m) === member.model);
                    if (!target || !grant.available.includes(member.model)) throw new Error('成员实际模型不在本次授权范围');
                    return send(repo, target, member.mode === 'challenge' ? 'challenge' : 'design', prompt, signal, charge);
                  },
                } : undefined,
                panel:
                  open && second
                    ? {
                        open,
                        ask: (member, stage, prompt, signal, charge) =>
                          send(
                            repo,
                            member === 'A' ? model : second!,
                            stage === 'proposal' ? 'design' : 'challenge',
                            prompt,
                            signal,
                            charge,
                          ),
                      }
                    : undefined,
                api: model.api,
                ask: (role, prompt, signal, charge) => send(repo, model, role, prompt, signal, charge),
                confirm: (check, tree, evidence, signal) =>
                  ctx.ui.confirm(check, `${tree}\n${evidence}`, { signal }),
                progress: view.status,
              },
              stop.signal,
              taskId,
              {
                scope: grant.scope,
                base,
                budget,
                panel,
                previous: task.previous,
                intent: route?.intent ?? (old && purpose(old)),
              },
            );
            if (old?.pending) job.task.pending = reusable(old.pending, grant.scope, panel);
            else if (!old && route?.intent === 'research' && !panel)
              job.task.pending = { goal: task.goal!, director: { paths: [] } };
            const pending = job.task.pending;
            if (dynamic && pending?.director) {
              const previous = pending.director.team;
              if (previous && !isDeepStrictEqual(previous.shared, grant.shared)) pending.director = { paths: [] };
              pending.director.team ??= { shared: grant.shared, required: grant.required, distinct: grant.distinct, jobs: [] };
            }
            const rev = pending
              ? await job.design(pending.goal, pending.expected)
              : old
                ? job.revision()
                : await job.design(task.goal!);
            await review(ctx, job, rev);
            if ('plan' in rev) view.note(`方案 v${rev.version} · ${rev.blockers.length} 项待解决`);
          } catch (error) {
            if (error instanceof AwaitingDecision) return;
            const reason = stop.signal.aborted ? '已停止后续请求' : String(error);
            const phase = stop.signal.aborted ? '已暂停' : '阻塞';
            if (job) {
              job.task.reason = reason;
              job.save(phase);
            } else if (!('site' in task)) {
              task.phase = phase;
              task.reason = reason;
              store(file, task);
              view.event('task', phase === '已暂停' ? 'pause' : 'block', phase);
            } else ctx.ui.notify(reason, 'error');
          } finally {
            unlock();
            active = undefined;
            view.close();
            const final = job?.task ?? task;
            const reports = 'pending' in final ? final.pending?.experts?.reports : undefined;
            view.note(
              `${final.phase} · 已用 ${final.used ?? 0} 次${reports ? ` · 保留 ${Object.keys(reports).length} 份报告` : ''} · /factory status ${taskId}`,
            );
            const report =
              'currentResearch' in final &&
              final.currentResearch &&
              !final.pending &&
              final.phase !== '阻塞' &&
              final.phase !== '已暂停'
                ? studyText(JSON.parse(readFileSync(join(dir, final.currentResearch), 'utf8')))
                : undefined;
            ctx.ui.notify(
              report ? `${describe(final)}\n${report}` : describe(final),
              final.phase === '阻塞' ? 'error' : 'info',
            );
          }
        };
        active = { stop, done: Promise.resolve().then(start) };
      } catch (error) {
        ctx.ui.notify(String(error), 'error');
      } finally {
        release?.();
      }
    },
  });
}
