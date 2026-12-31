import { chromium } from 'playwright-core';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { app } from './app.mjs';

export async function observe(stale) {
  const browser = await chromium.launch({ channel: 'chrome' });
  const identity = 'session=export-test';
  const grants = new Map([[identity, new Set(Array.from({ length: 120 }, (_, i) => i + 1))]]);
  const service = app(grants, stale);
  try {
    service.listen(0, '127.0.0.1');
    await once(service, 'listening');
    const url = `http://127.0.0.1:${service.address().port}`;
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.context().addCookies([{ url, name: 'session', value: 'export-test' }]);
    const choose = (id) => page.check(`input[value="${id}"]`);
    const download = async (selector) => {
      const [file] = await Promise.all([page.waitForEvent('download'), page.click(selector)]);
      return (await readFile(await file.path(), 'utf8')).split('\n').map((row) => row.split(','));
    };
    await page.goto(url);
    await choose(17);
    await choose(42);
    const selected = await download('#batch');
    const single = await download('#single');
    const transitions = [];
    for (const [action, id] of [
      ['#next', 51],
      ['#filter', 21],
    ]) {
      await page.goto(url);
      await choose(17);
      await page.click(action);
      const count = await page.locator('output').textContent();
      const disabled = await page.isDisabled('#batch');
      await choose(id);
      transitions.push({ count, disabled, rows: await download('#batch') });
    }
    await page.goto(url);
    await choose(17);
    await choose(42);
    const visible = () => [17, 42].filter((id) => grants.get(identity).has(id));
    const before = visible();
    grants.get(identity).delete(42);
    const after = visible();
    let downloads = 0;
    page.on('download', () => downloads++);
    const [response] = await Promise.all([
      page.waitForResponse(url + '/exports/selected'),
      page.click('#batch'),
    ]);
    await page.waitForSelector('body[data-finished]');
    const empty = await page.request.post(url + '/exports/selected', { data: { ids: [] } });
    return {
      selected,
      single,
      transitions,
      before,
      after,
      status: response.status(),
      body: await response.text(),
      attachment: await response.headerValue('content-disposition'),
      downloads,
      empty: empty.status(),
    };
  } finally {
    await browser.close();
    service.close();
  }
}
