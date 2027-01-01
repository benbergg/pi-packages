import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type, type Static } from 'typebox';
import * as c from '../core/client.ts';
import { registerControlMonitor, type ControlMonitor } from '../ui/monitor.ts';
import type { ControlStatusResponse, WaitUntil } from '../types.ts';
import { THINKING_LEVELS } from 'pi-protocol';
const str = Type.Optional(Type.String()),
  bool = Type.Optional(Type.Boolean()),
  num = Type.Optional(Type.Integer({ minimum: 0 }));
const strings = Type.Optional(Type.Array(Type.String()));
const parameters = Type.Object({
  action: Type.String({
    enum: [
      'start',
      'list',
      'status',
      'screen',
      'send',
      'wait',
      'respond',
      'policy',
      'events',
      'messages',
      'config',
      'abort',
      'eval',
      'stop',
    ],
  }),
  name: str,
  label: str,
  sessionId: str,
  cwd: str,
  profile: Type.Optional(Type.Literal('factory')),
  mode: Type.Optional(Type.Union([Type.Literal('headless'), Type.Literal('tab'), Type.Literal('split')])),
  tabId: str,
  extensions: strings,
  tags: strings,
  provider: str,
  model: str,
  thinking: Type.Optional(Type.Union(THINKING_LEVELS.map((x) => Type.Literal(x)))),
  message: str,
  wait: bool,
  until: str,
  timeoutMs: num,
  since: num,
  limit: num,
  types: strings,
  promptId: str,
  index: Type.Optional(Type.Integer({ minimum: 1 })),
  select: str,
  answers: Type.Optional(Type.Array(Type.Object({ selected: Type.Array(Type.String()), text: str }))),
  text: str,
  confirm: bool,
  cancel: bool,
  policy: Type.Optional(
    Type.Object({
      autoApprovePermissions: bool,
      autoReadPages: bool,
      remoteEditor: bool,
      autoApprovePatterns: strings,
      preferredOptionPatterns: strings,
    }),
  ),
  save: bool,
  closeSurface: bool,
  deliverAs: Type.Optional(Type.Union([Type.Literal('steer'), Type.Literal('followUp')])),
});
export async function toolAction(
  p: Static<typeof parameters>,
  options: c.ClientOptions = {},
  monitor?: ControlMonitor,
) {
  const o = { ...options, timeoutMs: p.timeoutMs ?? options.timeoutMs };
  if (p.action === 'start') {
    const { meta } = await c.startControlSession({ ...p, ...o, sessionId: p.name ?? p.sessionId });
    monitor?.attach(meta, p.label, 0);
    return { sessionId: meta.sessionId, mode: meta.launchMode, cwd: meta.cwd };
  }
  if (p.action === 'list')
    return Promise.all(
      (await c.listControlSessions(o)).map(async ({ sessionId, alive, meta }) => {
        const s = monitor?.tracked.get(sessionId);
        const status = s?.status ?? (await c.getControlStatus(sessionId, o));
        return {
          sessionId,
          alive,
          cwd: meta.cwd,
          tracked: !!s,
          label: s?.label,
          state: s?.state,
          pendingPromptsCount: status.pendingPrompts.length,
        };
      }),
    );
  const id = p.sessionId;
  if (!id) throw Error('需要 sessionId');
  async function summary(s: ControlStatusResponse, reason?: string) {
    const { messages } = await c.getControlMessages(s.sessionId, { textOnly: true, latest: true }, o);
    return {
      sessionId: s.sessionId,
      reason,
      busy: s.busy,
      domains: s.domains,
      tags: s.tags,
      phase: s.factory.task?.phase,
      used: s.factory.task?.used,
      budget: s.factory.task?.budget,
      widgets: s.uiSnapshot.widgets,
      statuses: s.uiSnapshot.statuses,
      lastNotification: s.uiSnapshot.recentNotifications.at(-1),
      pendingPrompts: s.pendingPrompts.map((q) => ({
        ...q,
        options: q.options?.map((label, i) => ({ index: i + 1, label })),
      })),
      assistant: messages.findLast((m) => m.role === 'assistant')?.text.slice(-2000),
      milestone: messages.findLast((m) => m.customType === 'factory-milestone')?.text,
      lastPagedContent: p.action === 'screen' ? s.uiSnapshot.lastPagedContent : undefined,
    };
  }
  switch (p.action) {
    case 'screen':
      return summary(await c.getControlScreen(id, o));
    case 'status':
      return summary(await c.getControlStatus(id, o));
    case 'send': {
      if (!p.message) throw Error('需要 message');
      if (monitor && c.loadSessionMeta(id, o.controlDir).pid === process.pid)
        throw Error('不能向主控自身派发任务');
      const sent = await c.sendControlCommand(id, { message: p.message, deliverAs: p.deliverAs }, o);
      monitor?.delegated(id, p.message, sent.seq, p.label);
      if (!p.wait) return sent;
      const w = await c.waitForControl(id, { ...o, sinceSeq: sent.seq });
      return summary(w.status, w.reason);
    }
    case 'wait': {
      const w = await c.waitForControl(id, { ...o, until: p.until as WaitUntil, sinceSeq: p.since });
      return summary(w.status, w.reason);
    }
    case 'respond':
      if (monitor && !p.promptId) throw Error('请提供待响应弹窗的 promptId');
      return c.respondControlPrompt(id, p, o);
    case 'policy':
      return c.updateControlPolicy(id, p.policy ?? {}, o);
    case 'config':
      return c.configControlSession(
        id,
        { model: p.model, provider: p.provider, thinkingLevel: p.thinking },
        o,
      );
    case 'events':
      return c.getControlEvents(id, { since: p.since, types: p.types, limit: p.limit ?? 20 }, o);
    case 'messages':
      return c.getControlMessages(id, { limit: p.limit ?? 5 }, o);
    case 'abort':
      return c.abortControlSession(id, o);
    case 'eval':
      return c.evalControlSession(id, { ...o, save: p.save });
    case 'stop': {
      const result = await c.stopControlSession(id, { ...o, closeSurface: p.closeSurface });
      monitor?.stopped(id);
      return result;
    }
    default:
      throw Error('未知 action');
  }
}
export function registerControlTool(pi: ExtensionAPI) {
  const monitor = registerControlMonitor(pi);
  pi.registerTool({
    name: 'pi_control',
    label: 'Pi 控制台',
    description:
      '启动与指挥本机 Pi；send(wait=false) 完成或异常自动回报，待确认由人类 /ctl approve 处理。send(wait=true) 可查看 pendingPrompts；响应须核对 promptId 和 1-based index，不代签授权。',
    parameters,
    async execute(_id, p, signal) {
      const result = await toolAction(p, { signal }, monitor);
      const text = JSON.stringify(result);
      return {
        content: [
          {
            type: 'text',
            text: text.length > 24000 ? text.slice(0, 24000) + '…（完整结果见 pi-ctl --json）' : text,
          },
        ],
        details: { action: p.action },
      };
    },
  });
  return monitor;
}
