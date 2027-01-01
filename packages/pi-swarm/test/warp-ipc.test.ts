import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  attachWorker,
  closeWorkerSurface,
  getWorkerSurface,
  launchSplitWorker,
  launchTabWorker,
  resolveLaunchMode,
  updateWorkerSurfaceStatus,
  workerLogPath,
} from 'pi-runtime/launcher';
import {
  discoverWarpInstance,
  listCandidateInstances,
  validateInstanceAuthority,
  WARP_IPC_PROTOCOL_VERSION,
} from 'pi-runtime/warp-ipc';
import type { Workspace } from '../src/worktrees.ts';

interface RecordedControlCall {
  kind: string;
  params: Record<string, unknown>;
  target: Record<string, unknown>;
}

async function startMockWarpControl() {
  const dir = mkdtempSync(join(tmpdir(), 'warp-ipc-test-'));
  const instanceId = 'inst_test123456';
  const brokerFile = `${instanceId}.broker.sock`;
  const brokerPath = join(dir, brokerFile);
  const calls: RecordedControlCall[] = [];
  const issuedTokens = new Map<string, string>();
  let seq = 0;

  const broker = createNetServer(socket => {
    let raw = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => { raw += chunk; });
    socket.on('end', () => {
      const req = JSON.parse(raw) as { protocol_version: number; action: string };
      assert.equal(req.protocol_version, WARP_IPC_PROTOCOL_VERSION);
      const token = `tok_${++seq}_${req.action}`;
      issuedTokens.set(token, req.action);
      socket.end(JSON.stringify({
        bearer_token: token,
        grant: {
          credential_id: `cred_${seq}`,
          instance_id: instanceId,
          action: req.action,
        },
      }));
    });
  });
  await new Promise<void>(resolve => broker.listen(brokerPath, resolve));

  const httpServer = createHttpServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const auth = req.headers.authorization;
      const token = auth?.startsWith('Bearer ') ? auth.slice(7) : '';
      const allowedAction = issuedTokens.get(token);
      const envelope = JSON.parse(raw) as {
        request_id: string;
        target: Record<string, unknown>;
        action: { kind: string; params: Record<string, unknown> };
      };
      if (!allowedAction || allowedAction !== envelope.action.kind) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          protocol_version: WARP_IPC_PROTOCOL_VERSION,
          request_id: envelope.request_id,
          response: { status: 'error', error: { code: 'unauthorized_local_client', message: 'bad token' } },
        }));
        return;
      }
      issuedTokens.delete(token);
      for (const scope of ['window', 'tab', 'pane'] as const) {
        const ref = envelope.target[scope] as { type?: unknown; id?: unknown } | undefined;
        if (ref !== undefined) {
          const valid = ref && typeof ref === 'object' && (ref.type === 'active' || (ref.type === 'id' && typeof ref.id === 'string' && ref.id.length > 0));
          if (!valid) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              protocol_version: WARP_IPC_PROTOCOL_VERSION,
              request_id: envelope.request_id,
              response: { status: 'error', error: { code: 'invalid_request', message: `invalid ${scope} target selector: missing type` } },
            }));
            return;
          }
        }
      }
      calls.push({ kind: envelope.action.kind, params: envelope.action.params, target: envelope.target });

      let data: Record<string, unknown> = { action: envelope.action.kind, ok: true, instance_id: instanceId };
      if (envelope.action.kind === 'app.ping') {
        data = { instance_id: instanceId, pid: process.pid };
      } else if (envelope.action.kind === 'app.active') {
        data = { action: 'app.active', active: { instance_id: instanceId, window_id: '0', tab_id: 'tab-anchor', pane_id: 'pane-anchor' } };
      } else if (envelope.action.kind === 'pane.split') {
        const targetTab = (envelope.target.tab as { id?: string } | undefined)?.id ?? 'tab-1';
        data = { action: 'pane.split', ok: true, instance_id: instanceId, tab: { id: targetTab }, pane: { id: 'pane-2' } };
      } else if (envelope.action.kind === 'tab.create') {
        data = {
          action: 'tab.create',
          created: true,
          instance_id: instanceId,
          tab: { id: 'tab-9', previous_count: 1, count: 2, active_index: 0 },
          pane: { id: 'pane-9' },
        };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        protocol_version: WARP_IPC_PROTOCOL_VERSION,
        request_id: envelope.request_id,
        response: { status: 'ok', data },
      }));
    });
  });
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const address = httpServer.address();
  assert.ok(address && typeof address === 'object');

  writeFileSync(join(dir, `${instanceId}.json`), JSON.stringify({
    protocol_version: WARP_IPC_PROTOCOL_VERSION,
    instance_id: instanceId,
    pid: process.pid,
    channel: 'dev',
    endpoint: { host: '127.0.0.1', port: address.port },
    credential_broker: { socket_path: brokerFile },
  }));

  return {
    dir,
    instanceId,
    calls,
    async close() {
      await new Promise<void>(resolve => broker.close(() => resolve()));
      await new Promise<void>(resolve => httpServer.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('validateInstanceAuthority 拒绝非 loopback 或 broker 文件名不匹配的记录', () => {
  assert.equal(validateInstanceAuthority({
    protocol_version: 1,
    instance_id: 'inst_ok',
    pid: process.pid,
    channel: 'dev',
    endpoint: { host: '127.0.0.1', port: 4321 },
    credential_broker: { socket_path: 'inst_ok.broker.sock' },
  }), true);
  assert.equal(validateInstanceAuthority({
    protocol_version: 1,
    instance_id: 'inst_bad_host',
    pid: process.pid,
    channel: 'dev',
    endpoint: { host: '0.0.0.0', port: 4321 },
    credential_broker: { socket_path: 'inst_bad_host.broker.sock' },
  }), false);
  assert.equal(validateInstanceAuthority({
    protocol_version: 1,
    instance_id: 'inst_bad_broker',
    pid: process.pid,
    channel: 'dev',
    endpoint: { host: '127.0.0.1', port: 4321 },
    credential_broker: { socket_path: '../other.broker.sock' },
  }), false);
});

test('resolveLaunchMode 支持 split 模式环境变量与覆盖', () => {
  const prev = process.env.PI_WARP_LAUNCH_MODE;
  try {
    process.env.PI_WARP_LAUNCH_MODE = 'split';
    assert.equal(resolveLaunchMode(), 'split');
    assert.equal(resolveLaunchMode('headless'), 'headless');
  } finally {
    if (prev === undefined) delete process.env.PI_WARP_LAUNCH_MODE;
    else process.env.PI_WARP_LAUNCH_MODE = prev;
  }
});

test('discoverWarpInstance + split 启动 + 状态徽章更新 + 精准关闭完整闭环', async () => {
  const mock = await startMockWarpControl();
  const room = mkdtempSync(join(tmpdir(), 'pi-team-ipc-'));
  const workDir = mkdtempSync(join(tmpdir(), 'pi-work-ipc-'));
  const workspace: Workspace = { mode: 'shared', directory: workDir };
  try {
    assert.equal(listCandidateInstances({ discoveryDir: mock.dir }).records.length, 1);
    const found = await discoverWarpInstance({ discoveryDir: mock.dir });
    assert.equal(found?.instance.instance_id, mock.instanceId);

    // 预先放好成员 socket，模拟分屏终端里的 pi 立即就绪
    writeFileSync(join(room, 'api.sock'), '');
    await launchSplitWorker(room, 'api', workspace, true, undefined, {
      discoveryDir: mock.dir,
      model: 'claude-sonnet-4-5',
      thinking: 'high',
    });

    const splitCall = mock.calls.find(c => c.kind === 'pane.split');
    assert.ok(splitCall);
    assert.equal(splitCall.params.direction, 'right');
    assert.equal(splitCall.params.cwd, workDir);
    assert.equal(splitCall.params.focus, false);
    assert.deepEqual(splitCall.params.env, {
      PI_WARP_MEMBER: `${room}/api`,
      PI_WARP_MANAGED: '1',
    });
    assert.ok(Array.isArray(splitCall.params.commands));
    assert.match(String(splitCall.params.commands[0]), /--model 'claude-sonnet-4-5'/);
    assert.match(String(splitCall.params.commands[0]), /--thinking 'high'/);

    const surface = getWorkerSurface(room, 'api');
    assert.equal(surface?.kind, 'pane');
    assert.equal(surface?.paneId, 'pane-2');

    // 状态徽章更新：pane.rename
    assert.equal(await updateWorkerSurfaceStatus(room, 'api', 'busy'), true);
    const renameCall = mock.calls.at(-1);
    assert.equal(renameCall?.kind, 'pane.rename');
    assert.equal(renameCall?.params.title, 'api · busy');
    assert.deepEqual(renameCall?.target, { tab: { type: 'id', id: 'tab-anchor' }, pane: { type: 'id', id: 'pane-2' } });

    // 关闭成员：pane.close
    assert.equal(await closeWorkerSurface(room, 'api'), true);
    const closeCall = mock.calls.at(-1);
    assert.equal(closeCall?.kind, 'pane.close');
    assert.deepEqual(closeCall?.target, { tab: { type: 'id', id: 'tab-anchor' }, pane: { type: 'id', id: 'pane-2' } });
    assert.equal(getWorkerSurface(room, 'api'), undefined);
  } finally {
    await mock.close();
    rmSync(room, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('launchTabWorker 在 IPC 可用时静默后台建 Tab 并支持状态色与自动关闭', async () => {
  const mock = await startMockWarpControl();
  const room = mkdtempSync(join(tmpdir(), 'pi-team-tabipc-'));
  const workDir = mkdtempSync(join(tmpdir(), 'pi-work-tabipc-'));
  const workspace: Workspace = { mode: 'shared', directory: workDir };
  try {
    writeFileSync(join(room, 'web.sock'), '');
    await launchTabWorker(room, 'web', workspace, false, undefined, { discoveryDir: mock.dir });

    const createCall = mock.calls.find(c => c.kind === 'tab.create');
    assert.ok(createCall);
    assert.equal(createCall.params.focus, false);
    assert.equal(createCall.params.cwd, workDir);

    assert.equal(await updateWorkerSurfaceStatus(room, 'web', 'done'), true);
    const colorCall = mock.calls.at(-1);
    assert.equal(colorCall?.kind, 'tab.color.set');
    assert.equal(colorCall?.params.color, 'green');
    assert.deepEqual(colorCall?.target, { tab: { type: 'id', id: 'tab-9' } });

    assert.equal(await closeWorkerSurface(room, 'web'), true);
    const closeCall = mock.calls.at(-1);
    assert.equal(closeCall?.kind, 'tab.close');
    assert.deepEqual(closeCall?.params, { mode: 'target' });
    assert.deepEqual(closeCall?.target, { tab: { type: 'id', id: 'tab-9' } });
  } finally {
    await mock.close();
    rmSync(room, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('attachWorker 在 IPC 可用时直接分屏打开并附带日志', async () => {
  const mock = await startMockWarpControl();
  const room = mkdtempSync(join(tmpdir(), 'pi-team-attachipc-'));
  const workDir = mkdtempSync(join(tmpdir(), 'pi-work-attachipc-'));
  const workspace: Workspace = { mode: 'shared', directory: workDir };
  try {
    const logPath = workerLogPath(room, 'bot');
    writeFileSync(logPath, 'line 1\nline 2\n');
    const result = await attachWorker(room, 'bot', workspace, { discoveryDir: mock.dir });
    assert.equal(result.paneId, 'pane-2');
    assert.equal(result.logPath, logPath);
    assert.equal(existsSync(logPath), true);
    const splitCall = mock.calls.find(c => c.kind === 'pane.split');
    assert.equal(splitCall?.params.focus, true);
    assert.equal(splitCall?.params.title, 'attach:bot');
    assert.deepEqual(splitCall?.target, { tab: { type: 'id', id: 'tab-anchor' } });
  } finally {
    await mock.close();
    rmSync(room, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('launchSplitWorker 与 attachWorker 支持显式 tabId 及 PI_WARP_SPLIT_TAB_ID 定向分屏', async () => {
  const mock = await startMockWarpControl();
  const room = mkdtempSync(join(tmpdir(), 'pi-team-tabtarget-'));
  const workDir = mkdtempSync(join(tmpdir(), 'pi-work-tabtarget-'));
  const workspace: Workspace = { mode: 'shared', directory: workDir };
  const prevEnv = process.env.PI_WARP_SPLIT_TAB_ID;
  try {
    writeFileSync(join(room, 'core.sock'), '');
    await launchSplitWorker(room, 'core', workspace, false, undefined, {
      discoveryDir: mock.dir,
      tabId: 'tab-explicit-42',
    });
    const split1 = mock.calls.find(c => c.kind === 'pane.split');
    assert.deepEqual(split1?.target, { tab: { type: 'id', id: 'tab-explicit-42' } });
    assert.equal(getWorkerSurface(room, 'core')?.tabId, 'tab-explicit-42');
    await closeWorkerSurface(room, 'core');

    process.env.PI_WARP_SPLIT_TAB_ID = 'tab-env-99';
    await attachWorker(room, 'core', workspace, { discoveryDir: mock.dir });
    const split2 = mock.calls.filter(c => c.kind === 'pane.split').at(-1);
    assert.deepEqual(split2?.target, { tab: { type: 'id', id: 'tab-env-99' } });
  } finally {
    if (prevEnv === undefined) delete process.env.PI_WARP_SPLIT_TAB_ID;
    else process.env.PI_WARP_SPLIT_TAB_ID = prevEnv;
    await mock.close();
    rmSync(room, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});
