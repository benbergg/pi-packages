import { once } from 'node:events';
import type { Decision, TaskContext } from './delegation.ts';
import { rmdirSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import type { ReviewVerdict, TaskOutcomeStatus, TaskProgress, WorkerUsageMetrics, WorkerWriteScope } from '../../pi-protocol/index.ts';
import { progressLabels } from './team-view.ts';
import type { Workspace } from './worktrees.ts';

export const memberPattern = '^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,31}$';

export function address(room: string, name: string): string {
  if (!new RegExp(memberPattern).test(name)) throw new Error('成员名限 1–32 位英文、数字、_ 或 -，不能以 - 开头');
  return join(room, `${name}.sock`);
}

export type Job = TaskContext & {
  dependsOn?: string[];
  writeScope?: WorkerWriteScope;
  taskId: string;
  name: string;
  task: string;
  workspace: Workspace;
  scope?: string;
  allowedTools?: string[];
  authorityBrief?: string;
};

export type Progress = TaskProgress;
export type Outcome = {
  status: TaskOutcomeStatus;
  text: string;
  progress?: Progress;
  usage?: WorkerUsageMetrics;
  reviewVerdict?: ReviewVerdict;
};
export type Report = Outcome & Pick<Job, 'name' | 'taskId'>;
export type Activity = { at: number; event: string };
export type RecordItem = Job & {
  decision?: Decision;
  retired?: string;
  delivery: '待确认' | 'submitted' | '投递不确定';
  report?: Report;
  activity: Activity;
  startedAt?: number;
  finishedAt?: number;
  barrier?: boolean;
};
export type MemberStatus = { state: 'idle' | 'busy' | 'offline'; taskId?: string; activity?: Activity };

export const progressPrompt = '最终答复先说明结果和验证，末行单独写一行 JSON（不用代码围栏）：已完成用 {"warpTask":"completed"}；否则 warpTask 选 partial（部分完成）、blocked（等待依赖）或 needs_help（需主控协助），必填 reason 说明剩余工作或所需动作，有依赖用 dependsOn 填写准确的单个成员名或外部条件描述。例如 {"warpTask":"blocked","reason":"等待确认接口","dependsOn":"core"}。';

// 只识别正式任务最终文本的独立末行，不从聊天或自然语言猜测进度。
export function reported(text: string): Outcome {
  const result: Outcome = { status: '已回报', text };
  const split = text.lastIndexOf('\n');
  const line = text.slice(split + 1).trim();
  if (!line.startsWith('{') || !line.includes('"warpTask"')) return result;
  let value: { warpTask?: unknown; reason?: unknown; dependsOn?: unknown };
  try { value = JSON.parse(line); } catch (error) {
    if (error instanceof SyntaxError) return result;
    throw error;
  }
  const { warpTask: state, reason, dependsOn } = value;
  if (state === 'completed') {
    if (reason !== undefined || dependsOn !== undefined) return result;
    result.progress = { state };
  } else {
    if (state !== 'partial' && state !== 'blocked' && state !== 'needs_help') return result;
    if (typeof reason !== 'string' || !reason.trim()) return result;
    if (dependsOn !== undefined && (typeof dependsOn !== 'string' || !dependsOn.trim())) return result;
    result.progress = { state, reason: reason.trim(), ...(dependsOn ? { dependsOn: dependsOn.trim() } : {}) };
  }
  result.text = split < 0 ? '' : text.slice(0, split).trimEnd();
  return result;
}

export function formatUsageSummary(usage?: WorkerUsageMetrics): string {
  if (!usage) return '';
  const hasLlmMetrics =
    (typeof usage.totalTokens === 'number' && usage.totalTokens > 0) ||
    (typeof usage.cost === 'number' && usage.cost > 0) ||
    (typeof usage.toolCalls === 'number' && usage.toolCalls > 0);
  if (!hasLlmMetrics) return '';
  const parts: string[] = [];
  if (typeof usage.durationMs === 'number' && usage.durationMs >= 0) {
    parts.push(`耗时 ${(usage.durationMs / 1000).toFixed(1)}s`);
  }
  if (typeof usage.totalTokens === 'number' && usage.totalTokens > 0) {
    parts.push(usage.totalTokens >= 1000 ? `${(usage.totalTokens / 1000).toFixed(1)}k tokens` : `${usage.totalTokens} tokens`);
  }
  if (typeof usage.cost === 'number' && usage.cost > 0) {
    parts.push(`$${usage.cost.toFixed(2)}`);
  }
  if (typeof usage.toolCalls === 'number' && usage.toolCalls > 0) {
    parts.push(`${usage.toolCalls} 次工具调用`);
  }
  return parts.length ? `[统计：${parts.join(' ｜ ')}]` : '';
}

export function describeReport({ status, text, progress, usage }: Outcome): string {
  const usageLine = formatUsageSummary(usage);
  const suffix = usageLine ? `\n${usageLine}` : '';
  if (!progress) return `${status} ${text}${suffix}`;
  const parts = [status, `成员自报：${progressLabels[progress.state]}（${progress.state}）`];
  if (progress.state !== 'completed') {
    if (progress.dependsOn) parts.push(`依赖：${progress.dependsOn}`);
    parts.push(`原因：${progress.reason}`);
  }
  return parts.join(' · ') + (text ? `\n${text}` : '') + suffix;
}

export function recent({ at, event }: Activity): string {
  const seconds = Math.floor((Date.now() - at) / 1000);
  const age = seconds <= 0 ? '刚刚' : seconds < 60 ? `${seconds} 秒前` : `${Math.floor(seconds / 60)} 分钟前`;
  return `最近进展：${age}（${event}）`;
}

// 按派工顺序取最新记录，迟到的旧回报不能复活已解除的等待关系。
export function waitCycles(history: Iterable<RecordItem>): string[][] {
  const edges = new Map<string, string>();
  for (const item of history) {
    const progress = item.report?.progress;
    if (progress?.state === 'blocked' && progress.dependsOn) edges.set(item.name, progress.dependsOn);
    else edges.delete(item.name);
  }
  const cycles: string[][] = [];
  const visited = new Set<string>();
  for (const start of edges.keys()) {
    const path = new Map<string, number>();
    let name: string | undefined = start;
    while (name && !visited.has(name)) {
      path.set(name, path.size);
      visited.add(name);
      name = edges.get(name);
    }
    if (name && path.has(name)) cycles.push([...path.keys()].slice(path.get(name)));
  }
  return cycles;
}

export function cycleWarning(cycle: string[]): string {
  return `⚠ 成员自报循环等待：${[...cycle, cycle[0]].join(' → ')}。请核对阻塞原因，先协调能解除依赖的一方。`;
}

export function describeWorkspace(w: Workspace): string {
  return w.mode === 'shared' ? `共享目录（非隔离，仅分析沟通）${w.directory}` : `独立工作树 ${w.directory} 分支 ${w.branch} 基线 ${w.baseSha}`;
}

export type Protocol = {
  current?(): Pick<MemberStatus, 'taskId' | 'activity'>;
  info(): { directory: string; guarded: boolean; taskPolicy?: boolean; pid?: number; model?: string };
  assign(job: Job): Promise<void>;
  report(value: Report): void;
  activity?(update: { name: string; taskId: string; activity: Activity }): void;
  abort?(): { aborted: boolean; taskId?: string };
  shutdown?(): void;
};

export class Refused extends Error {}

export async function contact(room: string, to: string, message?: string, path = '/'): Promise<string> {
  const socketPath = address(room, to);
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: message === undefined ? 'GET' : 'POST', agent: false }, res => {
      let text = '';
      res.setEncoding('utf8').on('data', chunk => { text += chunk; });
      res.on('end', () => res.statusCode === 200 ? resolve(text) : reject(new Refused(text)));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error(`${to} 未响应`)));
    req.end(message);
  });
}

