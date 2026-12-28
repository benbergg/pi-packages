import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { test } from 'node:test';
import { contact, listen } from '../src/team.ts';

test('team: bidirectional delivery, busy acknowledgement and disconnect', async () => {
  const room = mkdtempSync('/tmp/pi-team-');
  const messages: string[] = [];
  const main = await listen(room, 'main', () => true, text => messages.push(`main:${text}`));
  const api = await listen(room, 'api', () => false, text => messages.push(`api:${text}`));
  try {
    assert.equal(await contact(room, 'api'), 'busy');
    assert.equal(await contact(room, 'api', '接口\n  v1'), 'followUp');
    assert.equal(await contact(room, 'main', '完成'), 'submitted');
    assert.deepEqual(messages, ['api:接口\n  v1', 'main:完成']);
    await assert.rejects(contact(room, '../other'), /成员名/);
    await api[Symbol.asyncDispose]();
    await assert.rejects(contact(room, 'api', 'late'), { code: 'ENOENT' });
    assert.equal(await contact(room, 'main'), 'idle');
  } finally {
    if (api.listening) await api[Symbol.asyncDispose]();
    await main[Symbol.asyncDispose]();
  }
  assert.equal(existsSync(room), false);
});
