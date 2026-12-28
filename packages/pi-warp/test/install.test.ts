import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MANAGED_MARKER } from '../src/tabconfig.ts';
import { listManagedTabConfigs, removeManagedTabConfig, resolveReopenFile, tabConfigsDir, writeTabConfig } from '../src/install.ts';

const managedContent = (name: string) => `${MANAGED_MARKER}\nname = "${name}"\n`;
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pi-warp-'));

test('仅复用相同完整名称的托管 reopen 文件', t => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const name = 'repo · feature/a · /a';
  fs.writeFileSync(path.join(dir, 'pi-reopen-manual.toml'), `name = "${name}"`);
  fs.writeFileSync(path.join(dir, 'repo.toml'), managedContent(name));
  const first = resolveReopenFile(dir, name);
  assert.equal(first.reused, false);
  assert.match(first.file, /^pi-reopen-[a-f0-9-]{36}\.toml$/);
  fs.writeFileSync(path.join(dir, first.file), managedContent(name));
  assert.deepEqual(resolveReopenFile(dir, name), { file: first.file, reused: true });
  assert.equal(resolveReopenFile(dir, 'repo · feature/b · /a').reused, false);
  assert.equal(resolveReopenFile(dir, 'repo · feature/a · /b').reused, false);
});

test('tabConfigsDir 指向 ~/.warp/tab_configs', () => {
  assert.equal(tabConfigsDir('/Users/lg'), '/Users/lg/.warp/tab_configs');
});

test('写入：目标不存在时直接写入', () => {
  const dir = tempDir();
  const result = writeTabConfig({ dir, fileName: 'repo.toml', content: managedContent('repo') });
  assert.deepEqual(result, { status: 'written', path: path.join(dir, 'repo.toml') });
  assert.equal(fs.readFileSync(path.join(dir, 'repo.toml'), 'utf8'), managedContent('repo'));
});

test('写入：覆盖带 marker 的旧文件且不留备份', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'repo.toml'), managedContent('old'));
  const result = writeTabConfig({ dir, fileName: 'repo.toml', content: managedContent('new') });
  assert.deepEqual(result, { status: 'overwritten', path: path.join(dir, 'repo.toml') });
  assert.equal(fs.readFileSync(path.join(dir, 'repo.toml'), 'utf8'), managedContent('new'));
  assert.equal(fs.existsSync(path.join(dir, 'repo.toml.bak')), false);
});

test('写入：无 marker 的用户文件被拒绝且原文不变', () => {
  const dir = tempDir();
  const original = 'name = "My Tab Config"\n';
  fs.writeFileSync(path.join(dir, 'herdr.toml'), original);
  const result = writeTabConfig({ dir, fileName: 'herdr.toml', content: managedContent('x') });
  assert.deepEqual(result, { status: 'rejected', path: path.join(dir, 'herdr.toml'), reason: 'unmanaged' });
  assert.equal(fs.readFileSync(path.join(dir, 'herdr.toml'), 'utf8'), original);
});

test('写入：无 marker 带 force 时先备份再覆盖', () => {
  const dir = tempDir();
  const original = 'name = "My Tab Config"\n';
  const target = path.join(dir, 'herdr.toml');
  fs.writeFileSync(target, original);
  const result = writeTabConfig({ dir, fileName: 'herdr.toml', content: managedContent('x'), force: true });
  assert.deepEqual(result, { status: 'overwritten', path: target, backup: `${target}.bak` });
  assert.equal(fs.readFileSync(`${target}.bak`, 'utf8'), original);
  assert.equal(fs.readFileSync(target, 'utf8'), managedContent('x'));
});

test('tab configs 目录不存在时三个入口都报错且不创建目录', () => {
  const dir = path.join(tempDir(), 'missing');
  assert.throws(() => writeTabConfig({ dir, fileName: 'repo.toml', content: managedContent('repo') }), /Warp tab_configs 目录不存在/);
  assert.throws(() => listManagedTabConfigs(dir), /Warp tab_configs 目录不存在/);
  assert.throws(() => removeManagedTabConfig(dir, 'repo'), /Warp tab_configs 目录不存在/);
  assert.equal(fs.existsSync(dir), false);
});

test('list 只列带 marker 的文件，name 反转义', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'herdr.toml'), 'name = "My Tab Config"\n');
  fs.writeFileSync(path.join(dir, 'pi_worktree.toml'), `${MANAGED_MARKER}\nname = "worktree (pi)"\n`);
  fs.writeFileSync(path.join(dir, 'escaped.toml'), `${MANAGED_MARKER}\nname = "a\\"b\\\\c"\n`);
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignored');
  assert.deepEqual(listManagedTabConfigs(dir), [
    { file: 'escaped.toml', name: 'a"b\\c' },
    { file: 'pi_worktree.toml', name: 'worktree (pi)' },
  ]);
});

test('remove 只删带 marker 的文件，按文件名或 name 命中', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'herdr.toml'), 'name = "My Tab Config"\n');
  fs.writeFileSync(path.join(dir, 'pi_worktree.toml'), managedContent('worktree (pi)'));
  fs.writeFileSync(path.join(dir, 'repo.toml'), managedContent('repo'));

  assert.deepEqual(removeManagedTabConfig(dir, 'herdr'), { status: 'unmanaged', path: path.join(dir, 'herdr.toml') });
  assert.equal(fs.existsSync(path.join(dir, 'herdr.toml')), true);
  assert.deepEqual(removeManagedTabConfig(dir, 'My Tab Config'), { status: 'not-found' });

  assert.deepEqual(removeManagedTabConfig(dir, 'worktree (pi)'), { status: 'removed', path: path.join(dir, 'pi_worktree.toml') });
  assert.equal(fs.existsSync(path.join(dir, 'pi_worktree.toml')), false);

  assert.deepEqual(removeManagedTabConfig(dir, 'repo.toml'), { status: 'removed', path: path.join(dir, 'repo.toml') });
  assert.equal(fs.existsSync(path.join(dir, 'repo.toml')), false);

  assert.deepEqual(removeManagedTabConfig(dir, 'absent'), { status: 'not-found' });
});
