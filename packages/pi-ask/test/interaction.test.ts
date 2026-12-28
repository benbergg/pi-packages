import assert from 'node:assert/strict';
import test from 'node:test';
import { getKeybindings, visibleWidth } from '@earendil-works/pi-tui';
import register, { ask } from '../index.ts';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Question, Result } from '../src/questionnaire.ts';

type Panel = {
  render(width: number): string[];
  handleInput(key: string): void;
  handleMouse(event: { type: string; button: string; y: number }): void;
  dispose(): void;
};

const q = { question: '范围', options: [{ label: '仓库' }, { label: '模块', description: '长中文说明换行后点击仍然选择当前模块' }] };
function panel(questions: Question[] = [q], mode = 'fullscreen', kind: 'question' | 'permission' = 'question', rows = 28) {
  const controller = new AbortController();
  const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text };
  const results: unknown[] = [];
  let component!: Panel;
  const ui = { custom(factory: (tui: object, colors: typeof theme, keys: ReturnType<typeof getKeybindings>, done: (value: Result) => void) => Panel) {
    component = factory({ mode, terminal: { rows }, requestRender() {} }, theme, getKeybindings(), value => results.push(value));
  } };
  void ask({ mode: 'tui', hasUI: true, signal: controller.signal, ui } as unknown as ExtensionContext, questions, kind);
  return { component, results, controller };
}

test('窄屏换行后鼠标仅左键点击命中；中止后可重新打开', () => {
  const { component, results, controller } = panel();
  const lines = component.render(20);
  assert.ok(lines.every(line => visibleWidth(line) <= 20));
  const y = lines.findIndex(line => line.includes('当前'));
  assert.ok(y > lines.findIndex(line => line.includes('2.')));
  component.handleMouse({ type: 'press', button: 'left', y });
  component.handleMouse({ type: 'click', button: 'right', y });
  component.handleMouse({ type: 'click', button: 'left', y: 0 });
  assert.deepEqual(results, []);
  component.handleMouse({ type: 'click', button: 'left', y });
  component.dispose(); controller.abort();
  assert.deepEqual(results, [{ status: 'submitted', answers: [{ selected: ['模块'] }] }]);
  const pending = panel(); pending.controller.abort(); pending.component.dispose();
  assert.deepEqual(pending.results, [{ status: 'cancelled' }]);
});

test('普通模式手填数字、切题、回看并提交', () => {
  const { component, results } = panel([q, { ...q, multiSelect: true }], 'regular');
  assert.doesNotMatch(component.render(80).join(''), /鼠标/);
  for (const key of ['3','2','\r','1','2','\r']) component.handleInput(key);
  assert.deepEqual(results, []);
  assert.match(component.render(80).join(''), /核对答案/);
  component.handleInput('\r'); component.dispose();
  assert.deepEqual(results, [{ status: 'submitted', answers: [{ selected: [], text: '2' }, { selected: ['仓库','模块'] }] }]);
});

const approval = { question: '是否执行？', context: '范围：测试目录', warning: '写入文件', allowOther: false, options: [{ label: '执行' }, { label: '暂缓' }] };

