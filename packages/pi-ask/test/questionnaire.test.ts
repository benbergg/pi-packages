import test from 'node:test';
import assert from 'node:assert/strict';
import { Questionnaire } from '../src/questionnaire.ts';

const scope = { question: '范围', options: [{ label: '仓库' }, { label: '模块' }] };
test('拒绝无效问卷和歧义标签', () => {
  assert.throws(() => new Questionnaire([]));
  for (const labels of [[], [' '], ['A', ' A']]) {
    assert.throws(() => new Questionnaire([{ ...scope, allowOther: false, options: labels.map(label => ({ label })) }]));
  }
});

test('重要确认仅接受一道有退出选择的固定单选', () => {
  const fixed = { ...scope, allowOther: false };
  for (const questions of [[scope], [fixed, fixed], [{ ...fixed, multiSelect: true }], [{ ...fixed, options: scope.options.slice(0, 1) }]]) {
    assert.throws(() => new Questionnaire(questions, 'permission'), /固定单选/);
  }
  assert.equal(new Questionnaire([fixed], 'permission').answered(0), false);
});

test('取消不返回部分答案', () => {
  const s = new Questionnaire([scope, scope]);
  s.toggle(1);
  assert.deepEqual(s.cancel(), { status: 'cancelled' });
});

test('定位缺题，回看改答，按题序提交', () => {
  const s = new Questionnaire([scope, { question: '内容', multiSelect: true, options: [{ label: '设计' }, { label: '测试' }] }]);
  s.toggle(0);
  assert.equal(s.submit(), undefined);
  assert.equal(s.page, 1);
  s.toggle(1); s.toggle(0);
  s.page = 0; s.toggle(1);
  assert.deepEqual(s.submit(), { status: 'submitted', answers: [{ selected: ['模块'] }, { selected: ['设计', '测试'] }] });
});

test('同名跨题隔离，手填替换单选、补充多选，纯文本拒绝空白', () => {
  const s = new Questionnaire([scope, { ...scope, multiSelect: true }, { question: '说明', options: [] }]);
  s.toggle(0); s.setText('其他');
  s.page++; s.toggle(0); s.toggle(1); s.toggle(1); s.setText('补充');
  s.page++; s.setText('  ');
  assert.equal(s.submit(), undefined);
  s.setText(' 123 ');
  assert.deepEqual(s.submit(), { status: 'submitted', answers: [
    { selected: [], text: '其他' }, { selected: ['仓库'], text: '补充' }, { selected: [], text: '123' },
  ] });
});
