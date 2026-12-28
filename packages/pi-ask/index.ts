import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Questionnaire, parameters, type Kind, type Question, type Result } from './src/questionnaire.ts';
import { dialog } from './src/dialog.ts';
import { showPanel } from './src/tui.ts';

export async function ask(ctx: ExtensionContext, questions: Question[], kind: Kind = 'question', signal = ctx.signal): Promise<Result> {
  const s = new Questionnaire(questions, kind);
  if (signal?.aborted) return s.cancel();
  if (!ctx.hasUI) return { status: 'unavailable' };
  return ctx.mode === 'tui' ? showPanel(ctx, s, kind, signal) : dialog(ctx, s, kind, signal);
}

export default function register(pi: ExtensionAPI) {
  pi.events.on('pi-ask:resolve', receive => {
    if (typeof receive === 'function') receive(ask);
  });
  pi.registerTool({
    name: 'ask_user_question',
    label: '提问',
    description: '展示明确选项，支持多选、手填及多题核对。question 只写决策点，context 写背景，warning 写影响。重要确认用 kind=permission，仅一道固定单选题，allowOther=false，提供暂缓选项。不替代专用审批。',
    promptSnippet: '有明确选项时展示选择面板，避免要求手输确认或编号。',
    promptGuidelines: [
      '需要用户决定且有明确选项时用 ask_user_question，选项写明动作，普通题保留自由输入。已有答案或可自行判断的不问，开放问题可自然对话。工作流有专用提问或审批时只走专用入口。',
      '用 ask_user_question 确认涉及写入、费用或外发的操作时，使用 kind=permission，说明影响并提供暂缓项。取消或中止后不再追问同一题；仅无界面或工具不可用时按流程改用文字。',
    ],
    parameters,
    async execute(_id, { questions, kind }, signal, _update, ctx) {
      const details = await ask(ctx, questions, kind, signal);
      const text = details.status === 'submitted'
        ? questions.map((q, i) => {
          const { selected, text } = details.answers[i];
          const answer = [selected.join('、'), text && `手填：${text}`].filter(Boolean).join('；');
          return `${q.question.trimEnd().replace(/[？?：:]$/, '')}：${answer}`;
        }).join('\n')
        : details.status === 'cancelled' ? '用户已取消，未提交答案。' : '无交互界面，请改用文字询问。';
      return { content: [{ type: 'text', text }], details };
    },
  });
}
