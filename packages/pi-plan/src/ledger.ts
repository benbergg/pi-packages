export interface ExtractedLedger {
  member: string;
  sources: string[];
  codeRefs: string[];
  risks: string[];
  unverified: string[];
}

export interface ConvergenceAudit {
  missingSources: Array<{ member: string; url: string }>;
  missingCodeFiles: Array<{ member: string; ref: string; file: string }>;
  unaddressedRisks: Array<{ member: string; risk: string }>;
}

const URL_RE = /https?:\/\/[^\s)>"'`，。；、]+/g;
const CODE_REF_RE = /(?:\b(?:packages|src|lib|apps|services|docs|scripts|test|tests)\/[\w./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|java|go|rs|json|md|yaml|yml|sql|html|css))(?::\d+(?:[–-]\d+)?)?/g;

function normalizeUrl(raw: string): string {
  return raw.replace(/[.,;:!?)\]}]+$/, "").trim();
}

function dedupe(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const item = raw.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function extractChecklistSection(text: string): string | undefined {
  const header = text.match(/^(#{2,4})\s*核验清单[^\n]*\r?\n/m);
  if (!header || header.index === undefined) return undefined;
  const level = header[1].length;
  const rest = text.slice(header.index + header[0].length);
  const nextHeadingRe = new RegExp(`^#{1,${level}}\\s`, "m");
  const nextHeading = rest.search(nextHeadingRe);
  return (nextHeading >= 0 ? rest.slice(0, nextHeading) : rest).trim();
}

function parseBulletValues(section: string, labelPattern: RegExp): string[] {
  const out: string[] = [];
  for (const line of section.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("-") && !trimmed.startsWith("*") && !/^\d+\.\s/.test(trimmed)) continue;
    const m = trimmed.match(/^(?:[-*]|\d+\.)\s*(?:\*\*)?([^：:*]+?)(?:\*\*)?[：:]\s*(.+)$/);
    if (!m) continue;
    if (!labelPattern.test(m[1].trim())) continue;
    const val = m[2].trim();
    if (!val || /^(?:无|none|n\/a|-|暂无)$/i.test(val)) continue;
    out.push(val);
  }
  return dedupe(out);
}

export function extractReportLedger(member: string, text: string): ExtractedLedger {
  const checklist = extractChecklistSection(text);
  const urlMatches = [...text.matchAll(URL_RE)].map((m) => normalizeUrl(m[0]));
  const codeMatches = [...text.matchAll(CODE_REF_RE)].map((m) => m[0]);

  const riskLabelRe = /风险|陷阱|误判|阻塞|止损/;
  const unverifiedLabelRe = /未核实|待核实|缺口/;
  let risks = checklist ? parseBulletValues(checklist, riskLabelRe) : [];
  if (!risks.length) {
    // Fallback: extract explicit risk/pitfall bullets outside checklist so structured reports still get audited.
    risks = parseBulletValues(text, /^(?:主要)?(?:风险与陷阱|风险|陷阱|失败模式|误判|阻塞|止损线?)$/).slice(0, 8);
  }
  const unverified = checklist ? parseBulletValues(checklist, unverifiedLabelRe) : [];

  return {
    member,
    sources: dedupe(urlMatches),
    codeRefs: dedupe(codeMatches),
    risks,
    unverified,
  };
}

function fileBasename(ref: string): string {
  const withoutLine = ref.replace(/:\d+(?:[–-]\d+)?$/, "");
  const parts = withoutLine.split("/");
  return parts[parts.length - 1] || withoutLine;
}

export function auditConvergence(
  ledgers: Iterable<ExtractedLedger>,
  targetText: string,
  extraSources?: string[],
): ConvergenceAudit {
  const normalizedTarget = targetText.toLowerCase();
  const extraSet = new Set((extraSources ?? []).map((s) => normalizeUrl(s).toLowerCase()));

  const missingSources: Array<{ member: string; url: string }> = [];
  const seenUrl = new Set<string>();
  const missingCodeFiles: Array<{ member: string; ref: string; file: string }> = [];
  const seenFile = new Set<string>();
  const unaddressedRisks: Array<{ member: string; risk: string }> = [];

  for (const ledger of ledgers) {
    for (const url of ledger.sources) {
      const key = url.toLowerCase();
      if (seenUrl.has(key)) continue;
      if (!normalizedTarget.includes(key) && !extraSet.has(key)) {
        seenUrl.add(key);
        missingSources.push({ member: ledger.member, url });
      }
    }
    for (const ref of ledger.codeRefs) {
      const file = fileBasename(ref);
      const key = file.toLowerCase();
      if (seenFile.has(key)) continue;
      if (!normalizedTarget.includes(key)) {
        seenFile.add(key);
        missingCodeFiles.push({ member: ledger.member, ref, file });
      }
    }
    for (const risk of ledger.risks) {
      // Check if any meaningful code file or 4+ char CJK/identifier token from the risk appears in target
      const refsInRisk = [...risk.matchAll(CODE_REF_RE)].map((m) => fileBasename(m[0]).toLowerCase());
      const matchedByFile = refsInRisk.length > 0 && refsInRisk.some((f) => normalizedTarget.includes(f));
      const matchedBySnippet = risk.length >= 6 && normalizedTarget.includes(risk.slice(0, 8).toLowerCase());
      if (!matchedByFile && !matchedBySnippet) {
        unaddressedRisks.push({ member: ledger.member, risk });
      }
    }
  }

  return { missingSources, missingCodeFiles, unaddressedRisks };
}

export function formatConvergenceAuditWarning(audit: ConvergenceAudit): string {
  const lines: string[] = [];
  if (audit.unaddressedRisks.length) {
    lines.push(
      `- 未在正文中体现的成员上报风险/陷阱：${audit.unaddressedRisks
        .slice(0, 6)
        .map((r) => `[${r.member}] ${r.risk}`)
        .join("；")}`,
    );
  }
  if (audit.missingCodeFiles.length) {
    lines.push(
      `- 未在正文中引用的成员源码证据：${audit.missingCodeFiles
        .slice(0, 8)
        .map((c) => `[${c.member}] ${c.ref}`)
        .join("、")}`,
    );
  }
  if (audit.missingSources.length) {
    lines.push(
      `- 未在正文中收录的一手来源 URL：${audit.missingSources
        .slice(0, 6)
        .map((s) => `[${s.member}] ${s.url}`)
        .join("、")}`,
    );
  }
  if (!lines.length) return "";
  return `\n\n⚠️ 收敛核对提示（非阻塞，请确认是否遗漏关键发现或显式说明驳回理由）：\n${lines.join("\n")}`;
}
