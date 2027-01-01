import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { apply, checkedPath, checkout, git, snapshot, tree, type Site } from './git.ts';
import { propose, type Ask, type Contract, type Plan } from './plan.ts';
import { runProbe } from './verification.ts';
import { compare, schedule, type Settings } from './vortex.ts';

// The approved runner independently builds both Git trees and reports every pair in execution order.
export async function trial(
  site: Site,
  config: Settings,
  control: string,
  candidate: string,
  folder: string,
  signal: AbortSignal,
  final = false,
) {
  const request = {
    control,
    candidate,
    order: schedule(config, control, candidate),
    ...('operations' in config ? { final, operations: config.operations } : {}),
  };
  writeFileSync(join(folder, 'request.json'), JSON.stringify(request));
  const raw = await snapshot(site, join(folder, 'runner'), control, (dir) =>
    runProbe(dir, config.script, signal, join(folder, 'pairs.json'), [JSON.stringify(request)]),
  );
  const result = compare(config, control, candidate, raw, final);
  writeFileSync(join(folder, 'decision.json'), JSON.stringify(result));
  return result;
}

export async function proposal(
  site: Site,
  contract: Contract,
  plan: Plan,
  goal: string,
  ask: Ask,
  control: string,
  folder: string,
  feedback: string | undefined,
  signal: AbortSignal,
) {
  return checkout(site, join(folder, 'proposal'), control, async (dir) => {
    const step = plan.steps[0];
    const files = [...step.files, ...(contract.context ?? [])];
    const sources = Object.fromEntries(
      files.map((p) => {
        const file = checkedPath(dir, p, files);
        return [p, existsSync(file) ? readFileSync(file, 'utf8') : null];
      }),
    );
    const edits = await propose(ask, step, {
      goal,
      design: plan.design,
      checks: contract.probes,
      sources,
      feedback,
    });
    signal.throwIfAborted();
    apply(dir, contract, edits);
    git(dir, 'add', '--', ...new Set(edits.map((edit) => edit.path)));
    return tree(dir);
  });
}
