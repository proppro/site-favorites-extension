// Manifest V3 worker: bookmark order and icon cache are written only here.
const STORAGE_KEY = 'favorites';
const SYNC_KEY = 'syncedFavorites';
const MODE_KEY = 'syncEnabled';
const ICON_PREFIX = 'icon:';
const CHECK_PREFIX = 'iconCheck:';
const MAINTENANCE_ALARM = 'refresh-icons';
const DAY = 24 * 60 * 60 * 1000;
const ICON_TTL = 30 * DAY;
const BATCH_SIZE = 12;
const MAX_DOWNLOADS = 3;
const MAX_ICON_DIMENSION = 64;
const MAX_RAW_ICON_BYTES = 64 * 1024;
const MAX_FETCH_BYTES = 2 * 1024 * 1024;
const MAX_HTML_BYTES = 128 * 1024;
const FETCH_TIMEOUT_MS = 3500;
const IMAGE_SIGNATURES = [
  ['image/png', [137, 80, 78, 71, 13, 10, 26, 10]],
  ['image/x-icon', [0, 0, 1, 0]],
  ['image/jpeg', [255, 216, 255]],
  ['image/gif', [71, 73, 70, 56]]
];
const inFlightIconFetches = new Map();
let pending = Promise.resolve();
let favoritesState;

function toOrigin(url) {
  if (typeof url !== 'string') return null;
  try {
    const parsed = new URL(url);
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.origin : null;
  } catch {
    return null;
  }
}

function indexFavorites(independent, synced, sync) {
  const favs = sync ? synced.filter(f => !f.hidden) : independent;
  const origins = new Map(favs.map(f => [f.url, f]));
  const allOrigins = new Set(independent.map(f => f.url));
  for (const site of synced) allOrigins.add(site.url);
  return { independent, synced, sync, favs, origins, allOrigins };
}

async function loadFavorites() {
  if (favoritesState) return favoritesState;
  const { favorites, syncedFavorites, syncEnabled, iconCache } =
    await chrome.storage.local.get([STORAGE_KEY, SYNC_KEY, MODE_KEY, 'iconCache']);
  const state = indexFavorites(Array.isArray(favorites) ? favorites : [],
    Array.isArray(syncedFavorites) ? syncedFavorites : [], syncEnabled === true);
  if (!Array.isArray(favorites)) await chrome.storage.local.set({ [STORAGE_KEY]: [] });

  // Upgrade v1.4 and earlier. If interrupted, retry on the next worker start.
  if (iconCache !== undefined) {
    const icons = {};
    for (const origin of state.allOrigins) {
      const value = iconCache?.[origin];
      if (typeof value === 'string') icons[ICON_PREFIX + origin] = value;
    }
    if (Object.keys(icons).length) await chrome.storage.local.set(icons);
    await chrome.storage.local.remove('iconCache');
  }
  favoritesState = state;
  return state;
}

async function saveLists(state, updates) {
  const next = indexFavorites(updates[STORAGE_KEY] ?? state.independent,
    updates[SYNC_KEY] ?? state.synced, updates[MODE_KEY] ?? state.sync);
  await chrome.storage.local.set(updates);
  favoritesState = next;
  const stale = [];
  for (const origin of state.allOrigins) {
    if (!next.allOrigins.has(origin)) stale.push(ICON_PREFIX + origin, CHECK_PREFIX + origin);
  }
  // The mode switch is already committed. Retry any failed cleanup on install.
  if (stale.length) await chrome.storage.local.remove(stale).catch(logStorageError);
  return next;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes[STORAGE_KEY] || changes[SYNC_KEY] || changes[MODE_KEY])) {
    favoritesState = undefined;
  }
});

// Serialize membership checks with writes, but never hold the queue during network I/O.
function queueFavorites(operation) {
  const next = pending.then(loadFavorites).then(operation);
  pending = next.catch(() => {});
  return next;
}

function setCachedIcon(origin, dataUrl, check = { checkedAt: Date.now() }) {
  return queueFavorites(async ({ origins }) => {
    // Do not recreate an icon entry for a site deleted while its fetch was running.
    if (!origins.has(origin)) return null;
    const updates = { [CHECK_PREFIX + origin]: check };
    if (dataUrl) updates[ICON_PREFIX + origin] = dataUrl;
    await chrome.storage.local.set(updates);
    return dataUrl;
  });
}

