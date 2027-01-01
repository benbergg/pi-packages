#!/usr/bin/env node
import {
  abortControlSession,
  closeControlMember,
  compareControlSessions,
  ControlWaitTimeoutError,
  evalControlSession,
  getControlEvents,
  getControlMessages,
  getControlStatus,
  listControlSessions,
  respondControlPrompt,
  sendControlCommand,
  startControlSession,
  stopControlSession,
  updateControlPolicy,
  waitForControl,
} from '../src/control-client.ts';
import {
  formatComparisonMarkdown,
  formatDuration,
  formatEvaluationMarkdown,
} from '../src/control-eval.ts';
import type { ControlAutoPolicy, ControlLaunchMode } from '../src/control-types.ts';
import type { ThinkingLevel } from '../../pi-protocol/index.ts';
import type { WarpSplitDirection } from '../src/warp-ipc.ts';

const USAGE = `pi-warp-ctl — 旧版 Warp 控制会话；新 Factory / 全 UI 评测请使用 pi-ctl --help

用法：
  pi-warp-ctl start [--cwd <dir>] [--name <id>] [--mode tab|split|headless] [--tab <tabId>]
                    [--direction right|down|left|up] [--model <id>] [--provider <name>]
                    [--thinking <level>] [-e <ext>...] [--auto-approve] [--auto-pattern <pat>...]
                    [--focus] [--timeout <ms>] [--json]
  pi-warp-ctl list [--all] [--json]
  pi-warp-ctl status <sessionId> [--json]
  pi-warp-ctl send <sessionId> <message> [--raw] [--steer|--follow-up] [--wait] [--timeout <ms>] [--json]
  pi-warp-ctl wait <sessionId> [--until settled|idle|prompt|workers-done|plan-status:<阶段>] [--timeout <ms>] [--json]
  pi-warp-ctl respond <sessionId> [promptId] [--select <文本>...] [--index <1-based>...]
                      [--text <输入>] [--confirm|--deny] [--cancel] [--json]
  pi-warp-ctl policy <sessionId> [--auto-approve] [--auto-pattern <pat>...] [--prefer <pat>...] [--clear] [--json]
  pi-warp-ctl events <sessionId> [--since <seq>] [--limit <n>] [--types <csv>] [--json]
  pi-warp-ctl messages <sessionId> [--limit <n>] [--text-only] [--full] [--json]
  pi-warp-ctl abort <sessionId> [--member <name>] [--json]
  pi-warp-ctl close-member <sessionId> <member> [--remove-worktree] [--force] [--json]
  pi-warp-ctl eval <sessionId> [--save] [--json]
  pi-warp-ctl compare <sessionId1> <sessionId2> [...] [--json]
  pi-warp-ctl stop <sessionId> [--close-surface] [--json]
`;

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string[]>;
  booleans: Set<string>;
}

const VALUE_FLAGS = new Set([
  'cwd', 'name', 'mode', 'tab', 'direction', 'model', 'provider', 'thinking',
  'e', 'ext', 'timeout', 'until', 'select', 'index', 'text', 'since', 'limit',
  'types', 'member', 'control-dir', 'auto-pattern', 'prefer', 'tag', 'pi-bin',
]);

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const booleans = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) {
        const k = arg.slice(2, eq);
        const v = arg.slice(eq + 1);
        flags.set(k, [...(flags.get(k) ?? []), v]);
      } else {
        const k = arg.slice(2);
        if (VALUE_FLAGS.has(k) && i + 1 < argv.length) {
          flags.set(k, [...(flags.get(k) ?? []), argv[++i]]);
        } else {
          booleans.add(k);
        }
      }
    } else if (arg === '-e' && i + 1 < argv.length) {
      flags.set('e', [...(flags.get('e') ?? []), argv[++i]]);
    } else if (arg === '-h') {
      booleans.add('help');
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags, booleans };
}

