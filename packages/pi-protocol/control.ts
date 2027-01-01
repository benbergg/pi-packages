import type {
  LaunchMode,
  PlanSnapshot,
  TaskOutcomeStatus,
  TaskProgress,
  ThinkingLevel,
  FactorySnapshot,
  DomainSnapshot,
  UiPromptRequest,
  WorkerUsageMetrics,
} from './index.ts';

export interface Worktree {
  directory: string;
  branch: string;
}

export type Workspace = { directory: string; mode: 'shared' } |
  (Worktree & { mode: 'worktree'; baseSha: string });

export interface WarpControlEndpoint {
  host: string;
  port: number;
}

export interface WarpInstanceRecord {
  protocol_version: number;
  instance_id: string;
  pid: number;
  channel: string;
  endpoint?: WarpControlEndpoint | null;
  credential_broker?: { socket_path: string } | null;
}

export interface WarpSurfaceHandle {
  kind: 'pane' | 'tab';
  instance: WarpInstanceRecord;
  discoveryDir: string;
  tabId?: string;
  paneId?: string;
}

export type ControlLaunchMode = LaunchMode;

export interface ControlAutoPolicy {
  autoApprovePermissions?: boolean;
  autoApprovePatterns?: string[];
  preferredOptionPatterns?: string[];
  autoReadPages?: boolean;
  remoteEditor?: boolean;
}
export interface PendingUiPrompt extends Omit<UiPromptRequest, 'kind'> {
  id: string;
  kind: UiPromptRequest['kind'] | 'select' | 'editor';
  createdAt: number;
  blockedKind?: string;
  message?: string;
  placeholder?: string;
  prefill?: string;
  options?: string[];
  isPaged?: boolean;
  localOnly?: boolean;
}

export interface UiSnapshot {
  widgets: Record<string, string[]>;
  statuses: Record<string, string>;
  title?: string;
  recentNotifications: { at: number; type: string; message: string }[];
  lastPagedContent?: string;
}

export interface ControlSessionMeta {
  version: 1;
  sessionId: string;
  cwd: string;
  socketPath: string;
  sessionDir: string;
  eventsPath: string;
  launchMode: ControlLaunchMode;
  createdAt: number;
  startedAt?: number;
  stoppedAt?: number;
  pid?: number;
  model?: string;
  provider?: string;
  thinking?: ThinkingLevel;
  surface?: WarpSurfaceHandle;
  policy?: ControlAutoPolicy;
  tags?: string[];
  domains?: Record<string, Record<string, unknown>>;
}

export interface ControlTraceEvent {
  seq: number;
  at: number;
  type: string;
  data?: Record<string, unknown>;
}

export interface TeamMemberSnapshot {
  name: string;
  mode: 'shared' | 'worktree';
  directory: string;
  launchMode?: LaunchMode;
  model?: string;
  pid?: number;
  opening?: boolean;
  latestTaskId?: string;
  latestDelivery?: string;
  latestStatus?: TaskOutcomeStatus;
  latestProgress?: TaskProgress;
  activity?: { at: number; event: string };
  startedAt?: number;
  finishedAt?: number;
}

export interface TeamControlSnapshot {
  room: string;
  name: string;
  memberCount: number;
  members: TeamMemberSnapshot[];
  assignmentCount: number;
  pendingAssignments: number;
  deferredCount: number;
  barrierQueuedCount: number;
}

export interface TeamControlHooks {
  snapshot(): TeamControlSnapshot | undefined;
  abortMember(name: string): Promise<{ text: string; details: Record<string, unknown> }>;
  closeMember(name: string, options?: { removeWorktree?: boolean; force?: boolean }): Promise<{ text: string; details: Record<string, unknown> }>;
}

export interface ControlUsageTotals {
  turns: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  cost: number;
}

