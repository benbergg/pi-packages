import fs from "node:fs";
import path from "node:path";
import { parseFrontmatter } from "./frontmatter.mjs";
import { normalizePosix, parseScope } from "./entry.mjs";
import { AUTO_INDEX_END, AUTO_INDEX_START } from "./moc.mjs";
import { resolveLinkTarget } from "./query.mjs";
import { loadUsageFeedback } from "./usage.mjs";

function stripAutoIndexAndFences(body) {
  let s = String(body || "").replace(/\r\n/g, "\n");
  const start = s.indexOf(AUTO_INDEX_START);
  const end = s.indexOf(AUTO_INDEX_END);
  if (start !== -1 && end !== -1 && end > start) {
    s = s.slice(0, start) + "\n" + s.slice(end + AUTO_INDEX_END.length);
  }
  // Remove fenced code blocks
  s = s.replace(/```[\s\S]*?```/g, " ").replace(/~~~[\s\S]*?~~~/g, " ");
  // Remove existing wikilinks so already-linked titles aren't re-flagged
  s = s.replace(/!?\[\[[^\]]+\]\]/g, " ");
  return s;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsTerm(text, term, { stripInlineCode = false } = {}) {
  const hay = stripInlineCode ? text.replace(/`[^`]*`/g, " ") : text;
  const clean = String(term || "").trim();
  if (!clean) return false;
  if (/^[A-Za-z0-9._-]+$/.test(clean)) {
    const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(clean)}(?![A-Za-z0-9_])`, "i");
    return re.test(hay);
  }
  return hay.toLowerCase().includes(clean.toLowerCase());
}

function normalizeLiteralPathForCompare(rawPath, scope) {
  if (!rawPath || rawPath.includes("*") || rawPath.includes("?")) return null;
  const s = normalizePosix(rawPath);
  if (s.includes(":") && !s.startsWith("/")) return s.toLowerCase();
  const ps = parseScope(scope);
  if (ps?.kind === "repo") return `${ps.name}:${s}`.toLowerCase();
  return s.toLowerCase();
}

/**
 * Compute Karpathy-style semantic graph health hints purely from the local index + minimal reads:
 * 1. contradictionCandidates: pairs of active pages sharing entities/paths for LLM contradiction review
 * 2. missingCrossReferences: unlinked mentions of other pages' titles/aliases/unique entities
 * 3. missingSynthesisPages: cross-repo shared entities or coupled repo clusters lacking domain:* synthesis
 * 4. knowledgeGaps: unprocessed raw sources, cardless depends_on repos, overview-only primary repos
 */
