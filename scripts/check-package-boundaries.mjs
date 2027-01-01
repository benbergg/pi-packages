import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

const root = resolve('packages');
const packages = new Set(readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name));

function check(owner, dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory() && !['node_modules', 'dist', '.git'].includes(entry.name)) check(owner, file);
    if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(file)) continue;
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
    function visit(node) {
      // Include require(), import(), and paths assigned to a variable before loading.
      if (ts.isStringLiteralLike(node)) {
        const spec = node.text;
        const [target, subdir] = spec.startsWith('.') || spec.startsWith('/')
          ? relative(root, resolve(dirname(file), spec)).split(sep) : spec.split('/');
        if (target !== owner && packages.has(target) && subdir === 'src') {
          const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
          console.error(`${relative(process.cwd(), file)}:${line + 1}: ${spec} 引用了其他包的私有源码，请使用 package.json exports`);
          process.exitCode = 1;
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
}
for (const name of packages) check(name, join(root, name));
