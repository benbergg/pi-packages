import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkedPath } from './git.ts';
import type { Contract } from './plan.ts';

import { Type } from 'typebox';
import { decode } from './plan.ts';

// Use node:test events, not TAP display text. Emit a fresh complete report only after the stream ends.
const reporter =
  'data:text/javascript,' +
  encodeURIComponent(`export default async function* report(events) {
  const results = [];
  for await (const {type, data} of events) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const {error, type: kind} = data.details;
    if (kind === 'suite' && (!error || error.failureType === 'subtestsFailed')) continue;
    const status = data.skip || data.todo ? 'skip' : type === 'test:pass' ? 'pass' :
      error?.cause?.code === 'ERR_ASSERTION' ? 'fail' : 'error';
    results.push({name: data.name, status, actual: error?.cause?.actual, expected: error?.cause?.expected, message: error?.message});
  }
  yield JSON.stringify(results);
}`);
const reportSchema = Type.Array(
  Type.Object({
    name: Type.String(),
    status: Type.Union([
      Type.Literal('pass'),
      Type.Literal('fail'),
      Type.Literal('skip'),
      Type.Literal('error'),
    ]),
    actual: Type.Optional(Type.Unknown()),
    expected: Type.Optional(Type.Unknown()),
  }),
);

function runNode(cwd: string, args: string[], signal: AbortSignal, log: string) {
  signal.throwIfAborted();
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const group = child.pid;
    let force: NodeJS.Timeout | undefined;
    function kill(sig: NodeJS.Signals) {
      if (group === undefined) return;
      try {
        process.kill(-group, sig);
      } catch (e) {
        if (!(e instanceof Error && 'code' in e && e.code === 'ESRCH')) throw e;
      }
    }
    function stop() {
      kill('SIGTERM');
      force = setTimeout(() => kill('SIGKILL'), 1000);
    }
    signal.addEventListener('abort', stop, { once: true });
    const stdout: Buffer[] = [],
      stderr: Buffer[] = [];
    child.stdout.on('data', (data) => stdout.push(data));
    child.stderr.on('data', (data) => stderr.push(data));
    child.on('error', reject);
    child.on('close', (code, reason) => {
      signal.removeEventListener('abort', stop);
      clearTimeout(force);
      try {
        if (signal.aborted) kill('SIGKILL');
        writeFileSync(log, Buffer.concat(stdout));
        writeFileSync(`${log}.stderr`, Buffer.concat(stderr));
        writeFileSync(
          `${log}.process.json`,
          JSON.stringify({ node: process.execPath, version: process.version, args, cwd, code, reason }),
        );
        signal.throwIfAborted();
        if (reason) throw new Error(`检查进程中止 ${reason}：${log}.stderr`);
        resolve(code);
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function jsonProbe(
  cwd: string,
  path: string,
  signal: AbortSignal,
  log: string,
  args: string[] = [],
): Promise<unknown> {
  const code = await runNode(cwd, [path, ...args], signal, log);
  if (code !== 0) throw new Error(`检查进程失败 ${path} (${code})：${log}.stderr`);
  return JSON.parse(readFileSync(log, 'utf8'));
}

export function runProbe(cwd: string, script: string, signal: AbortSignal, log: string, args: string[] = []) {
  return jsonProbe(cwd, checkedPath(cwd, script, [script]), signal, log, args);
}

async function observe(cwd: string, check: Contract['probes'][number], signal: AbortSignal, log: string) {
  if ('source' in check) {
    const path = `${log}.mjs`;
    writeFileSync(path, check.source, { mode: 0o600 });
    return jsonProbe(cwd, path, signal, log);
  }
  if (!('test' in check)) return runProbe(cwd, check.script, signal, log);
  const path = checkedPath(cwd, check.script, [check.script]);
  const code = await runNode(cwd, ['--test', `--test-reporter=${reporter}`, path], signal, log);
  let rows;
  try {
    rows = decode(reportSchema, readFileSync(log, 'utf8'));
  } catch (error) {
    throw new Error(`未验证：报告无效 ${log}`, { cause: error });
  }
  const targets = rows.filter((row) => row.name === check.test);
  if (targets.length !== 1 || rows.some((row) => row.name !== check.test && row.status !== 'pass'))
    throw new Error(`未验证：目标缺失、重名或其他用例未通过 ${check.test} · ${log}`);
  const [{ status, actual, expected }] = targets;
  if (code === 0 && status === 'pass') return { status };
  if (code === 1 && status === 'fail') return { status, actual, expected };
  throw new Error(`未验证：${check.test} ${status}，退出码 ${code} · ${log}`);
}

export async function measure(
  cwd: string,
  checks: Contract['probes'],
  phase: 'before' | 'expected',
  signal: AbortSignal,
  folder: string,
) {
  const results = [];
  for (const [i, check] of checks.entries()) {
    const log = join(folder, `${i}.json`);
    const actual = await observe(cwd, check, signal, log);
    const expected = check[phase];
    results.push({ id: check.id, actual, expected, pass: isDeepStrictEqual(actual, expected), log });
  }
  return results;
}
