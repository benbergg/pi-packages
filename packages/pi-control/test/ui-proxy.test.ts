import test from 'node:test';
import assert from 'node:assert/strict';
import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import { installUiProxy } from '../src/ui/ui-proxy.ts';
import type { ControlAutoPolicy } from '../src/types.ts';
function setup(policy: ControlAutoPolicy = {}) {
  let signal: AbortSignal | undefined,
    choose: ((v: string | undefined) => void) | undefined,
    calls = 0;
  const ui = {
    select: async (_t: string, _o: string[], opts?: { signal?: AbortSignal }) => {
      calls++;
      signal = opts?.signal;
      return new Promise<string | undefined>((r) => {
        choose = r;
        signal?.addEventListener('abort', () => r(undefined));
      });
    },
    confirm: async () => false,
    input: async () => undefined,
    editor: async () => 'from TUI',
    setWidget() {},
    setStatus() {},
    setTitle() {},
    notify() {},
  } as unknown as ExtensionUIContext;
  const original = { ...ui };
  const events: { type: string; data: Record<string, unknown> }[] = [];
  const proxy = installUiProxy(
    ui,
    () => policy,
    (type, data) => events.push({ type, data }),
  );
  return {
    ui,
    proxy,
    original,
    events,
    choose: (v: string) => choose!(v),
    aborted: () => signal?.aborted,
    calls: () => calls,
  };
}
test('人工与远程单次结算、撤掉本地弹窗；选项必须有效', async () => {
  const h = setup();
  let p = h.ui.select('choose', ['x', 'y']);
  assert.throws(() => h.proxy.respond({ index: 3 }));
  h.proxy.respond({ index: 2 });
  assert.equal(h.aborted(), true);
  assert.equal(await p, 'y');
  assert.throws(() => h.proxy.respond({ select: 'x' }));
  p = h.ui.select('choose', ['x']);
  h.choose('x');
  assert.equal(await p, 'x');
  assert.deepEqual(
    h.events.filter((e) => e.type === 'ui_prompt_resolved').map((e) => e.data.source),
    ['remote', 'human'],
  );
  h.proxy.restore();
  for (const [k, v] of Object.entries(h.original)) assert.equal(h.ui[k as keyof ExtensionUIContext], v);
});
test('权限策略只匹配权限；分页默认手动，显式自动翻页保留全文', async () => {
  const policy: ControlAutoPolicy = { autoApprovePermissions: true };
  const h = setup(policy);
  assert.equal(await h.ui.confirm('proceed?', 'details'), true);
  assert.equal(await h.ui.select('gate', ['暂缓', '批准'], { blockedKind: 'permission' }), '批准');
  const ordinary = h.ui.select('ordinary', ['ok']);
  assert.equal(h.proxy.prompts().length, 1);
  h.proxy.respond({ cancel: true });
  assert.equal(await ordinary, undefined);
  const page = h.ui.select('1/2\nfoo', ['下一页', '返回评审']);
  assert.equal(h.proxy.prompts()[0].isPaged, true);
  h.proxy.respond({ select: '下一页' });
  await page;
  policy.autoReadPages = true;
  assert.equal(await h.ui.select('2/2\nbar', ['阅读完毕', '上一页', '返回评审']), '阅读完毕');
  assert.equal(h.proxy.snapshot.lastPagedContent, 'foo\nbar');
  assert.equal(h.events.find((e) => e.type === 'ui_pages')?.data.content, 'foo\nbar');
  policy.autoApprovePatterns = ['/^select-/'];
  policy.preferredOptionPatterns = ['other'];
  assert.equal(await h.ui.select('select-path', ['one', 'other']), 'other');
  h.proxy.restore();
});
test('editor 精确保留文本；亲自编辑时不接受外部提交；卸载取消等待', async () => {
  const policy: ControlAutoPolicy = {};
  const h = setup(policy);
  const p = h.ui.editor('edit', 'old');
  assert.equal(h.proxy.prompts()[0].prefill, 'old');
  h.proxy.respond({ text: '  first\nsecond\n' });
  assert.equal(await p, '  first\nsecond\n');
  policy.remoteEditor = false;
  const local = h.ui.editor('manual');
  assert.throws(() => h.proxy.respond({ text: '' }), /仅支持本地/);
  assert.equal(await local, 'from TUI');
  const next = h.ui.select('shutdown', ['1']);
  h.proxy.restore();
  assert.equal(await next, undefined);
  assert.ok(h.aborted());
});
test('策略热更新结算已显示的授权，但不回答其他问题', async () => {
  const policy: ControlAutoPolicy = {};
  const h = setup(policy);
  const permission = h.ui.select('授权', ['确认', '暂缓'], { blockedKind: 'permission' });
  const question = h.ui.select('普通问题', ['确认', '暂缓']);
  policy.autoApprovePermissions = true;
  h.proxy.applyPolicy();
  assert.equal(await permission, '确认');
  assert.deepEqual(
    h.proxy.prompts().map((p) => p.title),
    ['普通问题'],
  );
  h.proxy.respond({ cancel: true });
  assert.equal(await question, undefined);
  h.proxy.restore();
});
test('RPC 超时和已撤销的调用不会误获策略批准', async () => {
  const h = setup();
  h.proxy.restore();
  const proxy = installUiProxy(
    h.ui,
    () => ({ autoApprovePermissions: true }),
    () => {},
    false,
  );
  try {
    assert.equal(await h.ui.confirm('cancelled', '', { signal: AbortSignal.abort() }), false);
    assert.equal(await h.ui.input('timeout', undefined, { timeout: 5 }), undefined);
    assert.deepEqual(proxy.prompts(), []);
  } finally {
    proxy.restore();
  }
});
test('桥接上下文跨 await 防重入，但不吞并发的无关弹窗', async () => {
  const h = setup();
  const p = h.proxy.bridge.wrap(
    { kind: 'question', title: 'bridge', questions: [{ question: 'q', options: ['a'], allowOther: false }] },
    async (signal) => {
      await Promise.resolve();
      return h.ui.select('nested', ['a'], { signal });
    },
    (r) => (r.status === 'submitted' ? r.answers?.[0]?.selected[0] : undefined),
  );
  const ac = new AbortController();
  const other = h.ui.select('separate', ['b'], { signal: ac.signal });
  await Promise.resolve();
  assert.deepEqual(
    h.proxy.prompts().map((p) => p.title),
    ['bridge', 'separate'],
  );
  assert.throws(() => h.proxy.respond({ index: 1 }));
  ac.abort();
  assert.equal(await other, undefined);
  h.proxy.respond({ index: 1 });
  assert.equal(await p, 'a');
  h.proxy.restore();
});
test('UI 镜像随清除更新；最近 20 条通知，widget 变更节流不影响快照', () => {
  const h = setup();
  h.ui.setTitle('T');
  h.ui.setStatus('factory', 'busy');
  h.ui.setWidget('factory', ['progress']);
  h.ui.setWidget('factory', ['latest']);
  for (let i = 0; i < 21; i++) h.ui.notify(String(i));
  assert.deepEqual(h.proxy.snapshot.widgets.factory, ['latest']);
  assert.equal(h.proxy.snapshot.recentNotifications[0].message, '1');
  assert.equal(h.proxy.snapshot.title, 'T');
  h.ui.setStatus('factory', undefined);
  h.ui.setWidget('factory', undefined);
  assert.equal(h.proxy.snapshot.statuses.factory, undefined);
  assert.equal(h.proxy.snapshot.widgets.factory, undefined);
  h.proxy.restore();
});
