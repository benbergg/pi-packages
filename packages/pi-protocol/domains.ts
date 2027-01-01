import type { ControlTraceEvent } from './control.ts';

export interface DomainSnapshot {
  domain: string;
  available: boolean;
  active: boolean;
  busy?: boolean;
  phase?: string;
  summary?: Record<string, unknown>;
}

export interface DomainEvalContribution {
  result: Record<string, unknown>;
  anomalies?: string[];
  activeMs?: number;
}

export interface DomainObserver {
  readonly domain: string;
  observe(): {
    snapshot: DomainSnapshot;
    changeEvent?: { type: string; data: Record<string, unknown> };
  };
  matchWait?(condition: string, snapshot: DomainSnapshot, pending: boolean): boolean | undefined;
  collectMeta?(): Record<string, unknown> | undefined;
  evaluate?(meta: Record<string, unknown>, events: readonly ControlTraceEvent[]): DomainEvalContribution | undefined;
}

export interface DomainObserverRegistrySlot {
  protocolVersion: number;
  register(observer: DomainObserver): void;
}