test('重要确认必须先定位；连续 Enter、空格、点击、取消与中止不误批', () => {
  const { component, results } = panel([approval], 'fullscreen', 'permission');
  const lines = component.render(80);
  component.handleInput('\r');
  assert.deepEqual(results, []);
  assert.doesNotMatch(lines.join(''), /❯/);
  assert.match(component.render(80).join(''), /请先选择/);
  assert.match(lines.join(''), /重要确认.*范围：测试目录.*注意：写入文件.*1–2/);
  const direct = panel([approval], 'fullscreen', 'permission');
  for (const key of ['\r', ' ', '\x1b[C', '\r', '\x1b[B']) {
    direct.component.render(80);
    direct.component.handleInput(key);
  }
  assert.deepEqual(direct.results, []);
  assert.match(direct.component.render(80).join(''), /❯ 1\. 执行/);
  direct.component.handleInput('\r');
  assert.deepEqual(direct.results, [{ status: 'submitted', answers: [{ selected: ['执行'] }] }]);
  component.handleInput('1');
  component.handleInput(' ');
  component.handleMouse({ type: 'click', button: 'left', y: lines.findIndex(line => line.includes('2. 暂缓')) });
  assert.deepEqual(results, []);
  component.handleInput('\r');
  assert.deepEqual(results, [{ status: 'submitted', answers: [{ selected: ['暂缓'] }] }]);
  for (const abort of [true, false]) {
    const p = panel([approval], 'regular', 'permission');
    p.component.handleInput('\x1b[A');
    assert.match(p.component.render(80).join(''), /❯ 2\. 暂缓/);
    if (abort) p.controller.abort(); else p.component.handleInput('\x1b');
    assert.deepEqual(p.results, [{ status: 'cancelled' }]);
  }
});

test('空答、核对缺题、编辑保存与回改', () => {
  const { component: c, results } = panel([{ ...q, multiSelect: true }, { question: '备注', options: [] }]);
  const view = () => c.render(80).join('');
  c.handleInput('\r'); assert.match(view(), /请先用 Space/);
  c.handleInput('\t'); c.handleInput('\r'); assert.match(view(), /请输入内容.*Tab 保存切题/);
  c.handleInput('A'); c.handleInput('\t'); assert.match(view(), /已答 1\/2.*未回答.*A/);
  c.handleInput('\r'); assert.match(view(), /本题未回答/);
  c.handleInput('1'); assert.doesNotMatch(view(), /本题未回答/);
  for (const key of ['\r', 'B', '\x1b', '\t', '\r']) c.handleInput(key);
  assert.deepEqual(results, [{ status: 'submitted', answers: [{ selected: ['仓库'] }, { selected: [], text: 'A' }] }]);
});

test('低高度翻页可读完命令，移动后可点击，数字快捷键最多九项', () => {
  const long = { ...approval, question: '范围\n' + '中文路径/目录\n'.repeat(10) + 'npm run check' };
  const { component: c, results } = panel([long], 'fullscreen', 'permission', 11);
  const view = () => c.render(32);
  assert.match(view().join(''), /重要确认.*范围.*←→ 翻页/);
  c.handleInput('\x1b[C'); assert.doesNotMatch(view().join(''), /重要确认/);
  c.handleInput('\x1b[D'); assert.match(view().join(''), /重要确认/);
  const seen = [];
  for (let i = 0; i < 8; i++) {
    const lines = view();
    assert.ok(lines.length <= 7 && lines.every(l => visibleWidth(l) <= 32));
    seen.push(...lines); c.handleInput('\x1b[6~');
  }
  assert.match(seen.join(''), /npm run check/);
  c.handleInput('\x1b[D'); view();
  c.handleInput('\r'); assert.deepEqual(results, []);
  assert.match(view().join(''), /请先选择/);
  c.handleInput('2'); assert.match(view().join(''), /❯ 2\. 暂缓/);
  c.handleMouse({ type: 'click', button: 'left', y: view().findIndex(line => line.includes('1. 执行')) });
  c.handleInput('\r'); assert.deepEqual(results, [{ status: 'submitted', answers: [{ selected: ['执行'] }] }]);
  const many = panel([{ ...q, options: Array.from({ length: 10 }, (_, i) => ({ label: `选项${i}` })) }]);
  assert.match(many.component.render(80).join(''), /1–9/);
});

