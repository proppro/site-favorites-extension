// The worker reads Chrome bookmarks only. Persist site order and hidden flags,
// not the bookmark tree or full page URLs. Rebuild the index after worker sleep
// only when the next bookmark event needs it.
let bookmarkIndex;
let importing;

function updateBookmark(index, id, node) {
  const old = index.origins.get(id);
  const origin = node && node.url === undefined ? old : toOrigin(node?.url);
  if (old && old !== origin) {
    const group = index.groups.get(old);
    group.delete(id);
    if (!group.size) index.groups.delete(old);
    index.origins.delete(id);
  }
  if (origin) {
    index.origins.set(id, origin);
    if (!index.groups.has(origin)) index.groups.set(origin, new Map());
    index.groups.get(origin).set(id, node.title || origin);
  }
}

// Keep the panel's custom order, appending new sites in bookmark traversal order.
async function commitSynced(state, index) {
  const remaining = new Map(index.groups);
  const synced = [];
  function append(url, hidden) {
    const group = remaining.get(url);
    if (!group) return;
    const [bookmarkId, title] = group.entries().next().value;
    const site = { url, title, bookmarkId };
    if (hidden) site.hidden = true;
    synced.push(site);
    remaining.delete(url);
  }
  for (const site of state.synced) append(site.url, site.hidden);
  for (const origin of remaining.keys()) append(origin);
  const changed = synced.length !== state.synced.length || synced.some((site, i) => {
    const old = state.synced[i];
    return site.url !== old.url || site.title !== old.title || site.bookmarkId !== old.bookmarkId;
  });
  if (!changed && state.sync) return state;
  return saveLists(state, { [SYNC_KEY]: synced, [MODE_KEY]: true });
}

async function rebuildSynced(state) {
  const index = { origins: new Map(), groups: new Map() };
  function visit(nodes) {
    for (const node of nodes) {
      if (node.children) visit(node.children);
      else if (node.url) updateBookmark(index, node.id, node);
    }
  }
  visit(await chrome.bookmarks.getTree());
  const next = await commitSynced(state, index);
  bookmarkIndex = index;
  return next;
}

async function handleBookmarks(nodes, rescan = false) {
  const collect = await queueFavorites(async state => {
    if (state.sync) {
      if (rescan || !bookmarkIndex) {
        await rebuildSynced(state);
      } else {
        for (const { id, node } of nodes) updateBookmark(bookmarkIndex, id, node);
        await commitSynced(state, bookmarkIndex);
      }
      return [];
    }

    // Independent mode only collects incoming HTTP(S) URLs, including imports.
    const unique = new Map();
    for (const { node } of nodes) {
      const origin = toOrigin(node?.url);
      if (origin && !unique.has(origin)) unique.set(origin, node);
    }
    const added = [];
    for (const [url, node] of unique) {
      if (!state.origins.has(url)) added.push({ url, title: node.title || url });
    }
    if (added.length) await saveLists(state, { [STORAGE_KEY]: state.favs.concat(added) });
    return [...unique];
  });
  // The popup and the maintenance alarm fill large imports in bounded batches.
  await Promise.all(collect.slice(0, BATCH_SIZE).map(([url, node]) => fetchAndCacheIcon(url, node.url)));
}

function addOrEnsureFavorite(url, title, id) {
  return handleBookmarks([{ id, node: { url, title } }]);
}

chrome.bookmarks.onImportBegan.addListener(() => { importing = []; });
chrome.bookmarks.onImportEnded.addListener(() => {
  const batch = importing || [];
  importing = undefined;
  return handleBookmarks(batch, true).catch(logStorageError);
});
chrome.bookmarks.onCreated.addListener((id, node) => {
  if (!node.url) return;
  if (importing) {
    importing.push({ id, node });
    return;
  }
  return addOrEnsureFavorite(node.url, node.title, id).catch(logStorageError);
});
chrome.bookmarks.onChanged.addListener((id, node) => {
  return addOrEnsureFavorite(node.url, node.title, id).catch(logStorageError);
});
chrome.bookmarks.onRemoved.addListener((id, info) => {
  // A recursive folder removal emits just one event for the entire subtree.
  return handleBookmarks([{ id, node: null }], !info.node?.url).catch(logStorageError);
});

const MENU = {
  parent: 'sync-mode', independent: 'independent', sync: 'browser-bookmarks', restore: 'restore-hidden'
};

function createMenuItem(item) {
  return new Promise((resolve, reject) => {
    chrome.contextMenus.create({ contexts: ['action'], ...item }, () => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve();
    });
  });
}

async function createModeMenu(sync) {
  await chrome.contextMenus.removeAll();
  await createMenuItem({ id: MENU.parent, title: '同步模式' });
  const child = { parentId: MENU.parent };
  await createMenuItem({ ...child, type: 'radio', id: MENU.independent, title: '独立收藏（默认）', checked: !sync });
  await createMenuItem({ ...child, type: 'radio', id: MENU.sync, title: '同步浏览器书签', checked: sync });
  await createMenuItem({ ...child, id: MENU.restore, title: '恢复所有隐藏的网站', enabled: sync });
}

async function handleModeMenu({ menuItemId }) {
  if (![MENU.independent, MENU.sync, MENU.restore].includes(menuItemId)) return;
  return queueFavorites(async state => {
    let sync = state.sync;
    try {
      if (menuItemId === MENU.restore) {
        if (sync) {
          const synced = state.synced.map(({ hidden, ...site }) => site);
          await saveLists(state, { [SYNC_KEY]: synced });
        }
      } else if (menuItemId === MENU.sync) {
        await rebuildSynced(state);
        sync = true;
      } else if (sync) {
        await saveLists(state, { [MODE_KEY]: false });
        bookmarkIndex = undefined;
        sync = false;
      }
    } finally {
      // Chrome checks the radio item before dispatching the click. Roll it back
      // if a scan or storage write failed.
      await chrome.contextMenus.update(sync ? MENU.sync : MENU.independent, { checked: true });
      await chrome.contextMenus.update(MENU.restore, { enabled: sync });
    }
  });
}

chrome.contextMenus.onClicked.addListener(info => handleModeMenu(info).catch(logStorageError));
chrome.runtime.onStartup.addListener(() => queueFavorites(async state => {
  await createModeMenu(state.sync);
  if (state.sync) await rebuildSynced(state);
}).catch(logStorageError));
