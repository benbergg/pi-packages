import type { ExtensionAPI, ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import { wrapTextWithAnsi } from '@earendil-works/pi-tui';
import * as c from '../core/client.ts';
import type { ControlMonitor, TrackedSession } from './monitor.ts';
import { brief, sessionLine, sortedSessions } from './panel.ts';
import type { PendingUiPrompt, Reply } from '../types.ts';

const actions = {
  approve: '审批',
  screen: '看屏',
  policy: '策略',
  send: '发指令',
  eval: '评测',
  abort: '中止',
  stop: '停止',
  detach: '解绑',
} as const;
type ActionKey = keyof typeof actions;
const commands = ['list', ...Object.keys(actions), 'attach', 'sync', 'clear'];

function availableActions(s: TrackedSession): ActionKey[] {
  if (s.state === 'stopped' || s.state === 'error') return ['screen', 'eval', 'detach'];
  if (s.state === 'needs_approval') return ['approve', 'screen', 'policy', 'send', 'eval', 'abort', 'stop', 'detach'];
  return ['screen', 'send', 'policy', 'eval', 'abort', 'stop', 'detach'];
}

async function view(ui: ExtensionUIContext, text: string) {
  const lines = wrapTextWithAnsi(text, Math.max(12, (process.stdout.columns ?? 80) - 8));
  const height = Math.max(3, (process.stdout.rows ?? 24) - 15);
  for (let i = 0; i < lines.length; ) {
    const choice = await ui.select(
      `${1 + i / height}/${Math.ceil(lines.length / height)}\n${lines.slice(i, i + height).join('\n')}`,
      [i + height < lines.length ? '下一页' : '阅读完毕', ...(i ? ['上一页'] : [])],
    );
    if (choice !== '下一页' && choice !== '上一页') return;
    i += choice === '下一页' ? height : -height;
  }
}
async function answer(ui: ExtensionUIContext, p: PendingUiPrompt, title: string): Promise<Reply | undefined> {
  switch (p.kind) {
    case 'confirm': {
      const confirm = await ui.confirm(title, p.message ?? '', { blockedKind: 'permission' });
      if (!confirm && (await ui.select('未批准', ['暂缓', '拒绝'])) !== '拒绝') return;
      return { confirm };
    }
    case 'input':
    case 'editor': {
      const text =
        p.kind === 'input' ? await ui.input(title, p.placeholder) : await ui.editor(title, p.prefill);
      return text === undefined ? undefined : { text };
    }
    case 'select': {
      const select = await ui.select(title, p.options!, {
        blockedKind: p.blockedKind === 'permission' ? 'permission' : 'question',
      });
      return select === undefined ? undefined : { select };
    }
    case 'permission':
    case 'question': {
      const answers = [];
      for (const q of p.questions ?? []) {
        const heading = `${title}\n${q.question}`;
        const choices = q.options.map((v, i) => `${i + 1}. ${v}`);
        const choice = choices.length
          ? await ui.select(heading, q.allowOther ? [...choices, '其他（输入）'] : choices)
          : '其他（输入）';
        if (choice === undefined) return;
        if (choice === '其他（输入）') {
          const text = await ui.input(heading);
          if (text === undefined) return;
          answers.push({ selected: [], text });
        } else answers.push({ selected: [q.options[choices.indexOf(choice)]] });
      }
      return { answers };
    }
  }
}
async function approve(ui: ExtensionUIContext, id: string, opts: c.ClientOptions) {
  const { pendingPrompts, uiSnapshot } = await c.getControlScreen(id, opts);
  if (!pendingPrompts.length) return ui.notify('没有待处理弹窗，可能已解决', 'info');
  const choices = pendingPrompts.map((p, i) => `${i + 1}. ${brief(p.title)}`);
  const choice = choices.length === 1 ? choices[0] : await ui.select('选择弹窗', choices);
  if (!choice) return;
  const p = pendingPrompts[choices.indexOf(choice)];
  if (p.localOnly)
    return ui.notify(
      '该编辑器仅支持在被控终端本地提交。请在下次打开前通过 /ctl policy 开启远程编辑。',
      'warning',
    );
  const title = [`[${id}] ${p.title}`, p.details].filter(Boolean).join('\n');
  let reply: Reply | undefined;
  for (;;) {
    const action = await ui.select([title, p.message].filter(Boolean).join('\n'), [
      ...(uiSnapshot.lastPagedContent ? ['查看分页正文'] : []),
      '回答',
      '取消被控弹窗',
      '暂缓',
    ]);
    if (action === '查看分页正文') {
      await view(ui, uiSnapshot.lastPagedContent!);
      continue;
    }
    if (action === '回答') reply = await answer(ui, p, title);
    if (action === '取消被控弹窗') reply = { cancel: true };
    break;
  }
  if (!reply) return;
  const current = await c.getControlStatus(id, opts);
  if (!current.pendingPrompts.some((q) => q.id === p.id))
    return ui.notify('该弹窗已解决，未提交答案', 'warning');
  await c.respondControlPrompt(id, { ...reply, promptId: p.id }, opts);
  ui.notify(`[${id}] 已提交`, 'info');
}
async function policy(ui: ExtensionUIContext, id: string, opts: c.ClientOptions) {
  const { policy } = await c.getControlStatus(id, opts);
  const pages = `${policy.autoReadPages ? '关闭' : '开启'}自动翻页`;
  const editor = `${policy.remoteEditor === false ? '开启' : '关闭'}远程编辑`;
  const choice = await ui.select(`[${id}] 当前策略：${JSON.stringify(policy)}`, [pages, editor, '清空策略']);
  if (!choice) return;
  if (choice === pages) policy.autoReadPages = !policy.autoReadPages;
  if (choice === editor) policy.remoteEditor = policy.remoteEditor === false;
  await c.updateControlPolicy(id, choice === '清空策略' ? {} : policy, opts);
  ui.notify(`[${id}] 已更新策略`, 'info');
}
export function registerControlCommands(
  pi: ExtensionAPI,
  monitor: ControlMonitor,
  opts: c.ClientOptions = {},
) {
  const { tracked } = monitor;
  const external = async () =>
    (await c.listControlSessions(opts)).filter(
      (s) => s.meta.pid !== process.pid && !tracked.has(s.sessionId),
    );
  pi.registerCommand('ctl', {
    description: '受控会话：' + commands.join(' | '),
    async getArgumentCompletions(prefix) {
      const [op, rest] = prefix.split(/\s+/);
      let values = commands;
      if (rest !== undefined) {
        const ids = op === 'attach' ? (await external()).map((s) => s.sessionId) : [...tracked.keys()];
        values = ids.map((id) => `${op} ${id}`);
      }
      return values.filter((v) => v.startsWith(prefix)).map((value) => ({ value, label: value }));
    },
    async handler(args, { ui }) {
      let [op, id] = args.trim().split(/\s+/);
      try {
        if (op === 'attach') {
          const sessions = await external();
          if (!sessions.length) return ui.notify('没有可纳管的外部会话');
          const target =
            id ||
            (await ui.select(
              '纳管存活会话',
              sessions.map((s) => s.sessionId),
            ));
          if (!target) return;
          const session = sessions.find((s) => s.sessionId === target);
          if (!session) throw Error('未找到未纳管的存活会话：' + target);
          monitor.attach(session.meta);
          return;
        }
        if (op === 'sync') {
          const res = await monitor.sync();
          const summary = [
            res.pruned.length ? `已清理 ${res.pruned.length} 个已关闭会话` : '',
            res.updated.length ? `已标记 ${res.updated.length} 个异常退出会话` : '',
            res.external.length ? `发现 ${res.external.length} 个外部存活会话` : '',
          ]
            .filter(Boolean)
            .join('；');
          ui.notify(summary || '所有受控会话状态已同步', 'info');
          if (res.external.length) {
            const pick = await ui.select('发现外部存活会话，是否纳管？', [
              '暂不纳管',
              ...res.external.map((s) => s.sessionId),
            ]);
            if (pick && pick !== '暂不纳管') {
              const found = res.external.find((s) => s.sessionId === pick);
              if (found) monitor.attach(found.meta);
            }
          }
          return;
        }
        if (op === 'clear') {
          monitor.detach(
            [...tracked.values()]
              .filter((s) => ['done', 'error', 'stopped'].includes(s.state))
              .map((s) => s.sessionId),
          );
          return;
        }
        if (!op) op = 'list';
        if (!commands.includes(op)) throw Error('用法：/ctl ' + commands.join(' | '));
        if (!id) {
          const sessions = sortedSessions(tracked.values()).filter(
            (s) => op !== 'approve' || s.state === 'needs_approval',
          );
          if (!sessions.length)
            return ui.notify(op === 'approve' ? '暂无待确认会话' : '暂无会话，可用 /ctl attach 纳管');
          const lines = sessions.map((s) =>
            s.label && s.lastDelegation ? `${sessionLine(s)} · ${s.lastDelegation}` : sessionLine(s),
          );
          const choice =
            op === 'approve' && lines.length === 1 ? lines[0] : await ui.select('Pi 受控会话', lines);
          if (!choice) return;
          id = sessions[lines.indexOf(choice)].sessionId;
        }
        if (!tracked.has(id)) throw Error('未纳管会话：' + id);
        const session = tracked.get(id)!;
        if (op === 'list') {
          const keys = availableActions(session);
          const labels: string[] = keys.map((k) => actions[k]);
          const choice = await ui.select(id, labels);
          if (!choice) return;
          op = keys[labels.indexOf(choice)];
        }
        switch (op) {
          case 'approve':
            await approve(ui, id, opts);
            break;
          case 'policy':
            await policy(ui, id, opts);
            break;
          case 'detach':
            monitor.detach([id]);
            break;
          case 'eval': {
            const { report } = await c.evalControlSession(id, opts);
            await view(
              ui,
              [
                `会话：${report.sessionId} (${report.meta.model ?? '-'})`,
                `耗时：${Math.round(report.timeline.wallDurationMs / 1000)}s · 轮次：${report.usage.combined.turns} · 工具：${report.tools.totalCalls} (错 ${report.tools.totalErrors})`,
                `Tokens：${report.usage.combined.totalTokens} · 费用：$${report.usage.combined.cost}`,
                `弹窗：${report.prompts.total} · 异常：${report.anomalies.length ? report.anomalies.join('；') : '无'}`,
              ].join('\n'),
            );
            break;
          }
          case 'screen': {
            const s = await c.getControlScreen(id, opts);
            const { messages } = await c.getControlMessages(id, { latest: true, textOnly: true }, opts);
            await view(
              ui,
              [
                sessionLine(session),
                session.lastDelegation,
                s.factory.task?.phase,
                ...Object.values(s.uiSnapshot.statuses),
                ...Object.values(s.uiSnapshot.widgets).flat(),
                s.uiSnapshot.recentNotifications.at(-1)?.message,
                ...s.pendingPrompts.map((p) =>
                  [p.title, p.details, p.message, p.options?.join(' / ')].filter(Boolean).join('\n'),
                ),
                ...messages.map((m) => m.text.slice(-2000)),
              ]
                .filter(Boolean)
                .join('\n'),
            );
            break;
          }
          case 'send': {
            const message = await ui.editor(`向 ${id} 发指令`);
            if (!message) return;
            const sent = await c.sendControlCommand(id, { message, deliverAs: 'followUp' }, opts);
            monitor.delegated(id, message, sent.seq);
            break;
          }
          case 'abort':
            if (await ui.confirm(id, '中止当前回合？')) await c.abortControlSession(id, opts);
            break;
          case 'stop': {
            const choice = await ui.select(`停止 ${id}？`, ['暂缓', '停止', '停止并关闭 Warp Surface']);
            if (!choice || choice === '暂缓') return;
            await c.stopControlSession(id, { ...opts, closeSurface: choice !== '停止' });
            monitor.stopped(id);
          }
        }
      } catch (e) {
        ui.notify(String(e), 'error');
      }
    },
  });
}