function getOne(parsed: ParsedArgs, key: string): string | undefined {
  const list = parsed.flags.get(key);
  return list?.[list.length - 1];
}

function getAll(parsed: ParsedArgs, ...keys: string[]): string[] {
  const out: string[] = [];
  for (const k of keys) {
    const list = parsed.flags.get(k);
    if (list) out.push(...list);
  }
  return out;
}

function getNumber(parsed: ParsedArgs, key: string): number | undefined {
  const raw = getOne(parsed, key);
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num)) throw new Error(`参数 --${key} 需要数字：${raw}`);
  return num;
}

function printJson(data: unknown): void {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const [cmd, ...rest] = parsed.positionals;
  const asJson = parsed.booleans.has('json');
  const controlDir = getOne(parsed, 'control-dir');
  const timeoutMs = getNumber(parsed, 'timeout');

  if (!cmd || parsed.booleans.has('help') || cmd === 'help') {
    process.stdout.write(USAGE);
    return;
  }

  if (cmd === 'start') {
    const autoApprovePermissions = parsed.booleans.has('auto-approve');
    const autoApprovePatterns = getAll(parsed, 'auto-pattern');
    const preferredOptionPatterns = getAll(parsed, 'prefer');
    const policy: ControlAutoPolicy | undefined = (autoApprovePermissions || autoApprovePatterns.length || preferredOptionPatterns.length)
      ? {
          ...(autoApprovePermissions ? { autoApprovePermissions: true } : {}),
          ...(autoApprovePatterns.length ? { autoApprovePatterns } : {}),
          ...(preferredOptionPatterns.length ? { preferredOptionPatterns } : {}),
        }
      : undefined;
    const result = await startControlSession({
      sessionId: getOne(parsed, 'name'),
      cwd: getOne(parsed, 'cwd'),
      mode: getOne(parsed, 'mode') as ControlLaunchMode | undefined,
      tabId: getOne(parsed, 'tab'),
      splitDirection: getOne(parsed, 'direction') as WarpSplitDirection | undefined,
      model: getOne(parsed, 'model'),
      provider: getOne(parsed, 'provider'),
      thinking: getOne(parsed, 'thinking') as ThinkingLevel | undefined,
      extensions: getAll(parsed, 'e', 'ext'),
      focus: parsed.booleans.has('focus'),
      policy,
      tags: getAll(parsed, 'tag'),
      piBin: getOne(parsed, 'pi-bin'),
      controlDir,
      timeoutMs,
    });
    if (asJson) return printJson(result);
    process.stdout.write(
      `已启动控制会话：${result.meta.sessionId}\n` +
      `  模式：${result.meta.launchMode} · PID：${result.meta.pid ?? '-'} · 目录：${result.meta.cwd}\n` +
      `  Socket：${result.meta.socketPath}\n`,
    );
    return;
  }

  if (cmd === 'list') {
    const sessions = await listControlSessions({
      controlDir,
      includeStopped: parsed.booleans.has('all'),
    });
    if (asJson) return printJson({ sessions });
    if (!sessions.length) {
      process.stdout.write('暂无控制会话。\n');
      return;
    }
    for (const s of sessions) {
      const state = s.alive ? 'ALIVE' : 'STOPPED';
      process.stdout.write(`${s.sessionId}\t${state}\t${s.meta.launchMode}\t${s.meta.cwd}\n`);
    }
    return;
  }

  if (cmd === 'status') {
    const [sessionId] = rest;
    if (!sessionId) throw new Error('用法：pi-warp-ctl status <sessionId>');
    const status = await getControlStatus(sessionId, { controlDir, timeoutMs });
    if (asJson) return printJson(status);
    const lines = [
      `会话：${status.sessionId}（${status.idle ? '空闲' : '运行中'} · mode=${status.mode} · pid=${status.pid} · 运行 ${formatDuration(status.uptimeMs)}）`,
      `目录：${status.cwd}${status.model ? ` · 模型：${status.model.provider ? `${status.model.provider}/` : ''}${status.model.id}` : ''}`,
      `主控用量：${status.usage.turns} 回合 / ${status.usage.toolCalls} 工具 / ${status.usage.totalTokens} tokens / $${status.usage.cost.toFixed(4)}`,
    ];
    if (status.workerUsage.totalTokens > 0 || status.workerUsage.turns > 0) {
      lines.push(`成员用量：${status.workerUsage.turns} 回合 / ${status.workerUsage.toolCalls} 工具 / ${status.workerUsage.totalTokens} tokens / $${status.workerUsage.cost.toFixed(4)}`);
    }
    if (status.plan.active && status.plan.plan) {
      lines.push(`规划：${status.plan.plan.status} · ${status.plan.plan.goal}（里程碑 ${status.plan.plan.completedMilestones}/${status.plan.plan.milestoneCount}）`);
      const adv = status.plan.grants?.advisory;
      if (adv) {
        const membersText = adv.members.map(m => `${m.name}:${m.status}`).join(', ');
        lines.push(`  专家/调研团（${adv.mode}）：${membersText}`);
      }
    }
    if (status.team) {
      lines.push(`warp-team：${status.team.memberCount} 成员，${status.team.pendingAssignments} 在途任务，${status.team.deferredCount} 排队`);
      for (const m of status.team.members) {
        lines.push(`  - ${m.name} [${m.launchMode ?? m.mode}] ${m.latestStatus ?? m.latestDelivery ?? 'idle'}${m.activity ? ` · ${m.activity.event}` : ''}`);
      }
    }
    if (status.lastNotification) {
      lines.push(`最近提示（${status.lastNotification.type}）：${status.lastNotification.message}`);
    }
    if (status.pendingPrompts.length) {
      lines.push(`待响应弹窗（${status.pendingPrompts.length}）：`);
      for (const p of status.pendingPrompts) {
        lines.push(`  [${p.id}] (${p.kind}) ${p.title}`);
        const opts = p.questions?.[0]?.options ?? [];
        opts.forEach((opt, i) => lines.push(`    ${i + 1}. ${opt}`));
      }
    }
    process.stdout.write(`${lines.join('\n')}\n`);
    return;
  }

  if (cmd === 'send') {
    const [sessionId, ...msgParts] = rest;
    const message = msgParts.join(' ').trim();
    if (!sessionId || !message) throw new Error('用法：pi-warp-ctl send <sessionId> <message>');
    const deliverAs = parsed.booleans.has('steer')
      ? 'steer'
      : parsed.booleans.has('follow-up')
        ? 'followUp'
        : undefined;
    const sent = await sendControlCommand(
      sessionId,
      { message, expandCommands: !parsed.booleans.has('raw'), deliverAs },
      { controlDir, timeoutMs: 10_000 },
    );
    if (!parsed.booleans.has('wait')) {
      if (asJson) return printJson(sent);
      process.stdout.write(`已发送（seq=${sent.seq}）\n`);
      return;
    }
    const waited = await waitForControl(sessionId, {
      controlDir,
      until: 'settled',
      sinceSeq: sent.seq,
      timeoutMs: timeoutMs ?? 120_000,
    });
    if (asJson) return printJson({ sent, waited });
    process.stdout.write(`等待结束（reason=${waited.reason}，pendingPrompts=${waited.status.pendingPrompts.length}，idle=${waited.status.idle}）\n`);
    return;
  }

  if (cmd === 'wait') {
    const [sessionId] = rest;
    if (!sessionId) throw new Error('用法：pi-warp-ctl wait <sessionId> [--until settled|idle|prompt|workers-done|plan-status:<阶段>]');
    const rawUntil = getOne(parsed, 'until') ?? 'settled';
    let until: 'settled' | 'idle' | 'prompt' | 'workers-done' | 'plan-status' = 'settled';
    let planStatus: string | undefined;
    if (rawUntil.startsWith('plan-status:')) {
      until = 'plan-status';
      planStatus = rawUntil.slice('plan-status:'.length);
    } else if (rawUntil === 'idle' || rawUntil === 'prompt' || rawUntil === 'workers-done' || rawUntil === 'settled') {
      until = rawUntil;
    } else {
      throw new Error(`不支持的 --until 值：${rawUntil}`);
    }
    const waited = await waitForControl(sessionId, {
      controlDir,
      until,
      planStatus,
      timeoutMs: timeoutMs ?? 120_000,
    });
    if (asJson) return printJson(waited);
    process.stdout.write(`就绪（reason=${waited.reason}，pendingPrompts=${waited.status.pendingPrompts.length}）\n`);
    return;
  }

  if (cmd === 'respond') {
    const [sessionId, promptId] = rest;
    if (!sessionId) throw new Error('用法：pi-warp-ctl respond <sessionId> [promptId] [--select ...] [--index ...] [--text ...] [--confirm|--deny|--cancel]');
    const selected = getAll(parsed, 'select');
    const index = getAll(parsed, 'index').map(v => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error(`无效 --index：${v}`);
      return n;
    });
    const text = getOne(parsed, 'text');
    const confirmed = parsed.booleans.has('confirm') ? true : parsed.booleans.has('deny') ? false : undefined;
    const cancel = parsed.booleans.has('cancel') ? true : undefined;
    const result = await respondControlPrompt(
      sessionId,
      {
        ...(promptId ? { promptId } : {}),
        ...(selected.length ? { selected } : {}),
        ...(index.length ? { index } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(confirmed !== undefined ? { confirmed } : {}),
        ...(cancel ? { cancel } : {}),
      },
      { controlDir, timeoutMs },
    );
    if (asJson) return printJson(result);
    process.stdout.write(`已响应弹窗 ${result.promptId}（${result.status}）\n`);
    return;
  }

  if (cmd === 'policy') {
    const [sessionId] = rest;
    if (!sessionId) throw new Error('用法：pi-warp-ctl policy <sessionId> [--auto-approve] [--auto-pattern <pat>...] [--prefer <pat>...] [--clear]');
    const policy: ControlAutoPolicy = parsed.booleans.has('clear')
      ? {}
      : {
          ...(parsed.booleans.has('auto-approve') ? { autoApprovePermissions: true } : {}),
          ...(getAll(parsed, 'auto-pattern').length ? { autoApprovePatterns: getAll(parsed, 'auto-pattern') } : {}),
          ...(getAll(parsed, 'prefer').length ? { preferredOptionPatterns: getAll(parsed, 'prefer') } : {}),
        };
    const result = await updateControlPolicy(sessionId, policy, { controlDir, timeoutMs });
    if (asJson) return printJson(result);
    process.stdout.write(`已更新自动策略：${JSON.stringify(result.policy)}\n`);
    return;
  }

  if (cmd === 'events') {
    const [sessionId] = rest;
    if (!sessionId) throw new Error('用法：pi-warp-ctl events <sessionId> [--since <seq>] [--limit <n>] [--types <csv>]');
    const typesRaw = getOne(parsed, 'types');
    const result = await getControlEvents(
      sessionId,
      {
        since: getNumber(parsed, 'since'),
        limit: getNumber(parsed, 'limit'),
        types: typesRaw ? typesRaw.split(',').map(s => s.trim()).filter(Boolean) : undefined,
      },
      { controlDir, timeoutMs },
    );
    if (asJson) return printJson(result);
    for (const evt of result.events) {
      const time = new Date(evt.at).toISOString().slice(11, 19);
      process.stdout.write(`#${evt.seq} [${time}] ${evt.type}${evt.data ? ` ${JSON.stringify(evt.data)}` : ''}\n`);
    }
    return;
  }

  if (cmd === 'messages') {
    const [sessionId] = rest;
    if (!sessionId) throw new Error('用法：pi-warp-ctl messages <sessionId> [--limit <n>] [--text-only] [--full]');
    const textOnly = parsed.booleans.has('text-only');
    const full = parsed.booleans.has('full');
    const result = await getControlMessages(sessionId, { limit: getNumber(parsed, 'limit'), textOnly }, { controlDir, timeoutMs });
    if (asJson) return printJson(result);
    for (const m of result.messages) {
      const body = m.text.trim()
        ? (full ? m.text : m.text.slice(0, 1200))
        : (m.toolCalls?.length ? `[tools: ${m.toolCalls.join(', ')}]` : '');
      process.stdout.write(`[${m.index}] ${m.role}${m.customType ? `(${m.customType})` : ''}: ${body}\n`);
    }
    return;
  }

  if (cmd === 'abort') {
    const [sessionId] = rest;
    if (!sessionId) throw new Error('用法：pi-warp-ctl abort <sessionId> [--member <name>]');
    const member = getOne(parsed, 'member');
    const result = await abortControlSession(sessionId, { controlDir, timeoutMs, member });
    if (asJson) return printJson(result);
    process.stdout.write(`${member ? `已中止成员 ${member}` : `已中止会话 ${sessionId}`}\n`);
    return;
  }

  if (cmd === 'close-member') {
    const [sessionId, member] = rest;
    if (!sessionId || !member) throw new Error('用法：pi-warp-ctl close-member <sessionId> <member> [--remove-worktree] [--force]');
    const result = await closeControlMember(sessionId, member, {
      controlDir,
      timeoutMs,
      removeWorktree: parsed.booleans.has('remove-worktree'),
      force: parsed.booleans.has('force'),
    });
    if (asJson) return printJson(result);
    process.stdout.write(`${String(result.text ?? `已关闭成员 ${member}`)}\n`);
    return;
  }

  if (cmd === 'eval') {
    const [sessionId] = rest;
    if (!sessionId) throw new Error('用法：pi-warp-ctl eval <sessionId> [--save] [--json]');
    const result = await evalControlSession(sessionId, {
      controlDir,
      timeoutMs,
      save: parsed.booleans.has('save'),
    });
    if (asJson) return printJson(result);
    process.stdout.write(`${formatEvaluationMarkdown(result.report)}\n`);
    if (result.savedPath) process.stdout.write(`\n已保存评估报告：${result.savedPath}\n`);
    return;
  }

  if (cmd === 'compare') {
    if (rest.length < 2) throw new Error('用法：pi-warp-ctl compare <sessionId1> <sessionId2> [...]');
    const comparison = await compareControlSessions(rest, { controlDir, timeoutMs });
    if (asJson) return printJson(comparison);
    process.stdout.write(`${formatComparisonMarkdown(comparison)}\n`);
    return;
  }

  if (cmd === 'stop') {
    const [sessionId] = rest;
    if (!sessionId) throw new Error('用法：pi-warp-ctl stop <sessionId> [--close-surface]');
    const result = await stopControlSession(sessionId, {
      controlDir,
      timeoutMs,
      closeSurface: parsed.booleans.has('close-surface'),
    });
    if (asJson) return printJson(result);
    process.stdout.write(`已关闭控制会话 ${sessionId}${result.closedSurface ? '（并关闭 Warp 界面）' : ''}\n`);
    return;
  }

  throw new Error(`未知子命令：${cmd}\n\n${USAGE}`);
}

main().catch(error => {
  const wantsJson = process.argv.includes('--json');
  if (wantsJson && error instanceof ControlWaitTimeoutError) {
    process.stdout.write(`${JSON.stringify({
      ok: false,
      reason: 'timeout',
      error: error.message,
      ...(error.status ? { status: error.status } : {}),
    }, null, 2)}\n`);
    process.exit(1);
  }
  process.stderr.write(`错误：${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
