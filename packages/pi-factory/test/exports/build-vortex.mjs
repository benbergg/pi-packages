// Build committed trees away from the source checkout. Reuse installed external packages, never workspace dist.
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

export const entry = 'packages/mcp/dist/src/server.js';
export function build(repo, revision, root) {
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { maxBuffer: 64 * 1024 * 1024 });
  const tree = git('rev-parse', `${revision}^{tree}`).toString().trim();
  const dir = join(root, tree);
  mkdirSync(dir);
  const packages = ['shared', 'hub', 'server', 'mcp', 'extension', 'vortex-bench'];
  const archive = git(
    'archive',
    tree,
    'tsconfig.base.json',
    'package.json',
    ...packages.map((p) => 'packages/' + p),
  );
  execFileSync('tar', ['-x', '-C', dir], { input: archive });
  for (const pkg of packages) {
    const cwd = join(dir, 'packages', pkg);
    const modules = join(cwd, 'node_modules');
    const installed = join(repo, 'packages', pkg, 'node_modules');
    mkdirSync(modules);
    for (const name of readdirSync(installed)) {
      if (name.startsWith('.') || name === '@vortex-browser') continue;
      symlinkSync(realpathSync(join(installed, name)), join(modules, name));
    }
    mkdirSync(join(modules, '@vortex-browser'));
    for (const local of ['shared', 'hub'])
      if (existsSync(join(installed, '@vortex-browser', local)))
        symlinkSync(join(dir, 'packages', local), join(modules, '@vortex-browser', local));
    if (pkg === 'vortex-bench') continue;
    const run = (bin, ...args) => execFileSync(bin, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    if (pkg === 'extension') {
      run(join(installed, '.bin/vite'), 'build');
      run(process.execPath, 'scripts/build-page-side.mjs');
    } else run(join(installed, '.bin/tsc'));
  }
  const mcp = join(dir, entry);
  const build = createHash('sha256').update(readFileSync(mcp)).digest('hex');
  const info = { dir, tree, build, mcp };
  writeFileSync(join(dir, 'build.json'), JSON.stringify(info));
  return info;
}
