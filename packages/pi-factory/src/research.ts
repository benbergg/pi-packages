import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { Type, type Static } from 'typebox';
import { isUtf8 } from 'node:buffer';
import { git, gitBytes, permitted, requireScope, type Scope } from './git.ts';
import { configFile, decode, type Ask } from './plan.ts';

export function repository(path: string) {
  let dir = realpathSync(path);
  while (!existsSync(join(dir, '.git'))) {
    if (dirname(dir) === dir) return undefined;
    dir = dirname(dir);
  }
  return dir;
}

function wikiRoot() {
  if (process.env.PI_WIKI_GLOBAL_ROOT) return process.env.PI_WIKI_GLOBAL_ROOT;
  const require = createRequire(import.meta.url);
  let file: string;
  try { file = require.resolve('pi-wiki/config'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND') return;
    throw error;
  }
  const wiki: { loadConfig(options: { cwd: string }): { config: { globalRoot: string } } } = require(file);
  return wiki.loadConfig({ cwd: '/' }).config.globalRoot;
}

// Before selection only read repository locations, branch names and local wiki card metadata.
export function candidates(cwd: string, goal: string, workspace?: string) {
  const roots = new Map<string, string>();
  const explicit = goal.split(/\s+/).filter((t) => /^(\/|\.\.?\/)/.test(t));
  function add(path: string, reason: string) {
    if (!existsSync(path)) return;
    const repo = repository(path);
    if (repo && !roots.has(repo)) roots.set(repo, reason);
  }
  for (const token of explicit) {
    const dir = resolve(cwd, token);
    if (!existsSync(dir) || !repository(dir)) throw new Error(`指定仓库路径无效：${token}`);
    add(dir, '指定路径');
  }
  const tokens = new Set(goal.toLowerCase().match(/[a-z0-9][a-z0-9_-]+/g));
  const matches = (name: string) =>
    [...tokens].some((t) => name.toLowerCase() === t || name.toLowerCase().startsWith(`${t}-`));
  const wiki = explicit.length ? undefined : wikiRoot();
  if (wiki && existsSync(join(wiki, 'repos'))) {
    for (const name of readdirSync(join(wiki, 'repos')).filter(matches)) {
      const card = join(wiki, 'repos', name, '_overview.md');
      if (!existsSync(card)) continue;
      const local = /^local_path:\s*["']?([^\r\n"']+)/m.exec(readFileSync(card, 'utf8'))?.[1];
      if (local) add(local.trim(), 'Wiki 名片');
    }
  }
  if (workspace && !explicit.length) {
    for (const name of readdirSync(workspace).filter(matches)) {
      const dir = join(workspace, name);
      if (existsSync(join(dir, '.git'))) add(dir, '工作区匹配');
    }
  }
  if (!explicit.length) add(cwd, '启动仓');
  return [...roots].map(([repo, reason]) => ({
    repo,
    reason,
    name: basename(repo),
    label: `${basename(repo)} · ${git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim()} · ${reason} · ${repo}`,
  }));
}

const query = Type.Object(
  {
    list: Type.Optional(Type.String()),
    search: Type.Optional(Type.String({ minLength: 1 })),
    read: Type.Optional(Type.Array(Type.String(), { maxItems: 8 })),
    done: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

function search(repo: string, base: string, paths: string[], needle: string, limit = 40) {
  const matches: string[] = [];
  for (let i = 0; i < paths.length && matches.length < limit; i += 200) {
    const result = spawnSync(
      'git',
      [
        '--literal-pathspecs',
        '-C',
        repo,
        'grep',
        '--no-textconv',
        '-I',
        '-F',
        '-l',
        '-z',
        '-e',
        needle,
        base,
        '--',
        ...paths.slice(i, i + 200),
      ],
      { encoding: 'utf8' },
    );
    if (result.error) throw result.error;
    if (result.status === 1) continue;
    if (result.status !== 0) throw new Error(result.stderr);
    matches.push(
      ...result.stdout
        .split('\0')
        .filter(Boolean)
        .map((s) => s.slice(base.length + 1)),
    );
  }
  return matches.slice(0, limit);
}

const maxChars = 100_000;

function sourceText(path: string, bytes: Buffer) {
  if (!isUtf8(bytes)) return;
  const text = bytes.toString('utf8');
  if (!text.includes('\0')) return text;
  // JS/TS 字符串可含实际的 NUL 分隔符。仅接受带引号的源码行，保留原文供引用和补丁匹配。
  if (!/\.[cm]?[jt]sx?$/i.test(path) || /[\x01-\x08\x0e-\x1f\x7f]|\0\0|\0.\0/.test(text)) return;
  for (const line of text.split('\n')) {
    if (line.includes('\0') && !/(['"`])[^\0]*\0.*\1/.test(line)) return;
  }
  return text;
}

export interface Inquiry {
  paths: string[];
  list?: string[];
  pendingRead?: boolean;
  rounds: number;
  complete: boolean;
  inFlight?: boolean;
  supplement?: string[];
}
const value = Type.String({ pattern: '\\S' });
const page = { directory: value, offset: Type.Optional(Type.Integer({ minimum: 0 })) };
const lineNumber = Type.Integer({ minimum: 1 });
const range = Type.Object({ path: value, start: lineNumber, end: lineNumber });
export type ReadRange = Static<typeof range>;
export const rangeHelp = '按行读取用 {"kind":"range","path":"相对路径","start":10,"end":60}，从 1 起含首尾，每段最多 100000 字符。搜索 previews 仅为定位（每文件前 3 处及相邻行，长行截断），须 read 或 range 后才能引用。';
export const inspections = Type.Array(Type.Union([
  Type.Object({ kind: Type.Literal('list'), ...page }),
  Type.Object({ kind: Type.Literal('search'), ...page, needle: value }),
  Type.Object({ kind: Type.Literal('read'), paths: Type.Array(value, { minItems: 1, uniqueItems: true }) }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('range'), ...range.properties }, { additionalProperties: false }),
]), { minItems: 1 });

export function baselineReader(repo: string, base: string, scope: Scope) {
  const sizes = new Map<string, number>();
  for (const entry of git(repo, 'ls-tree', '-rlz', base).split('\0')) {
    if (!entry.startsWith('100')) continue;
    const tab = entry.indexOf('\t');
    const path = entry.slice(tab + 1);
    if (path !== configFile && permitted(scope, path))
      sizes.set(path, Number(entry.slice(0, tab).split(' ').at(-1)));
  }
  const paths = [...sizes.keys()];

  const files = new Map<string, string>();
  const partial = new Map<string, Map<number, string>>();
  const sources = () => JSON.stringify({ base, files: Object.fromEntries(files) });
  const skipped = new Map<string, string>();
  function read(selected: string[], restoring = false) {
    requireScope(scope, selected);
    for (const path of selected) {
      const size = sizes.get(path);
      if (size === undefined) throw new Error(`非授权基线普通文件：${path}`);
      if (files.has(path) || skipped.has(path)) continue;
      // 一个 UTF-16 码元最多对应 3 个 UTF-8 字节，超出时无需加载整个 blob。
      const tooLarge = size > maxChars * 3;
      const text = tooLarge
        ? undefined
        : sourceText(path, gitBytes(repo, 'cat-file', 'blob', `${base}:${path}`));
      if (text !== undefined && text.length <= maxChars) {
        partial.delete(path);
        files.set(path, text);
        continue;
      }
      const reason =
        tooLarge || (text !== undefined && text.length > maxChars)
          ? `超过 ${maxChars} 字符`
          : '二进制或非 UTF-8 文本';
      if (restoring) throw new Error(`已记录证据无法恢复：${path}（${reason}）`);
      skipped.set(path, `${path}（${reason}）`);
    }
  }
  // Keep blob loading within gitBytes' buffer even when only a few lines are requested.
  function linesOf(path: string) {
    requireScope(scope, [path]);
    const size = sizes.get(path);
    if (size === undefined) throw new Error(`非授权基线普通文件：${path}`);
    if (size > 16 * 1024 * 1024) return;
    return (files.get(path) ?? sourceText(path, gitBytes(repo, 'cat-file', 'blob', `${base}:${path}`)))?.split('\n');
  }
  function readRanges(ranges: ReadRange[], restoring = false) {
    const grouped = new Map<string, ReadRange[]>();
    for (const span of ranges) {
      const spans = grouped.get(span.path);
      if (spans) spans.push(span);
      else grouped.set(span.path, [span]);
    }
    for (const [path, spans] of grouped) {
      if (files.has(path)) continue;
      const lines = linesOf(path);
      for (const { start, end } of spans) {
        const selected = lines?.slice(start - 1, end);
        const reason = !selected ? '超过 16 MiB 或非文本' : !selected.length ? '区间无正文' :
          selected.join('\n').length > maxChars ? `请缩小区间至 ${maxChars} 字符内` : undefined;
        if (!selected || reason) {
          if (restoring) throw new Error(`已记录证据无法恢复：${path}:${start}-${end}（${reason}）`);
          skipped.set(`${path}:${start}-${end}`, `${path}:${start}-${end}（${reason}）`);
          continue;
        }
        const rows = partial.get(path) ?? new Map<number, string>();
        selected.forEach((line, i) => rows.set(start + i, line));
        partial.set(path, rows);
      }
    }
  }
  function readRefs(refs: string[]) {
    readRanges(refs.map(ref => {
      const colon = ref.lastIndexOf(':');
      const start = Number(ref.slice(colon + 1));
      return { path: ref.slice(0, colon), start, end: start };
    }), true);
  }
  function snapshot() {
    const ranges: ReadRange[] = [];
    for (const [path, rows] of partial) {
      let length = 0;
      for (const [n, line] of [...rows].sort(([a], [b]) => a - b)) {
        const last = ranges.at(-1);
        if (last?.path === path && last.end + 1 === n && length + 1 + line.length <= maxChars) {
          last.end = n;
          length += 1 + line.length;
        } else {
          ranges.push({ path, start: n, end: n });
          length = line.length;
        }
      }
    }
    return { paths: [...files.keys()], ranges };
  }
  function preview(path: string, needle: string) {
    const lines = linesOf(path);
    const hits: number[] = [];
    const context = new Set<number>();
    if (!lines) return { path, hits, lines: [], unavailable: '超过 16 MiB 或非文本' };
    for (let i = 0; i < lines.length && hits.length < 3; i++) {
      if (!lines[i].includes(needle)) continue;
      hits.push(i + 1);
      for (let j = Math.max(0, i - 1); j <= Math.min(lines.length - 1, i + 1); j++) context.add(j);
    }
    return { path, hits, lines: [...context].map(i => {
      const line = lines[i];
      const from = Math.max(0, line.indexOf(needle) - 60);
      return `${i + 1} ${from ? '…' : ''}${line.slice(from, from + 180)}${line.length > from + 180 ? '…' : ''}`;
    }) };
  }
  function browse(directory = '.', offset = 0, needle?: string) {
    const prefix = directory === '.' ? '' : directory.replace(/\/$/, '') + '/';
    const subset = paths.filter((path) => path.startsWith(prefix));
    const entries = needle
      ? search(repo, base, subset, needle, offset + 41)
      : [...new Set(subset.map((path) => {
          const slash = path.indexOf('/', prefix.length);
          return slash < 0 ? path : path.slice(0, slash + 1);
        }))];
    const page = entries.slice(offset, offset + 40);
    return { directory, needle, offset, entries: page,
      previews: needle ? page.map(path => preview(path, needle)) : undefined,
      next: entries.length > offset + 40 ? offset + 40 : undefined };
  }
  function inspect(actions: Static<typeof inspections>) {
    const pages: ReturnType<typeof browse>[] = [];
    const ranges: ReadRange[] = [];
    for (const op of actions) {
      if (op.kind === 'read') read(op.paths);
      else if (op.kind === 'range') ranges.push(op);
      else pages.push(browse(op.directory, op.offset, op.kind === 'search' ? op.needle : undefined));
    }
    readRanges(ranges);
    return pages;
  }
  function evidence() {
    const refs = new Map<string, string>();
    const numbered = [...files].map(([path, body]) => ({ path,
      lines: body.split('\n').map((line, i) => {
        if (line.trim()) refs.set(`${path}:${i + 1}`, line);
        return `${i + 1} ${line}`;
      }),
    }));
    for (const [path, rows] of partial) {
      numbered.push({ path, lines: [...rows].sort(([a], [b]) => a - b).map(([n, line]) => {
        if (line.trim()) refs.set(`${path}:${n}`, line);
        return `${n} ${line}`;
      }) });
    }
    return { files: numbered, refs };
  }
  return { paths, read, readRanges, readRefs, snapshot, files, sources, skipped, browse, inspect, evidence };
}

export async function investigate(
  repo: string,
  base: string,
  scope: Scope,
  goal: string,
  ask: Ask,
  rounds = 3,
  completed?: string[],
  progress?: { state: Inquiry; save: () => void; event: (message: string) => void },
) {
  const { paths, read, files, sources, skipped } = baselineReader(repo, base, scope);
  const words = goal.toLowerCase().match(/[a-z0-9_-]{2,}/g) ?? [];
  const rank = (p: string) => {
    const relevant = words.some((w) => p.toLowerCase().includes(w));
    const implementation = /(^|\/)(src|lib|internal|handlers|core)\//.test(p) && !/\.(test|spec)\./.test(p);
    if (relevant && implementation) return 0;
    if (relevant || /^(AGENTS\.md|package\.json|README\.md)$/.test(p)) return 1;
    if (implementation) return 2;
    return /(^|\/)(AGENTS\.md|package\.json|README\.md)$|\.test\./.test(p) ? 3 : 4;
  };
  paths.sort((a, b) => rank(a) - rank(b));
  if (completed) read(completed, true);
  const state = progress?.state;
  if (state) read(state.paths, true);
  const supplement = state?.supplement;
  let list = state?.list ?? paths.slice(0, 100);
  const limit = supplement ? 2 : 4;
  let pendingRead = state?.pendingRead ?? !!(supplement && state?.rounds);
  for (
    let round = 0;
    !completed && !state?.complete && round < rounds && (state?.rounds ?? 0) < limit;
    round++
  ) {
    const before = files.size;
    const priorSkipped = skipped.size;
    const readOnly = pendingRead || round + 1 >= rounds || (state?.rounds ?? round) + 1 >= limit;
    const guidance = supplement
      ? `定向补证：${supplement.join('；')}。优先查影响优先级和可行性的实现。`
      : '先读与目标直接相关的实现、测试和指标采集入口。文档只作线索，不以入口或 README 代替实际处理逻辑。';
    const actions = readOnly
      ? '本轮禁止再次搜索，优先从候选路径中批量读取关键实现。'
      : '可返回 {"list":"文件名子串"} 或 {"search":"源码字面量"} 缩小范围。';
    const q = decode(
      query,
      await ask(
        'design',
        `只读调查。${guidance}目标：${goal}\n只返回一个 JSON。${actions}读取用 {"read":["路径"]}，最多 8 项。证据足够或没有相关路径时返回 {"done":true}。只读列表或搜索已返回的路径，不猜测其他文件。${paths.length <= 100 ? '初始列表已覆盖全部授权路径。' : '初始列表仅为部分候选。'}\n${skipped.size ? `已跳过，请改选其他相关文件：${JSON.stringify([...skipped.values()])}\n` : ''}${JSON.stringify(list.filter((path) => !skipped.has(path)))}\n${sources()}`,
      ),
    );
    if (state) delete state.inFlight;
    if (q.done) break;
    if (readOnly && !q.read?.length && (q.search || q.list !== undefined)) {
      if (round + 1 < rounds && (state?.rounds ?? round) + 1 < limit) {
        if (state && progress) {
          state.rounds++;
          progress.save();
        }
        continue;
      }
      break;
    }
    read(q.read ?? []);
    if (!readOnly && q.search) list = search(repo, base, paths, q.search);
    else if (!readOnly && q.list !== undefined) {
      const token = q.list;
      list = paths.filter((p) => p.includes(token)).slice(0, 100);
    } else if (files.size === before && skipped.size === priorSkipped) break;
    pendingRead = !!(list.length && (q.search || q.list !== undefined) && files.size === before);
    if (state && progress) {
      state.pendingRead = pendingRead;
      state.paths = [...files.keys()];
      state.list = list;
      state.rounds++;
      if (supplement && (files.size > before || !list.length)) state.complete = true;
      progress.save();
      if (skipped.size > priorSkipped)
        progress.event(`跳过 ${[...skipped.values()].slice(priorSkipped).join('、')}`);
      if (files.size > before)
        progress.event(`已读 ${files.size} 个文件 · ${state.paths.slice(before).join('、')}`);
      else if (q.search || q.list !== undefined) progress.event(`命中 ${list.length} 个候选路径`);
    }
  }
  if (state && progress) {
    state.complete = files.size > 0;
    delete state.list;
    delete state.pendingRead;
    if (!files.size) state.rounds = 0;
    progress.save();
  }
  if (!files.size)
    throw new Error(
      `未取得源码证据${skipped.size ? '，已跳过 ' + [...skipped.values()].join('、') : ''}，请补充相关目录或测试路径后恢复`,
    );
  return { sources: sources(), paths: [...files.keys()], files: Object.fromEntries(files) };
}
