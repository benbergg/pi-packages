import { isDeepStrictEqual } from 'node:util';
import { PI_EVENTS, PROTOCOL_VERSION, type DomainObserver, type DomainObserverRegistrySlot, type DomainSnapshot, type EventBusLike, type FactorySnapshot, type PlanSnapshot } from 'pi-protocol';
import { planObserver } from '../plan-observer.ts';
import type { ControlSessionMeta } from '../types.ts';

export function sessionDomains(events: EventBusLike, meta: ControlSessionMeta, persist: () => void,
  log: (type: string, data: Record<string, unknown>) => void) {
  const observers = new Map<string, DomainObserver>();
  const slot: DomainObserverRegistrySlot = {
    protocolVersion: PROTOCOL_VERSION,
    register(observer) { observers.set(observer.domain, observer); },
  };
  events.emit(PI_EVENTS.DOMAIN_OBSERVERS, slot);
  if (!observers.has('plan')) slot.register(planObserver(events));

  function observe() {
    const domains: Record<string, DomainSnapshot> = Object.create(null);
    let changed = false;
    for (const [domain, observer] of observers) {
      const { snapshot, changeEvent } = observer.observe();
      domains[domain] = snapshot;
      if (changeEvent) log(changeEvent.type, { ...changeEvent.data, domain, phase: snapshot.phase, active: snapshot.active });
      const data = observer.collectMeta?.();
      if (data && !isDeepStrictEqual(meta.domains?.[domain], data)) {
        (meta.domains ??= Object.create(null))[domain] = data;
        changed = true;
      }
    }
    if (changed) persist();
    return domains;
  }
  function matchWait(condition: string, domains: Record<string, DomainSnapshot>, pending: boolean) {
    for (const [name, observer] of observers) {
      const matched = observer.matchWait?.(condition, domains[name], pending);
      if (matched !== undefined) return matched;
    }
    throw Error('未知等待条件：' + condition);
  }
  return { observe, matchWait, observers };
}

// Transitional wire aliases; domain snapshots are authoritative.
export function statusAliases(domains: Record<string, DomainSnapshot>) {
  const factory = domains.factory?.summary as unknown as FactorySnapshot | undefined;
  const plan = domains.plan?.summary as unknown as PlanSnapshot | undefined;
  return {
    factory: factory ?? { protocolVersion: PROTOCOL_VERSION, available: false, active: false },
    plan,
    documentPaths: domains.plan?.summary?.documentPaths as Record<string, string> | undefined,
  };
}
