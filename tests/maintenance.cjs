const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const withExtension = require('./browser.cjs');

function svg(color) {
  return '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="' + color + '"/></svg>';
}

function data(color) {
  return 'data:image/svg+xml;base64,' + Buffer.from(svg(color)).toString('base64');
}

withExtension(path.resolve(__dirname, '..'), async (worker, context) => {
  let file = '/first.svg';
  let color = 'red';
  let offline = false;
  const server = http.createServer((req, res) => {
    if (offline) return res.writeHead(503).end();
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<link rel="icon" href="' + file + '"><p>Test</p>');
    }
    if (req.url !== file) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'max-age=604800' });
    res.end(color ? svg(color) : '<svg broken');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const iconKey = 'icon:' + origin;
    const checkKey = 'iconCheck:' + origin;
    const state = () => worker.evaluate(() => chrome.storage.local.get(null));
    const alarm = await worker.evaluate(() => chrome.alarms.get(MAINTENANCE_ALARM));
    assert.equal(alarm.periodInMinutes, 30);
    await worker.evaluate(({ origin, iconKey, icon }) => chrome.storage.local.set({
      favorites: [{ url: origin }], [iconKey]: icon
    }), { origin, iconKey, icon: data('black') });
    const popup = await context.newPage();
    popup.setDefaultTimeout(6000);
    await popup.goto('chrome-extension://' + new URL(worker.url()).host + '/popup.html');
    const waitForIcon = color => popup.waitForFunction(src =>
      document.querySelector('.fav-icon')?.src === src, data(color));
    await waitForIcon('black');
    const site = await context.newPage();
    await site.goto(origin);
    await waitForIcon('red');
    file = '/second.svg';
    color = 'blue';
    await site.evaluate(file => { document.querySelector('link').href = file; }, file);
    await waitForIcon('blue');
    console.log('Chrome favicon change reached open popup');

    color = 'green';
    const recent = (await state())[checkKey];
    assert.ok(recent.source);
    await worker.evaluate(({ origin, file }) => syncTabIcon(origin, origin + file), { origin, file });
    assert.equal((await state())[iconKey], data('blue'));
    await worker.evaluate(key => chrome.storage.local.get(key).then(s => chrome.storage.local.set({
      [key]: { ...s[key], checkedAt: Date.now() - 2 * DAY }
    })), checkKey);
    await site.reload();
    await waitForIcon('green');
    console.log('Same URL cooldown and cache revalidation passed');

    await site.close();
    file = '/third.svg';
    color = 'purple';
    const expire = () => worker.evaluate(key => chrome.storage.local.set({
      [key]: { checkedAt: Date.now() - 31 * DAY }
    }), checkKey);
    await worker.evaluate(() => maintainIcons());
    assert.equal((await state())[iconKey], data('green'));
    await expire();
    await worker.evaluate(() => chrome.alarms.create(MAINTENANCE_ALARM, { when: Date.now() + 200 }));
    await waitForIcon('purple');
    console.log('Alarm refreshed expired icon using new homepage link');

    for (const unavailable of [false, true]) {
      color = null;
      offline = unavailable;
      await expire();
      await worker.evaluate(() => maintainIcons());
      const failed = await state();
      assert.equal(failed[iconKey], data('purple'));
      assert.ok(failed[checkKey].retryAt > Date.now());
      await worker.evaluate(() => maintainIcons());
      assert.deepEqual((await state())[checkKey], failed[checkKey]);
    }
    console.log('Broken SVG and offline site kept the last good icon and backed off');

    await popup.close();
    const result = await worker.evaluate(async () => {
      const favorites = Array.from({ length: 16 }, (_, i) => ({ url: 'https://s' + i + '.example' }));
      await chrome.storage.local.set({ favorites });
      const seen = new Set();
      let active = 0, max = 0;
      fetchIconDataUrl = async origin => {
        seen.add(origin);
        max = Math.max(max, ++active);
        await new Promise(r => setTimeout(r, 10));
        active--;
        return null;
      };
      await maintainIcons();
      const first = seen.size;
      await maintainIcons();
      const total = seen.size;
      const scheduledMax = max;
      max = 0;
      await Promise.all(favorites.map(({url}) => fetchAndCacheIcon(url, url)));
      return [first, scheduledMax, total, max];
    });
    assert.deepEqual(result, [12, 3, 16, 3]);
    console.log('Batch limits, concurrency and progress past failures passed');
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
