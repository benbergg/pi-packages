// Executed in a separate process with only this build's Hub, MCP and fixture environment.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const [folder, mode] = process.argv.slice(2);
const mcpBin = realpathSync(process.env.VORTEX_MCP_BIN);
const root = join(mcpBin, '../../../../..');
const info = JSON.parse(readFileSync(join(root, 'build.json')));
const build = createHash('sha256').update(readFileSync(mcpBin)).digest('hex');
assert.equal(info.build, build);
const { runCase } = await import(join(root, 'packages/vortex-bench/src/runner/run-case.ts'));
const playgroundUrl = process.env.PLAYGROUND_URL;
const calls = [];
let observed, page;
const metrics = await runCase(
  {
    name: 'factory-pagination',
    async run(ctx) {
      async function call(name, args = {}, allowError = false) {
        const res = await ctx.call(name, args);
        const text = res.content.map((c) => c.text).join('');
        calls.push({ name, args, text, isError: !!res.isError });
        if (res.isError && !allowError) throw Error(text);
        return text;
      }
      const tabs = JSON.parse(await call('vortex_tab_list'));
      const { id: tabId, url } = tabs.find((t) => t.url === playgroundUrl);
      page = url;
      const tree = await call('vortex_observe', { tabId });
      const ref = tree.match(/button "Advance" \[ref=(@[^\]]+)\]/)?.[1];
      ctx.assert(!!ref, 'missing Advance ref');
      await call('vortex_navigate', { tabId, url: playgroundUrl + '?next' });
      const stale = await call('vortex_act', { tabId, target: ref, action: 'click' }, true);
      const blocked = calls.at(-1).isError && /STALE_SNAPSHOT|STALE_REF|REF_NOT_FOUND/.test(stale);
      const pages = [1, 2, 3, 4, 5, 6];
      const code = 'return await window.readPage(page);';
      const evaluate = async (args) =>
        JSON.parse(await call('vortex_evaluate', { tabId, async: true, ...args }));
      const values = [];
      const batchSize = { single: 0, partial: 2, batch: 6, drop: 6 }[mode];
      assert.notEqual(batchSize, undefined);
      if (batchSize) {
        const body =
          mode === 'drop' ? 'const r=await window.readPage(page); if(page===6) r.ids.pop(); return r;' : code;
        const { results } = await evaluate({ pages: pages.slice(0, batchSize), intervalMs: 0, code: body });
        for (const item of results) values.push(item.result);
      }
      for (const page of pages.slice(batchSize))
        values.push(await evaluate({ code: `const page = ${page};\n${code}` }));
      observed = {
        pages: values.map((v) => v.ids),
        retries: values.reduce((n, v) => n + v.retries, 0),
        staleBlocked: blocked && values.every((v) => v.clicks === 0),
      };
      ctx.assert(
        values.every((v, i) => v.page === pages[i]),
        'wrong page',
      );
    },
  },
  { mcpBin, playgroundUrl, contractMetrics: true },
);
writeFileSync(join(folder, 'trace.json'), JSON.stringify({ calls, metrics }, null, 2));
assert.ok(metrics.passed, metrics.failureReason);
assert.equal(metrics.callCount, calls.length + 3);
writeFileSync(
  join(folder, 'case.json'),
  JSON.stringify({
    entry: mcpBin,
    loadedTree: info.tree,
    build,
    page,
    operations: metrics.callCount,
    observed,
    reset: metrics.passed,
  }),
);
