import { stripVTControlCharacters } from 'node:util';
import type { ExtensionAPI, Theme } from '@earendil-works/pi-coding-agent';
import { verdict } from './delegation.ts';
import { Text, truncateToWidth, visibleWidth, type Component } from '@earendil-works/pi-tui';
import type { Outcome, RecordItem, MemberStatus } from './protocol.ts';

export const progressLabels = { completed: '已完成', partial: '部分完成', blocked: '等待依赖', needs_help: '需要主控协助' };
export type Line = { text: string; color?: 'accent' | 'warning' | 'dim' };

function short(text: string, width = 40) {
  const value = text.trimStart();
  const end = value.search(/[\r\n]/);
  const line = end < 0 ? value : value.slice(0, end).trimEnd() + '…';
  return stripVTControlCharacters(truncateToWidth(line, width, '…'));
}

function outcome({ status, progress }: Outcome) {
  if (status !== '已回报') return { label: status, urgent: true };
  if (!progress) return { label: '已回报 · 未声明进度', urgent: false };
  if (progress.state === 'completed') return { label: '自报完成 · 待核实', urgent: false };
  const dependency = progress.dependsOn ? ` → ${short(progress.dependsOn, 60)}` : '';
  return { label: `自报${progressLabels[progress.state]}${dependency}`, urgent: true, reason: short(progress.reason, 60) };
}

function statusLines(prefix: string, state: ReturnType<typeof outcome>): Line[] {
  const lines: Line[] = [{ text: prefix + state.label, color: state.urgent ? 'warning' : 'accent' }];
  if (state.reason) lines.push({ text: `  原因：${state.reason}` });
  return lines;
}

export function memberView(item: RecordItem, state: MemberStatus['state'], activity: string): Line[] {
  const location = item.workspace.mode === 'shared' ? '共享' : '独立';
  const connection = { idle: '空闲', busy: '忙碌', offline: '离线' }[state];
  const label = item.delivery === 'submitted' ? '已投递未回报' : item.delivery;
  const status = item.report ? outcome(item.report) : {
    label: label + (state === 'offline' ? ' · 结果未知' : ''), urgent: state === 'offline' || item.delivery === '投递不确定',
  };
  const decision = verdict(item);
  if (decision) status.label += ` · ${decision}`;
  return [
    ...statusLines(`${item.name} · ${connection} · ${location} · `, status),
    { text: `  ${short(item.task)} · ${activity}`, color: 'dim' },
  ];
}

export function format(lines: Line[], theme?: Theme) {
  return lines.map(({ text, color }) => color && theme ? theme.fg(color, text) : text).join('\n');
}

export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return `${hours}h ${String(remMinutes).padStart(2, '0')}m`;
}

export type LiveMemberEntry = {
  name: string;
  phase: 'starting' | 'running';
  launchMode?: 'tab' | 'headless' | 'split';
  model?: string;
  startedAt: number;
  activityEvent?: string;
};

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

function sortLiveEntries(entries: LiveMemberEntry[]): LiveMemberEntry[] {
  const rank: Record<LiveMemberEntry['phase'], number> = {
    starting: 0,
    running: 1,
  };
  return [...entries].sort((a, b) => rank[a.phase] - rank[b.phase] || a.startedAt - b.startedAt);
}

export function liveTrackerLines(entries: LiveMemberEntry[], now = Date.now()): string[] {
  if (!entries.length) return [];
  const ordered = sortLiveEntries(entries);
  const icon = { starting: '◐', running: '●' };
  const label = { starting: '启动中', running: '运行中' };
  const lines = [`Warp 成员 · 运行中 ${ordered.length}`];
  for (const entry of ordered) {
    const timeLabel = `已运行 ${formatElapsed(now - entry.startedAt)}`;
    const tags = [entry.launchMode, entry.model].filter(Boolean).join(' · ');
    const tagPart = tags ? ` [${tags}]` : '';
    const detail = entry.activityEvent ? ` · ${short(entry.activityEvent, 28)}` : '';
    lines.push(`${icon[entry.phase]} ${entry.name}${tagPart} · ${label[entry.phase]} · ${timeLabel}${detail}`);
  }
  return lines;
}

