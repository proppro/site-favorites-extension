// Compare an unpacked v1.6.0 with this checkout using real MV3 storage.
// The first two cases replay notifications. The final case uses real Chrome
// bookmark events. The popup is closed, and both runs use a warm site index.
const path = require('node:path');
const withExtension = require('./browser.cjs');

function measure(dir, count) {
  return withExtension(dir, worker => worker.evaluate(async count => {
    const sites = Array.from({ length: count }, (_, i) => ({
      id: 'site-' + i, url: 'https://site' + i + '.example/', title: 'Site ' + i
    }));
    chrome.bookmarks.getTree = async () => [{ children: sites }];
    await handleModeMenu({ menuItemId: MENU.sync });
    const local = chrome.storage.local;
    const state = async () => (await local.get('syncedFavorites')).syncedFavorites;
    const before = await state();
    if (before.length !== count) throw Error('Seed failed');

    const edits = [];
    for (let i = 0; i < 100; i++) {
      const site = sites[i % count];
      const id = 'extra-' + i;
      edits.push({ id, node: { url: site.url + 'article', title: 'Article' } },
        { id, node: { title: 'Edited' } }, { id, node: null });
    }
    const times = [];
    for (let round = 0; round < 6; round++) {
      const start = performance.now();
      for (const edit of edits) await handleBookmarks([edit]);
      if (round) times.push(performance.now() - start);
    }
    if (JSON.stringify(before) !== JSON.stringify(await state()) ||
        bookmarkIndex.origins.size !== count) throw Error('Duplicate handling changed the result');
    const result = { events: edits.length, duplicateMs: times.sort((a, b) => a - b)[2] };

    if (count >= 1000) {
      // Each separate notification changes a different displayed title.
      const set = local.set.bind(local);
      let writes = 0;
      local.set = updates => {
        if (updates.syncedFavorites) writes++;
        return set(updates);
      };
      const batch = sites.slice(0, 200).map(({ id }, i) => ({ id, node: { title: 'Renamed ' + i } }));
      const start = performance.now();
      await Promise.all(batch.map(edit => handleBookmarks([edit])));
      result.burstMs = performance.now() - start;
      result.writes = writes;
      const expected = before.map((site, i) => i < batch.length ? { ...site, title: batch[i].node.title } : site);
      if (JSON.stringify(expected) !== JSON.stringify(await state())) throw Error('Missing edits');

      // Include Chrome's own bookmark writes and event delivery this time.
      writes = 0;
      const incoming = Array.from({ length: 300 }, (_, i) => ({
        url: 'https://new' + i + '.example/path', title: 'New ' + i
      }));
      const received = [];
      const done = new Promise(resolve => {
        chrome.bookmarks.onCreated.addListener((id, node) => {
          received.push({ url: new URL(node.url).origin, title: node.title, bookmarkId: id });
          if (received.length === incoming.length) resolve();
        });
      });
      const started = performance.now();
      await Promise.all(incoming.map(node => chrome.bookmarks.create(node)));
      await done;
      await queueFavorites(() => {});
      result.createMs = performance.now() - started;
      result.createWrites = writes;
      const stored = await state();
      if (stored.length !== expected.length + received.length || expected.concat(received).some((site, i) =>
        site.url !== stored[i].url || site.title !== stored[i].title || site.bookmarkId !== stored[i].bookmarkId)) {
        throw Error('Created bookmarks or order differ');
      }
    }
    return result;
  }, count));
}

(async () => {
  if (!process.argv[2]) throw Error('Pass the folder containing the original v1.6.0 manifest');
  for (const count of [100, 1000, 5000]) {
    const before = await measure(path.resolve(process.argv[2]), count);
    const after = await measure(path.resolve(__dirname, '..'), count);
    console.log({ count, before, after, duplicateSpeedup: before.duplicateMs / after.duplicateMs,
      ...(before.writes && { burstSpeedup: before.burstMs / after.burstMs,
        createSpeedup: before.createMs / after.createMs }) });
  }
})();
