import { stripVTControlCharacters } from 'node:util';
import type { ExtensionAPI, Theme } from '@earendil-works/pi-coding-agent';
import { verdict } from './delegation.ts';
import { Text, truncateToWidth, visibleWidth, type Component } from '@earendil-works/pi-tui';
import type { Outcome, RecordItem, MemberStatus } from './team.ts';

import type { ExpertId, ExpertStage, ExpertOutcome } from '../../pi-protocol/index.ts';

export function factoryProgress(task: string, member: ExpertId, stage: ExpertStage, state: ExpertOutcome | 'running', count: number) {
  const label = { running: '进行中', completed: '已完成', failed: '失败', cancelled: '已取消' };
  return `Factory ${task} · ${member} ${stage === 'proposal' ? '独立提案' : '交叉质疑'} · ${label[state]} · ${count}/4`;
}

export const progressLabels = { completed: '已完成', partial: '部分完成', blocked: '等待依赖', needs_help: '需要主控协助' };
type Line = { text: string; color?: 'accent' | 'warning' | 'dim' };
export type MemberView = { name: string; urgent: boolean; lines: Line[]; hasTask: boolean };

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

export function memberView(name: string, state: MemberStatus['state'], mode: RecordItem['workspace']['mode'] | undefined,
  items: RecordItem[], recent: (activity: RecordItem['activity']) => string): MemberView {
  const location = mode ? (mode === 'shared' ? ' · 共享' : ' · 独立') : '';
  const connection = { idle: '空闲', busy: '忙碌', offline: '离线' }[state];
  const title = `${name}${name === 'main' ? ' 主控' : ''} · ${connection}${location}`;
  const lines: Line[] = [];
  if (!items.length) lines.push({ text: `${title} · 无任务记录`, color: 'dim' });
  if (items.length > 1) lines.push({ text: title, color: 'accent' });
  let urgent = false;
  for (const item of items) {
    const label = item.delivery === 'submitted' ? '已投递未回报' : item.delivery;
    const status = item.report ? outcome(item.report) : {
      label: label + (state === 'offline' ? ' · 结果未知' : ''), urgent: state === 'offline' || item.delivery === '投递不确定',
    };
    const decision = verdict(item);
    if (decision) status.label += ` · ${decision}`;
    urgent = status.urgent;
    const prefix = items.length === 1 ? `${title} · ` : item === items.at(-1) ? '  最近派工 · ' : '  此前记录 · ';
    lines.push(...statusLines(prefix, status), { text: `  ${short(item.task)} · ${recent(item.activity)}`, color: 'dim' });
  }
  return { name, lines, urgent, hasTask: items.length > 0 };
}

export function overview(members: MemberView[], warnings: string[]): Line[] {
  const ordered = [...members].sort((a, b) => Number(b.urgent) - Number(a.urgent));
  const lines: Line[] = warnings.map(text => ({ text, color: 'warning' }));
  lines.push({ text: '团队进度 · 本次查询', color: 'accent' }, ...ordered.flatMap(m => m.lines));
  const first = ordered.find(m => m.hasTask);
  if (first) lines.push({ text: `/warp-team list ${first.name}  查看完整历史`, color: 'dim' });
  return lines;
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
  phase: 'starting' | 'running' | 'done' | 'error' | 'aborted' | 'idle';
  launchMode?: 'tab' | 'headless' | 'split';
  model?: string;
  startedAt: number;
  finishedAt?: number;
  activityEvent?: string;
  task?: string;
};

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

function sortLiveEntries(entries: LiveMemberEntry[]): LiveMemberEntry[] {
  const rank: Record<LiveMemberEntry['phase'], number> = {
    starting: 0,
    running: 1,
    error: 2,
    aborted: 3,
    done: 4,
    idle: 5,
  };
  return [...entries].sort((a, b) => rank[a.phase] - rank[b.phase] || a.startedAt - b.startedAt);
}

