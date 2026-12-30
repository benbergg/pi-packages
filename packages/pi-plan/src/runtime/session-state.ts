import type { WarpAbortedEvent } from "../../../pi-protocol/index.ts";
import type { AdvisoryMode, AdvisorSpec } from "../advisory.ts";
import type { CapabilityGrant } from "../governance.ts";
import type { ExtractedLedger } from "../ledger.ts";
import type { Plan } from "../state.ts";

export interface ExecutionGrant {
  cwd: string;
  collaboration: boolean;
  grantSpec?: CapabilityGrant;
}

export interface ResearchGrant {
  cwd: string;
  tools: Set<string>;
  scope: string;
}

export interface AdvisoryMemberState {
  spec: AdvisorSpec;
  brief: string;
  status: "approved" | "dispatched" | "reported" | "aborted";
  taskId?: string;
  abortReason?: Exclude<WarpAbortedEvent["reason"], "manual">;
  extracted?: ExtractedLedger;
}

export interface AdvisoryGrant {
  strictModelArgs?: true;
  cwd: string;
  scope: string;
  mode: AdvisoryMode;
  names: Set<string>;
  tools: Set<string>;
  members: Map<string, AdvisoryMemberState>;
  barrier: boolean;
}

export interface DeepReviewGrant {
  cwd: string;
  scope: string;
  brief: string;
  stage: "design" | "plan" | "execution";
  baseDesignVersion?: number;
}

export interface StageHandoff {
  plan: Plan;
  stage: "编写计划" | "开始实施";
  message: string;
  running: boolean;
}

export interface PendingSessionSwitch {
  planId: string;
  kickoff?: string;
}

export class PlanSessionState {
  current?: Plan;
  grant?: ExecutionGrant;
  researchGrant?: ResearchGrant;
  advisoryGrant?: AdvisoryGrant;
  deepReviewGrant?: DeepReviewGrant;
  handoff?: StageHandoff;
  pendingSessionSwitch?: PendingSessionSwitch;

  executing = false;
  picking = false;
  collapsed = false;
  closing = false;
  previewed = false;
  previewOps?: string;
  reviewRequested = false;
  justArchived = false;
  archiveScopeAskedThisTurn = false;
  askCountThisTurn = 0;
  gateBlockedThisTurn = false;
  bypassWikiConfirmedThisTurn = false;
  checkingWiki = false;
  declinedWiki = false;
  restoreError?: string;
  memberQuestionCancelled = false;
  stopped = false;
  addedTools: string[] = [];
  hiddenAsk = false;
  readonly latestPlanContent = new Map<string, string>();

  pendingAdvisoryMembers(): string[] {
    if (!this.advisoryGrant) return [];
    const pending: string[] = [];
    for (const [memberName, state] of this.advisoryGrant.members) {
      if (state.status === "dispatched") pending.push(memberName);
    }
    return pending;
  }

  resetTurnFlags(): void {
    this.archiveScopeAskedThisTurn = false;
    this.gateBlockedThisTurn = false;
    this.bypassWikiConfirmedThisTurn = false;
    this.declinedWiki = false;
    this.askCountThisTurn = 0;
  }

  resetForFocus(): void {
    this.handoff = undefined;
    this.pendingSessionSwitch = undefined;
    this.grant = undefined;
    this.researchGrant = undefined;
    this.advisoryGrant = undefined;
    this.deepReviewGrant = undefined;
    this.executing = false;
    this.picking = false;
    this.closing = false;
    this.previewed = false;
    this.reviewRequested = false;
    this.justArchived = false;
    this.previewOps = undefined;
    this.restoreError = undefined;
  }

  resetForShutdown(): void {
    this.stopped = true;
    this.current = undefined;
    this.resetForFocus();
  }
}