test('长预览首屏保留三项与操作提示，翻页和缩放后点击仍按可见行定位', () => {
  const long = { ...approval, context: '路径：/tmp/测试目录\n'.repeat(32) + 'npm run check',
    options: [{ label: '验收并结项' }, { label: '补充验证' }, { label: '暂不结项' }] };
  const { component: c, results } = panel([long], 'fullscreen', 'permission');
  const first = c.render(98);
  assert.ok(first.length <= 24);
  assert.match(first.join(''), /重要确认.*验收并结项.*补充验证.*暂不结项.*Enter.*Esc.*翻页/);
  c.handleInput('\x1b[C');
  const next = c.render(40);
  assert.match(next.join(''), /npm run check.*注意：写入文件/);
  const click = (y: number) => c.handleMouse({ type: 'click', button: 'left', y });
  click(0); click(next.length - 1);
  assert.doesNotMatch(c.render(40).join(''), /❯/);
  click(next.findIndex(line => line.includes('暂不结项')));
  assert.match(c.render(98).join(''), /❯ 3\. 暂不结项/);
  assert.deepEqual(results, []);
  c.handleInput('\r');
  assert.deepEqual(results, [{ status: 'submitted', answers: [{ selected: ['暂不结项'] }] }]);
});

test('选项超过可用高度时，Enter 先找回滚出视口的选项，再提交', () => {
  const many = { ...approval, options: Array.from({ length: 9 }, (_, i) => ({ label: `选择${i + 1}` })) };
  const { component: c, results } = panel([many], 'fullscreen', 'permission', 12);
  const view = () => c.render(36).join('');
  view();
  c.handleInput('9');
  assert.match(view(), /❯ 9\. 选择9/);
  c.handleInput('\x1b[D');
  assert.doesNotMatch(view(), /选择9/);
  c.handleInput('\r');
  assert.deepEqual(results, []);
  assert.match(view(), /❯ 9\. 选择9/);
  c.handleInput('\r');
  assert.deepEqual(results, [{ status: 'submitted', answers: [{ selected: ['选择9'] }] }]);
});

test('原生多题核对后改答', async () => {
  const picks = [0, 1, 1, 1, 0, 0];
  const ui = { select: (_: string, rows: string[]) => rows[picks.shift()!] };
  const result = await ask({ hasUI: true, mode: 'rpc', ui } as unknown as ExtensionContext, [q, q]);
  assert.deepEqual(result, { status: 'submitted', answers: [{ selected: ['模块'] }, { selected: ['仓库'] }] });
});

test('工具与事件共用问答；无 UI、取消和错误各自返回', async () => {
  type Tool = { name: string; execute(id: string, args: { questions: Question[]; kind?: 'permission' }, signal: undefined, update: undefined, ctx: object): Promise<{ details: Result; content: { text: string }[] }> };
  let tool!: Tool, resolved: typeof ask | undefined;
  register({ registerTool(t: Tool) { tool = t; }, events: { on(name: string, handler: (receive: (fn: typeof ask) => void) => void) {
    assert.equal(name, 'pi-ask:resolve'); handler(fn => { resolved = fn; });
  } } } as unknown as ExtensionAPI);
  assert.equal(resolved, ask);
  assert.equal(tool.name, 'ask_user_question');
  const run = (ctx: object) => tool.execute('id', { questions: [q] }, undefined, undefined, ctx);
  assert.deepEqual((await run({ hasUI: false })).details, { status: 'unavailable' });
  const rpc = (select: (title: string, rows: string[]) => string | undefined) => run({ mode: 'rpc', hasUI: true, ui: { select } });
  assert.deepEqual((await rpc(() => undefined)).details, { status: 'cancelled' });
  assert.equal((await rpc((_, rows) => rows[1])).content[0].text, '范围：模块');
  const approve = (index: number) => tool.execute('id', { questions: [approval], kind: 'permission' }, undefined, undefined, {
    mode: 'rpc', hasUI: true, ui: { select(title: string, rows: string[]) {
      assert.match(title, /测试目录\n注意：写入文件/);
      return rows[index];
    } },
  });
  assert.deepEqual((await approve(0)).details, { status: 'cancelled' });
  assert.equal((await approve(1)).content[0].text, '是否执行：执行');
  await assert.rejects(rpc(() => { throw new Error('UI error'); }), /UI error/);
});
