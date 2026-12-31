import assert from 'node:assert/strict';
import test from 'node:test';
import { visibleWidth } from '@earendil-works/pi-tui';
import { createLiveTrackerWidget, format, formatElapsed, liveStatusBar, liveTrackerLines, memberView, overview, renderLiveTrackerBox, reportView } from '../src/team-view.ts';
import type { RecordItem } from '../src/team.ts';

const task: RecordItem = { name: 'api', taskId: '1', task: '检查', delivery: 'submitted', workspace: { directory: '/', mode: 'shared' }, activity: { at: 0, event: '发起派工' } };
const blocked: RecordItem = { ...task, report: { name: 'api', taskId: '1', status: '已回报', text: '测试', progress: { state: 'blocked', reason: '确认', dependsOn: '外部审批' } } };

test('只按最后派工排序，紧急组与普通组内部保留输入顺序', () => {
  const view = (name: string, items: RecordItem[]) => memberView(name, 'idle', undefined, items, () => '刚刚');
  const members = [view('main', []), view('api', [blocked, task]), view('web', [blocked]), view('cli', [blocked])];
  const lines = format(overview(members, []));
  assert.match(lines, /web · 空闲.*外部审批.*cli · 空闲.*main 主控 · 空闲 · 无任务记录.*api · 空闲.*最近派工 · 已投递未回报.*list web/s);
  assert.doesNotMatch(format(overview([members[0]], [])), /list/);
});

test('中英文按显示列截短，失败优先于完成声明', () => {
  const long = '中Eng'.repeat(30);
  const lines = reportView('api', long, { status: '已回报', progress: { state: 'needs_help', reason: long, dependsOn: long }, text: long }, false, '');
  for (const [i, line] of lines.entries()) {
    const field = line.text.split(/→ |：/).at(-1)!;
    assert.ok(visibleWidth(field) <= (i < 2 ? 60 : 40));
    assert.match(field, /…$/);
  }
  assert.equal(format(reportView('api', '检查', { status: '失败', text: '', progress: { state: 'completed' } }, false, '')), 'api · 失败\n  任务：检查');
});

test('主控实时跟踪视图展示成员名称、模式/模型、已运行时间与状态栏摘要', () => {
  assert.equal(formatElapsed(8500), '8s');
  assert.equal(formatElapsed(83_000), '1m 23s');
  assert.equal(formatElapsed(3_665_000), '1h 01m');

  const now = 1_000_000;
  const entries = [
    { name: 'reviewer', phase: 'running' as const, launchMode: 'split' as const, model: 'openai-codex/gpt-6.2-sol', startedAt: now - 42_000, activityEvent: '工具返回 grep' },
    { name: 'helper', phase: 'done' as const, launchMode: 'headless' as const, startedAt: now - 90_000, finishedAt: now - 12_000, activityEvent: '收到回报' },
  ];
  const lines = liveTrackerLines(entries, now);
  assert.equal(lines[0], 'Warp 成员 · 运行中 1/2');
  assert.match(lines[1], /^● reviewer \[split · openai-codex\/gpt-6\.2-sol\] · 运行中 · 已运行 42s · 工具返回 grep$/);
  assert.match(lines[2], /^✓ helper \[headless\] · 已回报 · 用时 1m 18s · 收到回报$/);
  assert.equal(liveStatusBar(entries, now), 'team: main · reviewer 42s');
});

test('带圆角边框的子代理运行面板按终端宽度对齐并支持主题配色与窄屏截断', () => {
  const now = 1_000_000;
  const entries = [
    { name: 'reviewer', phase: 'running' as const, launchMode: 'split' as const, model: 'openai-codex/gpt-6.2-sol', startedAt: now - 42_000, activityEvent: '工具返回 grep' },
    { name: 'helper', phase: 'done' as const, launchMode: 'headless' as const, startedAt: now - 90_000, finishedAt: now - 12_000, activityEvent: '收到回报' },
  ];
  const fakeTheme = {
    fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
    bold: (text: string) => `<b>${text}</b>`,
  } as any;

  const box = renderLiveTrackerBox(entries, 96, now);
  assert.equal(box.length, 4);
  assert.match(box[0], /^╭─ ✦ Warp 子代理 · 运行中 1\/2 ─+╮$/);
  assert.match(box[1], /^│ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] reviewer  运行中 · 已运行 42s \[split · openai-codex\/gpt-6\.2-sol\] · 工具返回 grep\s+│$/);
  assert.match(box[2], /^│ ✓ helper    已回报 · 用时 1m 18s \[headless\] · 收到回报\s+│$/);
  assert.match(box[3], /^╰─+╯$/);
  for (const line of box) {
    assert.equal(visibleWidth(line), 96);
  }

  // 主题高亮：运行中使用 borderAccent，空闲/完成回退 border
  const themedRunning = createLiveTrackerWidget(entries, now, fakeTheme).render(80);
  assert.match(themedRunning[0], /<borderAccent>╭─<\/borderAccent>/);
  const themedIdle = createLiveTrackerWidget([entries[1]], now, fakeTheme).render(80);
  assert.match(themedIdle[0], /<border>╭─<\/border>/);
  assert.match(themedIdle[1], /<success>✓<\/success>/);

  // 窄屏安全截断不溢出
  const narrow = renderLiveTrackerBox(entries, 48, now);
  for (const line of narrow) {
    assert.equal(visibleWidth(line), 48);
  }
});
