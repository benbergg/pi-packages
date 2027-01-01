import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Text, truncateToWidth } from '@earendil-works/pi-tui';
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import type { Assignment, Opinion } from './experts.ts';
import type { ResearchFile } from './controller.ts';
import { stripVTControlCharacters } from 'node:util';

function excerpt(text: string, quotes: string[]) {
  let summary = stripVTControlCharacters(text).split('\n')[0];
  for (const line of quotes.flatMap((q) => q.split(/\r?\n/)))
    if (line.trim()) summary = summary.replaceAll(line.trim(), '[引用见本地报告]');
  return truncateToWidth(summary, 110);
}

export interface ProgressEvent {
  at: string;
  stage:
    | 'route'
    | 'research'
    | 'proposal'
    | 'challenge'
    | 'synthesis'
    | 'audit'
    | 'supplement'
    | 'implement'
    | 'verify'
    | 'commit'
    | 'task';
  action:
    | 'start'
    | 'read'
    | 'complete'
    | 'reuse'
    | 'correct'
    | 'wait'
    | 'pause'
    | 'resume'
    | 'block'
    | 'fail';
  summary: string;
  unit?: string;
  attempt?: string;
  member?: 'A' | 'B';
  assignment?: Pick<Assignment, 'taskId' | 'attempt' | 'model' | 'status' | 'used' | 'maxRequests'>;
  artifact?: string;
}
const entry = 'factory-milestone';
export function registerProgress(pi: ExtensionAPI) {
  pi.registerEntryRenderer<string>(
    entry,
    (item, _, theme) => new Text(theme.fg('accent', 'Factory · ') + item.data, 0, 0),
  );
}
export function readTimeline(dir: string): ProgressEvent[] {
  const file = join(dir, 'timeline.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .trimEnd()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
export function studyText(file: ResearchFile) {
  const { result, audit } = file;
  return [
    ...(file.reason ? [`限制：${file.reason}`] : []),
    '迭代建议与取舍：' + result.summary,
    ...(file.pending.director?.answers ?? []).map(a => `业务选择：${a.question} → ${a.answer}`),
    ...(file.pending.director?.candidate?.coverage ?? []).map(c =>
      `${c.target}（${{ verified: '已核实', limited: '受限', open: '未查证' }[c.status]}）：${c.finding} ${c.evidence.join('、')}`),
    ...result.candidates.flatMap((c, i) => [
      `${i + 1}. ${c.proposal}`,
      '依据：' + c.evidence.join('、'),
      '取舍：' + c.tradeoff,
      '验证：' + c.verification,
    ]),
    ...(file.pending.director?.ruledOut ?? []).map(r =>
      `排除或暂缓：${r.route} · ${r.reason} · ${r.evidence.join('、')}`),
    ...result.missingEvidence.map((s) => '缺口：' + s),
    ...result.nextActions.map((s) => '下一步：' + s),
    ...audit.questions.map((s) => '需要你决定：' + s),
    ...audit.omissions.map((s) => '反查保留意见：' + s),
    ...audit.evidenceRequests.map((s) => '待核实：' + s),
  ]
    .filter(Boolean)
    .join('\n');
}
export function historyText(dir: string) {
  const rows = readTimeline(dir);
  const labels = {
    start: '开始',
    read: '取证',
    complete: '完成',
    reuse: '复用',
    correct: '纠正',
    wait: '等待',
    pause: '暂停',
    resume: '恢复',
    block: '阻塞',
    fail: '失败',
  };
  return (
    rows
      .map((e) => `${e.at} · ${labels[e.action]} · ${e.unit ? e.unit + ' · ' : ''}${e.summary}`)
      .join('\n') || '旧任务没有时间线'
  );
}
export function monitor(pi: ExtensionAPI, ctx: ExtensionCommandContext, dir: string, id: string) {
  let status = id,
    last = '',
    started = 0,
    current: ProgressEvent | undefined;
  const members = new Map<string, string>();
  const assignments = new Map<string, NonNullable<ProgressEvent['assignment']>>();
  const opinions = new Map<string, string>();
  const seen = new Set<string>();
  const render = () => {
    const rows = [`Factory · ${status}`];
    if (last) rows.push('✓ ' + last);
    const labels = { queued: '排队', running: '调查中', reported: '待验收', accepted: '已验收',
      rejected: '已退回', interrupted: '中断', cancelled: '已撤销', blocked: '受阻' };
    for (const job of assignments.values())
      rows.push(`${job.taskId}#${job.attempt} · ${labels[job.status]} · ${job.model} · ${job.used}/${job.maxRequests}`);
    if (current) {
      const elapsed = started ? ` · ${Math.floor((Date.now() - started) / 1000)}s` : '';
      if (current.member) {
        rows.push(`${current.stage === 'proposal' ? '独立提案' : '交叉质疑'} · ${members.size}/2`);
        for (const id of ['A', 'B'])
          rows.push(`${id} · ${members.get(id) ?? (current.member === id ? '等待响应' + elapsed : '排队')}`);
      } else rows.push(`${current.summary}${elapsed}`);
      const next = {
        proposal: '汇总提案，核实是否存在实质分歧',
        challenge: '核对分歧与证据',
        research: '核对调查材料',
        synthesis: '保存候选并独立反查',
        supplement: '核查新增证据',
      };
      if (current.stage in next) rows.push('下一步 · ' + next[current.stage as keyof typeof next]);
    }
    ctx.ui.setWidget(
      'factory',
      rows.map((line) =>
        truncateToWidth(line.replace(/[\r\n]+/g, ' '), Math.max(12, (process.stdout.columns ?? 80) - 4)),
      ),
    );
  };
  const timer = setInterval(() => {
    if (started) render();
  }, 1000);
  const note = (text: string) => pi.appendEntry(entry, `${id} · ${text}`);
  function emit(e: ProgressEvent) {
    if (e.assignment) {
      const prev = assignments.get(e.assignment.taskId);
      if (prev && prev.attempt > e.assignment.attempt) return;
      assignments.set(e.assignment.taskId, e.assignment);
    }
    if (e.member) {
      const key = e.attempt + ':' + e.stage;
      if (key !== current?.attempt + ':' + current?.stage) {
        if (seen.has(key)) return;
        seen.add(key);
        members.clear();
        opinions.clear();
      }
      if (e.artifact) {
        const r: Opinion = JSON.parse(readFileSync(join(dir, e.artifact), 'utf8'));
        const summary = excerpt(
          r.proposal,
          r.evidence.map((v) => v.quote),
        );
        members.set(e.member, (e.action === 'reuse' ? '复用' : '已返回') + ' · ' + summary);
        if (e.action !== 'reuse')
          opinions.set(
            e.member,
            `${e.member} · ${e.stage === 'proposal' ? '提案' : '质疑'}依据：${r.evidence.map((v) => v.path).join('、')}`,
          );
        if (members.size === 2 && opinions.size) note([...opinions.values()].join('\n'));
      }
    }
    appendFileSync(join(dir, 'timeline.jsonl'), JSON.stringify(e) + '\n', { mode: 0o600 });
    current = e;
    started = e.action === 'start' ? Date.now() : 0;
    if (e.action === 'read' || e.action === 'correct') last = e.summary;
    if ((e.stage === 'route' && e.action === 'complete') || e.action === 'correct') note(e.summary);
    if (e.stage === 'audit' && e.artifact) {
      const record: ResearchFile = JSON.parse(readFileSync(join(dir, e.artifact), 'utf8'));
      note(
        `${e.summary} · ${record.result.candidates.length} 个方向 · ${record.result.missingEvidence.length} 项证据缺口 · 取舍见本地研究报告`,
      );
    }
    render();
  }
  function event(stage: ProgressEvent['stage'], action: ProgressEvent['action'], summary: string) {
    emit({ at: new Date().toISOString(), stage, action, summary });
  }
  return {
    emit,
    event,
    note,
    status(text: string) {
      status = text.split('\n')[0];
      render();
    },
    close() {
      clearInterval(timer);
      ctx.ui.setWidget('factory', undefined);
    },
  };
}
