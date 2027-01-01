import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { cpSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

// Replace only the OS native-host transport in a disposable extension copy. Never register or contact a user's host.
function connect(url) {
  const socket = new WebSocket(url);
  const pending = [];
  socket.onopen = () => pending.splice(0).forEach((text) => socket.send(text));
  return {
    onMessage: {
      addListener(fn) {
        socket.onmessage = (e) => fn(JSON.parse(e.data));
      },
    },
    onDisconnect: {
      addListener(fn) {
        socket.onclose = fn;
      },
    },
    postMessage(msg) {
      const text = JSON.stringify(msg);
      if (socket.readyState === 1) socket.send(text);
      else pending.push(text);
    },
    disconnect() {
      socket.close();
    },
  };
}

export async function launch(info, folder, after) {
  const { dir } = info;
  const { createHub } = await import(join(dir, 'packages/hub/dist/src/hub.js'));
  const hub = await createHub({ port: 0 });
  after(() => hub.close());
  const env = {
    HOME: folder,
    PATH: process.env.PATH,
    VORTEX_RUNTIME_DIR: join(folder, 'runtime'),
    VORTEX_PORT: String(hub.port),
    VORTEX_NO_EXT_AUTO_RELOAD: '1',
    VORTEX_MCP_NO_AUTO_RESTART: '1',
  };
  const server = spawn(process.execPath, [join(dir, 'packages/server/dist/bin/vortex-server.js')], {
    env,
    cwd: folder,
  });
  after(() => server.kill());
  server.stderr.on('data', (data) => appendFileSync(join(folder, 'server.log'), data));
  const { WebSocketServer } = createRequire(info.mcp)('ws');
  const path = '/' + randomUUID();
  const bridge = new WebSocketServer({ host: '127.0.0.1', port: 0, path });
  after(() => {
    for (const c of bridge.clients) c.terminate();
    bridge.close();
  });
  await once(bridge, 'listening');
  let hello;
  bridge.on('connection', (ws) => {
    ws.on('message', (data) => {
      const msg = JSON.parse(data);
      if (msg.type === 'hello') hello = msg;
      const header = Buffer.alloc(4);
      header.writeUInt32LE(data.length);
      server.stdin.write(Buffer.concat([header, data]));
    });
    let pending = Buffer.alloc(0);
    function forward(chunk) {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32LE()) {
        const end = 4 + pending.readUInt32LE();
        ws.send(pending.subarray(4, end).toString());
        pending = pending.subarray(end);
      }
    }
    server.stdout.on('data', forward);
    ws.once('close', () => server.stdout.off('data', forward));
  });
  const dist = join(folder, 'extension');
  cpSync(join(dir, 'packages/extension/dist'), dist, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(dist, 'manifest.json'), 'utf8'));
  const loader = readFileSync(join(dist, manifest.background.service_worker), 'utf8');
  const bg = join(dist, loader.match(/import ['"](.+?)['"]/)[1]);
  const code = readFileSync(bg, 'utf8');
  assert.equal(code.split('chrome.runtime.connectNative(').length, 2);
  const url = `ws://127.0.0.1:${bridge.address().port}${path}`;
  writeFileSync(
    bg,
    code.replace(/chrome\.runtime\.connectNative\([^)]*\)/, () => `(${connect})(${JSON.stringify(url)})`),
  );
  const browser = await chromium.launch({
    channel: 'chrome',
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--enable-unsafe-extension-debugging', '--disable-background-networking', '--no-first-run'],
  });
  after(() => browser.close());
  const session = await browser.newBrowserCDPSession();
  await session.send('Extensions.loadUnpacked', { path: dist });
  for (let i = 0; i < 100 && !hub.browsers.size; i++) await delay(100);
  assert.ok(hello, `扩展未就绪：${folder}`);
  assert.equal(hello.buildStamp, readFileSync(join(dist, 'build-stamp.txt'), 'utf8').trim());
  assert.equal(hub.browsers.size, 1);
  return { ...info, env, instance: hello.browserId, stamp: hello.buildStamp };
}
