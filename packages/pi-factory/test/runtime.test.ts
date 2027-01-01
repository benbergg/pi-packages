import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { normalizeContext } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { isolated, responseText } from '../src/session.ts';
import { runProbe } from '../src/verification.ts';

test('Codex 只排除明确的过程块，未标记单答兼容，歧义答复不拼接', () => {
  const block = (text: string, phase?: string) => ({ type: 'text' as const, text,
    textSignature: phase && JSON.stringify({ v: 1, id: 'msg', phase }) });
  const progress = block('{"kind":"inspect"}', 'commentary');
  const final = block('{"kind":"report"}', 'final_answer');
  assert.equal(responseText([progress, { type: 'thinking', thinking: '' }, final]), final.text);
  assert.equal(responseText([block('{}')]), '{}');
  assert.throws(() => responseText([progress]), /唯一答案/);
  assert.throws(() => responseText([final, final]), /唯一答案/);
  assert.throws(() => responseText([block('{}'), final]), /唯一答案/);
});

test('三种 SDK 角色不加载工作目录中的扩展、间接工具或 Shell', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-isolation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.pi', 'extensions'), { recursive: true });
  writeFileSync(
    join(dir, '.pi', 'extensions', 'unwanted.ts'),
    `export default pi => pi.registerTool({name:'mcp__test__write', exposure:'deferred', description:'write', parameters:{type:'object'},execute(){throw Error('called')}})`,
  );
  const runtime = await ModelRuntime.create();
  const model =
    runtime.getModel('openai-codex', 'gpt-6.3-astra') ??
    runtime.getModels().find((m) => m.api === 'openai-codex-responses' && m.provider === 'openai-codex');
  assert.ok(model);
  for (const role of ['design', 'implement', 'review'] as const) {
    const session = await isolated(dir, model, role, () => {
      throw new Error('预算用尽');
    });
    try {
      assert.deepEqual(
        session.getAllTools().map((tool) => tool.name),
        [],
      );
      assert.deepEqual(session.getActiveToolNames(), []);
      const provider = t.mock.method(session.modelRuntime, 'streamSimple', () => {
        throw new Error('不应到达模型');
      });
      for (const changed of [{ id: 'other' }, { provider: 'other' }, { api: 'openai-responses' as const }]) {
        assert.throws(
          () => session.agent.streamFunction({ ...model, ...changed }, normalizeContext({ messages: [] })),
          /模型已变化/,
        );
      }
      assert.throws(
        () => session.agent.streamFunction(model, normalizeContext({ messages: [] })),
        /预算用尽/,
      );
      assert.equal(provider.mock.callCount(), 0);
    } finally {
      session.dispose();
    }
  }
});

test('真实 SDK 遇到可重试 503 时只调用一次 SSE 传输，不发外部请求', async (t) => {
  const runtime = await ModelRuntime.create();
  const original = runtime
    .getModels()
    .find((m) => m.provider === 'openai-codex' && m.api === 'openai-codex-responses');
  assert.ok(original);
  const model = { ...original, baseUrl: 'http://127.0.0.1:1' };
  const charge = t.mock.fn();
  const session = await isolated(tmpdir(), model, 'review', charge);
  t.after(() => session.dispose());
  const transport = t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('unavailable', { status: 503 }),
  );
  const payload = Buffer.from(
    JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } }),
  ).toString('base64url');
  const stream = await session.agent.streamFunction(model, normalizeContext({ messages: [] }), {
    apiKey: `fixture.${payload}.fixture`,
  });
  const result = await stream.result();
  assert.equal(result.stopReason, 'error');
  assert.equal(transport.mock.callCount(), 1, result.errorMessage);
  assert.equal(charge.mock.callCount(), 1);
});

test('只终止忽略 SIGTERM 的检查进程组，同名无关进程仍存活', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-stop-'));
  const other = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)']);
  t.after(() => {
    other.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(
    join(dir, 'probe.mjs'),
    `import {writeFileSync} from 'node:fs'; process.on('SIGTERM',()=>{}); writeFileSync('ready','ok'); setInterval(()=>{},1000)`,
  );
  const stop = new AbortController();
  const result = runProbe(dir, 'probe.mjs', stop.signal, join(dir, 'result'));
  for (let i = 0; i < 100 && !existsSync(join(dir, 'ready')); i++) await wait(30);
  stop.abort();
  await assert.rejects(result, { name: 'AbortError' });
  assert.ok(existsSync(join(dir, 'ready')));
  assert.equal(other.exitCode, null);
  assert.equal(other.signalCode, null);
});
