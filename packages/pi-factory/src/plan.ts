import { Type, type Static, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { Experiment, metric } from './vortex.ts';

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
type ProjectContract = Static<typeof ContractSchema>;
type ProjectProbe = ProjectContract['probes'][number];
export type Probe =
  | ProjectProbe
  | (ProjectProbe & { test: string })
  | (Omit<ProjectProbe, 'script'> & { source: string });
export type Contract = Omit<ProjectContract, 'probes'> & { probes: Probe[] };

const proposedCheck = Type.Union([
  Type.Object(
    { id: text, script: text, test: text, actual: Type.Unknown(), expected: Type.Unknown() },
    { additionalProperties: false },
  ),
  Type.Object(
    { id: text, source: text, before: Type.Unknown(), expected: Type.Unknown() },
    { additionalProperties: false },
  ),
]);

export function projectInputs(c: Contract) {
  return [
    ...c.files,
    ...(c.context ?? []),
    ...c.probes.flatMap((p) => ('script' in p ? [p.script] : [])),
    ...(c.vortex ? [c.vortex.script] : []),
  ];
}

export function inferredContract(
  files: string[],
  evidence: string[],
  checks: Static<typeof proposedCheck>[],
  budget: number,
): Contract {
  const ids = new Set<string>();
  const probes = checks.map((c): Probe => {
    if (ids.has(c.id)) throw new Error(`检查编号重复：${c.id}`);
    ids.add(c.id);
    if ('source' in c) return { ...c, scenario: '独立 Node 检查' };
    if (!evidence.includes(c.script)) throw new Error(`未取证的测试文件：${c.script}`);
    if (files.includes(c.script)) throw new Error(`检查文件不能同时可写：${c.script}`);
    return {
      id: c.id,
      script: c.script,
      test: c.test,
      scenario: `node:test · ${c.test}`,
      before: { status: 'fail', actual: c.actual, expected: c.expected },
      expected: { status: 'pass' },
    };
  });
  return { files, context: evidence.filter((p) => !files.includes(p)), probes, budget };
}

const Design = Type.Object({
  checks: Type.Optional(Type.Array(proposedCheck, { minItems: 1 })),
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
export const ResearchAudit = Type.Object({
  omissions: names,
  questions: names,
  evidenceRequests: names,
  dispute: Type.Optional(
    Type.Union([
      Type.Literal('事实'),
      Type.Literal('技术路线'),
      Type.Literal('优先级'),
      Type.Literal('风险'),
    ]),
  ),
  reassess: Type.Optional(
    Type.Array(Type.Union([Type.Literal('A'), Type.Literal('B')]), { uniqueItems: true }),
  ),
});
export const Research = Type.Object(
  {
    kind: Type.Literal('research'),
    summary: text,
    candidates: Type.Array(
      Type.Object(
        { proposal: text, evidence: nonempty, tradeoff: text, verification: text },
        { additionalProperties: false },
      ),
    ),
    missingEvidence: names,
    nextActions: names,
  },
  { additionalProperties: false },
);
export const RuledOut = Type.Array(Type.Object({
  route: text, reason: text, evidence: nonempty,
}, { additionalProperties: false }), { uniqueItems: true });
export const ResearchCandidate = Type.Object({
  kind: Type.Literal('finish'), targets: nonempty,
  coverage: Type.Array(Type.Object({
    target: text,
    status: Type.Union([Type.Literal('verified'), Type.Literal('limited'), Type.Literal('open')]),
    finding: text, evidence: names,
  }), { minItems: 1 }),
  result: Research, invariants: names,
  // 与候选逐项对应，不让模型重复生成建议和验证文本。
  mapping: Type.Array(Type.Object({ targets: nonempty, metric: text })),
  ruledOut: RuledOut,
}, { additionalProperties: false });
export interface ResearchHandoff {
  decisions: { proposal: string; targets: string[]; evidence: string[] }[];
  invariants: string[];
  ruledOut: Static<typeof RuledOut>;
  verificationSpecs: { proposal: string; method: string; metric: string }[];
}
export type ResearchResult = Static<typeof Research> & { handoff?: ResearchHandoff };
export type Purpose = 'research' | 'delivery';
export type Checkpoint = { round: number; candidate?: Plan | ResearchResult; feedback?: string };
export type Study = { result: ResearchResult; audit: Static<typeof ResearchAudit> };
export type DraftOptions = {
  intent: Purpose;
  paths: string[];
  checkpoint: Checkpoint;
  save: () => void;
  remaining: () => number;
  event: (message: string) => void;
};
const expert = Type.Object({ model: text, focus: text });
export const RouteSchema = Type.Union([
  Type.Object({ kind: Type.Literal('unresolved'), missing: text }),
  Type.Object({
    kind: Type.Literal('selected'),
    repoId: text,
    intent: Type.Union([Type.Literal('research'), Type.Literal('delivery')]),
    primary: expert,
    second: Type.Optional(expert),
    reason: text,
  }),
]);
export type Selection = Extract<Static<typeof RouteSchema>, { kind: 'selected' }>;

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

type Planned = { plan: Plan; omissions: string[] };
export function draft(
  ask: Ask,
  goal: string,
  sources: string,
  contract?: Contract,
  reports?: import('./experts.ts').Reports,
): Promise<Planned>;
export function draft(
  ask: Ask,
  goal: string,
  sources: string,
  contract: Contract | undefined,
  reports: import('./experts.ts').Reports | undefined,
  options: DraftOptions,
): Promise<Planned | Study>;
export async function draft(
  ask: Ask,
  goal: string,
  sources: string,
  contract?: Contract,
  reports?: import('./experts.ts').Reports,
  options?: DraftOptions,
): Promise<Planned | Study> {
  const facts = JSON.stringify({
    goal,
    contract,
    sources,
    ...(reports
      ? {
          reports,
          decision: `专家意见只是候选，按源码核实，不靠投票。排除损害完整性、越权、不可验证方案。在${options?.intent === 'research' ? '研究结论' : '方案'}中写明推荐、未选理由、技术增量、成本和回退，未证实的收益标注假设。`,
        }
      : {}),
    ...(contract?.vortex
      ? {
          experiment: `优化任务只用一个实施步骤，必须保留所有功能观察值。${metric(contract.vortex)}，受控运行器负责实验。`,
        }
      : {}),
  });
  const shape = `输出单个 JSON：{"subject":"中文提交摘要（不含前缀）","behavior":"以具体输入说明前后结果和关键反例","design":"Markdown SDD：现状证据、根因、设计决策、从入口到输出的机制、异常与兼容、取舍","questions":[],"steps":[{"id":"T1","goal":"具体行为","files":["待改文件"],"dependsOn":[],"checks":["检查ID"],"done":"可验证完成条件"}]}。behavior 限 90 字，只解释关键差异，design 限 500 字。若有 contract，只有列出的 probes 是本轮自动执行依据，done 只引用这些检查，不能承诺临时脚本、未登记的用例或手工步骤。发现需求无法由这些检查验证时放入 questions。严格使用 files 与 probes.id，覆盖每个检查，一次能验证的修复只拆一个任务。业务歧义写入 questions，展示同一输入下两种不同结果；可选的新增测试和后续改进放在 design，不要列为阻塞问题。`;
  const guidance = contract
    ? ''
    : `\n无 contract 时在本次规划中给出可供用户审批的顶层 checks 数组，与 steps[].checks 的 ID 对应。优先选择已读取的 Node 测试，格式 {"id":"sum","script":"test/calc.test.mjs","test":"精确用例名","actual":-1,"expected":3}，actual/expected 是基线失败断言的实值和期望，候选须通过。否则起草独立检查 {"id":"sum","source":"完整 Node ESM 源码","before":-1,"expected":3}。脚本存放在仓外，cwd 为受测项目，使用 process.cwd() 定位产品，在 stdout 输出单个完整 JSON 观察值。不得自造观察、修改产品或判据、访问网络。不能可靠判断则不提供 checks，写明缺口。只允许修改已读产品文件，测试不能同时可写。`;
  const research = `只输出 JSON {"kind":"research","summary":"直接给出本轮优先级、采纳与暂缓理由、专家分歧和裁决；未核实方向单独标注，不作为已确认建议","candidates":[{"proposal":"场景、影响与机制","evidence":["实际已读文件相对路径"],"tradeoff":"成本、兼容影响，区分事实与假设","verification":"比较条件、指标和判定方式"}],"missingEvidence":[],"nextActions":[]}。缺少证据时写出具体缺口和下一步，不编造收益、执行步骤或检查。没有可支持的方向时 candidates 为空。有证据时允许建议暂不实施。`;
  const instruction =
    options?.intent === 'research'
      ? research
      : `${shape}${guidance}${options ? '\n若缺证无法安全形成计划，改为研究结果：' + research : ''}`;
  const state: Checkpoint = options?.checkpoint ?? { round: 0 };
  const save = () => options?.save();
  while (state.candidate || state.round < 2) {
    if (!state.candidate) {
      if (options && options.remaining() < 2) throw new Error('综合与反查额度不足：还需 2 次');
      const raw = await ask('design', `${instruction}\n原始材料：${facts}\n${state.feedback ?? ''}`);
      state.round++;
      try {
        const data = decode(Type.Unknown(), raw);
        if (
          options &&
          (options.intent === 'research' || (data && typeof data === 'object' && 'kind' in data))
        ) {
          const r = decode(Research, raw);
          if (!r.candidates.length && (!r.missingEvidence.length || !r.nextActions.length))
            throw new Error('缺少候选时须说明 missingEvidence 和 nextActions');
          for (const c of r.candidates)
            for (const path of c.evidence)
              if (!options.paths.includes(path)) throw new Error('evidence 只能引用实际读取的文件');
          state.candidate = r;
        } else state.candidate = decode(Design, raw);
      } catch (e) {
        const reason = e instanceof SyntaxError ? 'JSON 语法错误' : String(e);
        state.feedback = `纠正返回结构：${reason}。按指定分支返回，不得虚构步骤。`;
        save();
        options?.event('综合结构不合格 · 第 ' + state.round + ' 轮');
        if (state.round >= 2) throw new Error('两轮综合均未形成有效结果，请补充目标或调整材料后再设计');
        continue;
      }
      save();
    }
    const plan = state.candidate;
    if ('kind' in plan) {
      const audit = decode(
        ResearchAudit,
        await ask(
          'challenge',
          `独立研究反查。对照事实核实结论、取舍、成本与验证条件。只输出 JSON {"omissions":[],"questions":[],"evidenceRequests":[]}。omissions 只列可依据现有材料修正的遗漏或虚假收益；questions 只列用户必须决定的业务取舍；evidenceRequests 只列能通过获准源码查明且改变决策的问题。缺运行数据仅作为研究限制，不请求搜索。按优先级列出能改变决策的关键实现路径或搜索词，不做全仓愿望清单。${options?.intent === 'research' && reports ? '如需补证，附加 reassess 数组，仅列结论可能被新证据推翻的专家代号 A 或 B，无需重评填 []。仅当两份独立提案在同一决策上有实质冲突、仅靠材料不能裁决且尚未质疑时，附加 dispute 字段，值限于事实、技术路线、优先级、风险之一。不同侧重点不是冲突，无冲突省略该字段。' : ''}\n${facts}\n候选：${JSON.stringify(plan)}`,
        ),
      );
      if (
        !audit.questions.length &&
        !audit.evidenceRequests.length &&
        audit.omissions.length &&
        !audit.dispute &&
        state.round < 2 &&
        (options?.remaining() ?? Infinity) >= 2
      ) {
        state.feedback = `修订 ${JSON.stringify(audit.omissions)}，原稿 ${JSON.stringify(plan)}`;
        delete state.candidate;
        save();
        continue;
      }
      return { result: plan, audit };
    }
    const audit = decode(
      Critique,
      await ask(
        'challenge',
        `独立反向审查。对照原始要求检查是否漏掉明确要求、现有判据与设计相互矛盾、可达歧义未澄清，或计划承诺了无法执行的验收。只报直接违反本轮契约的具体遗漏，给出依据。补充边界样本建议、推测的错误实现和扩大测试覆盖本身不属于遗漏。可自行修订的问题写 omissions，仅真正需要人选择的业务歧义写 questions，不询问是否允许后续扩充测试。只输出 JSON {"omissions":[],"questions":[]}。\n${facts}\n候选：${JSON.stringify(plan)}`,
      ),
    );
    let issue = '';
    try {
      order(plan, contract);
    } catch (error) {
      issue = String(error);
    }
    const omissions = [...audit.omissions, ...(issue ? [issue] : [])];
    if (omissions.length && state.round < 2) {
      state.feedback = `修订以下问题：${JSON.stringify(omissions)}。原稿：${JSON.stringify(plan)}`;
      delete state.candidate;
      save();
      continue;
    }
    plan.questions = [...new Set([...plan.questions, ...audit.questions])];
    return { plan, omissions };
  }
  throw new Error('本轮综合次数已用完，请补充目标或调整材料后再设计');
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
