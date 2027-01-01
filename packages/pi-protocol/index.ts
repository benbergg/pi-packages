export const PROTOCOL_VERSION = 1 as const;

export const PI_EVENTS = {
  DOMAIN_OBSERVERS: 'pi-control:domain-observers',
  FACTORY_SNAPSHOT: 'pi-factory:snapshot',
  TEAM_CONTROL: 'pi-swarm:control-hooks',
  FACTORY_TEAM: 'pi-warp:factory-team',
  RESEARCH_TEAM: 'pi-warp:research-team',
  MODEL_QUERY: 'pi-warp:model-query',
  QUOTA_SNAPSHOT: 'pi-model-usage:snapshot',
  WARP_POLICY: 'pi-plan:warp-policy',
  CLOSE_ADVISORY: 'pi-plan:close-advisory',
  PLAN_SNAPSHOT: 'pi-plan:snapshot',
  SWARM_CAPABILITIES: 'pi-swarm:capabilities',
  SWARM_ASSIGNMENT: 'pi-swarm:assignment',
  SWARM_DISPATCHED: 'pi-swarm:dispatched',
  SWARM_REPORTED: 'pi-swarm:reported',
  SWARM_ABORTED: 'pi-swarm:aborted',
  // Legacy bus names remain until consumers have migrated to SWARM_* .
  WARP_CAPABILITIES: 'pi-warp:capabilities',
  WARP_ASSIGNMENT: 'pi-warp:assignment',
  WARP_DISPATCHED: 'pi-warp:dispatched',
  WARP_REPORTED: 'pi-warp:reported',
  WARP_ABORTED: 'pi-warp:aborted',
  UI_PROMPT_BRIDGE: 'pi-warp:ui-prompt-bridge',
} as const;

export type PiEventName = (typeof PI_EVENTS)[keyof typeof PI_EVENTS];

export type WorkspaceMode = 'shared' | 'worktree';

export type LaunchMode = 'tab' | 'headless' | 'split';

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export type TaskProgress =
  | { state: 'completed' }
  | { state: 'partial' | 'blocked' | 'needs_help'; reason: string; dependsOn?: string };

export type TaskOutcomeStatus = '已回报' | '失败' | '已中止' | '需核实';

export interface EventBusLike {
  emit(event: string, data: unknown): void;
}

export interface FactoryTaskSnapshot {
  id: string; kind: 'intake' | 'task' | 'group'; phase: string;
  version?: number; goal?: string; intent?: string; model?: string;
  used?: number; budget?: number; repo?: string; branch?: string; base?: string;
  commit?: string; reason?: string; evidence?: string; currentResearch?: string;
}
export interface FactoryTimelineEntry {
  at: string; stage: string; action: string; summary: string; member?: 'A' | 'B'; unit?: string;
}
export interface FactorySnapshot {
  protocolVersion: number; available: boolean; active: boolean; rootDir?: string;
  lastTaskId?: string; task?: FactoryTaskSnapshot; recentTimeline?: FactoryTimelineEntry[];
}
export function queryFactorySnapshot(events: EventBusLike): FactorySnapshot {
  const snapshot: FactorySnapshot = { protocolVersion: PROTOCOL_VERSION, available: false, active: false };
  events.emit(PI_EVENTS.FACTORY_SNAPSHOT, snapshot);
  return snapshot;
}

export type Tier = 'low' | 'medium' | 'high';
export type QuotaWindow = { pool: string; label: string; remaining: number | 'unlimited'; resetAt?: number };
export type QuotaSnapshot = { provider: string; observedAt: number; expiresAt: number; windows: QuotaWindow[] };
export type ModelCandidate = {
  provider: string; model: string; contextWindow: number; tier?: Tier;
  quota: 'available' | 'exhausted' | 'unknown'; windows: QuotaWindow[];
  observedAt?: number; reason?: string; scopeAlignment?: 'compatible' | 'narrower' | 'disjoint';
};
export type QueryModels = (need: {
  minTier?: Tier; minContext?: number; minRemainingPct?: number;
}) => Promise<{ eligible: ModelCandidate[]; excluded: ModelCandidate[] }>;
export function queryModels(events: EventBusLike) {
  const slot: { query?: QueryModels } = {};
  events.emit(PI_EVENTS.MODEL_QUERY, slot);
  return slot.query;
}

