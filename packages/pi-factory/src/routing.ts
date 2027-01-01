import { resolve } from 'node:path';
import type { QueryModels } from '../../pi-protocol/index.ts';
import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { minimumRequests, purpose, reusable, store, type Intake, type Task } from './controller.ts';
import { git, head, relativePath, type Scope } from './git.ts';
import { configFile, decode, RouteSchema } from './plan.ts';
import { candidates } from './research.ts';
import { supported, type Model, type request } from './session.ts';

export const identity = (m: Model) => `${m.provider}/${m.id}`;
export function prefixes(input: string) {
  const list = input.split(',').map((s) => s.trim().replace(/\/$/, ''));
  for (const path of list) if (path !== '.') relativePath(path);
  return list;
}
export async function authorize(ctx: ExtensionCommandContext, task: Task | Intake, swarm: boolean, query?: QueryModels, researchTeam = false) {
  const old = 'site' in task ? task : undefined;
  const selected = 'selected' in task ? task.selected : undefined;
  const goal = task.goal ?? old?.pending?.goal ?? '';
  const candidatesByModel = (await query?.({}))?.eligible;
  const models = ctx.modelRegistry.getAvailable().filter(supported)
    .filter(m => !ctx.scopedModels?.length || ctx.scopedModels.some(s => identity(s.model) === identity(m)))
    .filter(m => !candidatesByModel || candidatesByModel.some(c => c.provider === m.provider && c.model === m.id))
    .sort((a, b) => identity(a).localeCompare(identity(b)));
  const primary =
    old?.model ??
    selected?.route.primary.model ??
    (ctx.model && supported(ctx.model) ? identity(ctx.model) : identityOrEmpty(models[0]));
  const router = models.find((m) => identity(m) === primary);
  if (!router) throw new Error(`没有可用的受支持模型：${primary}`);
  const pinned = old?.panel?.second ?? selected?.route.second?.model;
  const other = swarm
    ? models.find((m) => identity(m) !== primary && (!pinned || identity(m) === pinned))
    : undefined;
  const previousTeam = old?.pending?.director?.team;
  const required = previousTeam?.required ?? (!!pinned || (!old && /专家团|多模型|不同模型|头脑风暴|^--experts(?:\s|$)/i.test(goal)));
  const distinct = previousTeam?.distinct ?? /多模型|不同模型/.test(goal);
  const solo = !required && /单人研究|仅主控调查/.test(goal);
  const dynamic = !!(researchTeam && query && !solo && (previousTeam || (!old && !pinned)));
  if (previousTeam && !dynamic) throw new Error('动态调度不可用，已保留协作断点');
  const downgrade = required && !other && (!dynamic || distinct);
  if (previousTeam && downgrade) throw new Error('没有满足多模型要求的可用成员，已保留断点');
  const intent = old ? purpose(old) : selected?.route.intent;
  if (old && !intent) throw new Error('原目标不明确，请明确是研究还是实施后继续');
  const site = old?.site ?? selected;
  const discover = (workspace?: string) =>
    candidates(ctx.cwd, goal, workspace).map((c, i) => ({ ...c, id: `r${i + 1}`, base: head(c.repo) }));
  let choices = site ? [] : discover();
  const available = dynamic && !downgrade ? [primary, ...models.map(identity).filter(id => id !== primary)]
    : other && !solo && (!site || pinned) ? [primary, identity(other)] : [primary];
  const modelInfo = candidatesByModel?.filter(c => available.includes(`${c.provider}/${c.model}`));
  const configured = !!(old?.pending && git(old.site.repo, 'ls-tree', old.site.base, '--', configFile));
  const used = task.used ?? 0;
  const planning = /规划|调研|路线图|研究|roadmap|research/i.test(goal);
  const dual = available.length >= 2;
  const regular = 1 + 2 + (dual ? 2 : 0) + 2;
  const supplement = 2 + (dual ? 2 : 0) + 2;
  const suggested = planning ? regular + 2 + supplement + (dual ? 4 : 0) + 1 : 10;
  let budget = task.budget ?? (dynamic && planning ? 20 : suggested);
  let scope: Scope = old?.scope ?? { read: ['.'], send: ['.'] };
  let shared = previousTeam?.shared ?? old?.panel?.send ?? scope.send;
  for (;;) {
    const panel = !downgrade && old?.panel ? { ...old.panel, send: shared } : undefined;
    const pending = old?.pending && reusable(old.pending, scope, panel);
    const estimate =
      pending && intent
        ? minimumRequests(intent, configured, panel, pending)
        : !site
          ? dynamic && required && !downgrade ? 7 : 1 + 2 + (required && !downgrade ? 2 : 1)
          : undefined;
    const locateAllowed = !!site || choices.length > 0;
    const topUp =
      old &&
      intent === 'research' &&
      !configured &&
      estimate !== undefined &&
      used + estimate > budget &&
      used + estimate <= 20
        ? used + estimate
        : undefined;
    const approve = `${topUp ? `授权总上限提高至 ${topUp} 次并` : '确认'}${downgrade ? '降级为单模型并' : ''}启动`;
    const response = await ctx.ui.select(
      [
        `Factory · ${task.id} · ${intent === 'research' ? '研究' : intent === 'delivery' ? '交付设计' : '自动定位与分工'}`,
        site
          ? `${site.repo} @ ${site.base.slice(0, 10)}`
          : choices.map((c) => `${c.label} @ ${c.base.slice(0, 10)}`).join('\n') ||
            '未命中项目，补充目标路径或允许匹配工作区',
        `允许模型：${available.join('、')}${downgrade ? ' · 缺第二模型或 Swarm' : ''}`,
        ...(site ? [] : ['路由只发送目标、候选代号与项目名、来源、模型标识及协作能力。',
          ...(modelInfo ? ['同时发送获准模型的能力档、上下文和额度窗口，不含凭据。'] : [])]),
        `只读选定基线和配置；读取 ${scope.read.join('、')}；主模型发送 ${scope.send.join('、')}（. 为全部受支持文本）`,
        ...(dynamic && !downgrade ? [`研究由主控自主派工，${required ? distinct ? '须有不同模型贡献' : '须有独立成员贡献' : '可不派工'}；同模型沿用主控权限。`] : []),
        ...(dual
          ? [`${dynamic ? '其他模型' : '专家 B'}再与 ${shared.join('、')} 取交集（. 表示全部受支持文本）`]
          : []),
        '发送目标与上述范围内的源码、检查和相关方案；不执行项目脚本或写入项目。',
        `已用 ${used}/${budget} 次，余 ${budget - used} 次；次数不等于费用。`,
        ...(site
          ? []
          : [
              '含路由 1 次；单人研究由主控按证据决定取证次数，预留候选与核验各 1 次。',
              ...(dynamic ? ['每次委派单独限额，预留主控验收、综合、核验。'] : dual ? [`双专家研究预计 ${regular}–${regular + 2} 次；按需补证最多另需 ${supplement} 次，实质分歧另需 4 次。`] : []),
              '只按实际请求扣账，受项目上限约束；额度紧张优先保留综合和反查，不自动加额。',
            ]),
        estimate !== undefined
          ? `还需至少 ${estimate} 次${estimate > budget - used ? `，差 ${estimate - budget + used} 次` : ''}`
          : '沿用原基线，执行另行授权',
      ].join('\n'),
      [
        ...(locateAllowed && (topUp || estimate === undefined || estimate <= budget - used) ? [approve] : []),
        ...(!site ? ['允许匹配工作区'] : []),
        '限制路径',
        '调整请求上限',
        '暂缓',
      ],
      { blockedKind: 'permission' },
    );
    if (response === approve)
      return {
        choices,
        available,
        modelInfo,
        dynamic: dynamic && !downgrade,
        distinct,
        router,
        scope,
        shared,
        budget: topUp ?? budget,
        downgrade,
        required: required && !downgrade,
      };
    if (response === '允许匹配工作区') {
      const workspace = await ctx.ui.input('允许按目标名称匹配仓库的本地工作区');
      if (!workspace) return;
      choices = discover(resolve(ctx.cwd, workspace));
    } else if (response === '限制路径') {
      const read = await ctx.ui.input('可读路径（逗号分隔，. 为全部受支持文本）');
      if (!read) return;
      const send = await ctx.ui.input('其中可发送给主模型的路径');
      if (!send) return;
      scope = { read: prefixes(read), send: prefixes(send) };
      if (dual) {
        const second = await ctx.ui.input(dynamic ? '其中可发送给其他模型的路径' : '其中可发送给专家 B 的路径');
        if (!second) return;
        shared = prefixes(second);
      }
    } else if (response === '调整请求上限') {
      const raw = await ctx.ui.input(`总请求上限 ${used}–20`);
      if (!raw) return;
      const n = Number(raw);
      if (!Number.isInteger(n) || n < Math.max(1, used) || n > 20) throw new Error('请求上限超出范围');
      budget = n;
    } else return;
  }
}
function identityOrEmpty(model?: Model) {
  return model ? identity(model) : '';
}
export type Grant = NonNullable<Awaited<ReturnType<typeof authorize>>>;
export async function locate(
  ctx: ExtensionCommandContext,
  file: string,
  task: Intake,
  grant: Grant,
  send: typeof request,
  signal: AbortSignal,
) {
  if (task.selected) return task.selected;
  const { choices, available, required, router } = grant;
  const candidates = choices.map(({ id, name, reason }) => ({ id, name, reason }));
  const raw = await send(
    ctx.cwd,
    router,
    'design',
    `仅做路由，不读取源码。规划、比较、意图不明用 research，明确实施用 delivery。只能引用候选代号和获准模型。用户明确指定的项目不匹配或同名无法辨别时输出 {"kind":"unresolved","missing":"缺失标识"}。否则输出 {"kind":"selected","repoId":"候选代号","intent":"research","primary":{"model":"主模型","focus":"具体调查职责"},"second":{"model":"第二模型","focus":"不同的核实方向"},"reason":"选择理由"}。使用 models[0] 为主，${grant.dynamic ? 'research 只定位仓库与主模型，必须省略 second，后续由主控自主派工；delivery 按原职责分工，可选 models[1] 作为第二模型' : required ? '必须使用第二模型' : available.length === 1 ? '只允许单模型，省略 second' : '按需选择第二视角，单点任务省略 second'}。不得虚构模型能力。\n${JSON.stringify({ goal: task.goal, candidates, models: available, modelInfo: grant.modelInfo })}`,
    signal,
    () => {
      signal.throwIfAborted();
      if ((task.used ?? 0) >= grant.budget) throw new Error('路由额度不足');
      task.budget = grant.budget;
      task.used = (task.used ?? 0) + 1;
      (task.requests ??= []).push({ model: identity(router), api: router.api, role: 'route' });
      store(file, task);
    },
  );
  signal.throwIfAborted();
  const route = decode(RouteSchema, raw);
  if (route.kind === 'unresolved') throw new Error(`未定位项目：${route.missing}`);
  const chosen = choices.find((c) => c.id === route.repoId);
  const named = choices.filter((c) => c.reason !== '启动仓');
  const exact = named.filter((c) =>
    task.goal
      .toLowerCase()
      .match(/[a-z0-9][a-z0-9_-]+/g)
      ?.includes(c.name.toLowerCase()),
  );
  const valid = exact.length ? exact : named.length ? named : choices;
  if (!chosen || !valid.includes(chosen) || valid.some((c) => c !== chosen && c.name === chosen.name))
    throw new Error('候选仓库不匹配或同名，请补充明确路径');
  if (
    route.primary.model !== available[0] ||
    (grant.dynamic && route.intent === 'research' ? !!route.second : required && !route.second) ||
    (route.second && (route.second.model !== available[1] || route.primary.focus === route.second.focus))
  )
    throw new Error('路由未遵守授权模型与分工');
  task.selected = { repo: chosen.repo, base: chosen.base, route };
  store(file, task);
  return task.selected;
}
