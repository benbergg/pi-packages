import type { CustomEntry, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { progressLines } from './progress.ts';

const key = 'pi-todos';
const usage = '/todos · add <内容> · done <编号> · reopen <编号> · remove <编号>';
interface Todo {
  id: number;
  name: string;
  done: boolean;
}
interface State {
  nextId: number;
  items: Todo[];
}

function current(ctx: ExtensionContext): State {
  const entry = ctx.sessionManager.getBranch().findLast((e): e is CustomEntry<State> =>
    e.type === 'custom' && e.customType === key);
  return entry?.data ?? { nextId: 1, items: [] };
}

function lines({ items }: State, compact: boolean) {
  return progressLines('待办', items.map(t => ({ name: `#${t.id} ${t.name}`, done: t.done })), false, compact);
}

function display(ctx: ExtensionContext, state: State) {
  if (ctx.hasUI) ctx.ui.setWidget(key, state.items.length ? lines(state, true) : undefined);
}

export default function register(pi: ExtensionAPI) {
  pi.on('session_start', (_, ctx) => display(ctx, current(ctx)));
  pi.on('session_tree', (_, ctx) => display(ctx, current(ctx)));

  function run(ctx: ExtensionContext, { action, text, id }: { action: string; text?: string; id?: number }) {
    const state = current(ctx);
    let next: State;
    if (action === 'list' && !text && id === undefined) {
      next = state;
    } else if (action === 'add' && text?.trim()) {
      const item = { id: state.nextId, name: text.trim().replace(/\s+/g, ' '), done: false };
      next = { nextId: item.id + 1, items: [...state.items, item] };
    } else if (['done', 'reopen', 'remove'].includes(action) && id !== undefined) {
      if (!state.items.some(t => t.id === id)) throw new Error(`未找到待办 #${id}`);
      const items = action === 'remove' ? state.items.filter(t => t.id !== id)
        : state.items.map(t => t.id === id ? { ...t, done: action === 'done' } : t);
      next = { ...state, items };
    } else throw new Error(usage);
    if (next !== state) {
      pi.appendEntry(key, next);
      display(ctx, next);
    }
    return next.items.length ? lines(next, false).join('\n') : '暂无待办';
  }

  pi.registerCommand('todos', {
    description: `当前会话分支的待办：${usage}`,
    async handler(args, ctx) {
      const [action, ...rest] = args.trim().split(/\s+/);
      try {
        const arg = rest.join(' ');
        const params = action !== 'add' && /^\d+$/.test(arg) ? { id: Number(arg) } : { text: arg };
        ctx.ui.notify(run(ctx, { action: action || 'list', ...params }), 'info');
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), 'error');
      }
    },
  });
  pi.registerTool({
    name: 'todos', label: '待办',
    description: '管理当前会话分支的个人待办，不替代规划验收。list 查看，add 传 text，done 完成、reopen 重开、remove 删除传 id。',
    parameters: Type.Object({
      action: Type.Enum(['list', 'add', 'done', 'reopen', 'remove']),
      text: Type.Optional(Type.String()), id: Type.Optional(Type.Integer({ minimum: 1 })),
    }, { additionalProperties: false }),
    async execute(_id, params, _signal, _update, ctx) {
      const result = run(ctx, params);
      return { content: [{ type: 'text', text: result }], details: undefined };
    },
  });
}