export type ResearchKey = { taskId: string; attempt: number };
export type ResearchJob = ResearchKey & { dependsOn: ResearchKey[] };
export type ResearchOutcome = 'reported' | 'blocked' | 'failed' | 'cancelled';
export type OpenResearchTeam = (runId: string, hooks: {
  run(job: ResearchJob, signal: AbortSignal): Promise<ResearchOutcome>;
  notify(key: ResearchKey, outcome: ResearchOutcome): void;
}) => {
  enqueue(job: ResearchJob): void;
  decide(key: ResearchKey, verdict: 'accept' | 'reject'): void;
  cancel(key: ResearchKey): void;
  close(): Promise<void>;
};
export function queryResearchTeam(events: EventBusLike) {
  const slot: { openResearch?: OpenResearchTeam } = {};
  events.emit(PI_EVENTS.RESEARCH_TEAM, slot);
  return slot.openResearch;
}

// The bus exposes a metadata-only coordinator, never the SDK sessions or their messages.
export type ExpertId = 'A' | 'B';
export type ExpertStage = 'proposal' | 'challenge';
export type ExpertOutcome = 'completed' | 'failed' | 'cancelled';
export type OpenFactoryTeam = (task: string, attempt: string, progress: (text: string) => void) => {
  start(member: ExpertId, stage: ExpertStage): void;
  finish(attempt: string, member: ExpertId, stage: ExpertStage, outcome: ExpertOutcome): void;
};
export function queryFactoryTeam(events: EventBusLike) {
  const slot: { open?: OpenFactoryTeam } = {};
  events.emit(PI_EVENTS.FACTORY_TEAM, slot);
  return slot.open;
}

export interface WorkerWriteScope {
  writeGlobs?: string[];
  forbiddenPaths?: string[];
  allowBash?: boolean;
}

export interface WarpPolicySnapshot {
  protocolVersion: number;
  ready: boolean;
  taskPolicy?: boolean;
  grant?: object;
  revision?: number;
  writeScope?: WorkerWriteScope;
  checkIntegration?: (paths: string[]) => void;
  goal?: string;
  acceptance?: string;
  scope?: string;
  allowedTools?: string[];
  memberBriefs?: Record<string, string>;
  barrier?: boolean;
}

export interface WarpCapabilities {
  protocolVersion: number;
  available: boolean;
  launchModes: readonly LaunchMode[];
  supportsAutoFallback: boolean;
  supportsWatchdog: boolean;
}

export interface WarpAssignmentState {
  protocolVersion: number;
  mode?: WorkspaceMode;
  writeScope?: WorkerWriteScope;
  allowedTools?: string[];
}

export interface WarpDispatchedEvent {
  protocolVersion: number;
  name: string;
  taskId: string;
  mode: WorkspaceMode;
}

export interface WorkerUsageMetrics {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  cost?: number;
  turns?: number;
  toolCalls?: number;
  durationMs?: number;
}

export type ReviewIssueCategory = 'fact' | 'gap' | 'bug';

export type PocRedline = 'distorts_result' | 'unauthorized_egress_or_cost' | 'breaks_prod';

export interface ReviewIssue {
  category: ReviewIssueCategory;
  fileLine: string;
  counterexample: string;
  minFix: string;
  pocRedline?: PocRedline;
}

export interface ReviewVerdict {
  verdict: 'pass' | 'revise';
  summary: string;
  blocking: ReviewIssue[];
  advisory?: Array<{ note: string }>;
}

export interface WarpReportedEvent {
  protocolVersion: number;
  name: string;
  taskId: string;
  status: TaskOutcomeStatus;
  progress?: TaskProgress;
  text: string;
  durationMs?: number;
  usage?: WorkerUsageMetrics;
  reviewVerdict?: ReviewVerdict;
}

