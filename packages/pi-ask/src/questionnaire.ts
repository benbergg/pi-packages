import { Type, type Static } from 'typebox';

const question = Type.Object({
  question: Type.String(),
  header: Type.Optional(Type.String()),
  context: Type.Optional(Type.String({ description: '背景和数据，按行展示' })),
  warning: Type.Optional(Type.String({ description: '操作风险和影响' })),
  options: Type.Array(Type.Object({ label: Type.String(), description: Type.Optional(Type.String()) }),
    { description: '留空数组表示纯文本题' }),
  multiSelect: Type.Optional(Type.Boolean()),
  allowOther: Type.Optional(Type.Boolean({ description: '允许自由输入，默认 true' })),
});
export const parameters = Type.Object({
  kind: Type.Optional(Type.Union([Type.Literal('question'), Type.Literal('permission')])),
  questions: Type.Array(question, { minItems: 1 }),
});
export type Kind = NonNullable<Static<typeof parameters>['kind']>;
export type Question = Static<typeof question>;
export type Answer = { selected: string[]; text?: string };
export type Result = { status: 'submitted'; answers: Answer[] } | { status: 'cancelled' | 'unavailable' };

export class Questionnaire {
  readonly questions: Question[];
  readonly drafts: { choices: Set<number>; text: string }[];
  page = 0;

  constructor(questions: Question[], kind: Kind = 'question') {
    if (!questions.length) throw new Error('至少需要一道题');
    if (kind === 'permission' && (questions.length !== 1 || questions[0].multiSelect || questions[0].allowOther !== false || questions[0].options.length < 2)) {
      throw new Error('重要确认仅允许一道固定单选题，设置 allowOther=false 并提供暂缓选项');
    }
    for (const q of questions) {
      if (!q.question.trim()) throw new Error('题干不能为空');
      const labels = q.options.map(o => o.label.trim());
      if (!labels.length && q.allowOther === false) throw new Error('固定选择题需要选项');
      if (labels.includes('') || new Set(labels).size !== labels.length) throw new Error('选项不能为空或重复');
    }
    this.questions = questions;
    this.drafts = questions.map(() => ({ choices: new Set(), text: '' }));
  }

  get current() { return this.questions[this.page]; }
  get draft() { return this.drafts[this.page]; }
  get multiple() { return this.questions.length > 1; }

  toggle(index: number) {
    const d = this.draft;
    if (!this.current.multiSelect) {
      d.choices.clear();
      d.text = '';
    }
    if (!d.choices.delete(index)) d.choices.add(index);
  }

  setText(value: string) {
    this.draft.text = value.trim();
    if (this.draft.text && !this.current.multiSelect) this.draft.choices.clear();
  }

  answered(i: number) {
    const d = this.drafts[i];
    return Boolean(d.choices.size || d.text);
  }

  answer(i: number): Answer {
    const { choices, text } = this.drafts[i];
    const selected = this.questions[i].options.filter((_, j) => choices.has(j)).map(o => o.label);
    return text ? { selected, text } : { selected };
  }

  summary() {
    return this.questions.map((q, i) => {
      const { selected, text } = this.answer(i);
      return `${i + 1}. ${q.question}：${[...selected, text].filter(Boolean).join('、') || '未回答'}`;
    });
  }

  cancel(): Result { return { status: 'cancelled' }; }

  submit(): Result | undefined {
    const missing = this.drafts.findIndex((_, i) => !this.answered(i));
    if (missing >= 0) {
      this.page = missing;
      return;
    }
    return { status: 'submitted', answers: this.questions.map((_, i) => this.answer(i)) };
  }
}
