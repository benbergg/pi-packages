import {
  PI_EVENTS,
  PROTOCOL_VERSION,
  type PlanSnapshot,
  type WarpAbortedEvent,
  type WarpDispatchedEvent,
  type WarpPolicySnapshot,
  type WarpReportedEvent,
} from "../../../pi-protocol/index.ts";
import { loadAdvisoryState, saveAdvisoryState } from "./advisory-store.ts";
import {
  checkWriteCapability,
  formatNormalizedVerdictBanner,
  formatUnstructuredReviewReminder,
  normalizeReviewVerdict,
  resolveGovernancePolicy,
} from "../governance.ts";
import { depthLabels, findPlan, statusLabels, save, writable } from "../state.ts";
import { logWarpEvent } from "../diagnostics.ts";
import { extractReportLedger } from "../ledger.ts";
import { isResearchTool } from "./tool-guard.ts";
import type { PlanRuntime } from "./session.ts";

export function registerWarpEvents(runtime: PlanRuntime) {
  const { pi, session, managedMember, member } = runtime;

  pi.events.on(PI_EVENTS.WARP_POLICY, data => {
    const policy = data as WarpPolicySnapshot;
    policy.protocolVersion = PROTOCOL_VERSION;
    policy.ready = !session.stopped && (member ? managedMember : Boolean(session.current));
    policy.taskPolicy = policy.ready;
    if (policy.ready && !member) {
      if (session.executing && session.grant?.collaboration) {
        policy.scope = session.current?.scope;
        policy.grant = session.grant;
        policy.revision = session.current?.decisionRevision;
        const { cwd, grantSpec } = session.grant;
        if (grantSpec) {
          const { writeGlobs, forbiddenPaths, allowBash } = grantSpec;
          policy.writeScope = { writeGlobs, forbiddenPaths, allowBash };
          policy.checkIntegration = paths => {
            for (const path of paths) {
              const violation = checkWriteCapability(cwd, path, grantSpec);
              if (violation) throw new Error(violation);
            }
          };
        }
        policy.goal = session.current?.goal;
        policy.acceptance = session.current?.milestones?.map(m => m.name).join('；');
      } else if (session.deepReviewGrant) {
        policy.scope = session.deepReviewGrant.scope;
        policy.grant = session.deepReviewGrant;
        policy.memberBriefs = { reviewer: session.deepReviewGrant.brief };
      } else if (session.advisoryGrant) {
        policy.scope = session.advisoryGrant.scope;
        policy.grant = session.advisoryGrant;
        const tools = [...session.advisoryGrant.tools].filter(isResearchTool);
        if (tools.length) policy.allowedTools = tools;
        policy.memberBriefs = Object.fromEntries(
          [...session.advisoryGrant.members.entries()].map(([memberName, state]) => [memberName, state.brief]),
        );
        if (session.advisoryGrant.barrier) policy.barrier = true;
      }
    }
  });
  pi.events.on(PI_EVENTS.PLAN_SNAPSHOT, data => {
    const snap = data as PlanSnapshot;
    snap.protocolVersion = PROTOCOL_VERSION;
    snap.active = Boolean(session.current);
    if (session.current) {
      snap.plan = {
        id: session.current.id,
        ...(session.current.taskName ? { title: session.current.taskName } : {}),
        goal: session.current.goal,
        ...(session.current.originalGoal ? { originalGoal: session.current.originalGoal } : {}),
        status: statusLabels[session.current.status],
        depth: depthLabels[session.current.depth],
        storage: session.current.storage,
        documents: { ...session.current.documents },
        milestoneCount: session.current.milestones.length,
        completedMilestones: session.current.milestones.filter(m => Boolean(m.evidence && m.outcome !== "failed" && m.outcome !== "unverified")).length,
        openQuestions: session.current.questions.length,
        decisionCount: session.current.decisions.length,
        ...(session.current.reviews?.length ? { reviewRounds: session.current.reviews.length } : {}),
      };
      const grants: NonNullable<PlanSnapshot["grants"]> = {};
      if (session.grant) grants.execution = { collaboration: session.grant.collaboration };
      if (session.researchGrant) grants.research = { scope: session.researchGrant.scope, tools: [...session.researchGrant.tools] };
      if (session.advisoryGrant) {
        grants.advisory = {
          mode: session.advisoryGrant.mode,
          scope: session.advisoryGrant.scope,
          barrier: session.advisoryGrant.barrier,
          tools: [...session.advisoryGrant.tools],
          members: [...session.advisoryGrant.members.entries()].map(([memberName, state]) => ({
            name: memberName,
            ...(state.spec.role ? { role: state.spec.role } : {}),
            status: state.status,
            ...(state.taskId ? { taskId: state.taskId } : {}),
            ...(state.extracted ? {
              sourcesCount: state.extracted.sources.length,
              codeRefsCount: state.extracted.codeRefs.length,
              risksCount: state.extracted.risks.length,
            } : {}),
          })),
        };
      }
      if (session.deepReviewGrant) grants.deepReview = { scope: session.deepReviewGrant.scope };
      if (Object.keys(grants).length) snap.grants = grants;
    }
  });
  pi.events.on(PI_EVENTS.WARP_DISPATCHED, data => {
    const d = data as Partial<WarpDispatchedEvent>;
    const p = session.current;
    if (!p || !writable(p) || !d.taskId || !d.name || p.dispatches?.some(entry => entry.taskId === d.taskId)) return;
    session.dispatchOwners.set(d.taskId, p.id);
    const state = session.advisoryGrant?.members.get(d.name);
    if (state && session.advisoryGrant) {
      state.status = "dispatched";
      state.taskId = d.taskId;
      state.dispatchedAtRevision = p.decisionRevision ?? 0;
      delete state.extracted;
      delete state.abortReason;
      saveAdvisoryState(p.id, session.advisoryGrant);
      return;
    }
    const targets = session.executing ? p.milestones.filter(m => m.member === d.name).map(m => m.name) : [];
    (p.dispatches ??= []).push({ taskId: d.taskId, member: d.name, status: 'dispatched',
      dispatchedAtRevision: p.decisionRevision ?? 0, ...(targets.length && { targetMilestones: targets }) });
    save(p);
  });
  pi.events.on(PI_EVENTS.WARP_REPORTED, data => {
    const d = data as Partial<WarpReportedEvent>;
    const ok = d.status === "已回报" && (!d.progress || d.progress.state === "completed");
    const owner = d.taskId && session.dispatchOwners.get(d.taskId);
    const switched = owner && owner !== session.current?.id;
    const other = switched ? findPlan(owner) : undefined;
    const p = switched ? other?.plan : session.current;
    if (!p || other?.archived || !writable(p)) return;
    const entry = p.dispatches?.find(item => item.taskId === d.taskId);
    if (entry && (entry.member !== d.name || entry.status !== 'dispatched')) return;
    logWarpEvent(
      p,
      d.name ? `report:${d.name}` : "report",
      ok ? "ok" : "error",
      d.status && d.status !== "已回报" ? d.status : d.progress?.state,
      {
        ...(d.durationMs !== undefined ? { durationMs: d.durationMs } : {}),
        ...(d.usage?.totalTokens !== undefined ? { totalTokens: d.usage.totalTokens } : {}),
        ...(d.usage?.cost !== undefined ? { cost: d.usage.cost } : {}),
        ...(d.usage?.toolCalls !== undefined ? { toolCalls: d.usage.toolCalls } : {}),
        ...(d.usage?.turns !== undefined ? { turns: d.usage.turns } : {}),
      },
    );
    const advisory = other ? loadAdvisoryState(p.id, p.cwd) : session.advisoryGrant;
    const advisor = !entry && d.name ? advisory?.members.get(d.name) : undefined;
    const state = advisor?.status === 'dispatched' && advisor.taskId === d.taskId ? advisor : undefined;
    const revision = entry?.dispatchedAtRevision ?? state?.dispatchedAtRevision;
    const stale = revision !== undefined && revision < (p.decisionRevision ?? 0);
    if (d.taskId && (entry || advisor?.taskId === d.taskId)) session.dispatchOwners.delete(d.taskId);
    if (entry) {
      entry.status = stale ? 'stale_report' : ok ? 'reported' : 'aborted';
    }
    const cost = d.usage?.cost ?? 0;
    if (cost > 0) {
      const totalCostUsd = Number(((p.governance?.totalCostUsd ?? 0) + cost).toFixed(4));
      p.governance = { ...p.governance, totalCostUsd };
    }
    if (stale && !entry && d.name && d.taskId) {
      (p.dispatches ??= []).push({ member: d.name, taskId: d.taskId, dispatchedAtRevision: revision, status: 'stale_report' });
    }
    if (entry || stale || cost > 0) save(p);
    if (advisory && state) {
      state.status = stale ? 'stale_report' : ok ? 'reported' : 'aborted';
      if (!stale && d.text && d.name) state.extracted = extractReportLedger(d.name, d.text);
      saveAdvisoryState(p.id, advisory);
    }
    if (other) return;
    if (stale) {
      pi.sendMessage({ customType: 'pi-plan-stale-report', display: true, details: { taskId: d.taskId, dispatchedAtRevision: revision },
        content: `stale_report：${d.name} / ${d.taskId} 基于 v${revision}，当前 v${p.decisionRevision}。过时参考，不计通过，请按当前决定独立复验。`,
      }, { triggerTurn: false, deliverAs: 'followUp' });
      return;
    }
    if (session.current && session.deepReviewGrant && d.reviewVerdict) {
      const gov = resolveGovernancePolicy(session.current);
      const normalized = normalizeReviewVerdict(d.reviewVerdict, gov.tier);
      const staleDesign =
        session.deepReviewGrant.stage === "design" &&
        session.deepReviewGrant.baseDesignVersion !== undefined &&
        session.current.designVersion !== undefined &&
        session.current.designVersion > session.deepReviewGrant.baseDesignVersion;
      const stalePrefix = staleDesign
        ? `⚠️ [已过期裁决：本评审基于 design v${session.deepReviewGrant.baseDesignVersion}，当前技术方案已更新至 v${session.current.designVersion}，此裁决不可视为最新版已通过]\n`
        : "";
      pi.sendMessage(
        {
          customType: "pi-plan-review-verdict",
          content: `${stalePrefix}${formatNormalizedVerdictBanner(normalized)}`,
          display: true,
          details: {
            normalized,
            tier: gov.tier,
            ...(staleDesign
              ? {
                  stale: true,
                  baseDesignVersion: session.deepReviewGrant.baseDesignVersion,
                  currentDesignVersion: session.current.designVersion,
                }
              : {}),
          },
        },
        { triggerTurn: false, deliverAs: "followUp" },
      );
    } else if (session.current && session.deepReviewGrant && !d.reviewVerdict && d.text) {
      const gov = resolveGovernancePolicy(session.current);
      const staleDesign =
        session.deepReviewGrant.stage === "design" &&
        session.deepReviewGrant.baseDesignVersion !== undefined &&
        session.current.designVersion !== undefined &&
        session.current.designVersion > session.deepReviewGrant.baseDesignVersion;
      const stalePrefix = staleDesign
        ? `⚠️ [已过期评审回复：基于 design v${session.deepReviewGrant.baseDesignVersion}，当前已更新至 v${session.current.designVersion}]\n`
        : "";
      pi.sendMessage(
        {
          customType: "pi-plan-review-verdict",
          content: `${stalePrefix}${formatUnstructuredReviewReminder(gov)}`,
          display: true,
          details: {
            unstructuredFallback: true,
            tier: gov.tier,
            ...(staleDesign
              ? {
                  stale: true,
                  baseDesignVersion: session.deepReviewGrant.baseDesignVersion,
                  currentDesignVersion: session.current.designVersion,
                }
              : {}),
          },
        },
        { triggerTurn: false, deliverAs: "followUp" },
      );
    }
  });
  pi.events.on(PI_EVENTS.WARP_ABORTED, data => {
    if (!session.advisoryGrant) return;
    const d = data as Partial<WarpAbortedEvent>;
    const state = d.name ? session.advisoryGrant.members.get(d.name) : undefined;
    if (state?.status === "dispatched" && state.taskId === d.taskId && d.reason !== "manual") {
      state.status = "aborted";
      state.abortReason = d.reason;
      if (session.current) saveAdvisoryState(session.current.id, session.advisoryGrant);
    }
  });
}
