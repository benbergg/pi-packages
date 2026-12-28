import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Kind, Questionnaire, Result } from './questionnaire.ts';

export async function dialog({ ui }: ExtensionContext, s: Questionnaire, kind: Kind, signal?: AbortSignal): Promise<Result> {
  const opts = { signal, blockedKind: kind };
  while (!signal?.aborted) {
    const q = s.current;
    if (!q) {
      const actions = ['提交全部', ...s.summary(), '取消'];
      const pick = await ui.select('核对答案 · 选择题目修改', actions, opts);
      if (!pick || signal?.aborted || pick === '取消') return s.cancel();
      if (pick === '提交全部') {
        const result = s.submit();
        if (result) return result;
      } else s.page = actions.indexOf(pick) - 1;
      continue;
    }
    const title = [kind === 'permission' && '重要确认', q.header, q.question, q.context, q.warning && `注意：${q.warning}`].filter(Boolean).join('\n');
    if (q.options.length) {
      const rows = q.options.map((o, i) => `${s.draft.choices.has(i) ? '✓ ' : ''}${i + 1}. ${o.label}${o.description ? ' — ' + o.description : ''}`);
      if (q.allowOther !== false) rows.push(`其他：${s.draft.text || '自由输入'}`);
      if (q.multiSelect && s.answered(s.page)) rows.push('完成本题');
      const pause = '暂缓并退出';
      const pick = await ui.select(title, kind === 'permission' ? [pause, ...rows] : rows, opts);
      if (!pick || pick === pause || signal?.aborted) return s.cancel();
      const i = rows.indexOf(pick);
      if (i < 0) throw new Error('无效的对话选项');
      if (i < q.options.length) {
        s.toggle(i);
        if (q.multiSelect) continue;
      } else if (pick !== '完成本题') {
        const text = await ui.input(title, s.draft.text, opts);
        if (text === undefined || signal?.aborted) return s.cancel();
        s.setText(text);
        if (q.multiSelect || !s.draft.text) continue;
      }
    } else {
      const text = await ui.input(title, s.draft.text, opts);
      if (text === undefined || signal?.aborted) return s.cancel();
      s.setText(text);
      if (!s.draft.text) continue;
    }
    if (!s.multiple) return s.submit()!;
    s.page++;
  }
  return s.cancel();
}
