import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import { isDeepStrictEqual } from 'node:util';

const name = Type.String({ pattern: '\\S' });
const positive = Type.Integer({ minimum: 1 });
const limits = {
  script: name,
  pairs: Type.Integer({ minimum: 2 }),
  warmup: Type.Integer({ minimum: 0 }),
  rounds: positive,
};
const pagination = {
  pages: Type.Array(Type.Array(name), { minItems: 2 }),
  retries: Type.Integer({ minimum: 0 }),
};
export const Experiment = Type.Union([
  Type.Object(
    {
      ...limits,
      expected: Type.Object(
        { refs: positive, ax: positive, marked: positive, click: name, readback: name },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...limits,
      operations: Type.Object(
        {
          minSaved: positive,
          targetPercent: Type.Integer({ minimum: 1, maximum: 100 }),
          page: name,
          entry: name,
        },
        { additionalProperties: false },
      ),
      expected: Type.Object(
        { ...pagination, staleBlocked: Type.Literal(true) },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
]);
export type Settings = Static<typeof Experiment>;
const identity = { tree: name, instance: name, build: name, reset: Type.Boolean() };
const Timing = Type.Object({ ...identity, ms: Type.Number({ minimum: 0 }), observed: Type.Unknown() });
const Replay = Type.Object({
  ...identity,
  loadedTree: name,
  entry: name,
  page: name,
  operations: positive,
  observed: Type.Object({ ...pagination, pages: Type.Array(Type.Array(name)), staleBlocked: Type.Boolean() }),
});
const Timings = Type.Array(Type.Tuple([Timing, Timing]));
const Replays = Type.Array(Type.Tuple([Replay, Replay]));
type Verdict =
  | { status: 'unverified' | 'rejected' | 'accepted'; reason: string; p50?: number; p95?: number }
  | { status: 'retained'; reason: string; controlMin: number; candidateMax: number };

export function metric(config: Settings) {
  return 'operations' in config
    ? `每对至少减少 ${config.operations.minSaved} 次 MCP 调用才保留，最终每对较原始基线减少至少 ${config.operations.targetPercent}% · ${config.operations.page} · ${config.operations.entry}`
    : '配对耗时差 P50、P95 双降';
}
export function schedule(config: Settings, control: string, candidate: string) {
  return Array.from({ length: config.warmup + config.pairs }, (_, i) => {
    const index = i - config.warmup;
    return { warmup: index < 0, trees: index % 2 === 0 ? [control, candidate] : [candidate, control] };
  });
}

export function compare(
  config: Settings,
  control: string,
  candidate: string,
  raw: unknown,
  final = false,
): Verdict {
  const invalid = (reason: string): Verdict => ({ status: 'unverified', reason });
  const target = 'operations' in config ? config.operations : undefined;
  const pairs = target
    ? Value.Check(Replays, raw)
      ? raw
      : undefined
    : Value.Check(Timings, raw)
      ? raw
      : undefined;
  if (control === candidate || !pairs || pairs.length !== config.warmup + config.pairs)
    return invalid('树、原始观察或样本数不符');
  const order = schedule(config, control, candidate);
  const identities = new Map<string, { instance: string; build: string; entry?: string }>();
  const differences: number[] = [];
  let regression = false,
    credible = true,
    reaches = true,
    controlMin = Infinity,
    candidateMax = 0;
  for (const [i, pair] of pairs.entries()) {
    for (const [j, sample] of pair.entries()) {
      const { tree, instance, build, reset, observed } = sample;
      if (tree !== order[i].trees[j] || !reset) return invalid('顺序、构建树或复位不符');
      const entry = target && 'entry' in sample ? sample.entry : undefined;
      if (
        target &&
        'loadedTree' in sample &&
        (sample.loadedTree !== tree ||
          sample.page !== target.page ||
          !sample.entry.endsWith('/' + target.entry))
      )
        return invalid('加载树、页面或 MCP 入口不符');
      const prior = identities.get(tree);
      if (prior && (prior.instance !== instance || prior.build !== build || prior.entry !== entry))
        return invalid('浏览器或构建已变化');
      identities.set(tree, { instance, build, entry });
      if (!isDeepStrictEqual(observed, config.expected)) {
        if (tree === control) return invalid('对照行为不符');
        regression = true;
      }
    }
    const [a, b] = pair;
    if (
      a.instance === b.instance ||
      a.build === b.build ||
      (target && 'entry' in a && 'entry' in b && a.entry === b.entry)
    )
      return invalid('实例或构建混用');
    if (order[i].warmup) continue;
    const [before, after] = a.tree === control ? [a, b] : [b, a];
    if (target && 'operations' in before && 'operations' in after) {
      const saved = before.operations - after.operations;
      credible &&= saved >= target.minSaved;
      reaches &&= saved * 100 >= before.operations * target.targetPercent;
      controlMin = Math.min(controlMin, before.operations);
      candidateMax = Math.max(candidateMax, after.operations);
    } else if ('ms' in before && 'ms' in after) differences.push(after.ms - before.ms);
  }
  if (target) {
    if (regression) return { status: 'rejected', reason: '候选行为退化' };
    if (!credible || (final && !reaches))
      return { status: 'rejected', reason: credible ? '未达到最终降幅' : '未达到最小可信改善' };
    return final
      ? { status: 'accepted', reason: '最终降幅达标' }
      : { status: 'retained', reason: '相对当前最佳改善', controlMin, candidateMax };
  }
  differences.sort((a, b) => a - b);
  const rank = (p: number) => differences[Math.ceil(p * differences.length) - 1];
  const p50 = rank(0.5),
    p95 = rank(0.95);
  const accepted = !regression && p50 < 0 && p95 < 0;
  return {
    status: accepted ? 'accepted' : 'rejected',
    reason: regression ? '候选行为退化' : accepted ? '双分位下降' : '未达双降',
    p50,
    p95,
  };
}
