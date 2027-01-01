import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  attachWorker,
  buildPiArgs,
  hasHeadlessWorker,
  launchHeadlessWorker,
  resolveLaunchMode,
  resolveTabLaunchConfig,
  resolveWorkerModelConfig,
  stopHeadlessWorker,
  workerLogPath,
} from 'pi-runtime/launcher';
import type { Workspace } from '../src/worktrees.ts';

test('resolveLaunchMode 与 resolveTabLaunchConfig 支持默认值与环境变量覆盖', t => {
  const prevMode = process.env.PI_WARP_LAUNCH_MODE;
  const prevDir = process.env.PI_WARP_TAB_DIR;
  const prevScheme = process.env.PI_WARP_URL_SCHEME;
  t.after(() => {
    if (prevMode === undefined) delete process.env.PI_WARP_LAUNCH_MODE; else process.env.PI_WARP_LAUNCH_MODE = prevMode;
    if (prevDir === undefined) delete process.env.PI_WARP_TAB_DIR; else process.env.PI_WARP_TAB_DIR = prevDir;
    if (prevScheme === undefined) delete process.env.PI_WARP_URL_SCHEME; else process.env.PI_WARP_URL_SCHEME = prevScheme;
  });

  delete process.env.PI_WARP_LAUNCH_MODE;
  delete process.env.PI_WARP_TAB_DIR;
  delete process.env.PI_WARP_URL_SCHEME;
  assert.equal(resolveLaunchMode(), 'tab');
  assert.equal(resolveLaunchMode('headless'), 'headless');
  assert.equal(resolveTabLaunchConfig().scheme, 'warposs');

  process.env.PI_WARP_LAUNCH_MODE = 'headless';
  process.env.PI_WARP_TAB_DIR = '/tmp/custom-warp-tabs';
  process.env.PI_WARP_URL_SCHEME = 'warp';
  assert.equal(resolveLaunchMode(), 'headless');
  assert.equal(resolveLaunchMode('tab'), 'tab');
  assert.deepEqual(resolveTabLaunchConfig(), { tabDir: '/tmp/custom-warp-tabs', scheme: 'warp' });
  assert.deepEqual(resolveTabLaunchConfig({ scheme: 'custom' }), { tabDir: '/tmp/custom-warp-tabs', scheme: 'custom' });
});

test('launchHeadlessWorker 启动无头进程、落盘日志并支持 stopHeadlessWorker 回收', async t => {
  const room = mkdtempSync('/tmp/pi-team-');
  t.after(() => {
    stopHeadlessWorker(room, 'bot');
    rmSync(room, { recursive: true, force: true });
  });

  const script = `
    const net = require('node:net');
    const member = process.env.PI_WARP_MEMBER;
    const split = member.lastIndexOf('/');
    const sock = member.slice(0, split) + '/' + member.slice(split + 1) + '.sock';
    console.log('BOOT', member, process.env.PI_WARP_MANAGED);
    const server = net.createServer();
    server.listen(sock);
    process.on('SIGTERM', () => server.close(() => process.exit(0)));
  `;
  const workspace: Workspace = { mode: 'shared', directory: process.cwd() };
  await launchHeadlessWorker(room, 'bot', workspace, true, undefined, {
    command: process.execPath,
    args: ['-e', script],
    timeoutMs: 5000,
  });

  assert.equal(existsSync(join(room, 'bot.sock')), true);
  assert.equal(hasHeadlessWorker(room, 'bot'), true);
  const log = readFileSync(workerLogPath(room, 'bot'), 'utf8');
  assert.match(log, new RegExp(`BOOT ${room}/bot 1`));

  assert.equal(stopHeadlessWorker(room, 'bot'), true);
  assert.equal(hasHeadlessWorker(room, 'bot'), false);
});

test('launchHeadlessWorker 在子进程提前退出时快速失败并附带日志尾部', async t => {
  const room = mkdtempSync('/tmp/pi-team-');
  t.after(() => rmSync(room, { recursive: true, force: true }));
  const workspace: Workspace = { mode: 'shared', directory: process.cwd() };
  await assert.rejects(
    launchHeadlessWorker(room, 'crash', workspace, false, undefined, {
      command: process.execPath,
      args: ['-e', 'console.error("fatal boom"); process.exit(2);'],
      timeoutMs: 10_000,
    }),
    /无头成员提前退出（code 2）.*fatal boom/s,
  );
  assert.equal(hasHeadlessWorker(room, 'crash'), false);
});

