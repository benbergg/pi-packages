import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { build, entry } from './build-vortex.mjs';
import { launch } from './vortex-instance.mjs';
import { compare, schedule } from '../../src/vortex.ts';

const expected = {
  pages: [['1', '2'], ['3', '4'], ['5'], ['6', '7'], ['8', '9'], ['10']],
  staleBlocked: true,
  retries: 1,
};
const html = `<!doctype html><button onclick="window.clicks++">Advance</button><main></main><script>
window.clicks=0;
window.readPage=async page=>{
  let retries=0;
  let res=await fetch('/rows/'+page);
  if(res.status===503){retries++;res=await fetch('/rows/'+page+'?retry');}
  if(!res.ok)throw Error('page unavailable');
  const list=document.querySelector('main');
  list.replaceChildren(...(await res.json()).map(row=>{
    const el=document.createElement('div');el.dataset.id=row.id;el.textContent=row.text;return el;
  }));
  return {page,ids:[...list.children].map(el=>el.dataset.id),clicks:window.clicks,retries};
};</script>`;

test('Vortex runCase：隔离双构建，短页、慢页、重复文案、末页、重试和旧 ref', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'factory-vortex-')));
  t.diagnostic(`原始记录：${root}`);
  const cleanup = [];
  t.after(async () => {
    for (const fn of cleanup.reverse()) await fn();
  });
  const requests = [];
  const fixture = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.url === '/' || req.url === '/?next') {
      res.setHeader('Content-Type', 'text/html');
      res.end(html);
      return;
    }
    if (!req.url.startsWith('/rows/')) {
      res.writeHead(404).end();
      return;
    }
    requests.push(req.url);
    if (req.url === '/rows/4') {
      res.writeHead(503).end();
      return;
    }
    const page = Number(req.url.split('/')[2].split('?')[0]);
    const rows = expected.pages[page - 1].map((id) => ({ id, text: ['3', '4'].includes(id) ? 'same' : id }));
    setTimeout(() => res.end(JSON.stringify(rows)), page === 3 ? 150 : 0);
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  cleanup.push(() => fixture.close());
  const page = `http://127.0.0.1:${fixture.address().port}/`;
  const config = {
    script: 'vortex-case.mjs',
    pairs: 2,
    warmup: 0,
    rounds: 1,
    operations: { page, entry, targetPercent: 20, minSaved: 1 },
    expected,
  };
  const builds = [];
  for (const ref of ['75bfa83', '7ed7629']) {
    const info = build(process.env.VORTEX_REPO, ref, root);
    const dir = join(root, ref);
    mkdirSync(dir);
    builds.push(await launch(info, dir, (fn) => cleanup.push(fn)));
  }
  const [control, candidate] = builds.map((b) => b.tree);
  const order = schedule(config, control, candidate);
  writeFileSync(join(root, 'request.json'), JSON.stringify({ config, control, candidate, order }));
  for (const scenario of ['batch', 'partial', 'drop', 'old']) {
    const output = join(root, scenario);
    mkdirSync(output);
    const raw = [];
    for (const { trees } of order) {
      const pair = [];
      for (const tree of trees) {
        const info = builds.find((b) => b.tree === tree);
        const folder = join(output, `${raw.length}-${pair.length}`);
        mkdirSync(folder);
        // Intentionally point both sides at the old MCP for one negative control.
        const mcp = scenario === 'old' ? builds[0].mcp : info.mcp;
        const mode =
          tree === control || scenario === 'old'
            ? 'single'
            : scenario === 'drop' && !raw.length
              ? 'batch'
              : scenario;
        requests.length = 0;
        await promisify(execFile)(
          process.execPath,
          [
            '--import',
            join(info.dir, 'packages/vortex-bench/node_modules/tsx/dist/loader.mjs'),
            join(import.meta.dirname, 'vortex-case.mjs'),
            folder,
            mode,
          ],
          {
            cwd: folder,
            env: { ...info.env, VORTEX_MCP_BIN: mcp, PLAYGROUND_URL: page },
            timeout: 60000,
          },
        );
        const sample = JSON.parse(readFileSync(join(folder, 'case.json')));
        assert.deepEqual(requests, [
          '/rows/1',
          '/rows/2',
          '/rows/3',
          '/rows/4',
          '/rows/4?retry',
          '/rows/5',
          '/rows/6',
        ]);
        pair.push({ ...sample, tree, instance: info.instance, stamp: info.stamp, requests: [...requests] });
      }
      raw.push(pair);
      writeFileSync(join(output, 'pairs.json'), JSON.stringify(raw, null, 2));
    }
    const verdict = compare(config, control, candidate, raw, true);
    const retention = compare(config, control, candidate, raw);
    writeFileSync(join(output, 'decision.json'), JSON.stringify({ retention, verdict }));
    const outcomes = {
      batch: ['retained', 'accepted'],
      partial: ['retained', 'rejected'],
      drop: ['rejected', 'rejected'],
      old: ['unverified', 'unverified'],
    };
    assert.deepEqual([retention.status, verdict.status], outcomes[scenario], verdict.reason);
    if (scenario === 'drop') {
      assert.deepEqual(raw[0][1].observed.pages, expected.pages);
      assert.deepEqual(raw[1][0].observed.pages.at(-1), []);
    }
    t.diagnostic(
      `${scenario} · ${verdict.reason} · 逐轮 MCP 调用次数：${JSON.stringify(raw.map((pair) => pair.map((r) => r.operations)))}`,
    );
  }
});
