import test from 'node:test';
import assert from 'node:assert/strict';
import { compare, schedule, type Settings } from '../src/vortex.ts';

const config = {
  script: 'runner.mjs',
  pairs: 2,
  warmup: 0,
  rounds: 3,
  operations: {
    minSaved: 2,
    targetPercent: 20,
    page: 'http://127.0.0.1:4000/',
    entry: 'packages/mcp/dist/src/server.js',
  },
  expected: { pages: [['1', '2'], ['3'], ['4']], staleBlocked: true, retries: 1 },
} satisfies Settings;
function samples(before: number, after: number) {
  return schedule(config, 'a', 'b').map(({ trees }) =>
    trees.map((tree) => ({
      tree,
      loadedTree: tree,
      build: `build-${tree}`,
      instance: `instance-${tree}`,
      reset: true,
      entry: `/tmp/${tree}/${config.operations.entry}`,
      page: config.operations.page,
      operations: tree === 'a' ? before : after,
      observed: structuredClone(config.expected),
    })),
  );
}

test('保留相对当前最佳，交付相对原始基线，低于可信改善不保留', () => {
  const check = (a: number, b: number, final = false) => compare(config, 'a', 'b', samples(a, b), final);
  assert.equal(check(100, 90).status, 'retained');
  assert.equal(check(90, 80).status, 'retained');
  assert.equal(check(100, 80, true).status, 'accepted');
  assert.equal(check(100, 90, true).status, 'rejected');
  assert.equal(check(100, 99).status, 'rejected');
  assert.equal(check(80, 90).status, 'rejected');
  const mixed = samples(100, 90).map((pair) =>
    pair.map((sample) => ({ ...sample, ms: sample.tree === 'a' ? 200 : 1 })),
  );
  assert.equal(compare(config, 'a', 'b', mixed, true).status, 'rejected');
});

test('任一次漏行、重复、旧引用点击或重试越界均淘汰；构建、入口或原始观察不可信则未验证', () => {
  for (const change of [
    { pages: [['1', '2'], [], ['4']] },
    { pages: [['1', '2'], ['3', '3'], ['4']] },
    { staleBlocked: false },
    { retries: 2 },
  ]) {
    const raw = samples(100, 50);
    Object.assign(raw[1][0].observed, change);
    assert.equal(compare(config, 'a', 'b', raw, true).status, 'rejected');
  }
  for (const change of [
    { build: 'build-a' },
    { instance: 'instance-a' },
    { loadedTree: 'a' },
    { entry: '/old/mcp.js' },
    { page: 'http://localhost/' },
    { reset: false },
    { operations: 0 },
    { observed: undefined },
  ]) {
    const raw = samples(100, 50);
    Object.assign(raw[0][1], change);
    assert.equal(compare(config, 'a', 'b', raw, true).status, 'unverified');
  }
  assert.equal(compare(config, 'a', 'b', samples(100, 80).slice(1)).status, 'unverified');
  assert.equal(compare(config, 'a', 'b', { passRate: 0.5 }).status, 'unverified');
});
