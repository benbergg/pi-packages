import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { queryUiPromptBridge } from "../../pi-protocol/index.ts";

type Kind = "question" | "permission";
type Answer = { selected: string[]; text?: string };
type Ask = (
  ctx: ExtensionContext,
  questions: { question: string; options: { label: string }[]; allowOther: boolean }[],
  kind: Kind,
  signal?: AbortSignal,
) => Promise<{ status: "submitted"; answers: Answer[] } | { status: "cancelled" | "unavailable" }>;

export function createChoices(pi: Pick<ExtensionAPI, "events">) {
  function resolve() {
    let ask: Ask | undefined;
    pi.events.emit("pi-ask:resolve", (fn: Ask) => { ask = fn; });
    return ask;
  }

  async function requestLocal(ctx: ExtensionContext, question: string, options: string[], allowOther: boolean, kind: Kind, signal?: AbortSignal) {
    const ask = resolve();
    if (ask) {
      const result = await ask(ctx, [{ question, options: options.map(label => ({ label })), allowOther }], kind, signal);
      return result.status === "submitted" ? result.answers[0] : undefined;
    }
    if (options.length) {
      const other = "其他：自由输入";
      const pause = "暂缓并退出";
      const rows = kind === "permission" ? [pause, ...options] : allowOther ? [...options, other] : options;
      const selected = await ctx.ui.select(question, rows, {
        signal, blockedKind: kind,
      });
      if (selected === undefined || (kind === "permission" && selected === pause)) return;
      if (!allowOther || selected !== other) return { selected: [selected] };
    }
    const text = await ctx.ui.input(question, undefined, { signal });
    return text?.trim() ? { selected: [], text } : undefined;
  }

  async function request(ctx: ExtensionContext, question: string, options: string[], allowOther: boolean, kind: Kind) {
    const bridge = queryUiPromptBridge(pi.events);
    if (!bridge) return requestLocal(ctx, question, options, allowOther, kind, ctx.signal);
    return bridge.wrap<Answer | undefined>(
      { kind, title: question, questions: [{ question, options, allowOther }] },
      (sig) => requestLocal(ctx, question, options, allowOther, kind, sig),
      (res) => {
        if (res.status !== "submitted") return undefined;
        if (res.answers?.[0]) return res.answers[0];
        if (res.text?.trim()) return { selected: [], text: res.text.trim() };
        return undefined;
      },
      ctx.signal,
    );
  }

  async function choose(ctx: ExtensionContext, title: string, options: string[], kind: Kind = "question") {
    return (await request(ctx, title, options, false, kind))?.selected[0];
  }
  async function confirmAction(ctx: ExtensionContext, title: string, details: string) {
    if (ctx.mode !== "tui") {
      const bridge = queryUiPromptBridge(pi.events);
      if (!bridge) return ctx.ui.confirm(title, details, { signal: ctx.signal });
      return bridge.wrap<boolean>(
        { kind: "confirm", title, details, questions: [{ question: `${title}\n${details}`, options: ["确认", "取消"], allowOther: false }] },
        (sig) => ctx.ui.confirm(title, details, { signal: sig }),
        (res) => res.status === "submitted" && Boolean(res.confirmed ?? res.answers?.[0]?.selected.includes("确认")),
        ctx.signal,
      );
    }
    return (await choose(ctx, `${title}\n${details}`, ["确认", "取消"], "permission")) === "确认";
  }
  function askQuestion(ctx: ExtensionContext, question: string, options: string[] = []) {
    return request(ctx, question, options, true, "question");
  }
  async function askQuestionsLocal(ctx: ExtensionContext, items: { question: string; options: string[] }[], signal?: AbortSignal) {
    const ask = resolve();
    if (ask) {
      const result = await ask(
        ctx,
        items.map((item) => ({
          question: item.question,
          options: item.options.map((label) => ({ label })),
          allowOther: true,
        })),
        "question",
        signal,
      );
      return result.status === "submitted" ? result.answers : undefined;
    }
    const answers: Answer[] = [];
    for (const item of items) {
      const reply = await requestLocal(ctx, item.question, item.options, true, "question", signal);
      if (!reply) return answers.length ? answers : undefined;
      answers.push(reply);
    }
    return answers;
  }
  async function askQuestions(ctx: ExtensionContext, items: { question: string; options: string[] }[]) {
    if (items.length === 1) {
      const reply = await askQuestion(ctx, items[0].question, items[0].options);
      return reply ? [reply] : undefined;
    }
    const bridge = queryUiPromptBridge(pi.events);
    if (!bridge) return askQuestionsLocal(ctx, items, ctx.signal);
    return bridge.wrap<Answer[] | undefined>(
      {
        kind: "question",
        title: items[0]?.question ?? "多项问答",
        questions: items.map((item) => ({ question: item.question, options: item.options, allowOther: true })),
      },
      (sig) => askQuestionsLocal(ctx, items, sig),
      (res) => (res.status === "submitted" && res.answers?.length ? res.answers : undefined),
      ctx.signal,
    );
  }
  async function chooseDesign(ctx: ExtensionContext, title: string, allowDesignOnly: boolean, deepLabel?: string, allowFeedback = false) {
    const options = [
      { id: 'web', label: '在网页中查看并审核' },
      ...(allowDesignOnly ? [{ id: 'design_only' as const, label: '确认本次设计' }] : []),
      { id: 'continue', label: '确认方案并编写实施计划' },
      { id: 'review', label: '独立评审方案' },
      ...(deepLabel ? [{ id: 'deep' as const, label: deepLabel }] : []),
      { id: 'adjust', label: '调整方案' },
      { id: 'defer', label: '暂不继续' },
    ] as const;
    const answer = await request(ctx, title, options.map(o => o.label), allowFeedback, allowFeedback ? 'question' : 'permission');
    if (answer?.text !== undefined) return { id: 'feedback', text: answer.text } as const;
    return options.find(o => o.label === answer?.selected[0]) ?? { id: 'defer' as const };
  }
  function selectTask(ctx: ExtensionContext, title: string, labels: string[]) {
    // Preserve native filtering for lists beyond the panel's numeric shortcuts.
    if (labels.length <= 9) return choose(ctx, title, labels);
    const bridge = queryUiPromptBridge(pi.events);
    if (!bridge) return ctx.ui.select(title, labels, { signal: ctx.signal });
    return bridge.wrap<string | undefined>(
      { kind: "question", title, questions: [{ question: title, options: labels, allowOther: false }] },
      (sig) => ctx.ui.select(title, labels, { signal: sig }),
      (res) => (res.status === "submitted" ? res.answers?.[0]?.selected[0] : undefined),
      ctx.signal,
    );
  }
  return { choose, chooseDesign, confirmAction, askQuestion, askQuestions, selectTask };
}
export type Choices = ReturnType<typeof createChoices>;