export function renderLiveTrackerBox(
  entries: LiveMemberEntry[],
  width: number,
  now = Date.now(),
  theme?: Theme,
): string[] {
  if (!entries.length || width <= 0) return [];
  const ordered = sortLiveEntries(entries);

  const fg = (color: Parameters<Theme['fg']>[0], value: string) => (theme ? theme.fg(color, value) : value);
  const bold = (value: string) => (theme ? theme.bold(value) : value);

  if (width < 12) {
    return liveTrackerLines(ordered, now).map(line => truncateToWidth(line, width, '…'));
  }

  const borderColor = 'borderAccent';
  const spinner = SPINNER_FRAMES[Math.floor(Math.max(0, now) / 1000) % SPINNER_FRAMES.length];
  const innerWidth = width - 2; // inside ╭ ... ╮ / │ ... │
  const contentWidth = Math.max(1, innerWidth - 2); // 1-space padding on each side

  const titleText = `${bold(fg('accent', '✦ Warp 子代理'))}${fg('muted', ' · ')}${bold(fg('accent', `运行中 ${ordered.length}`))}`;
  const fittedTitle = truncateToWidth(titleText, Math.max(1, innerWidth - 3), '…');
  const topFill = Math.max(0, innerWidth - 2 - visibleWidth(fittedTitle) - 1);
  const topBorder = `${fg(borderColor, '╭─')} ${fittedTitle} ${fg(borderColor, `${'─'.repeat(topFill)}╮`)}`;
  const bottomBorder = fg(borderColor, `╰${'─'.repeat(innerWidth)}╯`);

  const nameColWidth = Math.min(16, Math.max(...ordered.map(e => visibleWidth(e.name))));
  const phaseLabel = { starting: '启动中', running: '运行中' };
  const phaseColor = { starting: 'warning', running: 'accent' } as const;

  const sep = fg('dim', ' · ');
  const leftEdge = fg(borderColor, '│');
  const rightEdge = fg(borderColor, '│');

  const bodyLines = ordered.map(entry => {
    const timeLabel = `已运行 ${formatElapsed(now - entry.startedAt)}`;
    const rawName = truncateToWidth(entry.name, nameColWidth, '…');
    const paddedName = rawName + ' '.repeat(Math.max(0, nameColWidth - visibleWidth(rawName)));

    const iconPart = fg(phaseColor[entry.phase], spinner);
    const namePart = bold(fg('accent', paddedName));
    const statusPart = fg(phaseColor[entry.phase], phaseLabel[entry.phase]);
    const timePart = fg('text', timeLabel);
    const tags = [entry.launchMode, entry.model].filter(Boolean).join(' · ');
    const tagPart = tags ? ` ${fg('muted', `[${tags}]`)}` : '';
    const detailPart = entry.activityEvent ? `${sep}${fg('dim', short(entry.activityEvent, 32))}` : '';

    const row = `${iconPart} ${namePart}  ${statusPart}${sep}${timePart}${tagPart}${detailPart}`;
    const fitted = truncateToWidth(row, contentWidth, '…');
    const pad = ' '.repeat(Math.max(0, contentWidth - visibleWidth(fitted)));
    return `${leftEdge} ${fitted}${pad} ${rightEdge}`;
  });

  return [topBorder, ...bodyLines, bottomBorder];
}

export function createLiveTrackerWidget(entries: LiveMemberEntry[], now: number, theme?: Theme): Component {
  let cachedWidth: number | undefined;
  let cachedLines: string[] | undefined;
  return {
    render(width: number): string[] {
      if (cachedLines && cachedWidth === width) return cachedLines;
      cachedWidth = width;
      cachedLines = renderLiveTrackerBox(entries, width, now, theme);
      return cachedLines;
    },
    invalidate(): void {
      cachedWidth = undefined;
      cachedLines = undefined;
    },
  };
}

export function liveStatusBar(entries: LiveMemberEntry[], now = Date.now(), review = 0, attention = 0, queued = 0): string {
  const parts = ['team: main'];
  if (entries.length) {
    const summary = entries.slice(0, 2).map(e => `${e.name} ${formatElapsed(now - e.startedAt)}`).join(', ');
    parts.push(summary + (entries.length > 2 ? ` +${entries.length - 2}` : ''));
  }
  if (review) parts.push(`待验收 ${review}`);
  if (attention) parts.push(`需处理 ${attention}`);
  if (queued) parts.push(`等待前置 ${queued}`);
  if (!entries.length && parts.length > 1) parts.push('/warp-team list');
  return parts.join(' · ');
}

export function reportView(name: string, task: string, report: Outcome, old: boolean, warning: string): Line[] {
  const lines = statusLines(`${name} · ${old ? '旧任务回报 · ' : ''}`, outcome(report));
  if (warning) lines.unshift({ text: warning, color: 'warning' });
  lines.push({ text: `  任务：${short(task)}`, color: 'dim' });
  if (report.text) lines.push({ text: `  结果：${short(report.text)}` });
  return lines;
}

export type AssignmentView = { name: string; mode: RecordItem['workspace']['mode']; scopeStart: number; rulesStart: number; taskStart: number };
export function registerMessages(pi: ExtensionAPI) {
  pi.registerMessageRenderer<{ assignment?: AssignmentView }>('warp-assignment', ({ content, details }, options, theme) => {
    const view = details?.assignment;
    if (!view || typeof content !== 'string') return undefined;
    const { name, scopeStart, rulesStart, taskStart } = view;
    const title = theme.fg('accent', `主控派工 · ${name} · ${view.mode === 'shared' ? '共享目录' : '独立工作树'}`);
    const text = options.expanded ? content : `${title}\n${content.slice(scopeStart, rulesStart)}\n${content.slice(taskStart)}\n${options.keyHint('app.tools.expand', '查看完整派工')}`;
    return new Text(text, options.outputPad, 0);
  });
  pi.registerMessageRenderer<{ summary?: Line[] }>('warp-team', ({ content, details }, options, theme) => {
    if (!details?.summary || typeof content !== 'string') return undefined;
    const text = options.expanded ? content : `${format(details.summary, theme)}\n${options.keyHint('app.tools.expand', '查看完整回报')}`;
    return new Text(text, options.outputPad, 0);
  });
}