export function analyzeWikiGraph(loadedLibs, { scope = null, limit = 20 } = {}) {
  const all = [];
  for (const libObj of loadedLibs) {
    for (const [relPath, entry] of Object.entries(libObj.index.entries || {})) {
      all.push({ libObj, lib: libObj.libKind, relPath, entry });
    }
  }

  const activeAll = all.filter((item) => item.entry.status === "active");
  const scopedActive = scope
    ? activeAll.filter((item) => item.entry.scope === scope)
    : activeAll;
  const activeRegular = scopedActive.filter((item) => item.entry.type !== "overview");

  // 1. Contradiction candidates (pairs sharing >= 1 entity or literal code path)
  const contradictionCandidates = [];
  const pairSeen = new Set();
  const entityOwners = new Map(); // lowerEntity -> item[]
  const pathOwners = new Map(); // normalizedPath -> item[]

  for (const item of activeRegular) {
    for (const ent of item.entry.entities || []) {
      const k = ent.toLowerCase();
      if (!entityOwners.has(k)) entityOwners.set(k, []);
      entityOwners.get(k).push(item);
    }
    for (const p of item.entry.paths || []) {
      const norm = normalizeLiteralPathForCompare(p, item.entry.scope);
      if (!norm) continue;
      if (!pathOwners.has(norm)) pathOwners.set(norm, []);
      pathOwners.get(norm).push(item);
    }
  }

  const pairDetails = new Map(); // "libA:pathA||libB:pathB" -> { a, b, sharedEntities, sharedPaths }
  const addPairEvidence = (a, b, kind, value) => {
    const kA = `${a.lib}:${a.relPath}`;
    const kB = `${b.lib}:${b.relPath}`;
    if (kA === kB) return;
    const [first, second] = kA < kB ? [a, b] : [b, a];
    const key = kA < kB ? `${kA}||${kB}` : `${kB}||${kA}`;
    if (!pairDetails.has(key)) {
      pairDetails.set(key, {
        a: first,
        b: second,
        sharedEntities: new Set(),
        sharedPaths: new Set(),
      });
    }
    const rec = pairDetails.get(key);
    if (kind === "entity") rec.sharedEntities.add(value);
    else rec.sharedPaths.add(value);
  };

  for (const [ent, owners] of entityOwners.entries()) {
    if (owners.length < 2 || owners.length > 25) continue;
    for (let i = 0; i < owners.length; i++) {
      for (let j = i + 1; j < owners.length; j++) {
        addPairEvidence(owners[i], owners[j], "entity", ent);
      }
    }
  }

  for (const [normPath, owners] of pathOwners.entries()) {
    if (owners.length < 2 || owners.length > 25) continue;
    for (let i = 0; i < owners.length; i++) {
      for (let j = i + 1; j < owners.length; j++) {
        addPairEvidence(owners[i], owners[j], "path", normPath);
      }
    }
  }

  for (const [key, rec] of pairDetails.entries()) {
    if (pairSeen.has(key)) continue;
    pairSeen.add(key);
    const sharedEntities = [...rec.sharedEntities];
    const sharedPaths = [...rec.sharedPaths];
    const dateDiff = rec.a.entry.updated && rec.b.entry.updated && rec.a.entry.updated !== rec.b.entry.updated ? 1 : 0;
    const score = sharedEntities.length * 3 + sharedPaths.length * 3 + dateDiff;
    contradictionCandidates.push({
      pathA: rec.a.relPath,
      titleA: rec.a.entry.title,
      updatedA: rec.a.entry.updated,
      pathB: rec.b.relPath,
      titleB: rec.b.entry.title,
      updatedB: rec.b.entry.updated,
      sharedEntities,
      sharedPaths,
      score,
      reason: `共享 ${[
        sharedEntities.length ? `实体(${sharedEntities.slice(0, 3).join(", ")})` : "",
        sharedPaths.length ? `代码路径(${sharedPaths.slice(0, 2).join(", ")})` : "",
      ].filter(Boolean).join(" & ")}，建议核查两篇结论是否存在口径冲突`,
    });
  }
  contradictionCandidates.sort((a, b) => b.score - a.score || a.pathA.localeCompare(b.pathA));

  // 2. Missing cross-references (unlinked mentions of another active entry's title/alias/unique entity)
  const uniqueEntityTarget = new Map(); // lowerEntity -> item (only when owned by 1 non-overview entry)
  const regularEntityCounts = new Map();
  for (const item of activeAll) {
    if (item.entry.type === "overview") continue;
    for (const ent of item.entry.entities || []) {
      const k = ent.toLowerCase();
      if (ent.length < 5) continue;
      regularEntityCounts.set(k, (regularEntityCounts.get(k) || 0) + 1);
      if (regularEntityCounts.get(k) === 1) uniqueEntityTarget.set(k, { item, raw: ent });
      else uniqueEntityTarget.delete(k);
    }
  }

  const matchTargets = [];
  for (const item of activeAll) {
    const terms = [];
    const title = String(item.entry.title || "").trim();
    // Skip generic repo overview titles like "foo 项目概览" unless bare repo name is >= 5 chars
    if (item.entry.type === "overview") {
      const ps = parseScope(item.entry.scope);
      if (ps?.name && ps.name.length >= 5) {
        terms.push({ term: ps.name, kind: "repo_overview", stripInlineCode: false });
      }
    } else if (title.length >= 4) {
      terms.push({ term: title, kind: "title", stripInlineCode: true });
    }
    for (const al of item.entry.aliases || []) {
      const clean = String(al || "").trim();
      if (clean.length >= 4) {
        terms.push({ term: clean, kind: "alias", stripInlineCode: true });
      }
    }
    matchTargets.push({ item, terms });
  }
  for (const { item, raw } of uniqueEntityTarget.values()) {
    const holder = matchTargets.find((m) => m.item === item);
    if (holder) {
      holder.terms.push({ term: raw, kind: "unique_entity", stripInlineCode: false });
    }
  }

  const missingCrossReferences = [];
  const MAX_SOURCES_TO_SCAN = 120;
  for (const src of scopedActive.slice(0, MAX_SOURCES_TO_SCAN)) {
    const absPath = path.join(src.libObj.rootDir, src.relPath);
    if (!fs.existsSync(absPath)) continue;
    let body;
    try {
      const parsed = parseFrontmatter(fs.readFileSync(absPath, "utf8"));
      body = stripAutoIndexAndFences(parsed.body);
    } catch {
      continue;
    }
    if (!body.trim()) continue;

    // Collect targets already linked by src
    const alreadyLinked = new Set([`${src.lib}:${src.relPath}`]);
    const rawLinks = src.entry.rawLinks?.length ? src.entry.rawLinks : src.entry.links || [];
    for (const rawRef of rawLinks) {
      const resolved = resolveLinkTarget(
        rawRef,
        { lib: src.lib, scope: src.entry.scope, repos: src.entry.repos },
        loadedLibs
      );
      if (resolved.status === "found") {
        alreadyLinked.add(`${resolved.target.lib}:${resolved.target.relPath}`);
      }
    }

    let addedForSrc = 0;
    for (const { item: target, terms } of matchTargets) {
      if (addedForSrc >= 3) break;
      const targetKey = `${target.lib}:${target.relPath}`;
      if (alreadyLinked.has(targetKey)) continue;
      // Avoid suggesting link from a repo's own regular doc to its own _overview.md (redundant)
      if (target.entry.type === "overview" && target.entry.scope === src.entry.scope) continue;

      for (const t of terms) {
        if (containsTerm(body, t.term, { stripInlineCode: t.stripInlineCode })) {
          const noExt = target.relPath.replace(/\.md$/, "");
          missingCrossReferences.push({
            fromPath: src.relPath,
            fromTitle: src.entry.title,
            targetPath: target.relPath,
            targetTitle: target.entry.title,
            matchedTerm: t.term,
            matchKind: t.kind,
            suggestedWikilink: `[[${noExt}|${target.entry.title}]]`,
          });
          alreadyLinked.add(targetKey);
          addedForSrc++;
          break;
        }
      }
    }
    if (missingCrossReferences.length >= limit * 2) break;
  }

  // 3. Missing synthesis / cross-repo domain pages
  const missingSynthesisPages = [];
  const domainEntries = activeAll.filter((i) => i.entry.scope.startsWith("domain:"));
  const domainEntitySet = new Set();
  const domainRepoPairs = new Set();
  for (const d of domainEntries) {
    for (const ent of d.entry.entities || []) domainEntitySet.add(ent.toLowerCase());
    const repos = (d.entry.repos || []).map((r) => r.toLowerCase()).sort();
    for (let i = 0; i < repos.length; i++) {
      for (let j = i + 1; j < repos.length; j++) {
        domainRepoPairs.add(`${repos[i]}::${repos[j]}`);
      }
    }
  }

  // 3a. Entities shared across >= 2 distinct repos without a domain:* page
  const entityToRepos = new Map(); // lowerEntity -> { raw, repos: Set<string>, paths: Set<string> }
  for (const item of activeAll) {
    const ps = parseScope(item.entry.scope);
    if (ps?.kind !== "repo") continue;
    for (const ent of item.entry.entities || []) {
      const k = ent.toLowerCase();
      if (!entityToRepos.has(k)) {
        entityToRepos.set(k, { raw: ent, repos: new Set(), paths: new Set() });
      }
      const rec = entityToRepos.get(k);
      rec.repos.add(ps.name);
      rec.paths.add(item.relPath);
    }
  }
  for (const [k, rec] of entityToRepos.entries()) {
    if (rec.repos.size >= 2 && !domainEntitySet.has(k)) {
      const reposArr = [...rec.repos].sort();
      missingSynthesisPages.push({
        kind: "cross_repo_entity",
        entity: rec.raw,
        repos: reposArr,
        paths: [...rec.paths].sort(),
        suggestion: `实体 '${rec.raw}' 被 ${reposArr.length} 个仓库共享（${reposArr.join(", ")}）但无 domains/ 契约或合成页，建议沉淀跨仓主题页`,
      });
    }
  }

  // 3b. Coupled documented repos connected via depends_on with no domain:* page covering them
  const documentedRepos = new Set();
  const repoOverviews = activeAll.filter((i) => i.entry.type === "overview" && i.entry.scope.startsWith("repo:"));
  for (const ov of repoOverviews) {
    documentedRepos.add(ov.entry.scope.slice(5).toLowerCase());
  }
  const hubCouplings = new Map(); // repoName -> Set<depRepo>
  for (const ov of repoOverviews) {
    const selfRepo = ov.entry.scope.slice(5);
    for (const rawDep of ov.entry.dependsOn || []) {
      const depRepo = String(rawDep || "").split("/")[0].trim();
      if (!depRepo || depRepo.toLowerCase() === selfRepo.toLowerCase()) continue;
      if (!documentedRepos.has(depRepo.toLowerCase())) continue;
      const pairKey = [selfRepo.toLowerCase(), depRepo.toLowerCase()].sort().join("::");
      if (domainRepoPairs.has(pairKey)) continue;
      if (!hubCouplings.has(selfRepo)) hubCouplings.set(selfRepo, new Set());
      hubCouplings.get(selfRepo).add(depRepo);
    }
  }
  for (const [repoName, deps] of hubCouplings.entries()) {
    if (deps.size >= 2) {
      const depList = [...deps].sort();
      missingSynthesisPages.push({
        kind: "coupled_repo_cluster",
        repos: [repoName, ...depList],
        suggestion: `'${repoName}' 依赖 ${depList.length} 个已建档上游仓（${depList.join(", ")}）但尚无跨仓 domains/ 链路设计页，建议按业务域合成端到端链路`,
      });
    }
  }

  // 3c. Trash-bucket `domain:shared` entries that should be migrated to a real coarse-grained business domain
  const sharedBucketEntries = activeAll.filter((i) => i.entry.scope === "domain:shared");
  if (sharedBucketEntries.length > 0) {
    missingSynthesisPages.push({
      kind: "shared_bucket_domain",
      paths: sharedBucketEntries.map((i) => i.relPath).sort(),
      count: sharedBucketEntries.length,
      suggestion: `发现 ${sharedBucketEntries.length} 篇条目落在兜底域 'domain:shared'（${sharedBucketEntries.slice(0, 3).map((i) => i.relPath).join(", ")}），建议归位到具体业务域 domains/<业务域>/`,
    });
  }

  // 3d. Scopes with >= 2 active incidents lacking a covering design/reference business-mechanism guide
  const incidentsByScope = new Map(); // scope -> item[]
  const guidesByScope = new Map(); // scope -> Set<lowerEntityOrModule>
  for (const item of activeAll) {
    if (item.entry.type === "incident") {
      if (!incidentsByScope.has(item.entry.scope)) incidentsByScope.set(item.entry.scope, []);
      incidentsByScope.get(item.entry.scope).push(item);
    } else if (item.entry.type === "design" || item.entry.type === "reference") {
      if (!guidesByScope.has(item.entry.scope)) guidesByScope.set(item.entry.scope, { count: 0, tokens: new Set() });
      const g = guidesByScope.get(item.entry.scope);
      g.count++;
      for (const e of item.entry.entities || []) g.tokens.add(e.toLowerCase());
      for (const m of item.entry.modules || []) g.tokens.add(m.toLowerCase());
    }
  }
  for (const [sc, incList] of incidentsByScope.entries()) {
    if (incList.length < 2) continue;
    const guideInfo = guidesByScope.get(sc);
    const incTokens = new Set();
    for (const inc of incList) {
      for (const e of inc.entry.entities || []) incTokens.add(e.toLowerCase());
      for (const m of inc.entry.modules || []) incTokens.add(m.toLowerCase());
    }
    const hasCoveringGuide =
      guideInfo &&
      guideInfo.count > 0 &&
      (incTokens.size === 0 || [...incTokens].some((t) => guideInfo.tokens.has(t)));
    if (!hasCoveringGuide) {
      missingSynthesisPages.push({
        kind: "incident_cluster_synthesis",
        scope: sc,
        paths: incList.map((i) => i.relPath).sort(),
        count: incList.length,
        suggestion: `作用域 '${sc}' 已积累 ${incList.length} 篇故障排查（incident）却缺少统一业务机制/状态流转页（design/reference），建议综合升格为常青语义页并补充 UI/业务词 aliases`,
      });
    }
  }

  // 4. Knowledge gaps
  const globalLib = loadedLibs.find((l) => l.libKind === "global");
  const rawSources = Object.values(globalLib?.index?.rawSources || {});
  const unprocessedRaw = rawSources
    .filter((r) => r.status === "unprocessed" || r.status === "updated_since_ingest")
    .sort((a, b) => (b.updated || "").localeCompare(a.updated || "") || a.path.localeCompare(b.path))
    .map((r) => ({ path: r.path, status: r.status, updated: r.updated }));

  const cardlessDepCounts = new Map(); // depRepo -> Set<referencingRepo>
  for (const ov of repoOverviews) {
    const selfRepo = ov.entry.scope.slice(5);
    for (const rawDep of ov.entry.dependsOn || []) {
      const depRepo = String(rawDep || "").split("/")[0].trim();
      if (!depRepo || documentedRepos.has(depRepo.toLowerCase())) continue;
      if (!cardlessDepCounts.has(depRepo)) cardlessDepCounts.set(depRepo, new Set());
      cardlessDepCounts.get(depRepo).add(selfRepo);
    }
  }
  const cardlessDependencies = [...cardlessDepCounts.entries()]
    .map(([repo, refs]) => ({ repo, referencedBy: [...refs].sort(), count: refs.size }))
    .sort((a, b) => b.count - a.count || a.repo.localeCompare(b.repo));

  const regularCountByRepo = new Map();
  for (const item of activeAll) {
    if (item.entry.type === "overview") continue;
    const ps = parseScope(item.entry.scope);
    if (ps?.kind === "repo") {
      regularCountByRepo.set(ps.name, (regularCountByRepo.get(ps.name) || 0) + 1);
    }
  }
  const overviewOnlyPrimaryRepos = repoOverviews
    .filter((ov) => {
      const rName = ov.entry.scope.slice(5);
      const role = ov.entry.role || "primary";
      if (role !== "primary") return false;
      const ownCount = regularCountByRepo.get(rName) || 0;
      const backrefCount = (globalLib?.index?.repoBackrefs?.[rName] || []).length;
      return ownCount === 0 && backrefCount === 0;
    })
    .map((ov) => ({ repo: ov.entry.scope.slice(5), path: ov.relPath }))
    .sort((a, b) => a.repo.localeCompare(b.repo));

  const usageFeedback = loadUsageFeedback(globalLib?.cacheDir, { window: "30d", minZeroHitCount: 2 });
  const zeroHitQueries = usageFeedback.zeroHitQueries.slice(0, limit);

  const limitedContradictions = contradictionCandidates.slice(0, limit);
  const limitedCrossRefs = missingCrossReferences.slice(0, limit);
  const limitedSynthesis = missingSynthesisPages.slice(0, limit);

  return {
    contradictionCandidates: limitedContradictions,
    missingCrossReferences: limitedCrossRefs,
    missingSynthesisPages: limitedSynthesis,
    knowledgeGaps: {
      unprocessedRaw: unprocessedRaw.slice(0, limit),
      cardlessDependencies: cardlessDependencies.slice(0, limit),
      overviewOnlyPrimaryRepos: overviewOnlyPrimaryRepos.slice(0, limit),
      zeroHitQueries,
    },
    summary: {
      contradictionCandidates: contradictionCandidates.length,
      missingCrossReferences: missingCrossReferences.length,
      missingSynthesisPages: missingSynthesisPages.length,
      unprocessedRaw: unprocessedRaw.length,
      cardlessDependencies: cardlessDependencies.length,
      overviewOnlyPrimaryRepos: overviewOnlyPrimaryRepos.length,
      zeroHitQueries: usageFeedback.zeroHitQueries.length,
    },
  };
}