export async function listen(room: string, name: string, idle: () => boolean, receive: (text: string) => void, protocol?: Protocol) {
  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'GET') {
        if (req.url === '/status' && protocol?.current) return res.end(JSON.stringify({ state: idle() ? 'idle' : 'busy', ...protocol.current() }));
        if (req.url === '/info' && protocol) return res.end(JSON.stringify({ version: 2, name, ...protocol.info() }));
        return res.end(idle() ? 'idle' : 'busy');
      }
      let text = '';
      req.setEncoding('utf8');
      for await (const chunk of req) text += chunk;
      if (req.url === '/') {
        const status = idle() ? 'submitted' : 'followUp';
        receive(text);
        res.end(status);
      } else if (protocol && req.url === '/assign') {
        await protocol.assign(JSON.parse(text));
        res.end('submitted');
      } else if (protocol && req.url === '/report') {
        protocol.report(JSON.parse(text));
        res.end('received');
      } else if (protocol?.activity && req.url === '/activity') {
        protocol.activity(JSON.parse(text));
        res.end('ok');
      } else if (protocol?.abort && req.url === '/abort') {
        res.end(JSON.stringify(protocol.abort()));
      } else if (protocol?.shutdown && req.url === '/shutdown') {
        res.end('closing');
        protocol.shutdown();
      } else res.writeHead(404).end('不支持的团队协议');
    } catch (error) {
      res.writeHead(400).end(String(error));
    }
  });
  server.listen(address(room, name));
  await once(server, 'listening');
  server.on('close', () => {
    try { rmdirSync(room); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOTEMPTY' && code !== 'ENOENT') throw error;
    }
  });
  return server;
}

export async function memberStatus(room: string, name: string): Promise<MemberStatus> {
  const raw = await contact(room, name, undefined, '/status').catch(() => 'offline');
  // 旧成员对未知 GET 返回原有的在线状态。
  if (raw === 'idle' || raw === 'busy' || raw === 'offline') return { state: raw };
  return JSON.parse(raw);
}

export async function handshake(room: string, name: string, guarded: boolean, workspace?: Workspace): Promise<{ pid?: number; model?: string }> {
  const raw = await contact(room, name, undefined, '/info');
  if (raw === 'idle' || raw === 'busy') throw new Error('团队协议版本不匹配，请同步更新');
  const info = JSON.parse(raw) as { version?: number; name?: string; directory?: string; guarded?: boolean; taskPolicy?: boolean; pid?: unknown; model?: string };
  if (info.version !== 2 || info.name !== name || (workspace && info.directory !== workspace.directory))
    throw new Error('成员版本、身份或目录不匹配');
  if (guarded && (info.guarded !== true || info.taskPolicy !== true)) throw new Error('目标未启用匹配的成员策略，未发送正文');
  return { ...(info.model ? { model: info.model } : {}), pid: typeof info.pid === 'number' && Number.isInteger(info.pid) && info.pid > 0 ? info.pid : undefined };
}
