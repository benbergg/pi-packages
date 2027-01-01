import { reviewable, verdict } from './delegation.ts';
import { readdirSync } from 'node:fs';
import { createLiveTrackerWidget, liveStatusBar, memberView, type Line, reportView, type AssignmentView, type LiveMemberEntry } from './team-view.ts';
import { waitCycles } from './scheduler.ts';
import { cycleWarning, describeReport, describeWorkspace as describe, memberStatus, recent, type MemberStatus, type RecordItem, type Report } from './protocol.ts';
import { type RoomState, mergeMemberActivity } from './room-state.ts';

export function stopTrackerTimer(swarm: RoomState) {
  if (swarm.trackerTimer) {
    clearInterval(swarm.trackerTimer);
    swarm.trackerTimer = undefined;
  }
}

export function currentWork(swarm: RoomState, statuses?: Map<string, MemberStatus>) {
  const groups: Record<'需处理' | '待验收' | '执行中', RecordItem[]> = { 需处理: [], 待验收: [], 执行中: [] };
  const replaced = new Set<string>();
  const latest = new Map<string, RecordItem>();
  for (const item of swarm.assignments.values()) {
    if (item.delivery !== 'submitted') continue;
    latest.set(item.name, item);
    if (item.previousTaskId) replaced.add(item.previousTaskId);
  }
  for (const item of swarm.assignments.values()) {
    if (item.retired || item.decision) continue;
    if (reviewable(item)) {
      if (item.rootId) groups.待验收.push(item);
    } else if (item.report) {
      if (replaced.has(item.taskId)) continue;
      if (!item.rootId && (!swarm.members.has(item.name) || latest.get(item.name) !== item)) continue;
      groups.需处理.push(item);
    } else if (item.delivery === '投递不确定' || !swarm.members.has(item.name) || statuses?.get(item.name)?.state === 'offline') {
      groups.需处理.push(item);
    } else {
      groups.执行中.push(item);
    }
  }
  return groups;
}

export function refreshTracker(swarm: RoomState) {
  const ctx = swarm.mainUiCtx;
  if (!ctx?.hasUI || swarm.team?.name !== 'main') {
    stopTrackerTimer(swarm);
    return;
  }
  const work = currentWork(swarm);
  const running = new Map(work.执行中.map(item => [item.name, item]));
  const entries: LiveMemberEntry[] = [...new Set([...swarm.opening, ...running.keys()])].map(name => {
    const meta = swarm.memberMeta.get(name);
    const job = swarm.opening.has(name) ? undefined : running.get(name);
    return {
      name, phase: job ? 'running' : 'starting', launchMode: meta?.launchMode, model: meta?.model,
      startedAt: job?.startedAt ?? job?.activity.at ?? meta?.openedAt ?? Date.now(),
      activityEvent: job?.activity.event ?? '正在启动并握手',
    };
  });
  const draw = () => {
    const now = Date.now();
    ctx.ui.setWidget?.('warp-team', entries.length ? (_tui, theme) => createLiveTrackerWidget(entries, now, theme) : undefined);
    ctx.ui.setStatus('warp-team', liveStatusBar(entries, now, work.待验收.length, work.需处理.length, swarm.deferredJobs.size));
  };
  stopTrackerTimer(swarm);
  draw();
  if (entries.length) {
    swarm.trackerTimer = setInterval(draw, 1000);
    swarm.trackerTimer.unref?.();
  }
}

export function notify(
  swarm: RoomState,
  content: string,
  details?: { taskId: string; assignment: AssignmentView } | { summary: ReturnType<typeof reportView> },
  triggerTurn = true,
) {
  swarm.pi.sendMessage({
    customType: details && 'taskId' in details ? 'warp-assignment' : 'warp-team',
    content,
    display: true,
    details,
  }, { triggerTurn, deliverAs: 'followUp' });
}

