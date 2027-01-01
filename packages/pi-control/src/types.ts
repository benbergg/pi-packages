import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type {
  FactorySnapshot,
  UiPromptRequest,
  UiPromptAnswer,
  ThinkingLevel,
} from '../../pi-protocol/index.ts';
import type {
  ControlSessionMeta as Session,
  ControlStatusResponse as Status,
  ControlEvaluationReport as BaseReport,
} from '../../pi-swarm/src/control-types.ts';
export {
  validateSessionId,
  resolveControlSocketPath,
  emptyUsageTotals,
  addUsageTotals,
} from '../../pi-swarm/src/control-types.ts';
export type {
  ControlLaunchMode,
  TeamControlHooks,
  ControlMessageSummary,
} from '../../pi-swarm/src/control-types.ts';
export const controlRootDir = (dir?: string) =>
  resolve(dir ?? process.env.PI_CONTROL_ROOT ?? join(homedir(), '.pi', 'agent', 'pi-control'));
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
export interface Reply {
  promptId?: string;
  select?: string;
  selected?: string[];
  index?: number | number[];
  text?: string;
  confirm?: boolean;
  confirmed?: boolean;
  cancel?: boolean;
  answers?: UiPromptAnswer[];
}
export interface UiSnapshot {
  widgets: Record<string, string[]>;
  statuses: Record<string, string>;
  title?: string;
  recentNotifications: { at: number; type: string; message: string }[];
  lastPagedContent?: string;
}
export interface ControlSessionMeta extends Session {
  policy?: ControlAutoPolicy;
  factoryRootDir?: string;
  factoryTaskIds?: string[];
}
export interface ControlStatusResponse extends Omit<Status, 'pendingPrompts' | 'plan'> {
  commandSeq?: number;
  pendingPrompts: PendingUiPrompt[];
  busy: boolean;
  factory: FactorySnapshot;
  uiSnapshot: UiSnapshot;
  policy: ControlAutoPolicy;
}
export interface ControlTraceEvent {
  seq: number;
  at: number;
  type: string;
  data?: Record<string, unknown>;
}
export type WaitUntil =
  | 'settled'
  | 'prompt'
  | 'idle'
  | 'workers-done'
  | 'factory-done'
  | `factory-phase:${string}`;
export interface Config {
  model?: string;
  provider?: string;
  thinkingLevel?: ThinkingLevel;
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
export interface ControlEvaluationReport extends Omit<BaseReport, 'version' | 'plan'> {
  version: 2;
  timeline: BaseReport['timeline'] & { factoryActiveMs: number; activeMs: number };
  factory?: FactoryResult;
  tasks: FactoryResult[];
  prompts: BaseReport['prompts'] & { pages: number; cancellations: number; redesigns: number };
}
