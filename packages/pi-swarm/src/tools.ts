import { contextFields } from './delegation.ts';
import { randomUUID } from 'node:crypto';
import { type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Text } from '@earendil-works/pi-tui';
import { PI_EVENTS, PROTOCOL_VERSION, type CloseAdvisoryEvent, type WarpCapabilities, type OpenFactoryTeam, type OpenResearchTeam, type QueryModels, type TeamControlHooks, type TeamControlSnapshot, type TeamMemberSnapshot } from 'pi-protocol';
import { openResearchTeam, openFactoryTeam } from './in-memory-teams.ts';
import { modelQuery } from './models.ts';
import { format, registerMessages } from './team-view.ts';
import { attachWorker, launchWorker, type LaunchMode, type LaunchOptions, type ThinkingLevel } from 'pi-runtime/launcher';
import { memberPattern } from './protocol.ts';
import { RoomState, recover } from './room-state.ts';
import { type ListDetails, list } from './tracker.ts';
import { send, open, close, attachMember, abortMember } from './worker-lifecycle.ts';
import { dispatch } from './scheduler.ts';
import { access, registerReviewGate } from './review-gate.ts';
import { registerWorkerSession } from './worker-session.ts';

export function registerTeam(pi: ExtensionAPI, launch = launchWorker, attach = attachWorker) {
  const swarm = new RoomState(pi, launch, attach);
  registerReviewGate(swarm);
  registerWorkerSession(swarm);
  if (!swarm.managed && !process.env.PI_WARP_MEMBER) {
    pi.events?.on(PI_EVENTS.RESEARCH_TEAM, data => {
      (data as { openResearch?: OpenResearchTeam }).openResearch = openResearchTeam;
    });
    pi.events?.on(PI_EVENTS.MODEL_QUERY, data => {
      (data as { query?: QueryModels }).query = swarm.query;
    });
    pi.registerTool({
      name: 'agent_models', label: '派工模型',
      description: '派工前查询本会话可用模型、能力档及额度窗口。共享池不可累加，未知不代表可用。只读，不发模型请求。',
      parameters: Type.Object({
        minTier: Type.Optional(Type.Union([Type.Literal('low'), Type.Literal('medium'), Type.Literal('high')])),
        minContext: Type.Optional(Type.Integer({ minimum: 0 })),
        minRemainingPct: Type.Optional(Type.Number({ minimum: 0, maximum: 100 })),
      }),
      async execute(_id, need, _signal, _update, ctx) {
        const details = await modelQuery(ctx, pi.events)(need);
        return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
      },
    });
  }
  if (!swarm.managed) pi.events?.on(PI_EVENTS.FACTORY_TEAM, data => {
    (data as { open?: OpenFactoryTeam }).open = openFactoryTeam;
  });
  for (const event of [PI_EVENTS.SWARM_CAPABILITIES, PI_EVENTS.WARP_CAPABILITIES]) {
    pi.events?.on(event, (data) => {
      const caps = data as WarpCapabilities;
      caps.protocolVersion = PROTOCOL_VERSION;
      caps.available = true;
      caps.launchModes = ['tab', 'split', 'headless'];
      caps.supportsAutoFallback = true;
      caps.supportsWatchdog = true;
    });
  }

  pi.events?.on(PI_EVENTS.CLOSE_ADVISORY, (data) => {
    if (swarm.team?.name !== 'main') return;
    const payload = data as Partial<CloseAdvisoryEvent> | undefined;
    const names = Array.isArray(payload?.names)
      ? payload.names.filter((n): n is string => typeof n === 'string')
      : [];
    for (const memberName of names) {
      const ws = swarm.members.get(memberName);
      if (ws?.mode === 'shared' && !swarm.opening.has(memberName)) {
        void close(swarm, memberName, swarm.mainUiCtx).catch(() => {});
      }
    }
  });

  registerMessages(swarm.pi);

  const name = Type.String({ pattern: memberPattern });
  pi.registerTool({
    name: 'agent_spawn', label: 'Swarm 新成员派工',
    promptGuidelines: ['agent_spawn 仅在能独立交付或复核时使用。非规划先 agent_root start。任务写清分工、约束、证据入口和验收点。收到普通回报后主控核实并用 agent_accept 决定；求助以 previousTaskId 补齐材料续派，勿用聊天修订。专项评审和会诊按原流程。'],
    description: '用户授权后新建成员启动 Pi（默认开 Warp Tab，若 Warp Local Control 可用则后台静默建 Tab；传 split: true 在指定 tabId 或主控锚定 Tab 内动态分屏不抢焦点，若 Local Control 不可用会自动降级为 headless 后台运行；传 headless: true 直接后台无头运行；传 autoClose: true 则收到回报后自动关闭成员与分屏/Tab 窗口；可传 model / provider / thinking 指定成员模型；可传 dependsOn 指定前置 taskId 列表，依赖均经主控验收后注入核实依据和交接材料），不继承对话，支持并行派工。开发必须传 base（如 HEAD）创建独立工作树；省略仅共享分析沟通。明确范围、分工和验收。自动回报后核实汇总，勿轮询或自动回执。',
    parameters: Type.Object({
      name,
      ...contextFields,
      task: Type.String(),
      base: Type.Optional(Type.String()),
      dependsOn: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
      headless: Type.Optional(Type.Boolean()),
      split: Type.Optional(Type.Boolean()),
      strictMode: Type.Optional(Type.Boolean()),
      autoClose: Type.Optional(Type.Boolean()),
      barrier: Type.Optional(Type.Boolean({ description: '启用团队汇合屏障：并发派发多成员时，先完成的成员静默入队，待全员回报后一次性唤醒主控归并' })),
      tabId: Type.Optional(Type.String({ minLength: 1 })),
      model: Type.Optional(Type.String({ minLength: 1 })),
      provider: Type.Optional(Type.String({ minLength: 1 })),
      thinking: Type.Optional(Type.Union([
        Type.Literal('off'),
        Type.Literal('minimal'),
        Type.Literal('low'),
        Type.Literal('medium'),
        Type.Literal('high'),
        Type.Literal('xhigh'),
        Type.Literal('max'),
      ])),
    }),
    async execute(_id, { name, task, base, dependsOn, headless, split, strictMode, autoClose, barrier, tabId, model, provider, thinking, ...context }, signal, _update, ctx) {
      if (!task.trim()) throw new Error('任务不能为空');
      if (headless && split) throw new Error('headless 与 split 不能同时为 true');
      signal?.throwIfAborted();
      const mode: LaunchMode | undefined = split ? 'split' : headless === undefined ? undefined : headless ? 'headless' : 'tab';
      const launchOptions = {
        mode,
        ...(strictMode !== undefined ? { strictMode } : {}),
        ...(autoClose !== undefined ? { autoClose } : {}),
        ...(tabId !== undefined ? { tabId } : {}),
        model,
        provider,
        thinking,
      };
      return dispatch(swarm, { ...context, taskId: randomUUID(), name, task, base, barrier, launchOptions, dependsOn: [...new Set(dependsOn)] }, ctx, signal);
    },
  });

  pi.registerTool({
    name: 'agent_assign', label: '续派任务',
    description: '主控向已有空闲成员派新任务；默认沿用原目录和分支，传 base（如 HEAD）可将干净的独立工作树安全重置到新基线以复用成员池；可传 dependsOn 指定前置 taskId 列表，依赖均经主控验收后派发。补取、返工须传 previousTaskId 和更新的 inputs。共享成员仅分析沟通。',
    parameters: Type.Object({
      ...contextFields,
      name,
      task: Type.String(),
      base: Type.Optional(Type.String()),
      dependsOn: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
      barrier: Type.Optional(Type.Boolean({ description: '启用团队汇合屏障：等待全部并发成员回报后一次性唤醒主控' })),
    }, { additionalProperties: false }),
    async execute(_id, { dependsOn, ...request }, signal, _update, ctx) {
      if (!request.task.trim()) throw new Error('任务不能为空');
      return dispatch(swarm, { ...request, taskId: randomUUID(), dependsOn: [...new Set(dependsOn)] }, ctx, signal);
    },
  });

  pi.registerTool({
    name: 'agent_attach', label: '按需打开成员终端', executionMode: 'sequential',
    description: '主控在 Warp 中按需为指定成员（尤其是无头成员）打开终端（默认在主控锚定 Tab 分屏，可传 tabId 指定目标 Tab）并查看其工作目录与最近日志。',
    parameters: Type.Object({ name, tabId: Type.Optional(Type.String({ minLength: 1 })) }, { additionalProperties: false }),
    async execute(_id, { name, tabId }) {
      const { text, details } = await attachMember(swarm, name, tabId);
      return { content: [{ type: 'text' as const, text }], details };
    },
  });

  pi.registerTool({
    name: 'agent_close', label: '关闭成员并清理', executionMode: 'sequential',
    description: '主控断开成员连接并移出团队；传 removeWorktree: true 可同步清理独立工作树和分支（未提交改动需 force: true）。',
    parameters: Type.Object({
      name,
      removeWorktree: Type.Optional(Type.Boolean()),
      force: Type.Optional(Type.Boolean()),
    }, { additionalProperties: false }),
    async execute(_id, { name, removeWorktree, force }, _signal, _update, ctx) {
      const { text, details } = await close(swarm, name, ctx, { removeWorktree, force });
      return { content: [{ type: 'text' as const, text }], details };
    },
  });

  pi.registerTool({
    name: 'agent_abort', label: '中止成员任务', executionMode: 'sequential',
    description: '主控向正在执行的成员发送中止请求，取消当前卡住或不再需要的任务，不关闭成员 Tab。',
    parameters: Type.Object({ name }, { additionalProperties: false }),
    async execute(_id, { name }) {
      const { text, details } = await abortMember(swarm, name);
      return { content: [{ type: 'text' as const, text }], details };
    },
  });

  pi.registerTool({
    name: 'agent_recover', label: '恢复团队连接', executionMode: 'sequential',
    description: '主控重启后重连尚未关闭的团队房间，恢复成员工作树绑定、元数据与派工记录；省略 room 自动匹配当前目录最近团队。',
    parameters: Type.Object({ room: Type.Optional(Type.String()) }, { additionalProperties: false }),
    async execute(_id, { room }, _signal, _update, ctx) {
      const { text, details } = await recover(swarm, ctx, room);
      return { content: [{ type: 'text' as const, text }], details };
    },
  });

  const listParams = Type.Object({ name: Type.Optional(name), taskId: Type.Optional(Type.String()), all: Type.Optional(Type.Boolean()) });
  pi.registerTool<typeof listParams, ListDetails>({
    name: 'agent_list', label: '团队进度', description: '默认查当前待办与循环等待，all:true 查连接和历史索引，name 查完整历史，taskId 查单项。idle、submitted、已回报均不表示完成。核实成员自报结果，遇阻塞按原因和依赖协调后再续派。',
    parameters: listParams,
    renderResult(result, { expanded }, theme, ctx) {
      const summary = result.details?.summary;
      const text = !expanded && !ctx.isError && summary
        ? `${format(summary, theme)}\n${ctx.keyHint('app.tools.expand', '查看本次查询全文')}`
        : result.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
      return new Text(text, 0, 0);
    },
    async execute(_id, { name, taskId, all }) {
      const { text, ...details } = await list(swarm, name, taskId, all);
      return { content: [{ type: 'text', text }], details };
    },
  });

  pi.registerCommand('warp-team', {
    description: 'Warp OSS 协作：open [--headless|--split] [--tab <tabId>] [--model <id>] [--provider <name>] [--thinking <level>] <成员名...> | list [成员|--all] | assign <成员> <任务> | send <成员> <聊天> | attach <成员> [--tab <tabId>] | abort <成员> | close <成员> [--remove-worktree] [--force] | reconnect [room]',
    async handler(args, ctx) {
      const [action, ...names] = args.trim().split(/\s+/);
      const body = args.trim().replace(/^\S+\s+\S+\s+/, '');
      if (action === 'open' && names.length) {
        let headless = false;
        let split = false;
        let tabId: string | undefined;
        let model: string | undefined;
        let provider: string | undefined;
        let thinking: ThinkingLevel | undefined;
        const targets: string[] = [];
        for (let i = 0; i < names.length; i++) {
          const token = names[i];
          if (token === '--headless') headless = true;
          else if (token === '--split') split = true;
          else if (token === '--tab') { tabId = names[++i]; if (!tabId) throw new Error('--tab 需要指定 tabId'); }
          else if (token.startsWith('--tab=')) tabId = token.slice('--tab='.length);
          else if (token === '--model') { model = names[++i]; if (!model) throw new Error('--model 需要指定模型名'); }
          else if (token.startsWith('--model=')) model = token.slice('--model='.length);
          else if (token === '--provider') { provider = names[++i]; if (!provider) throw new Error('--provider 需要指定提供商'); }
          else if (token.startsWith('--provider=')) provider = token.slice('--provider='.length);
          else if (token === '--thinking') { thinking = names[++i] as ThinkingLevel; if (!thinking) throw new Error('--thinking 需要指定级别'); }
          else if (token.startsWith('--thinking=')) thinking = token.slice('--thinking='.length) as ThinkingLevel;
          else targets.push(token);
        }
        if (headless && split) throw new Error('--headless 与 --split 不能同时指定');
        if (!targets.length) return ctx.ui.notify('/warp-team open [--headless|--split] [--tab <tabId>] [--model <id>] [--provider <name>] [--thinking <level>] <成员名...>', 'info');
        const auth = access(swarm, true);
        const launchOptions: Pick<LaunchOptions, 'mode' | 'tabId' | 'model' | 'provider' | 'thinking'> = {
          mode: split ? 'split' : headless ? 'headless' : undefined,
          ...(tabId !== undefined ? { tabId } : {}),
          model,
          provider,
          thinking,
        };
        await Promise.all(targets.map(async name => {
          await open(swarm, name, ctx, auth, undefined, undefined, launchOptions);
          const actualMode = swarm.memberMeta.get(name)?.launchMode;
          const tags = [actualMode === 'split' ? '分屏' : actualMode === 'headless' ? '无头后台' : '', tabId ? `Tab ${tabId}` : '', model ? `模型 ${provider ? `${provider}/` : ''}${model}` : ''].filter(Boolean);
          ctx.ui.notify(`${name} 已连接${tags.length ? `（${tags.join('，')}）` : ''}，共享目录`, 'info');
        }));
      } else if (action === 'list') {
        const result = await list(swarm, names.find(n => n !== '--all'), undefined, names.includes('--all'));
        ctx.ui.notify(result.summary ? format(result.summary) : result.text, 'info');
      } else if (action === 'assign' && names.length >= 2) ctx.ui.notify((await dispatch(swarm, { name: names[0], task: body, taskId: randomUUID(), rootId: swarm.localRoot?.id, dependsOn: [] }, ctx)).content[0].text, 'info');
      else if (action === 'send' && names.length >= 2) ctx.ui.notify(await send(swarm, names[0], body, access(swarm, true)), 'info');
      else if (action === 'attach' && names.length) {
        let tabId: string | undefined;
        let targetName: string | undefined;
        for (let i = 0; i < names.length; i++) {
          const token = names[i];
          if (token === '--tab') { tabId = names[++i]; if (!tabId) throw new Error('--tab 需要指定 tabId'); }
          else if (token.startsWith('--tab=')) tabId = token.slice('--tab='.length);
          else if (!targetName) targetName = token;
        }
        if (!targetName) return ctx.ui.notify('/warp-team attach <成员> [--tab <tabId>]', 'info');
        ctx.ui.notify((await attachMember(swarm, targetName, tabId)).text, 'info');
      }
      else if (action === 'abort' && names.length) ctx.ui.notify((await abortMember(swarm, names[0])).text, 'info');
      else if (action === 'reconnect') ctx.ui.notify((await recover(swarm, ctx, names[0])).text, 'info');
      else if (action === 'close' && names.length) {
        const removeWorktree = names.includes('--remove-worktree');
        const force = names.includes('--force');
        const target = names.find(token => !token.startsWith('--'));
        if (!target) return ctx.ui.notify('/warp-team close <成员> [--remove-worktree] [--force]', 'info');
        ctx.ui.notify((await close(swarm, target, ctx, { removeWorktree, force })).text, 'info');
      } else ctx.ui.notify('/warp-team open [--headless] api web | list [成员|--all] | assign api 任务 | send api 消息 | attach api | abort api | close api [--remove-worktree] | reconnect [room]', 'info');
    },
  });

  pi.registerTool({
    name: 'agent_send', label: '团队消息', description: '仅聊天，忙时排队，不建立任务。主控名 main，不自动互相回执。',
    parameters: Type.Object({ to: Type.String(), message: Type.String() }),
    async execute(_id, { to, message }) {
      const status = await send(swarm, to, message);
      return { content: [{ type: 'text', text: status }], details: { to, status } };
    },
  });

  const hooks: TeamControlHooks = {
    snapshot(): TeamControlSnapshot | undefined {
      if (!swarm.team) return undefined;
      const history = [...swarm.assignments.values()];
      const names = new Set([...swarm.opening, ...swarm.members.keys()]);
      const memberList: TeamMemberSnapshot[] = [];
      for (const memberName of names) {
        const ws = swarm.members.get(memberName);
        const meta = swarm.memberMeta.get(memberName);
        const latest = history.findLast(item => item.name === memberName);
        memberList.push({
          name: memberName,
          mode: ws?.mode ?? 'shared',
          directory: ws?.directory ?? swarm.team.cwd,
          ...(meta?.launchMode ? { launchMode: meta.launchMode } : {}),
          ...(meta?.model ? { model: meta.model } : {}),
          ...(meta?.pid ? { pid: meta.pid } : {}),
          ...(swarm.opening.has(memberName) ? { opening: true } : {}),
          ...(latest ? {
            latestTaskId: latest.taskId,
            latestDelivery: latest.delivery,
            ...(latest.report ? { latestStatus: latest.report.status, latestProgress: latest.report.progress } : {}),
            activity: latest.activity,
            ...(latest.startedAt ? { startedAt: latest.startedAt } : {}),
            ...(latest.finishedAt ? { finishedAt: latest.finishedAt } : {}),
          } : {}),
        });
      }
      const pendingAssignments = history.filter(item => !item.report && item.delivery !== '投递不确定').length;
      return {
        room: swarm.team.room,
        name: swarm.team.name,
        memberCount: memberList.length,
        members: memberList,
        assignmentCount: history.length,
        pendingAssignments,
        deferredCount: swarm.deferredJobs.size,
        barrierQueuedCount: swarm.barrierQueuedCount,
      };
    },
    abortMember: (targetName: string) => abortMember(swarm, targetName),
    closeMember: (targetName: string, options?: { removeWorktree?: boolean; force?: boolean }) => close(swarm, targetName, swarm.mainUiCtx, options),
  };
  pi.events?.on?.(PI_EVENTS.TEAM_CONTROL, slot => Object.assign(slot as object, { hooks }));
  return hooks;
}
