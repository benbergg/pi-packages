import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionManager, type ExtensionAPI, type ExtensionCommandContext, type ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import register from '../index.ts';
import { progressLines } from '../progress.ts';

test('命令和工具共用当前分支，回退后恢复原清单', async () => {
  const sessionManager = SessionManager.inMemory();
  let widget: string[] | undefined;
  let message = '';
  const ctx = { sessionManager, hasUI: true, ui: {
    setWidget(key: string, lines?: string[]) { assert.equal(key, 'pi-todos'); widget = lines; },
    notify(text: string) { message = text; },
  } } as unknown as ExtensionCommandContext & ExtensionToolContext;
  let command!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  let execute!: (id: string, params: { action: string; id?: number }, signal: undefined, update: undefined,
    ctx: ExtensionToolContext) => Promise<{ content: { text: string }[] }>;
  const events = new Map<string, (event: object, ctx: ExtensionCommandContext) => void>();
  register({
    appendEntry: sessionManager.appendCustomEntry.bind(sessionManager),
    on: events.set.bind(events),
    registerTool(tool: { execute: typeof execute }) { execute = tool.execute; },
    registerCommand(name: string, def: { handler: typeof command }) {
      assert.equal(name, 'todos'); command = def.handler;
    },
  } as unknown as ExtensionAPI);
  const call = (action: string, id?: number) => execute('test', { action, id }, undefined, undefined, ctx);
  await command('add 编写 测试', ctx);
  const first = sessionManager.getLeafId()!;
  await call('done', 1);
  assert.deepEqual(widget, ['待办 1/1', '✓ #1 编写 测试']);
  await command('reopen 1', ctx);
  assert.equal(message, '待办 0/1\n○ #1 编写 测试');
  await call('remove', 1);
  assert.equal(widget, undefined);
  await command('add 第二项', ctx);
  assert.match(message, /#2 第二项/);
  sessionManager.branch(first);
  events.get('session_tree')!({}, ctx);
  assert.deepEqual(widget, ['待办 0/1', '○ #1 编写 测试']);
  await assert.rejects(call('done', 2), /未找到/);
  await command('add   ', ctx);
  assert.match(message, /\/todos/);
  assert.equal((await call('list')).content[0].text, '待办 0/1\n○ #1 编写 测试');
  assert.equal(sessionManager.getLeafId(), first);
});

test('里程碑紧凑视图只在执行时高亮首个未完成项', () => {
  const items = Array.from({ length: 8 }, (_, i) => ({ name: String(i), done: i < 4 }));
  assert.deepEqual(progressLines('里程碑', items, true), ['里程碑 4/8', '✓ 2', '✓ 3', '● 4', '○ 5', '○ 6']);
  assert.equal(progressLines('里程碑', items, false)[3], '○ 4');
  assert.equal(progressLines('待办', items, false, false).length, 9);
});
