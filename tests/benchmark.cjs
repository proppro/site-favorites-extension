// Run with Playwright and Chrome for Testing installed. See README.
const withExtension = require('./browser.cjs');
const path = require('node:path');

function measure(dir, count) {
  return withExtension(dir, worker => worker.evaluate(async count => {
    const local = chrome.storage.local;
    const favorites = Array.from({ length: count }, (_, i) => ({
      url: 'https://site' + i + '.example', title: 'Site ' + i
    }));
    const canvas = new OffscreenCanvas(64, 64);
    const ctx = canvas.getContext('2d');
    ctx.font = 'bold 23px sans-serif';
    const iconCache = {};
    for (const [i, { url }] of favorites.entries()) {
      ctx.fillStyle = 'hsl(' + i % 360 + ',60%,40%)';
      ctx.fillRect(0, 0, 64, 64);
      ctx.fillStyle = 'white';
      ctx.fillText(String(i), 2, 40, 60);
      const png = await canvas.convertToBlob();
      iconCache[url] = asDataUrl('image/png', await png.arrayBuffer());
    }
    await local.set({ favorites, iconCache });
    // Include neither data generation nor one-time migration in warm timings.
    const origin = favorites[0].url;
    if (await fetchAndCacheIcon(origin, origin) !== iconCache[origin]) throw Error('seed failed');
    if (typeof CHECK_PREFIX !== 'undefined') {
      const checkedAt = Date.now();
      await local.set(Object.fromEntries(favorites.map(({ url }) =>
        [CHECK_PREFIX + url, { checkedAt, source: null }])));
    }
    const bytes = await local.getBytesInUse(null);
    async function median(operation) {
      const times = [];
      for (let batch = 0; batch < 8; batch++) {
        const t = performance.now();
        for (let j = 0; j < 5; j++) await operation(batch * 5 + j);
        if (batch) times.push((performance.now() - t) / 5);
      }
      return times.sort((a, b) => a - b)[3];
    }
    const hit = await median(i => {
      const url = favorites[i % count].url;
      return addOrEnsureFavorite(url + '/article', 'Article');
    });
    const write = await median(async i => {
      const icon = iconCache[favorites[1 + i % (count - 1)].url];
      if (await setCachedIcon(origin, icon) !== icon) throw Error('write failed');
    });
    return { bytes, hit, write };
  }, count));
}

(async () => {
  if (!process.argv[2]) throw Error('Pass the path to the v1.4 checkout');
  for (const count of [100, 1000, 2000, 3000]) {
    const before = await measure(path.resolve(process.argv[2]), count);
    const after = await measure(path.resolve(__dirname, '..'), count);
    console.log({ count, before, after, hitSpeedup: before.hit / after.hit, writeSpeedup: before.write / after.write });
  }
})();
