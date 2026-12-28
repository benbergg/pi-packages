import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MANAGED_MARKER } from './tabconfig.ts';

export function tabConfigsDir(home: string): string {
  return path.join(home, '.warp', 'tab_configs');
}

function assertDir(dir: string): void {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`Warp tab_configs 目录不存在：${dir}`);
  }
}

function isManaged(content: string): boolean {
  return content.split('\n', 1)[0] === MANAGED_MARKER;
}

function unescape(value: string): string {
  return value.replace(/\\(["\\nrt])/g, (_match, char: string) => {
    switch (char) {
      case 'n': return '\n';
      case 'r': return '\r';
      case 't': return '\t';
      default: return char;
    }
  });
}

function extractName(content: string): string | undefined {
  const match = /^name = "((?:[^"\\]|\\.)*)"$/m.exec(content);
  return match ? unescape(match[1]) : undefined;
}

export type WriteResult =
  | { status: 'written'; path: string }
  | { status: 'overwritten'; path: string; backup?: string }
  | { status: 'rejected'; path: string; reason: 'unmanaged' };

export function writeTabConfig(options: { dir: string; fileName: string; content: string; force?: boolean }): WriteResult {
  const { dir, fileName, content, force = false } = options;
  assertDir(dir);
  const target = path.join(dir, fileName);
  if (!fs.existsSync(target)) {
    fs.writeFileSync(target, content);
    return { status: 'written', path: target };
  }
  if (isManaged(fs.readFileSync(target, 'utf8'))) {
    fs.writeFileSync(target, content);
    return { status: 'overwritten', path: target };
  }
  if (!force) return { status: 'rejected', path: target, reason: 'unmanaged' };
  const backup = `${target}.bak`;
  fs.copyFileSync(target, backup);
  fs.writeFileSync(target, content);
  return { status: 'overwritten', path: target, backup };
}

export interface ManagedEntry {
  file: string;
  name: string;
}

export function listManagedTabConfigs(dir: string): ManagedEntry[] {
  assertDir(dir);
  const entries: ManagedEntry[] = [];
  for (const file of fs.readdirSync(dir).filter(name => name.endsWith('.toml')).sort()) {
    const content = fs.readFileSync(path.join(dir, file), 'utf8');
    if (!isManaged(content)) continue;
    entries.push({ file, name: extractName(content) ?? file });
  }
  return entries;
}

export function resolveReopenFile(dir: string, name: string) {
  const entry = listManagedTabConfigs(dir).find(item => item.file.startsWith('pi-reopen-') && item.name === name);
  return { file: entry?.file ?? `pi-reopen-${randomUUID()}.toml`, reused: !!entry };
}

export type RemoveResult =
  | { status: 'removed'; path: string }
  | { status: 'not-found' }
  | { status: 'unmanaged'; path: string };

export function removeManagedTabConfig(dir: string, target: string): RemoveResult {
  assertDir(dir);
  const files = fs.readdirSync(dir).filter(name => name.endsWith('.toml')).sort();
  const byFile = files.find(file => file === target || file === `${target}.toml`);
  const file = byFile ?? files.find(candidate => {
    const content = fs.readFileSync(path.join(dir, candidate), 'utf8');
    return isManaged(content) && extractName(content) === target;
  });
  if (!file) return { status: 'not-found' };
  const targetPath = path.join(dir, file);
  if (!isManaged(fs.readFileSync(targetPath, 'utf8'))) return { status: 'unmanaged', path: targetPath };
  fs.unlinkSync(targetPath);
  return { status: 'removed', path: targetPath };
}
