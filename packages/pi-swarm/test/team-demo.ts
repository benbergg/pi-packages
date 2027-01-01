// 仅供隔离终端验收：先在空临时目录用 Node 生成会话，再用 -e 加载本文件回放。
import { SessionManager, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { registerTeam } from '../src/tools.ts';

type Captured = { customType: string; content: string; display: boolean; details: object };
function actor(launch: Parameters<typeof registerTeam>[1], host?: ExtensionAPI) {
  const handlers = new Map<string, Function>();
  const tools = new Map<string, Function>();
  const messages: Captured[] = [];
  const grant = {};
  const ctx = { cwd: process.cwd(), isIdle: () => true, ui: { setStatus() {}, notify(text: string) { throw new Error(text); } } };
  registerTeam({
    events: { on() {}, emit(_event: string, policy: object) {
      Object.assign(policy, { ready: true, taskPolicy: true, grant, scope: '仅核对接口文档' });
    } },
    on: (name: string, fn: Function) => handlers.set(name, fn),
    sendMessage: (message: Captured) => messages.push(message),
    registerCommand: host?.registerCommand.bind(host) ?? (() => {}),
    registerMessageRenderer: host?.registerMessageRenderer.bind(host) ?? (() => {}),
    registerTool(tool: { name: string; execute: Function }) {
      tools.set(tool.name, tool.execute);
      if (tool.name === 'agent_list') host?.registerTool(tool as Parameters<ExtensionAPI['registerTool']>[0]);
    },
  } as unknown as ExtensionAPI, launch);
  return { messages, emit: (name: string, event = {}) => handlers.get(name)!(event, ctx),
    call: (name: string, args = {}) => tools.get(name)!('demo', args, undefined, undefined, ctx) };
}

function demo(host?: ExtensionAPI) {
  const children = new Map<string, ReturnType<typeof actor>>();
  const main = actor(async (room, name) => {
    process.env.PI_WARP_MANAGED = '1';
    process.env.PI_WARP_MEMBER = `${room}/${name}`;
    const child = actor(async () => { throw new Error('样例成员不派工'); });
    children.set(name, child);
    await child.emit('session_start', { reason: 'startup' });
  }, host);
  async function wait(name: string, dependsOn: string) {
    const task = name === 'api' ? '检查 API response 字段\n任务中段：核实空值\n任务末尾：给出证据' : '核对依赖';
    const { details } = await main.call('agent_spawn', { name, task });
    const child = children.get(name)!;
    await child.emit('message_start', { message: { role: 'custom', ...child.messages[0] } });
    const text = process.env.DEMO_STAGE === 'review' ? '接口示例核对结果' : `已完成字段核对\n回报中段：缺少示例\n回报末尾：详见契约\n${JSON.stringify({ warpTask: 'blocked', reason: '缺少接口示例', dependsOn })}`;
    await child.emit('turn_end', { message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' }, toolResults: [] });
    await child.emit('agent_settled');
    if (process.env.DEMO_STAGE === 'review' && name !== 'api') {
      const decision = name === 'docs' ? { decision: 'reject', reason: '缺少版本来源' } : { decision: 'accept', evidence: '已核对接口定义' };
      await main.call('agent_accept', { taskId: details.taskId, ...decision });
    }
  }
  return {
    async start() {
      await wait('api', 'core');
      await wait('docs', '外部审批：请接口负责人提供完整的中英文请求与响应字段示例及默认值约定');
      if (process.env.DEMO_STAGE !== 'single') await wait('core', 'api');
      if (process.env.DEMO_STAGE === 'resolved') await main.call('agent_assign', { name: 'core', task: '先补示例' });
      await main.call('agent_send', { to: 'api', message: '普通聊天原文' });
      return { result: await main.call('agent_list'), messages: [...children.get('api')!.messages, ...main.messages] };
    },
    async close() {
      for (const child of children.values()) await child.emit('session_shutdown');
      await main.emit('session_shutdown');
    },
  };
}

export default function (pi: ExtensionAPI) {
  const team = demo(pi);
  pi.on('session_start', async () => { await team.start(); });
  pi.on('session_shutdown', team.close);
}

async function prepare() {
  const team = demo();
  try {
    const { result, messages } = await team.start();
    const session = SessionManager.create(process.cwd(), process.cwd());
    const timestamp = Date.now();
    const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    session.appendMessage({ role: 'assistant', api: 'openai-completions', provider: 'openai', model: 'local-demo',
      content: [{ type: 'toolCall', id: 'demo', name: 'agent_list', arguments: {} }], timestamp, stopReason: 'toolUse',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost } });
    session.appendMessage({ role: 'toolResult', toolCallId: 'demo', toolName: 'agent_list', isError: false, timestamp, ...result });
    for (const m of messages) session.appendCustomMessageEntry(m.customType, m.content, m.display, m.details);
    session.appendCustomMessageEntry('warp-team', '旧会话原文', true);
    console.log(session.getSessionFile());
  } finally { await team.close(); }
}
if (import.meta.main) void prepare();