test('attachWorker 按需生成临时 tab config 并支持日志文件预览与清理', async t => {
  const room = mkdtempSync('/tmp/pi-team-');
  const tabDir = join(room, 'tabs');
  mkdirSync(tabDir, { recursive: true });
  t.after(() => rmSync(room, { recursive: true, force: true }));

  const workspace: Workspace = { mode: 'shared', directory: room };
  const opened: { url: string; content: string }[] = [];
  const openUrl = async (url: string) => {
    const id = url.split('/').at(-1)!;
    opened.push({ url, content: readFileSync(join(tabDir, `${id}.toml`), 'utf8') });
  };

  // 无日志时仅打开目录
  const plain = await attachWorker(room, 'api', workspace, { tabDir, scheme: 'warp', openUrl, cleanupDelayMs: 0 });
  assert.equal(plain.tabTitle, 'attach:api');
  assert.equal(plain.logPath, undefined);
  assert.match(opened[0].url, /^warp:\/\/tab_config\/pi-attach-/);
  assert.doesNotMatch(opened[0].content, /tail -n 30/);
  assert.deepEqual(readdirSync(tabDir), []);

  // 有日志时附带 tail 日志输出
  writeFileSync(workerLogPath(room, 'api'), 'hello log\n');
  const withLog = await attachWorker(room, 'api', workspace, { tabDir, scheme: 'warposs', openUrl, cleanupDelayMs: 0 });
  assert.equal(withLog.logPath, workerLogPath(room, 'api'));
  assert.match(opened[1].url, /^warposs:\/\/tab_config\/pi-attach-/);
  assert.match(opened[1].content, /tail -n 30/);
  assert.deepEqual(readdirSync(tabDir), []);

  // 目录含 Warp 模板变量时拒绝
  await assert.rejects(
    attachWorker(room, 'api', { mode: 'shared', directory: '/tmp/{{repo}}' }, { tabDir, openUrl, cleanupDelayMs: 0 }),
    /模板变量/,
  );
});

test('resolveWorkerModelConfig 与 buildPiArgs 支持参数、环境变量覆盖及非法值校验', t => {
  const prevModel = process.env.PI_WARP_WORKER_MODEL;
  const prevProvider = process.env.PI_WARP_WORKER_PROVIDER;
  const prevThinking = process.env.PI_WARP_WORKER_THINKING;
  t.after(() => {
    if (prevModel === undefined) delete process.env.PI_WARP_WORKER_MODEL; else process.env.PI_WARP_WORKER_MODEL = prevModel;
    if (prevProvider === undefined) delete process.env.PI_WARP_WORKER_PROVIDER; else process.env.PI_WARP_WORKER_PROVIDER = prevProvider;
    if (prevThinking === undefined) delete process.env.PI_WARP_WORKER_THINKING; else process.env.PI_WARP_WORKER_THINKING = prevThinking;
  });

  delete process.env.PI_WARP_WORKER_MODEL;
  delete process.env.PI_WARP_WORKER_PROVIDER;
  delete process.env.PI_WARP_WORKER_THINKING;

  assert.deepEqual(resolveWorkerModelConfig(), {});
  assert.deepEqual(buildPiArgs('api', 'tab'), ['--name', 'api']);
  assert.deepEqual(buildPiArgs('api', 'headless'), ['--mode', 'rpc', '--name', 'api']);

  process.env.PI_WARP_WORKER_PROVIDER = 'anthropic';
  process.env.PI_WARP_WORKER_MODEL = 'claude-sonnet-4-5';
  process.env.PI_WARP_WORKER_THINKING = 'low';
  assert.deepEqual(buildPiArgs('api', 'headless'), [
    '--mode', 'rpc', '--name', 'api', '--provider', 'anthropic', '--model', 'claude-sonnet-4-5', '--thinking', 'low',
  ]);
  // 显式参数优先于环境变量
  assert.deepEqual(buildPiArgs('api', 'tab', { model: 'google/gemini-2.5-flash', provider: 'google', thinking: 'high' }), [
    '--name', 'api', '--provider', 'google', '--model', 'google/gemini-2.5-flash', '--thinking', 'high',
  ]);

  delete process.env.PI_WARP_WORKER_MODEL;
  delete process.env.PI_WARP_WORKER_PROVIDER;
  delete process.env.PI_WARP_WORKER_THINKING;
  assert.throws(() => resolveWorkerModelConfig({ provider: 'openai' }), /必须同时指定 model/);
  assert.throws(() => resolveWorkerModelConfig({ model: '  ' }), /model 不能为空/);
  assert.throws(() => resolveWorkerModelConfig({ model: 'gpt-5', thinking: 'ultra' as never }), /无效的 thinking 级别/);
});
