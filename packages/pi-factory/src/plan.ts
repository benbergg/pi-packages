import { Type, type Static, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { Experiment } from './vortex.ts';

const text = Type.String({ pattern: '\\S' });
const names = Type.Array(text, { uniqueItems: true });
const nonempty = Type.Array(text, { minItems: 1, uniqueItems: true });
export const configFile = '.pi/factory.json';
// The project, never the implementation model, supplies the observation and oracle.
export const ContractSchema = Type.Object(
  {
    files: nonempty,
    context: Type.Optional(names),
    probes: Type.Array(
      Type.Object(
        {
          id: text,
          script: text,
          scenario: text,
          before: Type.Unknown(),
          expected: Type.Unknown(),
        },
        { additionalProperties: false },
      ),
      { minItems: 1 },
    ),
    manual: Type.Optional(names),
    vortex: Type.Optional(Experiment),
    budget: Type.Integer({ minimum: 1, maximum: 20 }),
  },
  { additionalProperties: false },
);
export type Contract = Static<typeof ContractSchema>;

const Design = Type.Object({
  subject: text,
  behavior: text,
  design: text,
  questions: names,
  steps: Type.Array(
    Type.Object({
      id: text,
      goal: text,
      files: nonempty,
      dependsOn: names,
      checks: nonempty,
      done: text,
    }),
    { minItems: 1 },
  ),
});
export type Plan = Static<typeof Design>;
const Critique = Type.Object({ omissions: names, questions: names });
const Edits = Type.Object({
  edits: Type.Array(
    Type.Object({
      path: text,
      oldText: Type.String(),
      newText: Type.String(),
    }),
    { minItems: 1 },
  ),
});
export type Edit = Static<typeof Edits>['edits'][number];
const Review = Type.Object({
  findings: Type.Array(Type.Object({ check: text, trigger: text, consequence: text })),
});
export type Role = 'design' | 'challenge' | 'implement' | 'review';
export type Ask = (role: Role, prompt: string) => Promise<string>;

export function decode<T extends TSchema>(schema: T, raw: string): Static<T> {
  const value: unknown = JSON.parse(raw.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/, '$1'));
  if (!Value.Check(schema, value))
    throw new Error(`结构化结果无效：${JSON.stringify(Value.Errors(schema, value)).slice(0, 400)}`);
  return value;
}

export function order(plan: Plan, contract?: Contract) {
  if (contract?.vortex && plan.steps.length !== 1) throw new Error('有界实验只允许一个优化步骤');
  const ids = new Set(plan.steps.map((step) => step.id));
  if (ids.size !== plan.steps.length) throw new Error('任务编号重复');
  const covered = new Set<string>();
  const done = new Set<string>();
  const sorted: Plan['steps'] = [];
  while (done.size !== ids.size) {
    const step = plan.steps.find((s) => !done.has(s.id) && s.dependsOn.every((id) => done.has(id)));
    if (!step) throw new Error('计划包含循环或不存在的依赖');
    if (contract) {
      for (const path of step.files)
        if (!contract.files.includes(path)) throw new Error(`未授权文件：${path}`);
      for (const id of step.checks) {
        if (!contract.probes.some((p) => p.id === id)) throw new Error(`未配置独立检查：${id}`);
        covered.add(id);
      }
    }
    done.add(step.id);
    sorted.push(step);
  }
  for (const p of contract?.probes ?? []) if (!covered.has(p.id)) throw new Error(`计划漏验 ${p.id}`);
  return sorted;
}

export async function draft(ask: Ask, goal: string, sources: string, contract?: Contract) {
  const facts = JSON.stringify({
    goal,
    contract,
    sources,
    ...(contract?.vortex
      ? {
          experiment:
            '优化任务只用一个实施步骤，必须保留所有功能观察值。以配对耗时 P50、P95 同降为目标，受控运行器负责实验。',
        }
      : {}),
  });
  const shape = `输出单个 JSON：{"subject":"中文提交摘要（不含前缀）","behavior":"以具体输入说明前后结果和关键反例","design":"Markdown SDD：现状证据、根因、设计决策、从入口到输出的机制、异常与兼容、取舍","questions":[],"steps":[{"id":"T1","goal":"具体行为","files":["待改文件"],"dependsOn":[],"checks":["检查ID"],"done":"可验证完成条件"}]}。behavior 限 90 字，只解释关键差异，design 限 500 字。若有 contract，只有列出的 probes 是本轮自动执行依据，done 只引用这些检查，不能承诺临时脚本、未登记的用例或手工步骤。发现需求无法由这些检查验证时放入 questions。严格使用 files 与 probes.id，覆盖每个检查，一次能验证的修复只拆一个任务。无 contract 时仅规划，给出建议检查。业务歧义写入 questions，展示同一输入下两种不同结果；不要把建议说成事实。`;
  let feedback = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const plan = decode(Design, await ask('design', `${shape}\n原始材料：${facts}\n${feedback}`));
    const audit = decode(
      Critique,
      await ask(
        'challenge',
        `独立反向审查。对照原始要求检查是否漏掉明确要求、现有判据与设计相互矛盾、可达歧义未澄清，或计划承诺了无法执行的验收。只报直接违反本轮契约的具体遗漏，给出依据。补充边界样本建议、推测的错误实现和扩大测试覆盖本身不属于遗漏。可自行修订的问题写 omissions，真正需要人选择的歧义写 questions。只输出 JSON {"omissions":[],"questions":[]}。\n${facts}\n候选：${JSON.stringify(plan)}`,
      ),
    );
    let issue = '';
    try {
      order(plan, contract);
    } catch (error) {
      issue = String(error);
    }
    const omissions = [...audit.omissions, ...(issue ? [issue] : [])];
    if (omissions.length && !attempt) {
      feedback = `修订以下问题：${JSON.stringify(omissions)}。原稿：${JSON.stringify(plan)}`;
      continue;
    }
    plan.questions = [...new Set([...plan.questions, ...audit.questions])];
    return { plan, omissions };
  }
  throw new Error('设计未完成');
}

export async function propose(ask: Ask, task: Plan['steps'][number], input: object) {
  const { edits } = decode(
    Edits,
    await ask(
      'implement',
      `只修改当前任务所列源码。返回 JSON {"edits":[{"path":"相对路径","oldText":"原文中唯一的精确片段","newText":"替换文本"}]}。新建文件时 oldText 才可为空。按顺序应用，保留缩进。禁止修改检查、伪造输出或仅对样本硬编码。\n${JSON.stringify({ task, ...input })}`,
    ),
  );
  if (edits.some((e) => !task.files.includes(e.path))) throw new Error('补丁超出任务范围');
  return edits;
}

export async function inspect(ask: Ask, input: object) {
  return decode(
    Review,
    await ask(
      'review',
      `独立检查候选差异与真实证据，查找违反获批行为的可达反例。不要风格建议或假设性问题。只返回 JSON {"findings":[{"check":"关联的检查ID","trigger":"实际触发条件","consequence":"违反约定的具体后果"}]}。无发现返回 {"findings":[]}。\n${JSON.stringify(input)}`,
    ),
  );
}