export interface WarpAbortedEvent {
  protocolVersion: number;
  name: string;
  taskId?: string;
  reason?: 'manual' | 'closed' | 'crashed' | 'timeout';
}

export interface CloseAdvisoryEvent {
  protocolVersion: number;
  names: string[];
}

export interface PlanAdvisoryMemberSnapshot {
  name: string;
  role?: string;
  status: string;
  taskId?: string;
  sourcesCount?: number;
  codeRefsCount?: number;
  risksCount?: number;
}

export interface PlanSnapshot {
  protocolVersion: number;
  active: boolean;
  plan?: {
    id: string;
    title?: string;
    goal: string;
    originalGoal?: string;
    status: string;
    depth?: string;
    storage?: string;
    documents: Record<string, string>;
    milestoneCount: number;
    completedMilestones: number;
    openQuestions: number;
    decisionCount: number;
    reviewRounds?: number;
  };
  grants?: {
    execution?: { collaboration: boolean };
    research?: { scope: string; tools: string[] };
    advisory?: {
      mode: string;
      scope: string;
      barrier: boolean;
      tools: string[];
      members: PlanAdvisoryMemberSnapshot[];
    };
    deepReview?: { scope: string };
  };
}

export interface UiPromptQuestion {
  question: string;
  options: string[];
  allowOther: boolean;
}

export interface UiPromptRequest {
  kind: 'question' | 'permission' | 'confirm' | 'input';
  title: string;
  details?: string;
  questions?: UiPromptQuestion[];
}

export interface UiPromptAnswer {
  selected: string[];
  text?: string;
}

export type UiPromptResolution =
  | {
      status: 'submitted';
      answers?: UiPromptAnswer[];
      confirmed?: boolean;
      text?: string;
    }
  | { status: 'cancelled' };

export interface UiPromptBridge {
  wrap<T>(
    request: UiPromptRequest,
    runLocal: (signal: AbortSignal) => Promise<T>,
    mapRemote: (resolution: UiPromptResolution) => T,
    parentSignal?: AbortSignal,
  ): Promise<T>;
}

export interface UiPromptBridgeSlot {
  protocolVersion: number;
  bridge?: UiPromptBridge;
}

export function queryWarpPolicy(events: EventBusLike | undefined): WarpPolicySnapshot {
  const snapshot: WarpPolicySnapshot = {
    protocolVersion: PROTOCOL_VERSION,
    ready: false,
  };
  events?.emit(PI_EVENTS.WARP_POLICY, snapshot);
  return snapshot;
}

export function queryWarpCapabilities(events: EventBusLike | undefined): WarpCapabilities {
  const caps: WarpCapabilities = {
    protocolVersion: PROTOCOL_VERSION,
    available: false,
    launchModes: [],
    supportsAutoFallback: false,
    supportsWatchdog: false,
  };
  events?.emit(PI_EVENTS.SWARM_CAPABILITIES, caps);
  if (!caps.available) events?.emit(PI_EVENTS.WARP_CAPABILITIES, caps);
  return caps;
}

export function queryWarpAssignment(events: EventBusLike | undefined): WarpAssignmentState {
  const state: WarpAssignmentState = {
    protocolVersion: PROTOCOL_VERSION,
  };
  events?.emit(PI_EVENTS.SWARM_ASSIGNMENT, state);
  if (!state.mode) events?.emit(PI_EVENTS.WARP_ASSIGNMENT, state);
  return state;
}

export function queryPlanSnapshot(events: EventBusLike | undefined): PlanSnapshot {
  const snapshot: PlanSnapshot = {
    protocolVersion: PROTOCOL_VERSION,
    active: false,
  };
  events?.emit(PI_EVENTS.PLAN_SNAPSHOT, snapshot);
  return snapshot;
}

export function queryUiPromptBridge(events: EventBusLike | undefined): UiPromptBridge | undefined {
  const slot: UiPromptBridgeSlot = {
    protocolVersion: PROTOCOL_VERSION,
  };
  events?.emit(PI_EVENTS.UI_PROMPT_BRIDGE, slot);
  return slot.bridge;
}

export * from './control.ts';
export * from './domains.ts';
