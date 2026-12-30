import { Type, type Static } from "typebox";

export const depthLabels = { auto: '自动', light: '轻量', standard: '标准', deep: '深度' } as const;
export const workflows = ["standard", "bugfix"] as const;
export const adoptionModes = ["poc", "incremental", "full", "watch"] as const;

export type GovernanceTier = "L1" | "L2" | "L3";

export const capabilityGrantSchema = Type.Object(
  {
    writeGlobs: Type.Optional(
      Type.Array(Type.String({ pattern: "\\S" }), {
        minItems: 1,
        description: "允许写入/编辑的相对路径前缀或 glob（如 packages/vortex-bench/**）",
      }),
    ),
    forbiddenPaths: Type.Optional(
      Type.Array(Type.String({ pattern: "\\S" }), {
        minItems: 1,
        description: "显式禁止写入的相对路径前缀或 glob（如 packages/mcp/**）",
      }),
    ),
    allowBash: Type.Optional(Type.Boolean({ description: "是否允许执行 Bash 命令，默认 true" })),
    externalPolicy: Type.Optional(
      Type.Enum(["none", "readonly", "budgeted"] as const, {
        description: "MCP 外发策略：none（禁止）、readonly（仅只读）、budgeted（允许，预算仅作治理预警）",
      }),
    ),
    maxExternalCalls: Type.Optional(Type.Integer({ minimum: 0, description: "外部调用次数约定，不自动计数或拦截" })),
    maxCostUsd: Type.Optional(Type.Number({ minimum: 0, description: "重议时的成本预警阈值（美元），非硬限额" })),
  },
  { additionalProperties: false },
);

export type CapabilityGrant = Static<typeof capabilityGrantSchema>;

export const governanceMetricsSchema = Type.Object(
  {
    replanCount: Type.Optional(Type.Integer({ minimum: 0 })),
    autoReviewCount: Type.Optional(Type.Integer({ minimum: 0 })),
    replanDesignReviewCount: Type.Optional(Type.Integer({ minimum: 0 })),
    totalCostUsd: Type.Optional(Type.Number({ minimum: 0 })),
    budgetWarned: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export type GovernanceMetrics = Static<typeof governanceMetricsSchema>;

const SENSITIVE_PATTERNS: readonly RegExp[] = [
  /(?:^|[/_.-])(?:auth|oauth|login|session|permission|rbac|acl)(?:[/_.-]|$)/i,
  /(?:^|[/_.-])(?:pay|payment|billing|checkout|invoice|price|wallet|ledger)(?:[/_.-]|$)/i,
  /(?:^|[/_.-])(?:migrations?|schema|ddl)(?:[/_.-]|$)/i,
  /(?:^|[/_.-])(?:secrets?|credentials?|keystore|vault|token)(?:[/_.-]|$)/i,
  /(?:^|\/)\.github\//i,
  /(?:^|\/)\.env(?:\.|$)/i,
  /(?:^|\/)(?:deploy|k8s|helm|terraform|infra|factory)\//i,
  /\.sql$/i,
];

export function isSensitivePath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  return SENSITIVE_PATTERNS.some((re) => re.test(normalized));
}

function touchesSensitiveGrantPath(grant?: CapabilityGrant): boolean {
  if (!grant?.writeGlobs?.length) return false;
  return grant.writeGlobs.some((pattern) => {
    const cleaned = pattern.replace(/\*+/g, "").replace(/\/+$/, "");
    return cleaned ? isSensitivePath(cleaned) : false;
  });
}

export function classifyGrant(p: {
  depth: keyof typeof depthLabels;
  workflow?: (typeof workflows)[number];
  charter?: { mode?: (typeof adoptionModes)[number] };
  grantSpec?: CapabilityGrant;
}): {
  tier: GovernanceTier;
  label: string;
} {
  const isSensitive = touchesSensitiveGrantPath(p.grantSpec);
  const isBudgetedExternal = p.grantSpec?.externalPolicy === "budgeted";

  if (p.depth === "deep" || isSensitive || (isBudgetedExternal && p.charter?.mode !== "poc")) {
    return { tier: "L3", label: "L3 生产高危" };
  }
  if (p.depth === "light" || p.charter?.mode === "poc" || p.charter?.mode === "watch") {
    const isBugfixLight = p.workflow === "bugfix" && p.depth === "light";
    const isLight = p.depth === "light";
    return {
      tier: "L1",
      label: isBugfixLight ? "L1 轻量修复" : isLight ? "L1 轻量改动" : "L1 实验/PoC",
    };
  }
  return { tier: "L2", label: "L2 标准研发" };
}

export const bashBoundaryWarning = '路径拦截仅覆盖文件工具，Bash 仍开放';

export function openBashWithPaths(grant?: CapabilityGrant): boolean {
  return Boolean(grant?.writeGlobs?.length || grant?.forbiddenPaths?.length) && grant?.allowBash !== false;
}

export function formatCapabilityGrant(grant?: CapabilityGrant): string {
  if (!grant) return "";
  const parts: string[] = [];
  if (grant.writeGlobs?.length) parts.push(`写入白名单：${grant.writeGlobs.join("、")}`);
  if (grant.forbiddenPaths?.length) parts.push(`禁止路径：${grant.forbiddenPaths.join("、")}`);
  if (grant.allowBash === false) parts.push("Bash：禁止");
  if (openBashWithPaths(grant)) parts.push(`⚠️ ${bashBoundaryWarning}`);
  if (grant.externalPolicy) {
    const extLabel =
      grant.externalPolicy === "none"
        ? "禁止 MCP 外发"
        : grant.externalPolicy === "readonly"
          ? "仅只读 MCP 调用"
          : "允许 MCP 外发，预算仅作治理预警";
    parts.push(`外发策略：${extLabel}`);
  }
  if (grant.maxExternalCalls !== undefined) parts.push(`外部调用约定（不自动计数）：${grant.maxExternalCalls}`);
  if (grant.maxCostUsd !== undefined) parts.push(`重议时预算预警：$${grant.maxCostUsd.toFixed(2)}`);
  return parts.join(" ｜ ");
}
