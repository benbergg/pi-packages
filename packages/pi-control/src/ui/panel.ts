import { basename } from 'node:path';
import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import { truncateToWidth } from '@earendil-works/pi-tui';
import type { TrackedSession, TrackedState } from './monitor.ts';

const states = {
  needs_approval: ['⚠', '待确认'],
  error: ['✗', '异常'],
  working: ['●', '运行'],
  starting: ['○', '待命'],
  done: ['✓', '完成'],
  stopped: ['■', '停止'],
} as const;
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;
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
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`;
}
function domainPhase(s: TrackedSession): string | undefined {
  const domains = s.status?.domains;
  if (domains) {
    for (const [name, snap] of Object.entries(domains)) {
      if (snap?.available && snap.phase) {
        const label = name[0].toUpperCase() + name.slice(1);
        return `${label}: ${snap.phase}`;
      }
    }
  }
  const phase = s.status?.factory?.task?.phase;
  return phase ? `Factory: ${phase}` : undefined;
}
function telemetry(s: TrackedSession): string[] {
  const st = s.status;
  if (!st) return [];
  const parts: string[] = [];
  if (st.model?.id) parts.push(st.model.id);
  if (st.team && st.team.memberCount > 0) {
    const active = st.team.pendingAssignments;
    parts.push(active > 0 ? `Team ${active}/${st.team.memberCount}` : `Team ${st.team.memberCount}`);
  }
  if (st.usage && (st.usage.turns > 0 || st.usage.toolCalls > 0)) {
    const u = st.usage;
    parts.push(u.toolCalls > 0 ? `${u.turns}轮/${u.toolCalls}工具` : `${u.turns}轮`);
  }
  if (st.contextUsage?.percent != null) {
    parts.push(`${Math.round(st.contextUsage.percent)}%ctx`);
  }
  if (st.usage && st.usage.cost > 0) {
    parts.push(`$${st.usage.cost < 0.01 ? st.usage.cost.toFixed(3) : st.usage.cost.toFixed(2)}`);
  }
  return parts;
}
export function sessionLine(s: TrackedSession, opts: { spinner?: string; width?: number } = {}) {
  const [baseIcon, name] = states[s.state];
  const reconnecting = !s.connected && (s.state === 'working' || s.state === 'needs_approval' || s.state === 'starting');
  const icon = reconnecting ? '↻' : s.state === 'working' && opts.spinner ? opts.spinner : baseIcon;
  const phase = domainPhase(s);
  let detail: string = name;
  if (s.state === 'needs_approval') {
    const title = s.status?.pendingPrompts[0]?.title ?? '';
    detail += title ? `：${brief(title, 32)} → /ctl approve` : ' → /ctl approve';
  } else if (s.state === 'working' && phase) {
    detail = phase;
  } else if (s.state === 'error' && s.disconnectReason) {
    detail += `：${brief(s.disconnectReason, 32)}`;
  } else if (s.state === 'stopped') {
    detail = '已关闭';
  }
  if (reconnecting && s.status) detail = `重连中 · ${detail}`;
  const task = brief(s.label || s.lastDelegation || '', 28);
  const metrics = telemetry(s);
  const time = elapsed(s);
  const statusPart = time ? `${detail} ${time}` : detail;
  const body = [task, statusPart, ...metrics].filter(Boolean).join(' · ');
  const raw = `${icon} ${s.sessionId} [${basename(s.cwd)}/${s.mode}] ${body}`.trim();
  return opts.width ? truncateToWidth(raw, opts.width, '…') : raw;
}
function paint(ui: ExtensionUIContext, color: 'warning' | 'error' | 'accent' | 'success' | 'dim' | undefined, text: string) {
  if (!color || typeof ui.theme?.fg !== 'function') return text;
  try {
    return ui.theme.fg(color, text);
  } catch {
    return text;
  }
}
export function controlPanel(ui: ExtensionUIContext, sessions: Map<string, TrackedSession>) {
  let timer: NodeJS.Timeout | undefined;
  let frame = 0;
  return function render() {
    const rows = sortedSessions(sessions.values());
    const active = rows.some(
      (s) =>
        s.state === 'working' ||
        s.state === 'needs_approval' ||
        (!s.connected && s.state === 'starting'),
    );
    if (active && !timer) {
      timer = setInterval(() => {
        frame = (frame + 1) % SPINNER.length;
        render();
      }, 1000).unref();
    }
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
    const width = Math.max(72, (process.stdout.columns ?? 120) - 4);
    const header = truncateToWidth(
      `Pi 受控会话 (${rows.length})${counts.length ? ' · ' + counts.join(' · ') : ''} · /ctl`,
      width,
      '…',
    );
    const lines = [paint(ui, 'accent', header)];
    const spinner = SPINNER[frame];
    for (const s of rows.slice(0, 6)) {
      const line = sessionLine(s, { spinner, width });
      const color =
        s.state === 'needs_approval'
          ? 'warning'
          : s.state === 'error'
            ? 'error'
            : s.state === 'working'
              ? 'accent'
              : s.state === 'done'
                ? 'success'
                : 'dim';
      lines.push(paint(ui, color, line));
    }
    if (rows.length > 6) {
      lines.push(paint(ui, 'dim', `… 另有 ${rows.length - 6} 个会话，/ctl 查看全部`));
    }
    ui.setWidget('pi-control', rows.length ? lines : undefined);
  };
}
