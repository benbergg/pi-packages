import { decisionParams, parseDecision, reviewable, rootParams, verdict } from './delegation.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { queryWarpPolicy } from 'pi-protocol';
import { applyChanges, inspectChanges, inspectMemberCommits, previewChanges, type ApplyOptions } from './changes.ts';
import { memberPattern } from './protocol.ts';
import { type RoomState, persistState } from './room-state.ts';
import { refreshTracker } from './tracker.ts';
import { abortMember } from './worker-lifecycle.ts';
import { cancelDependents, stopQueued, dispatch } from './scheduler.ts';

export function policy(swarm: RoomState) {
  return queryWarpPolicy(swarm.pi.events);
}

export function access(swarm: RoomState, manual = false) {
  const initial = policy(swarm);
  const local = !initial.ready && !swarm.managedTeam ? swarm.localRoot : undefined;
  let rootId = local?.id;
  if (initial.grant && !initial.memberBriefs) {
    if (swarm.planRoot?.grant !== initial.grant || swarm.planRoot.revision !== initial.revision) {
      swarm.planRoot = { grant: initial.grant, scope: initial.scope, revision: initial.revision, id: randomUUID() };
    }
    rootId = swarm.planRoot.id;
  }
  swarm.managedTeam ||= initial.ready;
  const guarded = swarm.managedTeam;
  const task = swarm.managed ? swarm.active : undefined;
  function check() {
    if (local && (local !== swarm.localRoot || policy(swarm).ready)) throw new Error('根任务授权已失效');
    if (!guarded || (manual && !initial.grant)) return;
    const now = policy(swarm);
    const valid = swarm.managed ? task && swarm.active === task && task.phase === 'collecting' && task.mode :
      initial.grant && initial.grant === now.grant && initial.revision === now.revision && initial.scope?.trim() && initial.scope === now.scope;
    if (!now.taskPolicy || !valid) throw new Error('协作授权已失效，未发送正文');
  }
  check();
  const allowedTools = initial.grant && Array.isArray(initial.allowedTools)
    ? initial.allowedTools.filter((t): t is string => typeof t === 'string' && Boolean(t.trim()))
    : undefined;
  const memberBriefs = initial.grant && initial.memberBriefs && typeof initial.memberBriefs === 'object'
    ? { ...initial.memberBriefs }
    : undefined;
  return {
    guarded,
    check,
    rootId,
    local,
    writeScope: initial.writeScope,
    checkIntegration: initial.checkIntegration,
    acceptance: initial.acceptance,
    scope: initial.grant ? [initial.goal, initial.scope].filter(Boolean).join('\n') : local?.scope,
    ...(allowedTools?.length ? { allowedTools } : {}),
    ...(memberBriefs ? { memberBriefs } : {}),
    ...(initial.grant && initial.barrier ? { barrier: true } : {}),
  };
}

export async function retireRoot(swarm: RoomState, id: string) {
  for (const job of swarm.deferredJobs.values()) {
    if (job.rootId === id) stopQueued(swarm, job, '根任务授权已结束');
  }
  const running = new Set<string>();
  for (const item of swarm.assignments.values()) {
    if (item.rootId !== id || item.decision || item.retired) continue;
    item.retired = '根任务授权已结束';
    if (!item.report && swarm.members.has(item.name)) running.add(item.name);
  }
  persistState(swarm);
  refreshTracker(swarm);
  await Promise.all([...running].map(abortMember.bind(null, swarm)));
}

export function checkRoot(swarm: RoomState, auth: ReturnType<typeof access>, ctx: ExtensionContext, rootId?: string) {
  if (swarm.managed || (swarm.team && swarm.team.name !== 'main')) throw new Error('仅主控可派工和验收');
  if (auth.memberBriefs) {
    if (rootId) throw new Error('专项授权不能用于普通根任务');
    return;
  }
  if (!auth.rootId || (auth.local && !rootId)) throw new Error('缺少根任务授权，请先用 agent_root start');
  if ((rootId && auth.rootId !== rootId) || (auth.local && auth.local.cwd !== realpathSync(ctx.cwd)) || (swarm.team && swarm.team.cwd !== realpathSync(ctx.cwd))) throw new Error('根任务授权已失效');
}

export async function changes(swarm: RoomState, cwd: string, applyOpts?: ApplyOptions) {
  if (swarm.team?.name !== 'main') throw new Error('仅团队主控可检查或集成成员成果');
  const workspaces = new Map(swarm.members);
  // autoClose disconnects the worker, not its deliverable.
  for (const item of [...swarm.assignments.values()].reverse()) {
    if (!workspaces.has(item.name) && item.workspace.mode === 'worktree' && existsSync(item.workspace.directory)) {
      workspaces.set(item.name, item.workspace);
    }
  }
  return inspectChanges(cwd, workspaces, applyOpts);
}