export interface ControlStatusResponse {
  protocolVersion: number;
  sessionId: string;
  alive: boolean;
  pid: number;
  cwd: string;
  mode: string;
  idle: boolean;
  hasPendingMessages: boolean;
  model?: { provider?: string; id: string };
  thinkingLevel?: string;
  contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
  pendingPrompts: PendingUiPrompt[];
  policy: ControlAutoPolicy;
  factory: FactorySnapshot;
  uiSnapshot: UiSnapshot;
  commandSeq?: number;
  busy: boolean;
  domains: Record<string, DomainSnapshot>;
  waitMatched?: boolean;
  tags?: string[];
  plan?: PlanSnapshot;
  documentPaths?: Record<string, string>;
  team?: TeamControlSnapshot;
  usage: ControlUsageTotals;
  workerUsage: ControlUsageTotals;
  eventCount: number;
  startedAt: number;
  uptimeMs: number;
  lastEventAt?: number;
  lastNotification?: { at: number; type: string; message: string };
}

export interface ControlMessageSummary {
  index: number;
  role: string;
  customType?: string;
  text: string;
  toolCalls?: string[];
  stopReason?: string;
  timestamp?: number;
}

export interface ToolEvalSummary {
  name: string;
  calls: number;
  errors: number;
  avgDurationMs?: number;
  maxDurationMs?: number;
}

export interface WorkerEvalSummary {
  name: string;
  taskId: string;
  mode?: string;
  status: string;
  progress?: TaskProgress;
  durationMs?: number;
  usage?: WorkerUsageMetrics;
  textPreview?: string;
  abortedReason?: string;
}

export interface ControlEvaluationReport {
  version: 2;
  factory?: FactoryResult;
  tasks: FactoryResult[];
  domains: Record<string, Record<string, unknown>>;
  sessionId: string;
  evaluatedAt: number;
  meta: Pick<ControlSessionMeta, 'cwd' | 'launchMode' | 'createdAt' | 'startedAt' | 'stoppedAt' | 'model' | 'provider' | 'thinking' | 'tags'>;
  timeline: {
    factoryActiveMs: number;
    domainActiveMs: Record<string, number>;
    activeMs: number;
    wallDurationMs: number;
    agentActiveMs: number;
    uiWaitMs: number;
    eventCount: number;
    commandsSent: number;
    stagesVisited: string[];
  };
  usage: {
    main: ControlUsageTotals;
    workers: ControlUsageTotals;
    combined: ControlUsageTotals;
  };
  tools: {
    totalCalls: number;
    totalErrors: number;
    byTool: ToolEvalSummary[];
  };
  prompts: {
    total: number;
    pages: number;
    cancellations: number;
    redesigns: number;
    bySource: Record<string, number>;
    pending: number;
  };
  workers: {
    dispatched: number;
    reported: number;
    completed: number;
    failedOrAborted: number;
    partialOrBlocked: number;
    items: WorkerEvalSummary[];
  };
  plan?: {
    id?: string;
    goal?: string;
    finalStatus?: string;
    documents: Array<{ kind: string; path: string; bytes?: number }>;
    advisoryMembers?: number;
    advisoryReported?: number;
  };
  anomalies: string[];
}

export function emptyUsageTotals(): ControlUsageTotals {
  return {
    turns: 0,
    toolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    cost: 0,
  };
}

export function addUsageTotals(a: ControlUsageTotals, b: Partial<ControlUsageTotals>): ControlUsageTotals {
  return {
    turns: a.turns + (b.turns ?? 0),
    toolCalls: a.toolCalls + (b.toolCalls ?? 0),
    inputTokens: a.inputTokens + (b.inputTokens ?? 0),
    outputTokens: a.outputTokens + (b.outputTokens ?? 0),
    cacheReadTokens: a.cacheReadTokens + (b.cacheReadTokens ?? 0),
    cacheWriteTokens: a.cacheWriteTokens + (b.cacheWriteTokens ?? 0),
    totalTokens: a.totalTokens + (b.totalTokens ?? 0),
    cost: Number((a.cost + (b.cost ?? 0)).toFixed(6)),
  };
}

export interface FactoryResult {
  taskId: string;
  finalPhase: string;
  used?: number;
  budget?: number;
  utilization?: number;
  branch?: string;
  commit?: string;
  evidence?: string;
  experts: Record<string, string>;
  stageMs: Record<string, number>;
  probe?: unknown;
  vortex?: unknown;
}
