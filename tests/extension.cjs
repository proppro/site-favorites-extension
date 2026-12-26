const assert = require('node:assert/strict');
const path = require('node:path');
const withExtension = require('./browser.cjs');

withExtension(path.resolve(__dirname, '..'), async (worker, context) => {
  const urls = Array.from({ length: 8 }, (_, i) => 'https://site' + i + '.example');
  const icon = 'data:image/svg+xml;base64,' + Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle r="8"/></svg>'
  ).toString('base64');
  const getState = () => worker.evaluate(() => chrome.storage.local.get(null));
  await worker.evaluate(async ({ urls, icon }) => {
    // Use real extension storage, but never contact a website.
    self.requests = [];
    fetchIconDataUrl = async origin => { requests.push(origin); return icon; };
    const favorites = urls.map((url, i) => ({ url, title: 'Site ' + i }));
    const iconCache = Object.fromEntries(urls.map(url => [url, icon]));
    iconCache['https://deleted.example'] = icon;
    await chrome.storage.local.set({ favorites, iconCache });
  }, { urls, icon });

  // Interrupt migration between writing individual entries and removing the old cache.
  const interrupted = await worker.evaluate(async () => {
    const local = chrome.storage.local;
    const remove = local.remove;
    local.remove = async () => { throw Error('interrupted'); };
    try {
      await queueFavorites(() => {});
    } catch (err) {
      return err.message;
    } finally {
      local.remove = remove;
    }
  });
  assert.equal(interrupted, 'interrupted');
  assert.equal((await getState()).iconCache[urls[0]], icon);
  await worker.evaluate(() => queueFavorites(() => {}));
  const migrated = await getState();
  assert.equal(migrated.iconCache, undefined);
  assert.equal(migrated['icon:https://deleted.example'], undefined);
  for (const url of urls) assert.equal(migrated['icon:' + url], icon);
  assert.deepEqual(migrated.favorites.map(f => f.url), urls);
  console.log('Migration, retry and orphan cleanup passed');

  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto('chrome-extension://' + new URL(worker.url()).host + '/popup.html');
  await page.waitForFunction(() => document.querySelectorAll('.fav-item').length === 8);

  // Verify hover tooltip displays site names (e.g. GitHub, 微信) cleanly inside panel bounds.
  await worker.evaluate(async ([first, second]) => {
    const { favorites } = await chrome.storage.local.get('favorites');
    favorites[0].title = 'GitHub';
    favorites[5].title = '微信';
    await chrome.storage.local.set({ favorites });
  }, [urls[0], urls[5]]);
  await page.waitForFunction(() => document.querySelectorAll('.fav-item')[0]?.dataset.label === 'GitHub' &&
    document.querySelectorAll('.fav-item')[5]?.dataset.label === '微信');
  const verifyHoverTooltip = async (index, expected) => {
    const box = await page.locator('.fav-item').nth(index).boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForFunction(text => {
      const tip = document.getElementById('tooltip');
      return tip?.classList.contains('visible') && tip.textContent === text &&
        getComputedStyle(tip).visibility === 'visible';
    }, expected);
    const geom = await page.evaluate(i => {
      const item = document.querySelectorAll('.fav-item')[i];
      const panelRect = document.getElementById('panel').getBoundingClientRect();
      const itemRect = item.getBoundingClientRect();
      const tipRect = document.getElementById('tooltip').getBoundingClientRect();
      return { hasNativeTitle: item.hasAttribute('title'), panelRect, itemRect, tipRect };
    }, index);
    assert.equal(geom.hasNativeTitle, false);
    assert.ok(geom.tipRect.left >= geom.panelRect.left && geom.tipRect.right <= geom.panelRect.right + 1);
    assert.ok(geom.tipRect.top >= geom.panelRect.top && geom.tipRect.bottom <= geom.panelRect.bottom + 1);
    const overlaps = geom.tipRect.left < geom.itemRect.right && geom.tipRect.right > geom.itemRect.left &&
      geom.tipRect.top < geom.itemRect.bottom && geom.tipRect.bottom > geom.itemRect.top;
    assert.equal(overlaps, false);
  };
  await verifyHoverTooltip(0, 'GitHub');
  await verifyHoverTooltip(5, '微信');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.getElementById('tooltip').classList.contains('visible'));
  await verifyHoverTooltip(0, 'GitHub');
  await page.mouse.move(250, 250);
  await page.waitForFunction(() => !document.getElementById('tooltip').classList.contains('visible'));
  console.log('Hover tooltip display, bounds and dismissal passed');

  await page.evaluate(() => { window.firstButton = document.querySelector('.fav-item'); });
  const added = 'https://new.example';
  await worker.evaluate(async url => {
    await chrome.bookmarks.create({ title: 'New', url: url + '/first' });
    await chrome.bookmarks.create({ title: 'Duplicate', url: url + '/second' });
  }, added);
  await page.waitForFunction(icon => document.querySelectorAll('.fav-item').length === 9 &&
    document.querySelector('.fav-item:last-child img').src === icon, icon);
  assert.equal(await page.evaluate(() => firstButton === document.querySelector('.fav-item')), true);
  assert.deepEqual(await worker.evaluate(() => requests), [added]);
  console.log('Bookmark capture, deduplication and live popup updates passed');

  async function drag(from, to, cancel = false) {
    const items = page.locator('.fav-item');
    const a = await items.nth(from).boundingBox();
    const b = await items.nth(to).boundingBox();
    await page.mouse.move(a.x + 17, a.y + 17);
    await page.mouse.down();
    await page.mouse.move(b.x + 17, b.y + 17);
    if (cancel) await page.keyboard.press('Escape');
    await page.mouse.up();
    await page.waitForFunction(() => !suppressNextFavRender && !dragState);
    await page.evaluate(() => Promise.all(document.getAnimations().filter(a =>
      a.effect.target.matches('.fav-item')).map(a => a.finished.catch(() => {}))));
  }
  await drag(0, 6);
  const ordered = [...urls.slice(1, 7), urls[0], urls[7], added];
  assert.deepEqual((await getState()).favorites.map(f => f.url), ordered);
  await drag(6, 0, true);
  await page.waitForFunction(url => document.querySelector('.fav-item').dataset.url === url, urls[1]);
  assert.deepEqual((await getState()).favorites.map(f => f.url), ordered);
  await drag(6, 0);
  assert.deepEqual((await getState()).favorites.map(f => f.url), [...urls, added]);
  console.log('Cross-row dragging, cancel and persistence passed');

  await worker.evaluate(url => {
    fetchIconDataUrl = () => new Promise(resolve => { self.completeFetch = resolve; });
    self.late = fetchAndCacheIcon(url, url, 'force');
  }, urls[0]);
  await page.mouse.move(27, 29);
  await page.mouse.down();
  await page.waitForFunction(() => document.querySelectorAll('.fav-item').length === 8 && !suppressNextFavRender);
  await page.mouse.up();
  assert.equal(await worker.evaluate(icon => { completeFetch(icon); return late; }, icon), null);
  const after = await getState();
  assert.equal(after['icon:' + urls[0]], undefined);
  assert.equal(after['iconCheck:' + urls[0]], undefined);
  assert.deepEqual(after.favorites.map(f => f.url), [...urls.slice(1), added]);
  console.log('Hold-to-delete and delayed fetch passed');

  // A missing entry retries on open. Repair a corrupt icon without reopening.
  await worker.evaluate(async ([missing, broken, goodIcon]) => {
    requests.length = 0;
    fetchIconDataUrl = async (origin, page, refresh) => {
      requests.push(origin);
      return refresh ? goodIcon : null;
    };
    await chrome.storage.local.remove('icon:' + missing);
    await chrome.storage.local.set({ ['icon:' + broken]: 'data:image/png;base64,AA==' });
  }, [urls[1], urls[2], icon]);
  await page.waitForFunction(icon => document.querySelectorAll('.fav-icon')[1].src === icon, icon);
  assert.equal((await getState())['icon:' + urls[2]], icon);
  await page.reload();
  await page.waitForFunction(() => document.querySelector('.fav-icon')?.src.startsWith('data:image/svg+xml,'));
  await page.waitForFunction(async () => (await chrome.storage.local.get('iconCheck:https://site1.example'))['iconCheck:https://site1.example']?.retryAt);
  await worker.evaluate(icon => {
    fetchIconDataUrl = async origin => { requests.push(origin); return icon; };
  }, icon);
  await page.reload();
  await page.waitForFunction(icon => document.querySelector('.fav-icon')?.src === icon, icon);
  assert.deepEqual(await worker.evaluate(() => requests), [urls[2], urls[1], urls[1]]);
  assert.deepEqual(errors, []);
  console.log('Missing icon retry and corrupt icon repair verified');

  await context.route('https://*.example/**', route => route.fulfill({ body: 'Home' }));
  const opened = context.waitForEvent('page', { timeout: 5000 });
  await page.locator('.fav-item').first().click();
  const home = await opened;
  await home.waitForURL(urls[1] + '/', { timeout: 5000 });
  console.log('Click opens the site homepage passed');
});
