import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import * as ctl from './control-client.ts';
import type { ControlEvaluationReport, Reply } from './types.ts';
export interface Scenario extends Pick<
  ctl.StartOptions,
  'model' | 'provider' | 'mode' | 'policy' | 'profile' | 'thinking' | 'extensions'
> {
  name?: string;
  cwd?: string;
  fixture?: string;
  command: string;
  timeoutMs?: number;
  rules?: Array<{ match: string } & Pick<Reply, 'index' | 'select' | 'text' | 'confirm' | 'cancel'>>;
  assertions?: string[];
}
export interface Suite {
  cases: Scenario[];
}
// Deliberately not JS: compare report paths, literals, or another numeric report path.
export function checkAssertion(expr: string, r: ControlEvaluationReport) {
  const m = /^([\w.]+)\s*(===|==|<=|>=|<|>)\s*(.+?)\s*$/.exec(expr);
  if (!m) throw Error('不支持的断言：' + expr);
  function field(path: string): unknown {
    let v: unknown = { ...r, ...r.factory };
    for (const k of path.split('.')) {
      if (v == null || !Object.hasOwn(Object(v), k)) throw Error('未知报告字段：' + path);
      v = (v as Record<string, unknown>)[k];
    }
    return v;
  }
  const a = field(m[1]),
    raw = m[3];
  const b = /^'.*'$/.test(raw)
    ? raw.slice(1, -1)
    : /^(?:"|-?\d|true$|false$|null$)/.test(raw)
      ? JSON.parse(raw)
      : field(raw);
  if (m[2] === '===' || m[2] === '==') return a === b;
  if (typeof a !== 'number' || typeof b !== 'number') throw Error('数值断言需要数字：' + expr);
  return m[2] === '<=' ? a <= b : m[2] === '>=' ? a >= b : m[2] === '<' ? a < b : a > b;
}
export async function runSuite(suite: Suite, base: string, options: ctl.ClientOptions = {}) {
  if (!Array.isArray(suite.cases) || !suite.cases.length) throw Error('需要非空 cases');
  const results = [];
  for (const c of suite.cases) {
    if (typeof c.command !== 'string' || !c.command.trim()) throw Error('场景缺少 command');
    const rules = (c.rules ?? []).map(({ match, ...reply }) => ({ regex: new RegExp(match), reply }));
    const timeoutMs = c.timeoutMs ?? options.timeoutMs ?? 120000,
      deadline = Date.now() + timeoutMs;
    const { meta } = await ctl.startControlSession({
      ...options,
      cwd: resolve(base, c.cwd ?? c.fixture ?? '.'),
      mode: c.mode ?? 'headless',
      model: c.model,
      provider: c.provider,
      thinking: c.thinking,
      policy: c.policy,
      extensions: c.extensions?.map((e) => resolve(base, e)),
      profile: c.profile ?? 'factory',
      timeoutMs,
    });
    let error: string | undefined;
    try {
      try {
        const sent = await ctl.sendControlCommand(meta.sessionId, { message: c.command }, options);
        for (;;) {
          const { status, reason } = await ctl.waitForControl(meta.sessionId, {
            ...options,
            timeoutMs: Math.max(0, deadline - Date.now()),
            sinceSeq: sent.seq,
          });
          if (reason === 'idle') break;
          const prompt = status.pendingPrompts[0];
          const rule = rules.find((r) => r.regex.test(prompt.title));
          if (!rule) throw Error(`未匹配弹窗：${prompt.title}`);
          await ctl.respondControlPrompt(meta.sessionId, { ...rule.reply, promptId: prompt.id }, options);
        }
      } catch (e) {
        error = String(e);
        writeFileSync(join(meta.sessionDir, 'suite-error.json'), JSON.stringify({ error }), { mode: 0o600 });
      }
      const { report, savedPath } = await ctl.evalControlSession(meta.sessionId, { ...options, save: true });
      const assertions = (c.assertions ?? []).map((expr) => {
        try {
          return { expr, ok: checkAssertion(expr, report) };
        } catch (e) {
          return { expr, ok: false, error: String(e) };
        }
      });
      results.push({
        name: c.name,
        sessionId: meta.sessionId,
        savedPath,
        assertions,
        error,
        ok: !error && assertions.every((a) => a.ok),
      });
    } finally {
      await ctl.stopControlSession(meta.sessionId, { ...options, closeSurface: true });
    }
  }
  return { ok: results.every((r) => r.ok), results };
}
export const runSuiteFile = (file: string, o?: ctl.ClientOptions) =>
  runSuite(JSON.parse(readFileSync(file, 'utf8')), dirname(resolve(file)), o);
