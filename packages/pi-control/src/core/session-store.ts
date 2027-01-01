import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { controlRootDir, validateSessionId, type ControlSessionMeta } from '../types.ts';

export function saveSessionFile(dir: string, name: 'meta.json' | 'surface.json', value: unknown) {
  const file = join(dir, name);
  writeFileSync(file + '.tmp', JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(file + '.tmp', file);
}

export function loadSessionMeta(id: string, dir?: string): ControlSessionMeta {
  const sessionDir = join(controlRootDir(dir), validateSessionId(id));
  const m = JSON.parse(readFileSync(join(sessionDir, 'meta.json'), 'utf8'));
  if (m.domains?.factory) {
    m.factoryRootDir = m.domains.factory.factoryRootDir;
    m.factoryTaskIds = m.domains.factory.factoryTaskIds;
  }
  if (existsSync(join(sessionDir, 'surface.json')))
    m.surface = JSON.parse(readFileSync(join(sessionDir, 'surface.json'), 'utf8'));
  return m;
}