function reorderFavorites(orderedUrls, sync = false) {
  return queueFavorites(async state => {
    if (state.sync !== sync) return { ok: false };
    const { favs } = state;
    const remaining = new Map(favs.map(f => [f.url, f]));
    const resizedOrder = [];
    for (const url of orderedUrls) {
      if (remaining.has(url)) {
        resizedOrder.push(remaining.get(url));
        remaining.delete(url);
      }
    }
    const next = resizedOrder.concat([...remaining.values()]);
    // Hidden sites keep their slots when the visible buttons are reordered.
    let i = 0;
    await saveLists(state, sync
      ? { [SYNC_KEY]: state.synced.map(f => f.hidden ? f : next[i++]) }
      : { [STORAGE_KEY]: next });
    return { ok: true, favorites: next };
  });
}

function deleteFavorite(url, sync = false) {
  return queueFavorites(async state => {
    if (state.sync !== sync) return { ok: false };
    const next = await saveLists(state, sync
      ? { [SYNC_KEY]: state.synced.map(f => f.url === url ? { ...f, hidden: true } : f) }
      : { [STORAGE_KEY]: state.favs.filter(f => f.url !== url) });
    return { ok: true, favorites: next.favs };
  });
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function asDataUrl(mime, buffer) {
  return `data:${mime};base64,${arrayBufferToBase64(buffer)}`;
}

// Keep the timeout in force while the body is streaming, not just until headers arrive.
async function fetchWithTimeout(url, read, timeoutMs = FETCH_TIMEOUT_MS, revalidate = false) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      credentials: 'omit',
      cache: revalidate ? 'no-cache' : 'default',
      referrerPolicy: 'no-referrer',
      signal: controller.signal
    });
    if (response.ok) return await read(response);
    if (response.body) void response.body.cancel().catch(() => {});
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function readBoundedBody(response, limit, truncate = false) {
  if (!truncate && Number(response.headers.get('content-length')) > limit) {
    if (response.body) void response.body.cancel().catch(() => {});
    return null;
  }
  if (!response.body?.getReader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    return bytes.length <= limit || truncate ? bytes.slice(0, limit) : null;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!truncate && size + value.byteLength > limit) return null;
      const chunk = value.subarray(0, limit - size);
      chunks.push(chunk);
      size += chunk.byteLength;
      if (truncate && size === limit) break;
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function detectImageMimeFromBytes(bytes) {
  const matches = (signature, offset = 0) => signature.every((b, i) => bytes[offset + i] === b);
  if (matches([82, 73, 70, 70]) && matches([87, 69, 66, 80], 8)) return 'image/webp';
  return IMAGE_SIGNATURES.find(([, signature]) => matches(signature))?.[0] ?? null;
}

// The worker cannot reliably decode SVGs. Verify raw fallback images before
// replacing an existing icon. Serialize the short-lived offscreen documents.
let decoding = Promise.resolve();
function validateRawIcon(mime, buffer) {
  const dataUrl = asDataUrl(mime, buffer);
  const job = decoding.then(async () => {
    const url = chrome.runtime.getURL('decode.html');
    const open = chrome.runtime.getContexts
      ? await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] })
      : (await clients.matchAll()).filter(client => client.url === url);
    if (!open.length) {
      await chrome.offscreen.createDocument({
        url, reasons: ['BLOBS'], justification: 'Check that a favicon blob can be displayed before caching it.'
      });
    }
    try {
      const valid = await chrome.runtime.sendMessage({ type: 'DECODE_ICON', dataUrl });
      return valid ? dataUrl : null;
    } finally {
      await chrome.offscreen.closeDocument();
    }
  });
  decoding = job.catch(() => {});
  return job;
}

