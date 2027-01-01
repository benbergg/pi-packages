import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { UiPromptAnswer, ThinkingLevel, ControlSessionMeta as Session } from 'pi-protocol';
export {
  validateSessionId,
  resolveControlSocketPath,
} from 'pi-runtime/uds';
export {
  emptyUsageTotals,
  addUsageTotals,
} from 'pi-protocol';
export type {
  ControlAutoPolicy, ControlEvaluationReport, ControlStatusResponse, ControlTraceEvent,
  FactoryResult, PendingUiPrompt, UiSnapshot,
  ControlLaunchMode,
  TeamControlHooks,
  ControlMessageSummary,
} from 'pi-protocol';
export const controlRootDir = (dir?: string) =>
  resolve(dir ?? process.env.PI_CONTROL_ROOT ?? join(homedir(), '.pi', 'agent', 'pi-control'));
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
export interface ControlSessionMeta extends Session {
  factoryRootDir?: string;
  factoryTaskIds?: string[];
}
export type WaitUntil = string;
export interface Config {
  model?: string;
  provider?: string;
  thinkingLevel?: ThinkingLevel;
}
