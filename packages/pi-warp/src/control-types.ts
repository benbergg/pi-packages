import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  LaunchMode,
  PlanSnapshot,
  TaskOutcomeStatus,
  TaskProgress,
  ThinkingLevel,
  UiPromptQuestion,
  UiPromptRequest,
  WorkerUsageMetrics,
} from '../../pi-protocol/index.ts';
import type { WarpSurfaceHandle } from './warp-ipc.ts';

export const CONTROL_PROTOCOL_VERSION = 1 as const;
export const CONTROL_SESSION_PATTERN = '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$';

export type ControlLaunchMode = LaunchMode;

export interface ControlAutoPolicy {
  /** Automatically approve permission / confirm prompts by choosing the best matching approval option. */
  autoApprovePermissions?: boolean;
  /** Substring or /regex/ patterns matched against prompt title to auto-respond. */
  autoApprovePatterns?: string[];
  /** Preferred option substrings when auto-selecting an option (checked in order). */
  preferredOptionPatterns?: string[];
}

export interface PendingUiPrompt {
  id: string;
  kind: UiPromptRequest['kind'];
  title: string;
  details?: string;
  questions?: UiPromptQuestion[];
  createdAt: number;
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
}

export type ControlTraceEventType =
  | 'session_start'
  | 'session_shutdown'
  | 'command_sent'
  | 'agent_start'
  | 'agent_settled'
  | 'turn_start'
  | 'turn_end'
  | 'tool_call'
  | 'tool_result'
  | 'ui_prompt_open'
  | 'ui_prompt_resolved'
  | 'warp_dispatched'
  | 'warp_reported'
  | 'warp_aborted'
  | 'plan_stage_change'
  | 'policy_updated'
  | 'notify'
  | 'error';

export interface ControlTraceEvent {
  seq: number;
  at: number;
  type: ControlTraceEventType;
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
  plan: PlanSnapshot;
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
  version: 1;
  sessionId: string;
  evaluatedAt: number;
  meta: Pick<ControlSessionMeta, 'cwd' | 'launchMode' | 'createdAt' | 'startedAt' | 'stoppedAt' | 'model' | 'provider' | 'thinking' | 'tags'>;
  timeline: {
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

export interface ControlComparisonReport {
  evaluatedAt: number;
  sessions: Array<{
    sessionId: string;
    model?: string;
    wallDurationMs: number;
    combinedTokens: number;
    combinedCost: number;
    toolCalls: number;
    toolErrors: number;
    workersDispatched: number;
    workersCompleted: number;
    workersFailed: number;
    promptsTotal: number;
    finalPlanStatus?: string;
    anomalyCount: number;
  }>;
}

export function controlRootDir(override?: string): string {
  const dir = override?.trim()
    || process.env.PI_WARP_CONTROL_DIR?.trim()
    || join(homedir(), '.pi', 'agent', 'pi-warp', 'control');
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function validateSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (!new RegExp(CONTROL_SESSION_PATTERN).test(trimmed)) {
    throw new Error('sessionId 限 1–48 位英文、数字、_ 或 -，且须以英文或数字开头');
  }
  return trimmed;
}

export function resolveControlSocketPath(sessionDir: string, sessionId: string): string {
  const preferred = join(sessionDir, 'control.sock');
  // macOS sun_path limit is 104 bytes; keep comfortable headroom.
  if (Buffer.byteLength(preferred, 'utf8') <= 96) return preferred;
  const hash = createHash('sha256').update(sessionDir).digest('hex').slice(0, 12);
  return join('/tmp', `pi-warp-ctl-${sessionId.slice(0, 12)}-${hash}.sock`);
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