export function liveTrackerLines(entries: LiveMemberEntry[], now = Date.now()): string[] {
  if (!entries.length) return [];
  const ordered = sortLiveEntries(entries);
  const activeCount = ordered.filter(e => e.phase === 'starting' || e.phase === 'running').length;
  const header = activeCount > 0
    ? `Warp 成员 · 运行中 ${activeCount}/${ordered.length}`
    : `Warp 成员 · 共 ${ordered.length} 名（空闲/已回报）`;
  const icon: Record<LiveMemberEntry['phase'], string> = {
    starting: '◐',
    running: '●',
    done: '✓',
    error: '✗',
    aborted: '⊘',
    idle: '○',
  };
  const label: Record<LiveMemberEntry['phase'], string> = {
    starting: '启动中',
    running: '运行中',
    done: '已回报',
    error: '失败',
    aborted: '已中止',
    idle: '空闲',
  };
  const lines = [header];
  for (const entry of ordered) {
    const end = entry.phase === 'starting' || entry.phase === 'running' ? now : (entry.finishedAt ?? now);
    const elapsed = formatElapsed(end - entry.startedAt);
    const timeLabel = entry.phase === 'starting' || entry.phase === 'running' ? `已运行 ${elapsed}` : `用时 ${elapsed}`;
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
  const activeCount = ordered.filter(e => e.phase === 'starting' || e.phase === 'running').length;
  const hasError = ordered.some(e => e.phase === 'error');
  const fg = (color: Parameters<Theme['fg']>[0], value: string) => (theme ? theme.fg(color, value) : value);
  const bold = (value: string) => (theme ? theme.bold(value) : value);

  if (width < 12) {
    return liveTrackerLines(ordered, now).map(line => truncateToWidth(line, width, '…'));
  }

  const borderColor = activeCount > 0 ? 'borderAccent' : hasError ? 'warning' : 'border';
  const spinner = SPINNER_FRAMES[Math.floor(Math.max(0, now) / 1000) % SPINNER_FRAMES.length];
  const innerWidth = width - 2; // inside ╭ ... ╮ / │ ... │
  const contentWidth = Math.max(1, innerWidth - 2); // 1-space padding on each side

  const titleText = activeCount > 0
    ? `${bold(fg('accent', '✦ Warp 子代理'))}${fg('muted', ' · ')}${bold(fg('accent', `运行中 ${activeCount}/${ordered.length}`))}`
    : `${bold(fg('muted', '✦ Warp 子代理'))}${fg('dim', ` · 共 ${ordered.length} 名（空闲/已回报）`)}`;
  const fittedTitle = truncateToWidth(titleText, Math.max(1, innerWidth - 3), '…');
  const topFill = Math.max(0, innerWidth - 2 - visibleWidth(fittedTitle) - 1);
  const topBorder = `${fg(borderColor, '╭─')} ${fittedTitle} ${fg(borderColor, `${'─'.repeat(topFill)}╮`)}`;
  const bottomBorder = fg(borderColor, `╰${'─'.repeat(innerWidth)}╯`);

  const nameColWidth = Math.min(16, Math.max(...ordered.map(e => visibleWidth(e.name))));
  const phaseLabel: Record<LiveMemberEntry['phase'], string> = {
    starting: '启动中',
    running: '运行中',
    done: '已回报',
    error: '失败',
    aborted: '已中止',
    idle: '空闲',
  };
  const phaseColor: Record<LiveMemberEntry['phase'], Parameters<Theme['fg']>[0]> = {
    starting: 'warning',
    running: 'accent',
    done: 'success',
    error: 'error',
    aborted: 'warning',
    idle: 'dim',
  };
  const phaseIcon: Record<LiveMemberEntry['phase'], string> = {
    starting: spinner,
    running: spinner,
    done: '✓',
    error: '✗',
    aborted: '⊘',
    idle: '○',
  };

  const sep = fg('dim', ' · ');
  const leftEdge = fg(borderColor, '│');
  const rightEdge = fg(borderColor, '│');

  const bodyLines = ordered.map(entry => {
    const isActive = entry.phase === 'starting' || entry.phase === 'running';
    const end = isActive ? now : (entry.finishedAt ?? now);
    const elapsed = formatElapsed(end - entry.startedAt);
    const timeLabel = isActive ? `已运行 ${elapsed}` : `用时 ${elapsed}`;
    const rawName = truncateToWidth(entry.name, nameColWidth, '…');
    const paddedName = rawName + ' '.repeat(Math.max(0, nameColWidth - visibleWidth(rawName)));

    const iconPart = fg(phaseColor[entry.phase], phaseIcon[entry.phase]);
    const namePart = bold(fg(isActive ? 'accent' : 'text', paddedName));
    const statusPart = fg(phaseColor[entry.phase], phaseLabel[entry.phase]);
    const timePart = fg(isActive ? 'text' : 'muted', timeLabel);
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

export function liveStatusBar(entries: LiveMemberEntry[], now = Date.now()): string {
  const active = entries.filter(e => e.phase === 'starting' || e.phase === 'running');
  if (!active.length) return `team: main (${entries.length})`;
  const summary = active
    .slice(0, 2)
    .map(e => `${e.name} ${formatElapsed(now - e.startedAt)}`)
    .join(', ');
  const more = active.length > 2 ? ` +${active.length - 2}` : '';
  return `team: main · ${summary}${more}`;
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
