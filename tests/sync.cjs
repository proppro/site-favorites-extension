const assert = require('node:assert/strict');
const path = require('node:path');
const withExtension = require('./browser.cjs');

withExtension(path.resolve(__dirname, '..'), async (worker, context) => {
  const a = 'https://one.example', b = 'https://two.example', c = 'https://three.example';
  const independent = [{ url: b, title: 'My second site' }, { url: 'https://old.example', title: 'Old' }];
  const icon = 'data:image/svg+xml;base64,' + Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle r="8"/></svg>'
  ).toString('base64');
  const state = () => worker.evaluate(() => chrome.storage.local.get(null));
  const select = key => worker.evaluate(key => handleModeMenu({ menuItemId: MENU[key] }), key);
  const ids = await worker.evaluate(async ({ a, b, icon }) => {
    await queueFavorites(() => {});
    self.realIcon = fetchIconDataUrl;
    fetchIconDataUrl = async () => icon;
    const folder = await chrome.bookmarks.create({ title: 'Test folder' });
    const add = (title, url) => chrome.bookmarks.create({ title, url, parentId: folder.id });
    const first = await add('One', a + '/page');
    const second = await add('Two', b + '/page');
    const other = await add('Other', a + '/other');
    await add('Ignored', 'chrome://version/');
    return { folder: folder.id, first: first.id, second: second.id, other: other.id };
  }, { a, b, icon });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  await page.goto('chrome-extension://' + new URL(worker.url()).host + '/popup.html');
  const waitForSites = urls => page.waitForFunction(expected =>
    JSON.stringify([...document.querySelectorAll('.fav-item')].map(el => el.dataset.url)) ===
    JSON.stringify(expected), urls);
  await waitForSites([a, b]);
  await worker.evaluate(async ({ independent, icon, a }) => {
    await Promise.all(inFlightIconFetches.values());
    await chrome.storage.local.set({ favorites: independent, ['icon:' + independent[1].url]: icon });
    await chrome.storage.local.remove('icon:' + a);
    self.scans = 0;
    const getTree = chrome.bookmarks.getTree.bind(chrome.bookmarks);
    chrome.bookmarks.getTree = () => { scans++; return getTree(); };
    self.requested = [];
    fetchIconDataUrl = async (origin, page, refresh, tab, bookmarkId) => {
      requested.push({ origin, bookmarkId });
      return icon;
    };
  }, { independent, icon, a });
  await waitForSites(independent.map(site => site.url));
  assert.ok(!(await state()).syncEnabled);
  const tree = () => worker.evaluate(() => chrome.bookmarks.getSubTree('0'));
  const initial = await tree();
  await select('sync');
  await waitForSites([a, b]);
  await page.waitForFunction(src => document.querySelector('.fav-icon').src === src, icon);
  assert.deepEqual(await worker.evaluate(() => requested), [{ origin: a, bookmarkId: ids.first }]);
  assert.equal(await worker.evaluate(() => scans), 1);
  assert.deepEqual((await state()).favorites, independent);
  console.log('First sync, deduplication, URL filtering and shared cache passed');

  await page.mouse.move(27, 29);
  await page.mouse.down();
  await page.mouse.move(65, 29);
  await page.mouse.up();
  await waitForSites([b, a]);
  await page.waitForFunction(() => !suppressNextFavRender);
  await page.mouse.move(65, 29);
  await page.mouse.down();
  await waitForSites([b]);
  await page.mouse.up();
  await page.waitForFunction(() => !suppressNextFavRender);
  assert.deepEqual(await tree(), initial);
  assert.equal((await state()).syncedFavorites[1].hidden, true);
  await select('independent');
  await waitForSites(independent.map(site => site.url));
  assert.equal((await state())['icon:' + a], icon);
  assert.equal(await worker.evaluate(url => deleteFavorite(url, true).then(r => r.ok), b), false);
  await select('sync');
  await waitForSites([b]);
  await select('restore');
  await waitForSites([b, a]);
  assert.deepEqual(await tree(), initial);
  assert.equal((await state())['icon:' + independent[1].url], icon);
  console.log('Mode isolation, drag order, hide and restore without editing Chrome bookmarks passed');

  await page.locator('.fav-item').nth(1).hover();
  await page.waitForFunction(() => document.getElementById('tooltip')?.classList.contains('visible'));
  await worker.evaluate(id => chrome.bookmarks.remove(id), ids.first);
  await page.waitForFunction(() => {
    const item = document.querySelectorAll('.fav-item')[1];
    const tip = document.getElementById('tooltip');
    return item?.dataset.label === 'Other' && item.getAttribute('aria-label') === 'Other' &&
      tip?.classList.contains('visible') && tip.textContent === 'Other';
  });
  await worker.evaluate(id => chrome.bookmarks.update(id, { title: 'Renamed' }), ids.other);
  await page.waitForFunction(() => {
    const item = document.querySelectorAll('.fav-item')[1];
    const tip = document.getElementById('tooltip');
    return item?.dataset.label === 'Renamed' && item.getAttribute('aria-label') === 'Renamed' &&
      tip?.classList.contains('visible') && tip.textContent === 'Renamed';
  });
  await worker.evaluate(({ id, c }) => chrome.bookmarks.update(id, { url: c + '/new' }), { id: ids.other, c });
  await waitForSites([b, c]);
  await page.waitForFunction(async () => !Object.hasOwn(await chrome.storage.local.get('icon:https://one.example'), 'icon:https://one.example'));
  const newId = await worker.evaluate(async url => (await chrome.bookmarks.create({ url, title: 'New' })).id, a);
  await waitForSites([b, c, a]);
  assert.equal(await worker.evaluate(() => scans), 2);
  await worker.evaluate(id => chrome.bookmarks.removeTree(id), ids.folder);
  await waitForSites([a]);
  assert.equal((await state())['icon:' + b], icon);
  assert.deepEqual((await state()).favorites, independent);
  await worker.evaluate(id => { bookmarkIndex = undefined; return chrome.bookmarks.remove(id); }, newId);
  await waitForSites([]);
  await select('independent');
  await waitForSites(independent.map(site => site.url));
  console.log('Incremental sync, rename, URL edit, last duplicate, folder deletion and cold index passed');

  const local = await worker.evaluate(async ({ a, icon }) => {
    const node = await chrome.bookmarks.create({ url: a + '/full', title: 'A' });
    await queueFavorites(() => {});
    await Promise.all(inFlightIconFetches.values());
    const realFetch = fetchIconCandidate;
    const globe = await readBookmarkIcon(a, node.id);
    const lookups = [];
    fetchIconCandidate = async url => { lookups.push(url); return icon; };
    const result = await realIcon(a, a, false, null, node.id);
    fetchIconCandidate = realFetch;
    return { globe, result, lookups };
  }, { a, icon });
  assert.equal(local.globe, null);
  assert.equal(local.result, icon);
  assert.equal(local.lookups.length, 1);
  assert.equal(new URL(local.lookups[0]).searchParams.get('pageUrl'), a + '/full');
  console.log('Browser favicon lookup and default globe filtering passed');

  // Model a large import without writing thousands of records to Chrome.
  const originalList = (await state()).favorites;
  await worker.evaluate(() => {
    requested.length = 0;
    self.bulkScans = 0;
    chrome.bookmarks.getTree = async () => {
      bulkScans++;
      return [{ children: Array.from({ length: 5000 }, (_, i) => ({
        id: String(i), title: 'Bulk ' + i, url: 'https://bulk' + i + '.example/page'
      })) }];
    };
  });
  await select('sync');
  await page.waitForFunction(() => document.querySelectorAll('.fav-item').length === 5000);
  await page.waitForFunction(() => document.querySelector('.fav-icon')?.src.startsWith('data:image/svg+xml;base64,'));
  await page.evaluate(() => { panel.scrollTop = panel.scrollHeight; });
  await page.waitForFunction(() => document.querySelector('.fav-item:last-child img')?.src.startsWith('data:image/svg+xml;base64,'));
  const stats = await worker.evaluate(() => ({ requests: requested.length, scans: bulkScans }));
  assert.equal(stats.scans, 1);
  assert.ok(stats.requests > 0 && stats.requests < 200);
  await select('independent');
  await waitForSites(originalList.map(site => site.url));
  assert.deepEqual((await state()).favorites, originalList);
  console.log('5,000 sites, one scan, ' + stats.requests + ' icon requests across first and last screens');

  await worker.evaluate(() => { chrome.bookmarks.getTree = async () => { throw Error('scan failed'); }; });
  await assert.rejects(select('sync'), /scan failed/);
  assert.equal((await state()).syncEnabled, false);
  assert.deepEqual((await state()).favorites, originalList);
  console.log('Failed scan preserved independent mode');

  await page.close();
  const mixed = await worker.evaluate(async () => {
    const a = 'https://alpha.example', b = 'https://beta.example';
    chrome.bookmarks.getTree = async () => [{ children: [
      { id: 'a', url: a, title: 'Alpha' }, { id: 'b', url: b, title: 'Beta' }
    ] }];
    await handleModeMenu({ menuItemId: MENU.sync });
    const send = (id, node) => handleBookmarks([{ id, node }]);
    const snapshot = () => queueFavorites(s => s.synced.map(f => [f.title, !!f.hidden]));
    await deleteFavorite(a, true);
    await Promise.all([
      send('extra', { url: a + '/second', title: 'Second' }),
      send('extra', { title: 'Promoted' }),
      send('a', null)
    ]);
    const promoted = await snapshot();
    await Promise.all([
      send('extra', null), send('again', { url: a, title: 'Returned' }),
      send('b', { title: 'Updated' })
    ]);
    const returned = await snapshot();
    await Promise.all([
      send('again', { title: 'Synced' }),
      handleModeMenu({ menuItemId: MENU.independent }),
      send('later', { url: 'https://later.example', title: 'Independent' })
    ]);
    return { promoted, returned, switched: await snapshot(),
      independent: await queueFavorites(s => s.favs.at(-1).title) };
  });
  assert.deepEqual(mixed.promoted, [['Promoted', true], ['Beta', false]]);
  assert.deepEqual(mixed.returned, [['Updated', false], ['Returned', false]]);
  assert.deepEqual(mixed.switched, [['Updated', false], ['Synced', false]]);
  assert.equal(mixed.independent, 'Independent');
  console.log('Grouped edits preserve hidden state, re-add order and mode boundaries');
});
