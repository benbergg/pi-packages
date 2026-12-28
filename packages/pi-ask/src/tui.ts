import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Input, Key, matchesKey, visibleWidth, wrapTextWithAnsi, type TuiMouseEvent } from '@earendil-works/pi-tui';
import type { Kind, Questionnaire, Result } from './questionnaire.ts';

export function showPanel(ctx: ExtensionContext, s: Questionnaire, kind: Kind, signal?: AbortSignal) {
  const permission = kind === 'permission';
  return ctx.ui.custom<Result>((tui, theme, keys, done) => {
    let cursor = permission ? -1 : 0;
    let editor: Input | undefined;
    let focused = false;
    let notice = '';
    let hits: (number | undefined)[] = [];
    let scroll: number | undefined = permission ? 0 : undefined;
    let start = 0, height = 1;
    let pinned = false;
    const cancel = () => done(s.cancel());
    signal?.addEventListener('abort', cancel, { once: true });
    const paint = () => tui.requestRender();
    function hint(text: string) { notice = text; paint(); }
    function go(page: number) {
      s.page = page;
      cursor = s.current ? (s.draft.text ? s.current.options.length : s.draft.choices.values().next().value ?? 0) : 0;
      scroll = undefined;
      editor = undefined;
      notice = '';
      if (s.current?.options.length === 0) edit();
      else paint();
    }
    function advance() {
      if (s.current && s.multiple) return go(s.page + 1);
      const result = s.submit();
      if (result) return done(result);
      go(s.page);
      hint('本题未回答，请补充后提交');
    }
    function edit() {
      editor = new Input();
      editor.focused = focused;
      editor.setValue(s.draft.text);
      editor.onEscape = () => { editor = undefined; paint(); };
      editor.onSubmit = value => {
        if (!value.trim() && !(s.current.multiSelect && s.draft.text)) return hint('请输入内容');
        s.setText(value);
        editor = undefined;
        if (!s.current.multiSelect) advance();
        else paint();
      };
      paint();
    }
    if (!s.current.options.length) edit();
    function pick(i: number) {
      if (!permission || !pinned) scroll = undefined;
      notice = '';
      cursor = i;
      if (permission) return paint();
      if (i === s.current.options.length) return edit();
      s.toggle(i);
      if (s.current.multiSelect) paint();
      else advance();
    }
    function handleInput(data: string) {
      const back = matchesKey(data, Key.shift('tab'));
      if (s.multiple && (back || matchesKey(data, Key.tab))) {
        if (editor) s.setText(editor.getValue());
        const count = s.questions.length + 1;
        return go((s.page + count + (back ? -1 : 1)) % count);
      }
      if (editor) { notice = ''; editor.handleInput(data); paint(); return; }
      if (keys.matches(data, 'tui.select.cancel')) return cancel();
      const previous = matchesKey(data, Key.pageUp) || matchesKey(data, Key.left);
      if (previous || matchesKey(data, Key.pageDown) || matchesKey(data, Key.right)) {
        scroll = start + (previous ? -height : height);
        return paint();
      }
      const q = s.current;
      const enter = keys.matches(data, 'tui.select.confirm');
      if (!q) { if (enter) advance(); return; }
      const count = q.options.length + Number(q.allowOther !== false);
      if (enter) {
        if (permission) {
          if (cursor < 0) return hint('请先选择');
          if (!hits.includes(cursor)) return pick(cursor);
          s.toggle(cursor);
          return advance();
        }
        if (q.multiSelect && s.answered(s.page)) return advance();
        if (q.multiSelect && cursor !== q.options.length) return hint('请先用 Space 勾选');
        return pick(cursor);
      }
      if (!permission && matchesKey(data, Key.space)) return pick(cursor);
      const number = (['1','2','3','4','5','6','7','8','9'] as const).findIndex(k => matchesKey(data, k));
      if (number >= 0 && number < count) return pick(number);
      if (keys.matches(data, 'tui.select.up')) cursor = cursor <= 0 ? count - 1 : cursor - 1;
      else if (keys.matches(data, 'tui.select.down')) cursor = (cursor + 1) % count;
      else return;
      notice = '';
      if (!pinned) scroll = undefined;
      paint();
    }
    function render(width: number) {
      const q = s.current;
      const lines: string[] = [];
      const targets: (number | undefined)[] = [];
      let focus = 0;
      const budget = Math.max(3, tui.terminal.rows - 4);
      function add(text: string, target?: number, prefix = '') {
        const indent = visibleWidth(prefix);
        const inline = width - indent >= 2;
        const wrapped = inline ? wrapTextWithAnsi(text, width - indent) : wrapTextWithAnsi(prefix + text, width);
        wrapped.forEach((line, i) => {
          lines.push(inline ? (i ? ' '.repeat(indent) : prefix) + line : line);
          targets.push(target);
        });
      }
      const gap = () => { if (budget >= 10) add(''); };
      let count = 0, optionStart = 0;
      if (q) {
        const title = [permission && '重要确认', s.multiple && `${s.page + 1}/${s.questions.length}`, q.header, q.multiSelect && '多选'].filter(Boolean).join(' · ');
        if (title) add(theme.fg(permission ? 'warning' : 'accent', title));
        const [question, ...details] = q.question.split('\n');
        add(theme.bold(question));
        if (details.length || q.context || q.warning) gap();
        for (const line of details) add(line);
        if (q.context) add(theme.fg('muted', q.context));
        if (q.warning) add(theme.fg('warning', `注意：${q.warning}`));
        gap();
        optionStart = lines.length;
        const options = [...q.options];
        if (q.allowOther !== false && (options.length || !editor)) options.push({ label: `其他：${s.draft.text || '自由输入'}` });
        count = options.length;
        options.forEach((o, i) => {
          const active = cursor === i;
          if (active) focus = lines.length;
          const checked = i === q.options.length ? !!s.draft.text : s.draft.choices.has(i);
          const mark = checked ? '✓ ' : q.multiSelect ? '□ ' : '';
          const prefix = `${active ? '❯' : ' '} ${i + 1}. ${mark}`;
          add(active ? theme.fg('accent', o.label) : o.label, i, prefix);
          if (o.description) add(theme.fg('muted', o.description), i, ' '.repeat(visibleWidth(prefix)));
        });
        if (editor) { focus = lines.length; lines.push(...editor.render(width)); }
      } else {
        const answered = s.questions.filter((_, i) => s.answered(i)).length;
        add(theme.fg('accent', `核对答案 · 已答 ${answered}/${s.questions.length}`));
        gap();
        s.summary().forEach((line, i) => add(s.answered(i) ? line : theme.fg('warning', line)));
      }
      const next = !s.multiple ? '提交' : s.page + 1 === s.questions.length ? '核对' : '下一题';
      const digits = count === 1 ? '1' : `1–${Math.min(count, 9)}`;
      const other = q && cursor === q.options.length;
      const action = !q ? '提交全部' : permission ? '提交所选' : editor ? (q.multiSelect ? '保存补充' : next)
        : other && !(q.multiSelect && s.answered(s.page)) ? '输入' : next;
      const actions = [
        !editor && q && '↑↓ 选择',
        !editor && q && `${digits} ${permission ? '定位' : q.multiSelect ? '勾选' : '快选'}`,
        !editor && q?.multiSelect && (other ? 'Space 输入' : 'Space 勾选'),
        !editor && q && tui.mode === 'fullscreen' && width >= 72 && '鼠标点击',
        `Enter ${action}`, s.multiple && (editor ? 'Tab 保存切题' : 'Tab/Shift+Tab 切题'),
        editor ? 'Esc 返回' : 'Esc 取消',
      ].filter(Boolean);
      const footer: string[] = [];
      function addAction(action: string) {
        const combined = `${footer.at(-1)} · ${action}`;
        if (footer.length && visibleWidth(combined) <= width) footer[footer.length - 1] = combined;
        else footer.push(...wrapTextWithAnsi(action, width));
      }
      for (const item of actions) if (item) addAction(item);
      const hints = notice ? wrapTextWithAnsi(notice, width).map(line => theme.fg('warning', line)) : [];
      if (!editor && lines.length + footer.length + hints.length > budget) addAction('←→ 翻页');
      hints.push(...footer.map(line => theme.fg('dim', line)));
      height = Math.max(1, budget - hints.length);
      // Keep the choices in view while paging the details, unless they need paging too.
      pinned = permission && lines.length > height && lines.length - optionStart <= height - 2;
      const fixed = pinned ? lines.splice(optionStart) : [];
      const fixedTargets = pinned ? targets.splice(optionStart) : [];
      height -= fixed.length;
      if (pinned) focus = 0;
      start = Math.max(0, Math.min(lines.length - height, scroll ?? Math.max(0, focus - height + 1)));
      hits = [...targets.slice(start, start + height), ...fixedTargets];
      return [...lines.slice(start, start + height), ...fixed, ...hints.slice(0, budget - hits.length)];
    }
    return {
      get focused() { return focused; },
      set focused(value: boolean) { focused = value; if (editor) editor.focused = value; },
      render, handleInput, invalidate() { editor?.invalidate(); },
      handleMouse(event: TuiMouseEvent) {
        const i = hits[event.y];
        if (editor || i === undefined || event.button !== 'left') return;
        if (event.type === 'click') pick(i);
        else if (event.type !== 'press') return;
        return { handled: true };
      },
      dispose() { signal?.removeEventListener('abort', cancel); },
    };
  }, {
    blocked: { kind, message: s.current.question.split('\n')[0] },
    // The inline editor shares its height with widgets and can lose its last rows.
    overlay: permission,
    overlayOptions: { anchor: 'bottom-center', width: '100%', margin: { bottom: 2 } },
  });
}