async function blobToCompactDataUrl(blob) {
  if (!blob?.size || blob.size > MAX_FETCH_BYTES) return null;
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const head = new TextDecoder().decode(bytes.subarray(0, 256)).trimStart().toLowerCase();
  const isSvg = /^<svg[\s>]|^<\?xml[\s\S]*<svg[\s>]/.test(head);
  if (isSvg) return bytes.length <= MAX_RAW_ICON_BYTES ? validateRawIcon('image/svg+xml', buffer) : null;
  if (/^<(?:!doctype|html\b|head\b|body\b|\?xml)/.test(head)) return null;
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob);
    if (bitmap.width <= 1 && bitmap.height <= 1) return null;
    const scale = Math.min(1, MAX_ICON_DIMENSION / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, width, height);
    const png = await canvas.convertToBlob({ type: 'image/png' });
    return asDataUrl('image/png', await png.arrayBuffer());
  } catch {
    const mime = detectImageMimeFromBytes(bytes);
    return mime && bytes.length <= MAX_RAW_ICON_BYTES ? validateRawIcon(mime, buffer) : null;
  } finally {
    bitmap?.close();
  }
}

function fetchIconCandidate(url, timeoutMs, revalidate) {
  if (/^data:image\//i.test(url) && url.length > MAX_FETCH_BYTES * 4) return null;
  return fetchWithTimeout(url, async response => {
    const bytes = await readBoundedBody(response, MAX_FETCH_BYTES);
    return bytes && blobToCompactDataUrl(new Blob([bytes], {
      type: response.headers.get('content-type') || ''
    }));
  }, timeoutMs, revalidate);
}

function resolveIconUrl(href, baseUrl) {
  if (!href) return null;
  if (/^data:image\//i.test(href)) return href;
  try {
    const url = new URL(href, baseUrl);
    return toOrigin(url.href) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

async function findTabFaviconUrl(origin, pageUrl) {
  const tabs = await chrome.tabs.query({}).catch(() => []);
  const available = tabs.filter(tab => !tab.incognito && toOrigin(tab.url) === origin && tab.favIconUrl);
  const prioritized = [available.find(tab => tab.url === pageUrl),
    available.find(tab => tab.active), ...available];
  for (const tab of prioritized) {
    const url = resolveIconUrl(tab?.favIconUrl, pageUrl);
    if (url) return url;
  }
  return null;
}

function extractIconLinksFromHtml(html, baseUrl) {
  const candidates = new Map();
  const markup = html.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '');
  for (const [tag] of markup.matchAll(/<link\b(?:[^<>"']|"[^"]*"|'[^']*')*>/gi)) {
    const attrs = new Map();
    for (const [, name, quoted, single, bare] of tag.slice(5, -1)
      .matchAll(/([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
      attrs.set(name.toLowerCase(), quoted ?? single ?? bare ?? '');
    }
    const rel = (attrs.get('rel') || '').toLowerCase().split(/\s+/);
    const normal = rel.includes('icon');
    if (!normal && !rel.some(token => /^(?:apple-touch-icon(?:-precomposed)?|mask-icon)$/.test(token))) continue;
    const url = resolveIconUrl(attrs.get('href')?.replace(/&amp;/gi, '&'), baseUrl);
    if (url) candidates.set(url, Math.max(candidates.get(url) ?? 0,
      (normal ? 2 : 0) + (/\.(?:png|svg)(?:[?#]|$)/i.test(url) ? 1 : 0)));
  }
  return [...candidates].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([url]) => url);
}

function chromeIconUrl(pageUrl) {
  const local = new URL(chrome.runtime.getURL('/_favicon/'));
  local.searchParams.set('pageUrl', pageUrl);
  local.searchParams.set('size', '64');
  return local.href;
}

let defaultChromeIcon;
async function readBookmarkIcon(origin, id) {
  const [node] = await chrome.bookmarks.get(id).catch(() => []);
  const pageUrl = toOrigin(node?.url) === origin ? node.url : origin;
  // Chrome also returns a successful image response for its default globe.
  defaultChromeIcon ??= fetchIconCandidate(chromeIconUrl('https://empty.invalid/'));
  const icon = await fetchIconCandidate(chromeIconUrl(pageUrl));
  return icon && icon !== await defaultChromeIcon ? icon : null;
}

async function fetchIconDataUrl(origin, pageUrl, refresh = false, tabIcon = null, bookmarkId) {
  if (tabIcon) return fetchIconCandidate(tabIcon, FETCH_TIMEOUT_MS, true);
  const tried = new Set();
  async function tryIcon(url, timeoutMs) {
    if (!url || tried.has(url)) return null;
    tried.add(url);
    return fetchIconCandidate(url, timeoutMs, refresh);
  }

  const rootIcon = `${origin}/favicon.ico`;
  if (!refresh) {
    if (bookmarkId) {
      const local = await readBookmarkIcon(origin, bookmarkId);
      if (local) return local;
    }
    const fromTab = await tryIcon(await findTabFaviconUrl(origin, pageUrl));
    if (fromTab) return fromTab;
    const fromRoot = await tryIcon(rootIcon, 3000);
    if (fromRoot) return fromRoot;
  }

  const links = await fetchWithTimeout(pageUrl, async response => {
    if (!/html/i.test(response.headers.get('content-type') || '')) {
      if (response.body) void response.body.cancel().catch(() => {});
      return [];
    }
    const bytes = await readBoundedBody(response, MAX_HTML_BYTES, true);
    return extractIconLinksFromHtml(new TextDecoder().decode(bytes), response.url || pageUrl);
  }, FETCH_TIMEOUT_MS, refresh);
  for (const url of links || []) {
    const dataUrl = await tryIcon(url);
    if (dataUrl) return dataUrl;
  }

  // A refresh should discover new link targets and never replace a good icon
  // with a stale or generic browser fallback when the site is unavailable.
  if (refresh) return tryIcon(rootIcon, 3000);
  return bookmarkId ? null : tryIcon(chromeIconUrl(pageUrl));
}

// Compare icon locations without recording page paths, signed URLs or data URLs.
async function sourceId(url) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url));
  return arrayBufferToBase64(hash.slice(0, 12));
}

function isDue(check, now) {
  if (check?.retryAt) return now >= check.retryAt;
  return !check?.checkedAt || now - check.checkedAt >= ICON_TTL;
}

// Share the download limit across the alarm, open popups and bookmark imports.
const waiting = [];
let activeDownloads = 0;
async function downloadIcon(origin, pageUrl, refresh, tabIcon) {
  if (activeDownloads < MAX_DOWNLOADS) activeDownloads++;
  else await new Promise(resolve => waiting.push(resolve));
  try {
    const site = await queueFavorites(({ origins }) => origins.get(origin));
    if (!site) return null;
    return await fetchIconDataUrl(origin, pageUrl, refresh, tabIcon, site.bookmarkId);
  } finally {
    if (waiting.length) waiting.shift()();
    else activeDownloads--;
  }
}

function fetchAndCacheIcon(origin, pageUrl, mode = 'missing', tabIcon = null) {
  if (toOrigin(origin) !== origin || !origin) return Promise.resolve(null);
  pageUrl = toOrigin(pageUrl) === origin ? pageUrl : origin;
  if (inFlightIconFetches.has(origin)) return inFlightIconFetches.get(origin);
  const request = (async () => {
    const site = await queueFavorites(({ origins }) => origins.get(origin));
    if (!site) return null;
    let missing = mode === 'missing';
    if (missing || (mode === 'scheduled' && site.bookmarkId)) {
      const key = ICON_PREFIX + origin;
      const cached = (await chrome.storage.local.get(key))[key];
      const valid = typeof cached === 'string' && cached.startsWith('data:image/');
      if (missing && valid) return cached;
      missing = !valid;
    }
    const key = CHECK_PREFIX + origin;
    const previous = (await chrome.storage.local.get(key))[key];
    const now = Date.now();
    const source = tabIcon ? await sourceId(tabIcon) : null;
    if (mode === 'scheduled' && !isDue(previous, now)) return null;
    if (mode === 'visit') {
      if (previous?.failedSource === source && previous.retryAt > now) return null;
      if (previous?.source === source && now - previous.checkedAt < DAY) return null;
    }
    if (mode === 'repair' && previous?.retryAt > now) return null;

    const dataUrl = await downloadIcon(origin, pageUrl, !missing, tabIcon);
    const check = dataUrl
      ? { checkedAt: Date.now(), source }
      : { ...previous, failedSource: source, retryAt: Date.now() + DAY };
    return setCachedIcon(origin, dataUrl, check);
  })().finally(() => inFlightIconFetches.delete(origin));
  inFlightIconFetches.set(origin, request);
  return request;
}

// If a newer tab icon arrives during a download, follow up with the latest one.
const latestTabIcons = new Map();
async function syncTabIcon(origin, icon) {
  const busy = latestTabIcons.has(origin);
  latestTabIcons.set(origin, icon);
  if (busy) return;
  try {
    while (true) {
      if (inFlightIconFetches.has(origin)) await inFlightIconFetches.get(origin);
      const latest = latestTabIcons.get(origin);
      await fetchAndCacheIcon(origin, origin, 'visit', latest);
      if (latestTabIcons.get(origin) === latest) break;
    }
  } finally {
    latestTabIcons.delete(origin);
  }
}

chrome.tabs.onUpdated.addListener((_id, change, tab) => {
  if (tab.incognito || (!change.favIconUrl && change.status !== 'complete')) return;
  const origin = toOrigin(tab.url);
  if (!origin || (favoritesState && !favoritesState.origins.has(origin))) return;
  const icon = resolveIconUrl(change.favIconUrl || tab.favIconUrl, tab.url);
  if (icon) void syncTabIcon(origin, icon).catch(logStorageError);
});

async function maintainIcons() {
  const origins = await queueFavorites(({ origins }) => [...origins.keys()]);
  if (!origins.length) return;
  const checks = await chrome.storage.local.get(origins.map(url => CHECK_PREFIX + url));
  const now = Date.now();
  const due = origins.filter(url => isDue(checks[CHECK_PREFIX + url], now));
  const priority = url => {
    const check = checks[CHECK_PREFIX + url];
    return check?.retryAt || check?.checkedAt || 0;
  };
  due.sort((a, b) => priority(a) - priority(b));
  await Promise.all(due.slice(0, BATCH_SIZE).map(origin =>
    fetchAndCacheIcon(origin, origin, 'scheduled').catch(logStorageError)));
}

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === MAINTENANCE_ALARM) return maintainIcons().catch(logStorageError);
});

async function ensureMaintenanceAlarm() {
  if (!await chrome.alarms.get(MAINTENANCE_ALARM)) {
    await chrome.alarms.create(MAINTENANCE_ALARM, { delayInMinutes: 5, periodInMinutes: 30 });
  }
}
void ensureMaintenanceAlarm().catch(logStorageError);
chrome.runtime.onStartup.addListener(() => ensureMaintenanceAlarm().catch(logStorageError));

function logStorageError(error) {
  console.warn('Site Favorites:', error);
}

importScripts('bookmarks.js');

chrome.runtime.onInstalled.addListener(() => queueFavorites(async state => {
  await createModeMenu(state.sync);
  const { allOrigins } = state.sync ? await rebuildSynced(state) : state;
  const local = chrome.storage.local;
  const keys = local.getKeys ? await local.getKeys() : Object.keys(await local.get(null));
  const stale = keys.filter(key => [ICON_PREFIX, CHECK_PREFIX].some(prefix =>
    key.startsWith(prefix) && !allOrigins.has(key.slice(prefix.length))));
  if (stale.length) await local.remove(stale);
}).catch(logStorageError));

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return;
  let action;
  switch (message?.type) {
    case 'CACHE_ICON':
      action = fetchAndCacheIcon(message.origin, message.pageUrl,
        message.repair ? 'repair' : message.force ? 'force' : 'missing')
        .then(dataUrl => ({ ok: Boolean(dataUrl), dataUrl }));
      break;
    case 'REORDER_FAVORITES':
      if (!Array.isArray(message.orderedUrls)) return;
      action = reorderFavorites(message.orderedUrls, message.sync);
      break;
    case 'DELETE_FAVORITE':
      if (typeof message.url !== 'string') return;
      action = deleteFavorite(message.url, message.sync);
      break;
    default:
      return;
  }
  action.then(reply, error => {
    logStorageError(error);
    reply({ ok: false });
  });
  return true;
});
