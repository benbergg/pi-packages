import assert from 'node:assert/strict';
import test from 'node:test';
import { visibleWidth } from '@earendil-works/pi-tui';
import { factoryProgress } from '../src/in-memory-teams.ts';
import { createLiveTrackerWidget, format, formatElapsed, liveStatusBar, liveTrackerLines, memberView, renderLiveTrackerBox, reportView } from '../src/team-view.ts';
import type { RecordItem } from '../src/protocol.ts';

test('SDK 专家用汇合计数展示，不冒充 Warp 在线成员', () => {
  assert.equal(factoryProgress('job', 'B', 'challenge', 'completed', 4), 'Factory job · B 交叉质疑 · 已完成 · 4/4');
  assert.deepEqual(liveTrackerLines([]), []);
});

const task: RecordItem = { name: 'api', taskId: '1', task: '检查', delivery: 'submitted', workspace: { directory: '/', mode: 'shared' }, activity: { at: 0, event: '发起派工' } };
const blocked: RecordItem = { ...task, report: { name: 'api', taskId: '1', status: '已回报', text: '测试', progress: { state: 'blocked', reason: '确认', dependsOn: '外部审批' } } };

test('待办行区分等待依赖和离线未回报', () => {
  assert.match(format(memberView(blocked, 'idle', '刚刚')), /api · 空闲.*外部审批.*原因：确认.*检查 · 刚刚/s);
  assert.match(format(memberView(task, 'offline', '刚刚')), /api · 离线.*已投递未回报 · 结果未知/);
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
  ];
  const lines = liveTrackerLines(entries, now);
  assert.equal(lines[0], 'Warp 成员 · 运行中 1');
  assert.match(lines[1], /^● reviewer \[split · openai-codex\/gpt-6\.2-sol\] · 运行中 · 已运行 42s · 工具返回 grep$/);
  assert.equal(lines.length, 2);
  assert.equal(liveStatusBar([], now), 'team: main');
  assert.equal(liveStatusBar([], now, 1, 2, 3), 'team: main · 待验收 1 · 需处理 2 · 等待前置 3 · /warp-team list');
  assert.equal(liveStatusBar(entries, now), 'team: main · reviewer 42s');
});

test('带圆角边框的子代理运行面板按终端宽度对齐并支持主题配色与窄屏截断', () => {
  const now = 1_000_000;
  const entries = [
    { name: 'reviewer', phase: 'running' as const, launchMode: 'split' as const, model: 'openai-codex/gpt-6.2-sol', startedAt: now - 42_000, activityEvent: '工具返回 grep' },
    { name: 'helper', phase: 'starting' as const, launchMode: 'headless' as const, startedAt: now - 2_000, activityEvent: '正在启动并握手' },
  ];
  const fakeTheme = {
    fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
    bold: (text: string) => `<b>${text}</b>`,
  } as any;

  const box = renderLiveTrackerBox(entries, 96, now);
  assert.equal(box.length, 4);
  assert.match(box[0], /^╭─ ✦ Warp 子代理 · 运行中 2 ─+╮$/);
  assert.match(box[2], /^│ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] reviewer  运行中 · 已运行 42s \[split · openai-codex\/gpt-6\.2-sol\] · 工具返回 grep\s+│$/);
  assert.match(box[1], /^│ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] helper    启动中 · 已运行 2s \[headless\] · 正在启动并握手\s+│$/);
  assert.match(box[3], /^╰─+╯$/);
  for (const line of box) {
    assert.equal(visibleWidth(line), 96);
  }

  // 启动中与运行中使用不同颜色，无活动时不留空框。
  const themedRunning = createLiveTrackerWidget(entries, now, fakeTheme).render(240);
  assert.match(themedRunning[0], /<borderAccent>╭─<\/borderAccent>/);
  assert.match(themedRunning[1], /<warning>启动中<\/warning>/);
  assert.deepEqual(createLiveTrackerWidget([], now, fakeTheme).render(80), []);

  // 窄屏安全截断不溢出
  const narrow = renderLiveTrackerBox(entries, 48, now);
  for (const line of narrow) {
    assert.equal(visibleWidth(line), 48);
  }
});
