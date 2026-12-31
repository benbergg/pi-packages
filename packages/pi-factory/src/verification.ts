import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkedPath } from './git.ts';
import type { Contract } from './plan.ts';

// Project-owned Node probes are trusted code. stdout is one complete JSON observation.
export function runProbe(cwd: string, script: string, signal: AbortSignal, log: string, args: string[] = []) {
  signal.throwIfAborted();
  const path = checkedPath(cwd, script, [script]);
  return new Promise<unknown>((resolve, reject) => {
    const child = spawn(process.execPath, [path, ...args], {
      cwd,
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
        signal.throwIfAborted();
        if (code !== 0) throw new Error(`检查进程失败 ${script} (${code ?? reason})：${log}.stderr`);
        resolve(JSON.parse(readFileSync(log, 'utf8')));
      } catch (error) {
        reject(error);
      }
    });
  });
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
    const actual = await runProbe(cwd, check.script, signal, log);
    const expected = check[phase];
    results.push({ id: check.id, actual, expected, pass: isDeepStrictEqual(actual, expected), log });
  }
  return results;
}
