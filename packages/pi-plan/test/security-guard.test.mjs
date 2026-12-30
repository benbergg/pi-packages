import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { checkWriteCapability } from '../src/governance.ts';

const cwd = process.cwd();
test('路径授权按 Pi 文件工具解析家目录、file URL 与绝对路径', () => {
  const grant = { forbiddenPaths: ['private/**'] };
  for (const path of ['~/outside.txt', pathToFileURL(join(cwd, '../outside.txt')).href, join(cwd, '../outside.txt')]) {
    assert.match(checkWriteCapability(cwd, path, grant), /工作目录.*之外/, path);
  }
  const url = pathToFileURL(join(cwd, 'private/a b.txt')).href;
  assert.match(checkWriteCapability(cwd, url, grant), /禁止修改路径/);
  assert.equal(checkWriteCapability(cwd, url, { writeGlobs: ['private/**'] }), undefined);
});