export function registerReviewGate(swarm: RoomState) {
  swarm.pi.on('before_agent_start', async () => {
    if (swarm.team?.name !== 'main') return;
    const current = policy(swarm);
    if (swarm.localRoot && current.ready) {
      const id = swarm.localRoot.id;
      swarm.localRoot = undefined;
      await retireRoot(swarm, id);
    }
    if (swarm.planRoot && (current.grant !== swarm.planRoot.grant || current.revision !== swarm.planRoot.revision || current.scope !== swarm.planRoot.scope)) {
      const id = swarm.planRoot.id;
      swarm.planRoot = undefined;
      await retireRoot(swarm, id);
    }
  });

  swarm.pi.registerTool({
    name: 'agent_root', label: '协作根任务', executionMode: 'sequential',
    description: '非规划任务首次委派前用 start，必填 goal（用户目标）、acceptance（验收点）、estimate（预计人数和模型），补充 constraints；开发须声明 development。后续派工传返回的 rootId。结束或取消用 end 和 rootId。已有计划走原协作授权。',
    parameters: rootParams,
    async execute(_id, request, signal, _update, ctx) {
      if (swarm.managed || (swarm.team && swarm.team.name !== 'main') || policy(swarm).ready) throw new Error('仅非规划主控可管理独立根任务');
      if (request.action === 'end') {
        if (!swarm.localRoot || swarm.localRoot.id !== request.rootId) throw new Error('根任务授权已失效');
        swarm.localRoot = undefined;
        await retireRoot(swarm, request.rootId);
        return { content: [{ type: 'text', text: '已结束根任务授权' }], details: { rootId: request.rootId } };
      }
      if (swarm.localRoot) throw new Error('请先结束当前根任务');
      if (!request.goal || !request.acceptance || !request.estimate) throw new Error('首次授权须提供 goal、acceptance 和 estimate');
      const scope = [request.goal, request.constraints, `验收：${request.acceptance}`].filter(Boolean).join('\n');
      const mode = request.development ? '允许独立工作树开发、Shell 和预览后集成' : '仅共享只读';
      if (!ctx.hasUI || !await ctx.ui.confirm('允许本任务内成员协作？', `${scope}\n${ctx.cwd} · ${mode}\n${request.estimate}；成员会产生额外模型费用。`)) throw new Error('协作未批准，不自动重试');
      signal?.throwIfAborted();
      if (policy(swarm).ready || swarm.localRoot) throw new Error('授权环境已变更');
      const id = randomUUID();
      swarm.managedTeam = false;
      swarm.localRoot = { id, cwd: realpathSync(ctx.cwd), scope, development: request.development === true };
      return { content: [{ type: 'text', text: `根任务已授权 rootId=${id}` }], details: { rootId: id } };
    },
  });

  swarm.pi.on('tool_call', event => {
    if (!swarm.team || swarm.team.name === 'main') return;
    const tool = event.toolName;
    if (['agent_spawn', 'agent_assign', 'agent_root', 'agent_accept', 'agent_apply'].includes(tool)) return { block: true, reason: '成员不可二次派工、验收或集成' };
    if (tool === 'bash' && swarm.active?.writeScope?.allowBash === false) return { block: true, reason: '当前任务未授权 Shell' };
    if ((tool === 'write' || tool === 'edit') && swarm.active?.mode === 'worktree' && typeof event.input.path === 'string') {
      const path = relative(swarm.team.cwd, resolve(swarm.team.cwd, event.input.path));
      if (path === '..' || path.startsWith(`..${sep}`)) return { block: true, reason: '写入路径不在成员工作树内' };
    }
    if (swarm.managed) return; // The managing extension enforces the assignment policy.
    if (['read', 'ls', 'grep', 'find'].includes(tool)) return;
    if (swarm.active?.phase === 'collecting' && !event.parentToolCallId) {
      if (['agent_send', 'agent_report'].includes(tool)) return;
      if (swarm.active.mode === 'worktree' && ['edit', 'write', 'bash'].includes(tool)) return;
    }
    return { block: true, reason: '成员仅允许当前派工范围内的工具' };
  });


  swarm.pi.registerTool({
    name: 'agent_accept', label: '主控验收', executionMode: 'sequential',
    description: '主控核实原始证据后对普通回报作决定。通过填写 evidence，有下游时提供 handoff（结论、来源与限制）；否决填写 reason。仅通过才释放依赖。',
    parameters: decisionParams,
    async execute(_id, decision, signal, _update, ctx) {
      const item = swarm.assignments.get(decision.taskId);
      if (!item?.rootId || !reviewable(item) || item.decision) throw new Error('任务不在待验收状态');
      const auth = access(swarm);
      checkRoot(swarm, auth, ctx, item.rootId);
      if (item.scope !== auth.scope) throw new Error('验收范围已失效');
      item.decision = parseDecision(decision);
      persistState(swarm);
      refreshTracker(swarm);
      if (item.decision.decision === 'reject') cancelDependents(swarm, item.taskId, item.decision.reason);
      else for (const job of swarm.deferredJobs.values()) {
        if (!job.dependsOn.includes(item.taskId)) continue;
        try { await dispatch(swarm, job, ctx, signal); }
        catch (error) { stopQueued(swarm, job, error instanceof Error ? error.message : String(error)); }
      }
      return { content: [{ type: 'text', text: `${item.taskId} ${verdict(item)}` }], details: decision };
    },
  });


  const name = Type.String({ pattern: memberPattern });

  const paths = Type.Array(Type.String({ minLength: 1 }), { minItems: 1 });

  swarm.pi.registerTool({
    name: 'agent_changes', label: '成员变更预览',
    description: '主控只读查看成员相对首派基线的改动。指定 name 和 paths（仓库相对路径）预览补丁；默认仅无冲突新增/修改可取得 previewId，传 allowDelete: true 可预览删除，传 threeWay: true 可对主分支已推进的修改启用 3-way 预览，传 detectRenames: true 可识别文件重命名。',
    parameters: Type.Object({
      name: Type.Optional(name),
      paths: Type.Optional(paths),
      allowDelete: Type.Optional(Type.Boolean()),
      threeWay: Type.Optional(Type.Boolean()),
      detectRenames: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, { name, paths, allowDelete, threeWay, detectRenames }, _signal, _update, ctx) {
      if (paths && !name) throw new Error('预览文件须指定成员');
      const applyOpts: ApplyOptions = { allowDelete, threeWay, detectRenames };
      const view = await changes(swarm, ctx.cwd, applyOpts);
      const preview = name && paths ? await previewChanges(view, name, paths, applyOpts) : undefined;
      if (name && !view.worktrees.has(name)) throw new Error('请选择已绑定的独立工作树成员');
      const files = preview?.files ?? view.changes.filter(file => !name || file.name === name);
      const labels: Record<string, string> = { A: '新增', M: '修改', D: '删除', R: '重命名', T: '类型变化', U: '未解决冲突' };
      const lines = files.map(f => `${f.name} ${labels[f.kind] ?? f.kind} ${f.fromPath ? `${JSON.stringify(f.fromPath)} → ` : ''}${JSON.stringify(f.path)}${f.conflict ? ` · ${f.conflict}` : ''}`);
      const commits = name ? await inspectMemberCommits(view.worktrees.get(name)!) : [];
      if (commits.length && !preview) {
        lines.push(`未合入提交（${commits.length}）：`, ...commits.slice(0, 10).map(c => `  ${c}`));
      }
      if (preview) {
        lines.push(preview.patch.toString('utf8'));
        if (preview.dryRunError) lines.push(`预检冲突：${preview.dryRunError}`);
        if (preview.previewId) lines.push(`previewId: ${preview.previewId}`);
      }
      return { content: [{ type: 'text', text: lines.join('\n') || '无独立工作树变更' }], details: { files, previewId: preview?.previewId, ...(commits.length ? { commits } : {}) } };
    },
  });

  swarm.pi.registerTool({
    name: 'agent_apply', label: '集成已选成员成果', executionMode: 'sequential',
    description: '仅主控在授权范围内按预览的 name、paths 原顺序和 previewId 写入主工作区（与预览相同的 allowDelete / threeWay / detectRenames 选项），不暂存、提交或合并。',
    parameters: Type.Object({
      name,
      paths,
      previewId: Type.String({ minLength: 1 }),
      allowDelete: Type.Optional(Type.Boolean()),
      threeWay: Type.Optional(Type.Boolean()),
      detectRenames: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, { name, paths, previewId, allowDelete, threeWay, detectRenames }, signal, _update, ctx) {
      const auth = access(swarm);
      const prior = [...swarm.assignments.values()].findLast(a => a.name === name);
      if (!prior?.rootId || (auth.local && !auth.local.development)) throw new Error('缺少开发授权');
      checkRoot(swarm, auth, ctx, prior.rootId);
      const applyOpts: ApplyOptions = { allowDelete, threeWay, detectRenames };
      const view = await changes(swarm, ctx.cwd, applyOpts);
      const preview = await previewChanges(view, name, paths, applyOpts);
      signal?.throwIfAborted();
      auth.check();
      auth.checkIntegration?.(preview.files.flatMap(f => f.fromPath ? [f.fromPath, f.path] : [f.path]));
      await applyChanges(view.root, preview, previewId, applyOpts);
      return { content: [{ type: 'text', text: `已写入主工作区，未暂存：${paths.join('、')}` }], details: { name, paths } };
    },
  });

}
