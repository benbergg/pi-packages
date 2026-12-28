import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import {
  PI_EVENTS,
  PROTOCOL_VERSION,
  queryPlanSnapshot,
  queryUiPromptBridge,
  queryWarpAssignment,
  queryWarpCapabilities,
  queryWarpPolicy,
  type PlanSnapshot,
  type UiPromptBridge,
  type UiPromptBridgeSlot,
  type WarpAssignmentState,
  type WarpCapabilities,
  type WarpPolicySnapshot,
} from '../index.ts';

test('pi-protocol: query helpers return safe defaults when no listener responds', () => {
  const bus = new EventEmitter();
  const policy = queryWarpPolicy(bus);
  assert.equal(policy.protocolVersion, PROTOCOL_VERSION);
  assert.equal(policy.ready, false);

  const caps = queryWarpCapabilities(bus);
  assert.equal(caps.protocolVersion, PROTOCOL_VERSION);
  assert.equal(caps.available, false);
  assert.deepEqual(caps.launchModes, []);

  const assignment = queryWarpAssignment(bus);
  assert.equal(assignment.protocolVersion, PROTOCOL_VERSION);
  assert.equal(assignment.mode, undefined);

  const planSnap = queryPlanSnapshot(bus);
  assert.equal(planSnap.protocolVersion, PROTOCOL_VERSION);
  assert.equal(planSnap.active, false);

  const bridge = queryUiPromptBridge(bus);
  assert.equal(bridge, undefined);
});

test('pi-protocol: query helpers exchange typed payloads over event bus', () => {
  const bus = new EventEmitter();
  bus.on(PI_EVENTS.WARP_POLICY, (state: WarpPolicySnapshot) => {
    state.ready = true;
    state.taskPolicy = true;
    state.scope = 'read-only';
    state.barrier = true;
  });
  bus.on(PI_EVENTS.WARP_CAPABILITIES, (caps: WarpCapabilities) => {
    caps.available = true;
    caps.launchModes = ['tab', 'split', 'headless'];
    caps.supportsAutoFallback = true;
    caps.supportsWatchdog = true;
  });
  bus.on(PI_EVENTS.WARP_ASSIGNMENT, (state: WarpAssignmentState) => {
    state.mode = 'shared';
    state.allowedTools = ['mcp__vortex'];
  });

  const policy = queryWarpPolicy(bus);
  assert.equal(policy.ready, true);
  assert.equal(policy.barrier, true);
  assert.equal(policy.scope, 'read-only');

  const caps = queryWarpCapabilities(bus);
  assert.equal(caps.available, true);
  assert.equal(caps.supportsAutoFallback, true);
  assert.equal(caps.supportsWatchdog, true);

  const assignment = queryWarpAssignment(bus);
  assert.equal(assignment.mode, 'shared');
  assert.deepEqual(assignment.allowedTools, ['mcp__vortex']);

  bus.on(PI_EVENTS.PLAN_SNAPSHOT, (snap: PlanSnapshot) => {
    snap.active = true;
    snap.plan = {
      id: 'p1',
      goal: 'test goal',
      status: '规划中',
      documents: {},
      milestoneCount: 2,
      completedMilestones: 1,
      openQuestions: 0,
      decisionCount: 1,
    };
  });
  const mockBridge: UiPromptBridge = {
    wrap: (_req, runLocal) => runLocal(new AbortController().signal),
  };
  bus.on(PI_EVENTS.UI_PROMPT_BRIDGE, (slot: UiPromptBridgeSlot) => {
    slot.bridge = mockBridge;
  });

  const planSnap = queryPlanSnapshot(bus);
  assert.equal(planSnap.active, true);
  assert.equal(planSnap.plan?.id, 'p1');
  assert.equal(queryUiPromptBridge(bus), mockBridge);
});
