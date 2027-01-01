#!/usr/bin/env node
import { parseArgs } from 'node:util';
import * as c from '../src/core/client.ts';
import { formatComparisonMarkdown } from '../src/eval/eval.ts';
import { runSuiteFile } from '../src/eval/suite-runner.ts';
import type { WaitUntil, ControlLaunchMode } from '../src/types.ts';
import type { ThinkingLevel } from 'pi-protocol';
const usage =
  'pi-ctl start|list|status|screen|send|wait|respond|policy|events|messages|config|abort|close-member|eval|compare|run-suite|stop [sessionId] [--json]\nstart: --tag TAG --profile factory --mode tab|split|headless --cwd DIR --model ID --provider NAME --thinking LEVEL -e EXT\nwait: --until settled|prompt|idle|factory-phase:阶段|factory-done|plan-status:阶段|workers-done\nrespond: [promptId] --select LABEL|--index N|--text TEXT|--confirm|--deny|--cancel\npolicy: --auto-approve --auto-pattern PATTERN --prefer LABEL --auto-read-pages --local-editor | --clear';
const str = { type: 'string' } as const,
  flag = { type: 'boolean' } as const,
  multi = { type: 'string', multiple: true } as const;
async function main() {
  const {
    positionals: [cmd, id, ...rest],
    values: v,
  } = parseArgs({
    allowPositionals: true,
    options: {
      json: flag,
      help: { ...flag, short: 'h' },
      cwd: str,
      name: str,
      tag: multi,
      mode: str,
      profile: str,
      tab: str,
      direction: str,
      provider: str,
      model: str,
      thinking: str,
      ext: { ...multi, short: 'e' },
      focus: flag,
      timeout: str,
      'control-dir': str,
      'pi-bin': str,
      until: str,
      select: multi,
      answers: str,
      index: multi,
      text: str,
      confirm: flag,
      deny: flag,
      cancel: flag,
      all: flag,
      wait: flag,
      raw: flag,
      steer: flag,
      'follow-up': flag,
      since: str,
      limit: str,
      types: str,
      'text-only': flag,
      member: str,
      'auto-approve': flag,
      'auto-pattern': multi,
      prefer: multi,
      'auto-read-pages': flag,
      'local-editor': flag,
      clear: flag,
      save: flag,
      'close-surface': flag,
      force: flag,
      'remove-worktree': flag,
    },
  });
  const n = (s: string | undefined) => {
    if (s === undefined) return;
    const i = Number(s);
    if (!Number.isSafeInteger(i) || i < 0) throw Error('需要非负整数：' + s);
    return i;
  };
  const o = { controlDir: v['control-dir'], timeoutMs: n(v.timeout) };
  const policy = v.clear
    ? {}
    : {
        autoApprovePermissions: v['auto-approve'],
        autoApprovePatterns: v['auto-pattern'],
        preferredOptionPatterns: v.prefer,
        autoReadPages: v['auto-read-pages'],
        remoteEditor: v['local-editor'] ? false : undefined,
      };
  if (!cmd || v.help || cmd === 'help') return v.json ? { usage } : usage;
  if (cmd === 'start')
    return c.startControlSession({
      ...o,
      sessionId: v.name,
      tags: v.tag,
      cwd: v.cwd,
      mode: v.mode as ControlLaunchMode,
      model: v.model,
      provider: v.provider,
      thinking: v.thinking as ThinkingLevel,
      piBin: v['pi-bin'],
      extensions: v.ext,
      profile: v.profile as 'factory',
      tabId: v.tab,
      splitDirection: v.direction as c.StartOptions['splitDirection'],
      focus: v.focus,
      policy,
    });
  if (cmd === 'list') return { sessions: await c.listControlSessions({ ...o, includeStopped: v.all }) };
  if (!id) throw Error('缺少会话名或剧本路径');
  switch (cmd) {
    case 'status':
      return c.getControlStatus(id, o);
    case 'screen':
      return c.getControlScreen(id, o);
    case 'send': {
      const sent = await c.sendControlCommand(
        id,
        {
          message: rest.join(' '),
          expandCommands: !v.raw,
          deliverAs: v.steer ? 'steer' : v['follow-up'] ? 'followUp' : undefined,
        },
        o,
      );
      return v.wait ? { sent, waited: await c.waitForControl(id, { ...o, sinceSeq: sent.seq }) } : sent;
    }
    case 'wait':
      return c.waitForControl(id, { ...o, until: v.until as WaitUntil, sinceSeq: n(v.since) });
    case 'respond':
      return c.respondControlPrompt(
        id,
        {
          promptId: rest[0],
          selected: v.select,
          answers: v.answers === undefined ? undefined : JSON.parse(v.answers),
          index: v.index?.map(Number),
          text: v.text,
          confirmed: v.deny ? false : v.confirm,
          cancel: v.cancel,
        },
        o,
      );
    case 'policy':
      return c.updateControlPolicy(id, policy, o);
    case 'config':
      return c.configControlSession(
        id,
        { model: v.model, provider: v.provider, thinkingLevel: v.thinking as ThinkingLevel },
        o,
      );
    case 'events':
      return c.getControlEvents(id, { since: n(v.since), limit: n(v.limit), types: v.types?.split(',') }, o);
    case 'messages':
      return c.getControlMessages(id, { limit: n(v.limit), textOnly: v['text-only'] }, o);
    case 'abort':
      return c.abortControlSession(id, { ...o, member: v.member });
    case 'close-member':
      if (!rest[0]) throw Error('缺少成员名');
      return c.closeControlMember(id, rest[0], {
        ...o,
        force: v.force,
        removeWorktree: v['remove-worktree'],
      });
    case 'eval':
      return c.evalControlSession(id, { ...o, save: v.save });
    case 'compare': {
      if (!rest.length) throw Error('至少需要两个会话');
      const result = await c.compareControlSessions([id, ...rest], o);
      return v.json ? result : formatComparisonMarkdown(result);
    }
    case 'run-suite': {
      const r = await runSuiteFile(id, o);
      if (!r.ok) process.exitCode = 1;
      return r;
    }
    case 'stop':
      return c.stopControlSession(id, { ...o, closeSurface: v['close-surface'] });
    default:
      throw Error('未知命令：' + cmd);
  }
}
main()
  .then((r) => console.log(typeof r === 'string' ? r : JSON.stringify(r, null, 2)))
  .catch((e) => {
    process.exitCode = 1;
    const error = e instanceof Error ? e.message : String(e);
    if (process.argv.includes('--json'))
      console.log(
        JSON.stringify({
          ok: false,
          error,
          ...(e instanceof c.ControlWaitTimeoutError ? { reason: 'timeout', status: e.status } : {}),
        }),
      );
    else console.error(error);
  });
