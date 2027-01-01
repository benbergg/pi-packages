import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { measure } from '../src/verification.ts';
import { inferredContract } from '../src/plan.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'factory-measure-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, 'work');
  mkdirSync(work);
  const c = inferredContract(
    ['calc.mjs'],
    ['calc.mjs', 'calc.test.mjs'],
    [{ id: 'sum', script: 'calc.test.mjs', test: 'sum', actual: -1, expected: 3 }],
    8,
  );
  return async (testCode: string, phase: 'before' | 'expected' = 'before') => {
    writeFileSync(
      join(work, 'calc.test.mjs'),
      `import test from 'node:test'; import assert from 'node:assert/strict';${testCode}`,
    );
    return (await measure(work, c.probes, phase, t.signal, root))[0];
  };
}

test('非零退出：仅目标断言按预期失败可复现，启动错误与漏跑未验证', async (t) => {
  const run = fixture(t);
  const failure = `test('sum',()=>assert.equal(-1,3))`;
  assert.ok((await run(failure)).pass);
  assert.equal((await run(failure, 'expected')).pass, false);
  assert.ok((await run(`test('sum',()=>assert.equal(3,3))`, 'expected')).pass);
  assert.equal((await run(`test('sum',()=>assert.equal(0,3))`)).pass, false);
  await assert.rejects(run(`throw Error('startup')`), /未验证/);
  await assert.rejects(run(`test.skip('sum',()=>{})`), /未验证/);
  await assert.rejects(run(`test('wrong',()=>{})`), /未验证/);
  await assert.rejects(run(''), /未验证/);
  await assert.rejects(run(`${failure};test('other',()=>assert.fail())`), /未验证/);
});

test('任务目录独立探针使用受测 cwd；检查不得与产品可写文件重叠', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'factory-independent-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, 'work');
  mkdirSync(work);
  writeFileSync(join(work, 'value'), '42');
  const c = inferredContract(
    ['value'],
    ['value'],
    [
      {
        id: 'rows',
        source: `import {readFileSync} from 'node:fs';console.log(readFileSync('value','utf8'))`,
        before: 42,
        expected: 43,
      },
    ],
    8,
  );
  assert.ok((await measure(work, c.probes, 'before', t.signal, root))[0].pass);
  assert.throws(
    () =>
      inferredContract(
        ['value'],
        ['value'],
        [{ id: 'x', script: 'value', test: 't', actual: 1, expected: 2 }],
        8,
      ),
    /可写/,
  );
  assert.throws(
    () =>
      inferredContract(
        ['value'],
        ['value'],
        [{ id: 'x', script: 'absent', test: 't', actual: 1, expected: 2 }],
        8,
      ),
    /未取证/,
  );
});
