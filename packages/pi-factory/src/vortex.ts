import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import { isDeepStrictEqual } from 'node:util';

const name = Type.String({ pattern: '\\S' });
const positive = Type.Integer({ minimum: 1 });
export const Experiment = Type.Object(
  {
    script: name,
    pairs: Type.Integer({ minimum: 2 }),
    warmup: Type.Integer({ minimum: 0 }),
    rounds: positive,
    expected: Type.Object(
      { refs: positive, ax: positive, marked: positive, click: name, readback: name },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
export type Settings = Static<typeof Experiment>;
const Sample = Type.Object({
  tree: name,
  instance: name,
  build: name,
  reset: Type.Boolean(),
  ms: Type.Number({ minimum: 0 }),
  observed: Type.Unknown(),
});
const Pair = Type.Tuple([Sample, Sample]);
const Run = Type.Array(Pair);
type Verdict = { status: 'unverified' | 'rejected' | 'accepted'; reason: string; p50?: number; p95?: number };

export function schedule(config: Settings, control: string, candidate: string) {
  return Array.from({ length: config.warmup + config.pairs }, (_, i) => {
    const index = i - config.warmup;
    return { warmup: index < 0, trees: index % 2 === 0 ? [control, candidate] : [candidate, control] };
  });
}

export function compare(config: Settings, control: string, candidate: string, raw: unknown): Verdict {
  const invalid = (reason: string): Verdict => ({ status: 'unverified', reason });
  if (control === candidate || !Value.Check(Run, raw) || raw.length !== config.warmup + config.pairs)
    return invalid('树或样本数不符');
  const order = schedule(config, control, candidate);
  const identities = new Map<string, { instance: string; build: string }>();
  const differences: number[] = [];
  let regression = false;
  for (const [i, pair] of raw.entries()) {
    for (const [j, sample] of pair.entries()) {
      const { tree, instance, build, reset, observed } = sample;
      if (tree !== order[i].trees[j] || !reset) return invalid('顺序、构建树或复位不符');
      const prior = identities.get(tree);
      if (prior && (prior.instance !== instance || prior.build !== build))
        return invalid('浏览器或构建已变化');
      identities.set(tree, { instance, build });
      if (!isDeepStrictEqual(observed, config.expected)) {
        if (tree === control) return invalid('对照行为不符');
        regression = true;
      }
    }
    const [a, b] = pair;
    if (a.instance === b.instance || a.build === b.build) return invalid('实例或构建混用');
    if (!order[i].warmup) differences.push(a.tree === control ? b.ms - a.ms : a.ms - b.ms);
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
