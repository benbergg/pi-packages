import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveControlSocketPath, resolveSocketPath, validateSessionId } from 'pi-runtime/uds';

test('short sockets keep their names; long UTF-8 paths remain distinct and fit sun_path', () => {
  assert.equal(resolveControlSocketPath('/tmp/ctl', 'id'), '/tmp/ctl/control.sock');
  const dir = '/tmp/' + '长'.repeat(40);
  const socket = resolveSocketPath(dir, 'a', 'pi-team');
  assert.ok(Buffer.byteLength(socket) < 104);
  assert.notEqual(socket, resolveSocketPath(dir, 'b', 'pi-team'));
  assert.notEqual(socket, resolveSocketPath(dir + 'x', 'a', 'pi-team'));
  assert.throws(() => validateSessionId('../bad'));
});