export function formatWikiInsightsText(insights) {
  const s = insights.summary;
  const lines = [
    `Karpathy 语义图谱体检: 潜在矛盾候选=${s.contradictionCandidates} | 漏加双链=${s.missingCrossReferences} | 待合成跨仓主题=${s.missingSynthesisPages} | 待吸收raw=${s.unprocessedRaw} | 无名片依赖仓=${s.cardlessDependencies}`,
  ];

  if (insights.contradictionCandidates.length) {
    lines.push("", "### 潜在矛盾候选（建议 LLM 逐对核查口径是否冲突）");
    for (const c of insights.contradictionCandidates) {
      lines.push(`- ${c.pathA} (${c.updatedA}) <-> ${c.pathB} (${c.updatedB}) — ${c.reason}`);
    }
  }
  if (insights.missingCrossReferences.length) {
    lines.push("", "### 缺失的跨页双链（建议补加 [[wikilink]] 增强 Graph View 连通度）");
    for (const m of insights.missingCrossReferences) {
      lines.push(`- ${m.fromPath} 提及 '${m.matchedTerm}' (${m.matchKind}) -> 建议链接 ${m.suggestedWikilink}`);
    }
  }
  if (insights.missingSynthesisPages.length) {
    lines.push("", "### 待合成的跨仓主题/概念页（domains/ 破局建议）");
    for (const sp of insights.missingSynthesisPages) {
      lines.push(`- [${sp.kind}] ${sp.suggestion}`);
    }
  }
  const gaps = insights.knowledgeGaps;
  if (
    gaps.unprocessedRaw.length ||
    gaps.cardlessDependencies.length ||
    gaps.overviewOnlyPrimaryRepos.length ||
    (gaps.zeroHitQueries && gaps.zeroHitQueries.length)
  ) {
    lines.push("", "### 知识缺口");
    for (const r of gaps.unprocessedRaw) {
      lines.push(`- [raw:${r.status}] ${r.path} -> 运行 /wiki ingest ${r.path}`);
    }
    for (const d of gaps.cardlessDependencies) {
      lines.push(`- [missing_dep_card] ${d.repo}（被 ${d.referencedBy.join(", ")} 依赖）-> 运行 /wiki onboard 建轻量名片`);
    }
    if (gaps.zeroHitQueries?.length > 0) {
      for (const z of gaps.zeroHitQueries.slice(0, 6)) {
        lines.push(`- [zero_hit_query] '${z.query}'（近30天零命中 ${z.count} 次）-> 建议补充条目、aliases 或 synonyms`);
      }
    }
    if (gaps.overviewOnlyPrimaryRepos.length > 0) {
      const names = gaps.overviewOnlyPrimaryRepos.slice(0, 8).map((r) => r.repo).join(", ");
      const extra = gaps.overviewOnlyPrimaryRepos.length > 8 ? ` (+${gaps.overviewOnlyPrimaryRepos.length - 8})` : "";
      lines.push(`- [overview_only] 仅有概览、暂无设计/决策/踩坑沉淀的主力仓：${names}${extra}`);
    }
  }

  if (
    s.contradictionCandidates +
      s.missingCrossReferences +
      s.missingSynthesisPages +
      s.unprocessedRaw +
      s.cardlessDependencies ===
    0
  ) {
    lines.push("语义图谱状态良好，暂无待处理线索。");
  }
  return lines.join("\n");
}