export type ListDetails = { reports: Report[]; cycles?: string[][]; summary?: Line[] };
export async function list(swarm: RoomState, filter?: string, taskId?: string, all = false): Promise<ListDetails & { text: string }> {
  if (!swarm.team) return { text: '暂无团队', reports: [] };
  const { room } = swarm.team;
  const sockets = new Set(readdirSync(room).filter(f => f.endsWith('.sock')).map(f => f.slice(0, -5)));
  const connections = new Set([...sockets, ...swarm.members.keys(), ...swarm.opening]);
  connections.delete('main');
  const queued = [...swarm.deferredJobs.values()].map(j => [j, '等待前置验收'] as const);
  const target = taskId ? (swarm.assignments.get(taskId) ?? swarm.deferredJobs.get(taskId) ?? swarm.stopped.get(taskId)?.[0])?.name : filter;
  if (taskId && (!target || (filter && target !== filter))) return { text: '未找到任务', reports: [] };
  const probes = target ? [target] : [...connections];
  const statuses = new Map(await Promise.all(probes.filter(n => sockets.has(n)).map(async n => [n, await memberStatus(room, n)] as const)));
  const history = [...swarm.assignments.values()];
  const cycles = taskId ? [] : waitCycles(history).filter(c => !filter || c.includes(filter));
  const warnings = cycles.map(cycleWarning);
  const reports: Report[] = [];
  function detail(name: string, items: RecordItem[]) {
    const status = statuses.get(name) ?? { state: 'offline' };
    const workspace = swarm.members.get(name);
    return [`${name}: ${status.state}`, ...(workspace ? [describe(workspace)] : []), ...items.map(item => {
      if (item.report) reports.push(item.report);
      const result = item.report ? describeReport(item.report) : `${item.delivery} ${status.state === 'offline' ? '结果未知' : '尚未收到'}`;
      mergeMemberActivity(item, status);
      const decision = verdict(item);
      return `${item.taskId} 任务：${item.task}\n${recent(item.activity)}\n回报：${result}${decision ? `\n${decision}` : ''}`;
    })].join('\n');
  }
  if (target) {
    const items = history.filter(item => item.name === target && (!taskId || item.taskId === taskId));
    const lines = [...warnings, ...[...queued, ...swarm.stopped.values()].filter(([j]) => j.name === target && (!taskId || j.taskId === taskId))
      .map(([j, why]) => `${j.name} ${j.taskId} · ${why} · ${j.task}`)];
    if (items.length || (!taskId && (connections.has(target) || statuses.has(target)))) lines.push(detail(target, items));
    return { text: lines.join('\n') || '未找到成员', reports, cycles };
  }
  if (all) {
    const latest = new Map(history.map(item => [item.name, item]));
    const stoppedByName = new Map([...swarm.stopped.values()].map(([job]) => [job.name, job.taskId]));
    const waiting = new Map(queued.map(([job]) => [job.name, job.taskId]));
    const names = new Set([...connections, ...latest.keys(), ...stoppedByName.keys(), ...waiting.keys()]);
    const lines = [...names].map(name => {
      const item = latest.get(name);
      const workspace = swarm.members.get(name);
      const state = swarm.opening.has(name) ? '启动中' : statuses.get(name)?.state ?? (workspace ? 'offline' : item ? '已关闭' : '未启动');
      const result = item?.decision ? (item.decision.decision === 'accept' ? '已验收' : '已否决')
        : item?.retired ? '仅留档' : item && (verdict(item) || item.report?.progress?.state || item.report?.status || item.delivery);
      return [`${name}: ${state}`, workspace && (workspace.mode === 'shared' ? '共享' : '独立工作树'),
        item && `${item.taskId} ${result}`,
        waiting.has(name) && `等待前置 ${waiting.get(name)}`, stoppedByName.has(name) && `已停止 ${stoppedByName.get(name)}`,
      ].filter(Boolean).join(' · ');
    });
    return { text: [...warnings, ...lines, '/warp-team list <成员> 查看完整历史'].join('\n'), reports, cycles };
  }
  const work = currentWork(swarm, statuses);
  const lines = [...warnings];
  const summary: Line[] = warnings.map(text => ({ text, color: 'warning' }));
  function append(text: string, color?: Line['color']) {
    lines.push(text);
    summary.push({ text, color });
  }
  for (const [group, items] of Object.entries(work)) {
    if (!items.length && !(group === '执行中' && swarm.opening.size)) continue;
    append(`【${group}】`, 'accent');
    if (group === '执行中') for (const name of swarm.opening) append(`${name} · 启动中`);
    for (const item of items) {
      lines.push(detail(item.name, [item]));
      summary.push(...memberView(item, statuses.get(item.name)?.state ?? 'offline', recent(item.activity)));
    }
  }
  if (queued.length) append('【等待前置】', 'accent');
  for (const [j] of queued) append(`${j.name} ${j.taskId} · ${j.task}`);
  if (lines.length === warnings.length) append('当前无待办');
  const rootId = swarm.localRoot?.id ?? swarm.planRoot?.id;
  const stoppedCount = [...swarm.stopped.values()].filter(([j, why]) => (rootId && j.rootId === rootId) || why.startsWith('重启后未恢复授权')).length;
  if (stoppedCount) append(`已停止排队 ${stoppedCount} · 查全部成员了解详情`);
  const idle = [...statuses.values()].filter(s => s.state === 'idle').length;
  append(`空闲连接 ${idle} · /warp-team list --all`, 'dim');
  return { text: lines.join('\n'), reports, cycles, summary };
}
