import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { getKeybindings } from "@earendil-works/pi-tui";

// Use the real Pi runner and file tools, but supply deterministic model turns locally.
export async function fixture(
  t,
  withWiki = false,
  tmp = mkdtempSync(join(tmpdir(), "plan-test-")),
  compaction,
  warpOrder,
) {
  const agentDir = join(tmp, "agent"),
    cwd = join(tmp, "project"),
    root = join(tmp, "wiki");
  for (const d of [agentDir, cwd, root]) mkdirSync(d, { recursive: true });
  Object.assign(process.env, {
    PI_OFFLINE: "1",
    PI_CODING_AGENT_DIR: agentDir,
    PI_WIKI_GLOBAL_ROOT: root,
    PI_WIKI_CONFIG: join(tmp, "config.json"),
    OPENAI_API_KEY: "test-only",
  });
  const modelRuntime = await ModelRuntime.create({ agentDir });
  const model = modelRuntime.getModel("openai", "gpt-4o");
  assert.ok(model);
  const paths = [resolve(import.meta.dirname, "../extensions/plan.ts")];
  if (warpOrder) paths[warpOrder](resolve(import.meta.dirname, "../../pi-swarm/index.ts"));
  if (process.env.PI_ASK_TEST_EXTENSION) paths.push(resolve(process.env.PI_ASK_TEST_EXTENSION));
  else if (warpOrder) paths.push(resolve(import.meta.dirname, '../../pi-ask/index.ts'));
  if (withWiki) paths.unshift(resolve(import.meta.dirname, "../../pi-wiki/extensions/wiki/index.ts"));
  const resourceLoader = new DefaultResourceLoader({
    agentDir,
    cwd,
    additionalExtensionPaths: paths,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
  });
  await resourceLoader.reload();
  const { session: s } = await createAgentSession({
    agentDir,
    cwd,
    resourceLoader,
    modelRuntime,
    model,
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager: compaction && SettingsManager.inMemory({ compaction }),
  });
  t.after(() => s.dispose());
  const notes = [],
    widgets = [],
    panels = [],
    results = [],
    errors = [],
    answers = [];
  await s.bindExtensions({
    mode: "tui",
    uiContext: {
      setWidget(_key, lines) { widgets.push(lines?.join("\n")); },
      setStatus() {},
      notify(m) {
        notes.push(m);
      },
      async custom(factory, options) {
        const answer = answers.shift();
        const theme = { fg: (_, text) => text, bold: (text) => text };
        let result;
        const panel = await factory({ mode: "fullscreen", terminal: { rows: 50 }, requestRender() {} }, theme, getKeybindings(), (v) => { result = v; });
        if (typeof answer === 'function') {
          await answer(panel.render(256));
          return result;
        }
        const rows = panel.render(100).map((line) => line.trim());
        panels.push(rows.join("\n"));
        const index = rows.findIndex((line) => line.endsWith(`. ${answer}`));
        if (typeof answer === "string") assert.notEqual(index, -1, rows.join("\n"));
        if (answer?.text) {
          const other = rows.find(line => line.includes("其他：自由输入"));
          if (other) panel.handleInput(other.match(/(\d+)\. /)[1]);
          for (const char of answer.text) panel.handleInput(char);
          panel.handleInput("\r");
        } else if (options?.blocked?.kind === "permission") {
          assert.ok(!rows.some(row => row.startsWith("❯")), rows.join("\n"));
          panel.handleInput("\r");
          assert.equal(result, undefined);
          assert.match(panel.render(100).join("\n"), /请先选择/);
          if (answer) {
            panel.handleInput(index >= 0 ? rows[index].match(/(\d+)\. /)[1] : "1");
            assert.equal(result, undefined);
            panel.handleInput("\r");
          } else panel.handleInput("\x1b");
        } else panel.handleInput(index >= 0 ? rows[index].match(/(\d+)\. /)[1] : answer ? "1" : "\x1b");
        panel.dispose();
        return result;
      },
      async select(_title, options, opts) {
        panels.push([_title, ...options].join("\n"));
        if (answers[0]?.text) return "其他：自由输入";
        const answer = answers.shift();
        if (typeof answer === "string") assert.ok(options.includes(answer), `${answer}: ${options}`);
        if (opts?.blockedKind === "permission") {
          assert.equal(options[0], "暂缓并退出");
          if (!answer) return options[0];
          if (answer === true) return options[1];
        }
        return answer === true ? options[0] : answer || undefined;
      },
      input: async () => answers.shift()?.text,
    },
    onError: (e) => errors.push(e),
  });
  let turns = [],
    id = 0;
  s.subscribe((e) => {
    if (e.type === "tool_execution_end") results.push(e);
  });
  s.agent.streamFunction = () => {
    const stream = createAssistantMessageEventStream();
    const call = s.isCompacting ? undefined : turns.shift();
    const batch = call && (Array.isArray(call[0]) ? call : [call]);
    const message = {
      role: "assistant",
      provider: model.provider,
      api: model.api,
      model: model.id,
      timestamp: Date.now(),
      stopReason: call ? "toolUse" : "stop",
      usage: {
        input: 1,
        output: 1,
        totalTokens: 2,
        cacheRead: 0,
        cacheWrite: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      content: call
        ? batch.map(([name, args]) => ({
            type: "toolCall",
            id: `test${++id}`,
            name,
            arguments: args,
          }))
        : [{ type: "text", text: "ok" }],
    };
    stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason: message.stopReason, message });
    stream.end();
    return stream;
  };
  async function prompt(text, calls = [], options = {}) {
    results.length = 0;
    turns = [...calls];
    if (typeof text === 'function') await text();
    else await s.prompt(text, options);
    await new Promise((r) => setImmediate(r));
    await s.waitForIdle();
    assert.deepEqual(errors, []);
    assert.equal(
      turns.length,
      0,
      JSON.stringify({ notes, last: s.messages.at(-1) }),
    );
    return results
      .filter((e) => !e.parentToolCallId)
      .map((e) => ({
        error: e.isError,
        text: e.result.content[0]?.text,
        details: e.result.details,
      }));
  }
  async function pressF6() {
    const runner = s.extensionRunner;
    await runner.getShortcuts({}).get("f6").handler(runner.createContext());
    await new Promise(r => setImmediate(r));
    await s.waitForIdle();
  }
  function observe() {
    const starts = t.mock.method(s.extensionRunner, 'emitBeforeAgentStart');
    const stream = t.mock.method(s.agent, 'streamFunction');
    const complete = t.mock.method(modelRuntime, 'complete', async () => { throw Error('未请求独立评审'); });
    const sent = t.mock.method(s, 'sendUserMessage');
    let compactions = 0;
    s.subscribe(e => { if (e.type === 'compaction_start') compactions++; });
    const counts = () => ({ streams: stream.mock.callCount(), complete: complete.mock.callCount(),
      sent: sent.mock.calls.map(c => c.arguments[0]), compactions });
    counts.injection = async () => (await starts.mock.calls.at(-1).result).systemPromptOptions.sections['pi-plan'];
    return counts;
  }
  return { tmp, cwd, root, s, modelRuntime, prompt, notes, answers, results, panels, widgets, pressF6, observe };
}
