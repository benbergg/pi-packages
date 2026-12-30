import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createSession, common } from "../src/runtime/session.ts";
import { createApproval, teamNotice } from "../src/runtime/approval.ts";
import { createAcceptance } from "../src/runtime/acceptance.ts";
import { createReviews } from "../src/runtime/review-flow.ts";
import { createAdvisory } from "../src/runtime/advisory.ts";
import { createSplit } from "../src/runtime/split.ts";
import { evaluateToolCall } from "../src/runtime/tool-guard.ts";
import { registerSessionEvents } from "../src/runtime/session-events.ts";
import { registerWarpEvents } from "../src/runtime/warp-events.ts";
import { registerRecordTool } from "../src/runtime/record-tool.ts";
import { registerDocumentTools } from "../src/runtime/document-tools.ts";
import { registerCommands } from "../src/runtime/commands.ts";
import { registerShortcuts } from "../src/runtime/shortcuts.ts";

export default function planExtension(pi: ExtensionAPI) {
  const runtime = createSession(pi);
  const { session, writer, choices, managedMember, focus, display } = runtime;
  const approval = createApproval(runtime);
  const reviews = createReviews(runtime, approval);
  const acceptance = createAcceptance({ ...runtime, ...approval, reviewDesign: reviews.reviewDesign });
  const advisory = createAdvisory(runtime);
  const split = createSplit(runtime);
  const runPlanCommand = registerCommands(runtime, approval, reviews, advisory, split, acceptance);
  registerSessionEvents(runtime, approval, runPlanCommand);
  registerWarpEvents(runtime);
  registerShortcuts(runtime, approval, reviews);
  registerRecordTool(runtime, approval, reviews, advisory, split, acceptance);
  registerDocumentTools(runtime, reviews);
  pi.on("tool_call", (e, ctx) =>
    evaluateToolCall(e, ctx, {
      pi,
      state: session,
      writer,
      choices,
      managedMember,
      teamNotice,
      focus,
      display,
    }),
  );
  pi.registerTool({
    ...common,
    name: "plan_review",
    label: "独立文档评审",
    description: "仅在用户通过 /plan 发起独立评审后调用一次，使用独立上下文，不执行工具。",
    parameters: Type.Object({}),
    execute: (_id, _args, _signal, _on, ctx) => reviews.runRequestedReview(ctx),
  });
}
