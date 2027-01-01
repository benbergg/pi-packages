import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

test('Pi sends bearer auth and consumes a mocked Anthropic stream', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-minimax-test-'));
  try {
    await writeFile(join(dir, 'auth.json'), JSON.stringify({ 'minimax-code': { type: 'oauth', access: 'test-token', refresh: 'test-refresh', expires: 4102444800000 } }), { mode: 0o600 });
    const result = spawnSync('pi', ['-e', resolve('test/fixtures/mock-provider.js'), '-e', resolve('.'), '--provider', 'minimax-code', '--model', 'MiniMax-M4', '--no-session', '-p', 'say hello'], {
      env: { ...process.env, PI_CODING_AGENT_DIR: dir }, encoding: 'utf8', timeout: 30000,
    });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    assert.match(result.stdout, /mock response/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
