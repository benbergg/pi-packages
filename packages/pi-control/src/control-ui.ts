import { basename } from 'node:path';
import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import type { TrackedSession, TrackedState } from './control-monitor.ts';

const states = {
  needs_approval: ['⚠', '待确认'],
  error: ['✗', '异常'],
  working: ['●', '运行'],
  starting: ['○', '待命'],
  done: ['✓', '完成'],
  stopped: ['■', '停止'],
} as const;
const order = Object.keys(states) as TrackedState[];
export function sortedSessions(sessions: Iterable<TrackedSession>) {
  return [...sessions].sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state));
}
export function brief(text: string, length = 48) {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > length ? line.slice(0, length) + '…' : line;
}
function elapsed(s: TrackedSession) {
  if (s.state === 'starting') return '';
  const start = s.delegatedAt ?? s.status?.startedAt;
  if (!start) return '';
  const seconds = Math.max(0, Math.floor(((s.endedAt ?? Date.now()) - start) / 1000));
  return `${seconds >= 60 ? Math.floor(seconds / 60) + 'm' : ''}${seconds % 60}s`;
}
export function sessionLine(s: TrackedSession) {
  const [icon, name] = states[s.state];
  const phase = s.status?.factory.task?.phase;
  let detail: string = name;
  if (s.state === 'needs_approval')
    detail += `：${brief(s.status!.pendingPrompts[0].title, 32)} → /ctl approve`;
  if (s.state === 'working' && phase) detail = `Factory: ${phase}`;
  if (s.state === 'error' && s.disconnectReason) detail += `：${brief(s.disconnectReason)}`;
  const task = brief(s.label || s.lastDelegation || '', 32);
  return `${icon} ${s.sessionId} [${basename(s.cwd)}/${s.mode}] ${task ? task + ' · ' : ''}${detail} ${elapsed(s)}`.trim();
}
export function controlPanel(ui: ExtensionUIContext, sessions: Map<string, TrackedSession>) {
  let timer: NodeJS.Timeout | undefined;
  return function render() {
    const rows = sortedSessions(sessions.values());
    const active = rows.some((s) => s.state === 'working' || s.state === 'needs_approval');
    if (active && !timer) timer = setInterval(render, 1000).unref();
    if (!active) {
      clearInterval(timer);
      timer = undefined;
    }
    const counts = order.flatMap((state) => {
      const n = rows.filter((s) => s.state === state).length;
      const [icon, name] = states[state];
      return n ? [`${icon} ${n}${name}`] : [];
    });
    ui.setStatus('pi-control', rows.length ? 'ctl: ' + counts.join(' · ') : undefined);
    const lines = [`Pi 受控会话 (${rows.length})`];
    for (const s of rows.slice(0, 6)) {
      const line = sessionLine(s);
      const color = s.state === 'needs_approval' ? 'warning' : s.state === 'error' ? 'error' : undefined;
      lines.push(color ? ui.theme.fg(color, line) : line);
    }
    if (rows.length > 6) lines.push(`… 另有 ${rows.length - 6} 个会话，/ctl 查看全部`);
    ui.setWidget('pi-control', rows.length ? lines : undefined);
  };
}
