import { existsSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionCommandContext,
} from '@earendil-works/pi-coding-agent';
import { Factory, type Revision } from '../src/controller.ts';
import { git } from '../src/git.ts';
import { request } from '../src/session.ts';

export function summary(f: Factory, rev: Revision) {
  const { site, budget, used, model } = f.task;
  return [
    `Factory · v${rev.version} · ${rev.plan.subject}`,
    rev.plan.behavior,
    `${site.repo} @ ${site.base.slice(0, 10)} → ${site.branch}`,
    `可写：${rev.contract?.files.join('、') ?? '无'} · ${model} 剩余 ${budget - used} 次请求`,
    ...(rev.contract?.probes ?? []).map((p) => `${p.id} · node ${p.script} · ${p.scenario}`),
    ...(rev.contract?.vortex
      ? [
          `Vortex · ${rev.contract.vortex.script} · 最多 ${rev.contract.vortex.rounds} 轮 + 最终复验 1 次 · 每次预热 ${rev.contract.vortex.warmup} 对再测 ${rev.contract.vortex.pairs} 对 AB/BA · 两分位均下降且行为不变才采纳`,
          `行为：${JSON.stringify(rev.contract.vortex.expected)}`,
        ]
      : []),
    ...(rev.contract?.manual ?? []).map((s) => `人工验收：${s}`),
    ...(rev.local.length ? [`本地差异不带入：${rev.local.join('、')}`] : []),
    ...rev.blockers.map((b) => `待解决：${b}`),
    '本地可信脚本与 Git hooks 会运行，不推送、不合并。',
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
    '校验清单',
    ...(rev.contract?.probes ?? []).map(
      (p) => `${p.id}：${JSON.stringify(p.before)} → ${JSON.stringify(p.expected)}`,
    ),
  ].join('\n\n');
}

async function review(ctx: ExtensionCommandContext, f: Factory, rev: Revision) {
  while (true) {
    const submit = rev.contract?.manual?.length
      ? '批准开发，指定项人工验收后本地提交'
      : rev.contract?.vortex
        ? '批准有界实验，达标后本地提交'
        : '批准自动修复并本地提交';
    const verify = '批准至阶段验证，不提交';
    const options = [
      '查看设计、任务及判据',
      '修改预期',
      ...(rev.contract ? ['修改检查预期值'] : []),
      '只确认设计',
    ];
    if (f.task.delivery) options.splice(1);
    if (!rev.blockers.length && rev.contract) options.push(...(f.task.delivery ? [] : [verify]), submit);
    options.push('暂缓');
    const answer = await ctx.ui.select(summary(f, rev), options, {
      blockedKind: 'permission',
      signal: f.signal,
    });
    if (answer === options[0]) {
      await ctx.ui.select(details(rev), ['返回评审'], { signal: f.signal });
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
    } else if (answer === '只确认设计') return f.approve(rev.version, 'design');
    else if (answer === submit || answer === verify)
      return f.approve(rev.version, answer === submit ? 'deliver' : 'verify');
    else return;
  }
}

// SQLite releases the local writer lock on process exit, including crashes.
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

export default function factory(pi: ExtensionAPI) {
  const root = join(getAgentDir(), 'pi-factory');
  let active: { job: Factory; stop: AbortController; done: Promise<void> } | undefined;
  let last: Factory | undefined;
  pi.on('session_shutdown', async () => {
    active?.stop.abort();
    await active?.done;
  });
  pi.registerCommand('factory', {
    description: '研发工厂 · <目标> | status | pause | resume <id>',
    async handler(args, ctx) {
      const text = args.trim();
      if (text === 'status')
        return ctx.ui.notify((active?.job ?? last)?.status() ?? '无当前任务，使用 /factory resume <id>');
      if (text === 'pause') {
        if (!active) return ctx.ui.notify('没有运行中的任务');
        active.stop.abort();
        return;
      }
      if (!ctx.hasUI || !ctx.isIdle() || active || !ctx.model)
        return ctx.ui.notify('需要空闲的交互会话与已选模型', 'warning');
      if (!text || text === 'resume' || text === 'help')
        return ctx.ui.notify(
          [
            '/factory <目标> · status · pause · resume <id>',
            '可信仓库：从 HEAD 读取 .pi/factory.json，发送目标和指定源码给当前 openai-codex 模型。无配置时仅根据文件列表起草，不可开工。',
            'files 为可写文件，context 为只读文件；probes 的 Node 脚本输出单个 JSON，before 为复现值、expected 为目标值。',
            '示例：{"files":["src/calc.ts"],"budget":12,"probes":[{"id":"sum","script":"test/observe.mjs","scenario":"1+2","before":12,"expected":3}]}',
            '可选 vortex: {script,rounds,warmup,pairs,expected:{refs,ax,marked,click,readback}}。预配 Node 入口从 argv[2] 读取 {control,candidate,order}，按顺序返回每对两条 {tree,instance,build,reset,ms,observed}。性能任务的功能判据保持不变。',
            '任务按编号保存在 pi-factory 目录。每次恢复都需重新确认执行权限。',
          ].join('\n'),
        );
      const id = /^resume\s+(.+)$/.exec(text)?.[1];
      if (id && (!/^[0-9a-f-]{12}$/.test(id) || !existsSync(join(root, id, 'task.json'))))
        return ctx.ui.notify('找不到该任务', 'error');
      const repo = git(ctx.cwd, 'rev-parse', '--show-toplevel').trim();
      const model = ctx.model;
      const stop = new AbortController();
      const taskId = id ?? randomUUID().slice(0, 12);
      let release: (() => void) | undefined;
      let job: Factory;
      try {
        release = claim(root, taskId);
        job = new Factory(
          root,
          repo,
          `${model.provider}/${model.id}`,
          {
            ask: (role, prompt, signal, charge) => request(repo, model, role, prompt, signal, charge),
            confirm: (check, tree, evidence, signal) =>
              ctx.ui.confirm(check, `${tree}\n${evidence}`, { signal }),
            progress: (message) => ctx.ui.setStatus('factory', message.split('\n')[0]),
          },
          stop.signal,
          taskId,
        );
      } catch (error) {
        release?.();
        return ctx.ui.notify(String(error), 'error');
      }
      last = job;
      async function start() {
        try {
          if (job.task.phase === '已交付') return;
          const pending = job.task.pending;
          const rev = pending
            ? await job.design(pending.goal, pending.expected)
            : id
              ? job.revision()
              : await job.design(text);
          await review(ctx, job, rev);
        } catch (error) {
          job.task.reason = String(error);
          job.save(stop.signal.aborted ? '已暂停' : '阻塞');
        } finally {
          release!();
          ctx.ui.notify(job.status(), job.task.phase === '阻塞' ? 'error' : 'info');
          ctx.ui.setStatus('factory', undefined);
          active = undefined;
        }
      }
      active = { job, stop, done: Promise.resolve().then(start) };
    },
  });
}
