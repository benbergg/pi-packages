import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import type { UiPromptBridge, UiPromptResolution } from '../../pi-protocol/index.ts';
import type { ControlAutoPolicy, PendingUiPrompt, Reply, UiSnapshot } from './types.ts';

type Spec = Omit<PendingUiPrompt, 'id' | 'createdAt'>;
type Log = (type: string, data: Record<string, unknown>) => void;
const cancelled = { status: 'cancelled' } as const;
const matches = (text: string, pattern: string) =>
  pattern.startsWith('/') && pattern.endsWith('/') && pattern.length > 2
    ? new RegExp(pattern.slice(1, -1), 'i').test(text)
    : text.toLowerCase().includes(pattern.toLowerCase());
function auto(p: Spec, policy: ControlAutoPolicy): UiPromptResolution | undefined {
  if (p.isPaged && policy.autoReadPages)
    return { status: 'submitted', answers: [{ selected: [p.options![0]] }] };
  if (
    !(
      (p.blockedKind === 'permission' || p.kind === 'confirm' || p.kind === 'permission') &&
      policy.autoApprovePermissions === true
    ) &&
    !policy.autoApprovePatterns?.some((v) => matches(p.title, v))
  )
    return;
  if (p.kind === 'confirm') return { status: 'submitted', confirmed: true };
  const groups = p.questions?.map((q) => q.options) ?? (p.options ? [p.options] : []);
  if (!groups.length || groups.some((g) => !g.length)) return;
  const answers = groups.map((group) => {
    for (const pattern of policy.preferredOptionPatterns ?? ['批准', '允许', '确认', '继续']) {
      const value = group.find((v) => matches(v, pattern));
      if (value) return { selected: [value] };
    }
    return { selected: [group[0]] };
  });
  return { status: 'submitted', answers, confirmed: true };
}
function resolution(p: PendingUiPrompt, r: Reply): UiPromptResolution {
  if (r.cancel === true) return cancelled;
  if (p.kind === 'confirm') {
    const confirmed = r.confirmed ?? r.confirm;
    if (typeof confirmed !== 'boolean') throw Error('需要 confirm 或 deny');
    return { status: 'submitted', confirmed };
  }
  if (p.kind === 'editor' || p.kind === 'input') {
    if (typeof r.text !== 'string') throw Error('需要 text');
    return { status: 'submitted', text: r.text, answers: [{ selected: [], text: r.text }] };
  }
  const groups = p.questions ?? [{ options: p.options ?? [], allowOther: false }];
  const opts = groups[0]?.options ?? [];
  if ((r.confirm ?? r.confirmed) === false) return cancelled;
  const indices = r.index === undefined ? [] : Array.isArray(r.index) ? r.index : [r.index];
  const selected = [
    ...(r.selected ?? []),
    ...(r.select !== undefined ? [r.select] : []),
    ...indices.map((i) => opts[i - 1]),
  ];
  if (p.kind === 'permission' && (r.confirm ?? r.confirmed) === true && !selected.length)
    selected.push(opts[0]);
  const answers = r.answers ?? [{ selected, text: r.text }];
  if (
    answers.length !== groups.length ||
    answers.some(
      (a, i) =>
        !Array.isArray(a.selected) ||
        a.selected.some((s) => !groups[i].options.includes(s)) ||
        (!a.selected.length && !(groups[i].allowOther && typeof a.text === 'string')) ||
        (a.text !== undefined && !groups[i].allowOther),
    )
  )
    throw Error('答案与问题或选项不匹配');
  if (p.kind === 'select' && answers[0].selected.length !== 1) throw Error('请选择一项');
  return { status: 'submitted', answers, confirmed: true, text: r.text };
}
export function installUiProxy(
  ui: ExtensionUIContext,
  policy: () => ControlAutoPolicy,
  log: Log,
  tui = true,
) {
  const original = {
    select: ui.select,
    confirm: ui.confirm,
    input: ui.input,
    editor: ui.editor,
    setWidget: ui.setWidget,
    setStatus: ui.setStatus,
    notify: ui.notify,
    setTitle: ui.setTitle,
  };
  const snapshot: UiSnapshot = {
    widgets: Object.create(null),
    statuses: Object.create(null),
    recentNotifications: [],
  };
  const localBridge = new AsyncLocalStorage<boolean>();
  const pending = new Map<
    string,
    {
      prompt: PendingUiPrompt;
      finish: (r: UiPromptResolution, source: 'remote' | 'policy' | 'cancel') => void;
    }
  >();
  let pages: string[] = [];
  async function ask<T>(
    spec: Spec,
    local: ((s: AbortSignal) => Promise<T>) | undefined,
    map: (r: UiPromptResolution) => T,
    parent?: AbortSignal,
    timeout?: number,
  ): Promise<T> {
    const prompt = { ...spec, id: randomUUID(), createdAt: Date.now() };
    const promptId = prompt.id;
    log('ui_prompt_open', { ...prompt, promptId });
    const automated = !parent?.aborted && auto(spec, policy());
    if (automated) {
      log('ui_prompt_resolved', { promptId, source: 'policy', ...automated });
      return map(automated);
    }
    const controller = new AbortController();
    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      function claim() {
        if (!pending.delete(promptId)) return false;
        parent?.removeEventListener('abort', abort);
        clearTimeout(timer);
        return true;
      }
      function finish(r: UiPromptResolution, source: string) {
        if (!claim()) return;
        controller.abort();
        log('ui_prompt_resolved', { promptId, source, ...r });
        try {
          resolve(map(r));
        } catch (e) {
          reject(e);
        }
      }
      const abort = () => finish(cancelled, 'cancel');
      pending.set(promptId, { prompt, finish });
      if (parent?.aborted) return abort();
      parent?.addEventListener('abort', abort, { once: true });
      if (!local && timeout !== undefined) timer = setTimeout(abort, timeout);
      if (local)
        void (async () => {
          try {
            const value = await local(controller.signal);
            if (!claim()) return;
            log('ui_prompt_resolved', {
              promptId,
              source: 'human',
              status: value === undefined || value === false ? 'cancelled' : 'submitted',
              ...(typeof value === 'string' ? { value } : {}),
            });
            resolve(value);
          } catch (e) {
            if (claim()) {
              log('ui_prompt_resolved', { promptId, source: 'human', status: 'error' });
              reject(e);
            }
          }
        })();
    });
  }
  const text = (r: UiPromptResolution) => (r.status === 'submitted' ? r.text : undefined);
  ui.select = (title, options, opts) => {
    if (localBridge.getStore()) return original.select.call(ui, title, options, opts);
    const page = /^(\d+)\/(\d+)\n([\s\S]*)$/.exec(title);
    const isPaged =
      !!page &&
      +page[1] >= 1 &&
      +page[1] <= +page[2] &&
      options[0] === (+page[1] === +page[2] ? '阅读完毕' : '下一页');
    if (isPaged && page) {
      if (+page[1] === 1) pages = [];
      pages[+page[1] - 1] = page[3];
      snapshot.lastPagedContent = pages.join('\n');
      if (+page[1] === +page[2]) log('ui_pages', { content: snapshot.lastPagedContent });
    }
    return ask(
      { kind: 'select', title, options, blockedKind: opts?.blockedKind, isPaged },
      tui ? (s) => original.select.call(ui, title, options, { ...opts, signal: s }) : undefined,
      (r) => (r.status === 'submitted' ? r.answers?.[0]?.selected[0] : undefined),
      opts?.signal,
      opts?.timeout,
    );
  };
  ui.confirm = (title, message, opts) =>
    localBridge.getStore()
      ? original.confirm.call(ui, title, message, opts)
      : ask(
          { kind: 'confirm', title, message, blockedKind: opts?.blockedKind ?? 'permission' },
          tui ? (s) => original.confirm.call(ui, title, message, { ...opts, signal: s }) : undefined,
          (r) => r.status === 'submitted' && r.confirmed === true,
          opts?.signal,
          opts?.timeout,
        );
  ui.input = (title, placeholder, opts) =>
    localBridge.getStore()
      ? original.input.call(ui, title, placeholder, opts)
      : ask(
          { kind: 'input', title, placeholder, blockedKind: opts?.blockedKind },
          tui ? (s) => original.input.call(ui, title, placeholder, { ...opts, signal: s }) : undefined,
          text,
          opts?.signal,
          opts?.timeout,
        );
  ui.editor = (title, prefill) => {
    if (localBridge.getStore()) return original.editor.call(ui, title, prefill);
    const localOnly = tui && policy().remoteEditor === false;
    return ask(
      { kind: 'editor', title, prefill, localOnly },
      localOnly ? () => original.editor.call(ui, title, prefill) : undefined,
      text,
    );
  };
  const widgetTimes = new Map<string, number>();
  const setWidget = original.setWidget.bind(ui);
  ui.setWidget = (key, content, opts) => {
    if (Array.isArray(content)) {
      snapshot.widgets[key] = [...content];
      setWidget(key, content, opts);
    } else {
      delete snapshot.widgets[key];
      setWidget(key, content, opts);
    }
    if (!content || Date.now() - (widgetTimes.get(key) ?? 0) >= 250) {
      widgetTimes.set(key, Date.now());
      log('ui_widget_update', { key, lines: snapshot.widgets[key] });
    }
  };
  ui.setStatus = (key, value) => {
    if (snapshot.statuses[key] !== value) log('ui_status_update', { key, value });
    if (value === undefined) delete snapshot.statuses[key];
    else snapshot.statuses[key] = value;
    original.setStatus.call(ui, key, value);
  };
  ui.setTitle = (title) => {
    if (snapshot.title !== title) log('ui_title_update', { title });
    snapshot.title = title;
    original.setTitle.call(ui, title);
  };
  ui.notify = (message, type = 'info') => {
    snapshot.recentNotifications.push({ message, type, at: Date.now() });
    if (snapshot.recentNotifications.length > 20) snapshot.recentNotifications.shift();
    log('notify', { message, type });
    original.notify.call(ui, message, type);
  };
  const bridge: UiPromptBridge = {
    wrap: (p, local, map, parent) =>
      ask(
        { ...p, blockedKind: p.kind === 'permission' ? 'permission' : undefined },
        tui ? (s) => localBridge.run(true, () => local(s)) : undefined,
        map,
        parent,
      ),
  };
  return {
    snapshot,
    bridge,
    prompts: () => [...pending.values()].map((e) => e.prompt),
    respond(r: Reply) {
      const id = r.promptId ?? (pending.size === 1 ? [...pending.keys()][0] : undefined);
      const e = id && pending.get(id);
      if (!e) throw Error(id ? `弹窗 ${id} 已解决或不存在` : '未找到唯一待响应弹窗，请核对 promptId');
      if (e.prompt.localOnly) throw Error('该 editor 仅支持本地提交');
      const result = resolution(e.prompt, r);
      e.finish(result, 'remote');
      return { ok: true, promptId: id, status: result.status };
    },
    applyPolicy() {
      for (const e of pending.values()) {
        const answer = auto(e.prompt, policy());
        if (answer && !e.prompt.localOnly) e.finish(answer, 'policy');
      }
    },
    restore() {
      Object.assign(ui, original);
      for (const e of pending.values()) e.finish(cancelled, 'cancel');
      localBridge.disable();
    },
  };
}
