import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { atomic, dir } from "../state.ts";
import type { AdvisoryGrant, AdvisoryMemberState } from "./session-state.ts";

interface PersistedAdvisoryState {
  version: 1;
  strictModelArgs?: true;
  cwd: string;
  scope: string;
  mode: AdvisoryGrant["mode"];
  tools: string[];
  barrier: boolean;
  members: Array<[string, AdvisoryMemberState]>;
  updatedAt: number;
}

function advisoryFilePath(planId: string): string {
  return join(dir(planId), "advisory-ledger.json");
}

export function saveAdvisoryState(planId: string, grant: AdvisoryGrant): void {
  try {
    const payload: PersistedAdvisoryState = {
      version: 1,
      strictModelArgs: grant.strictModelArgs,
      cwd: grant.cwd,
      scope: grant.scope,
      mode: grant.mode,
      tools: [...grant.tools],
      barrier: grant.barrier,
      members: [...grant.members.entries()],
      updatedAt: Date.now(),
    };
    atomic(advisoryFilePath(planId), JSON.stringify(payload, null, 2) + "\n");
  } catch {
    /* best-effort persistence */
  }
}

export function loadAdvisoryState(planId: string, cwd: string): AdvisoryGrant | undefined {
  try {
    const file = advisoryFilePath(planId);
    if (!existsSync(file)) return undefined;
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<PersistedAdvisoryState>;
    if (parsed.version !== 1 || parsed.cwd !== cwd || !Array.isArray(parsed.members) || !parsed.scope) {
      return undefined;
    }
    const members = new Map<string, AdvisoryMemberState>();
    for (const entry of parsed.members) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string" || !entry[1]) continue;
      members.set(entry[0], entry[1]);
    }
    if (!members.size) return undefined;
    return {
      strictModelArgs: parsed.strictModelArgs,
      cwd: parsed.cwd,
      scope: parsed.scope,
      mode: parsed.mode === "research" ? "research" : "advisory",
      names: new Set(members.keys()),
      tools: new Set(Array.isArray(parsed.tools) ? parsed.tools.filter((t): t is string => typeof t === "string") : []),
      members,
      barrier: Boolean(parsed.barrier),
    };
  } catch {
    return undefined;
  }
}

export function clearAdvisoryState(planId: string, strict = false): void {
  try {
    unlinkSync(advisoryFilePath(planId));
  } catch (err) {
    if (strict && (err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(`会诊授权清理失败，请修复后重试 finish_advisory：${String(err)}`);
    }
  }
}
