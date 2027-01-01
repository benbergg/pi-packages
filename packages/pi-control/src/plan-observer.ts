import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve, join, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { queryPlanSnapshot, type DomainObserver, type EventBusLike, type PlanSnapshot } from 'pi-protocol';

function resolveWikiRootDir(): string | undefined {
  const cfgPath = process.env.PI_WIKI_CONFIG
    ? resolve(process.env.PI_WIKI_CONFIG)
    : join(homedir(), '.pi', 'agent', 'pi-wiki.json');
  try {
    if (existsSync(cfgPath)) {
      const parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) as { globalRoot?: unknown };
      if (typeof parsed.globalRoot === 'string' && parsed.globalRoot.trim()) {
        return resolve(parsed.globalRoot.trim());
      }
    }
  } catch { /* ignore */ }
  const fallback = join(homedir(), 'workspace', 'Knowledge-Library', 'pi-wiki');
  return existsSync(fallback) ? fallback : undefined;
}

function resolveDocumentPaths(plan: PlanSnapshot): Record<string, string> | undefined {
  const docs = plan.active ? plan.plan?.documents : undefined;
  if (!docs || !Object.keys(docs).length) return undefined;
  const wikiRoot = plan.plan?.storage === 'wiki' ? resolveWikiRootDir() : undefined;
  const out: Record<string, string> = {};
  for (const [kind, rel] of Object.entries(docs)) {
    if (typeof rel !== 'string' || !rel.trim()) continue;
    if (isAbsolute(rel)) {
      out[kind] = rel;
    } else if (wikiRoot) {
      out[kind] = join(wikiRoot, rel);
    }
  }
  return Object.keys(out).length ? out : undefined;
}


export function planObserver(events?: EventBusLike): DomainObserver {
  let previous: string | undefined;
  let last: Record<string, unknown> | undefined;
  return {
    domain: 'plan',
    observe() {
      const current = queryPlanSnapshot(events);
      const plan = current.active ? current.plan : undefined;
      const documentPaths = resolveDocumentPaths(current);
      // An open plan can be waiting for its owner; it does not hold the agent busy.
      const snapshot = { domain: 'plan', available: !!plan, active: current.active, busy: false,
        phase: plan?.status, summary: { ...current, documentPaths } };
      if (!plan) { previous = undefined; return { snapshot }; }
      const advisory = current.grants?.advisory;
      last = { planId: plan.id, goal: plan.goal, status: plan.status, documents: { ...plan.documents, ...documentPaths },
        advisoryMembers: advisory?.members.length, advisoryReported: advisory?.members.filter(m => m.status === 'reported').length };
      const key = JSON.stringify([plan.id, plan.status]);
      if (key === previous) return { snapshot };
      previous = key;
      return { snapshot, changeEvent: { type: 'plan_stage_change', data: last } };
    },
    collectMeta: () => last,
    matchWait(condition, snapshot) {
      if (/^plan-status:.+/.test(condition)) return snapshot.active && snapshot.phase === condition.slice(12);
    },
    evaluate(meta, trace) {
      const data = meta.planId ? meta : trace.findLast(e => e.type === 'plan_stage_change')?.data;
      if (!data) return;
      const documents = Object.entries((data.documents ?? {}) as Record<string, string>).map(([kind, path]) => ({
        kind, path, bytes: existsSync(path) ? statSync(path).size : undefined,
      }));
      return { result: { id: data.planId, goal: data.goal, finalStatus: data.status, documents,
        advisoryMembers: data.advisoryMembers, advisoryReported: data.advisoryReported } };
    },
  };
}
