// Manifest V3 worker: bookmark order and icon cache are written only here.
const STORAGE_KEY = 'favorites';
const ICON_CACHE_KEY = 'iconCache';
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
const queueFavorites = createQueue();
const queueCache = createQueue();

function toOrigin(url) {
  if (typeof url !== 'string') return null;
  try {
    const parsed = new URL(url);
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.origin : null;
  } catch {
    return null;
  }
}

async function readStorage(key, fallback, isValid) {
  const { [key]: value } = await chrome.storage.local.get(key);
  return isValid(value) ? value : fallback;
}

function loadFavorites() {
  return readStorage(STORAGE_KEY, [], Array.isArray);
}

function saveFavorites(favs) {
  return chrome.storage.local.set({ [STORAGE_KEY]: favs });
}

function isCache(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function loadIconCache() {
  return readStorage(ICON_CACHE_KEY, {}, isCache);
}

function createQueue() {
  let pending = Promise.resolve();
  return operation => {
    const next = pending.then(operation);
    pending = next.catch(() => {});
    return next;
  };
}

function setCachedIcon(origin, dataUrl) {
  return queueCache(async () => {
    // Do not recreate an icon entry for a site deleted while its fetch was running.
    if (!(await loadFavorites()).some(f => f.url === origin)) return null;
    const cache = await loadIconCache();
    cache[origin] = dataUrl;
    await chrome.storage.local.set({ [ICON_CACHE_KEY]: cache });
    return dataUrl;
  });
}

function deleteCachedIcon(origin) {
  return queueCache(async () => {
    const cache = await loadIconCache();
    if (!Object.hasOwn(cache, origin)) return;
    delete cache[origin];
    await chrome.storage.local.set({ [ICON_CACHE_KEY]: cache });
  });
}

async function addOrEnsureFavorite(url, title) {
  const origin = toOrigin(url);
  if (!origin) return;
  await queueFavorites(async () => {
    const favs = await loadFavorites();
    if (favs.some(f => f.url === origin)) return;
    favs.push({ url: origin, title: title || origin });
    await saveFavorites(favs);
  });
  await fetchAndCacheIcon(origin, url);
}

function reorderFavorites(orderedUrls) {
  return queueFavorites(async () => {
    const favs = await loadFavorites();
    const remaining = new Map(favs.map(f => [f.url, f]));
    const resizedOrder = [];
    for (const url of orderedUrls) {
      if (remaining.has(url)) {
        resizedOrder.push(remaining.get(url));
        remaining.delete(url);
      }
    }
    const next = resizedOrder.concat([...remaining.values()]);
    await saveFavorites(next);
    return { ok: true, favorites: next };
  });
}

function deleteFavorite(url) {
  return queueFavorites(async () => {
    const favs = await loadFavorites();
    const next = favs.filter(f => f.url !== url);
    if (next.length !== favs.length) await saveFavorites(next);
    await deleteCachedIcon(url);
    return { ok: true, favorites: next };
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
async function fetchWithTimeout(url, read, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      credentials: 'omit',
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

async function blobToCompactDataUrl(blob) {
  if (!blob?.size || blob.size > MAX_FETCH_BYTES) return null;
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const head = new TextDecoder().decode(bytes.subarray(0, 256)).trimStart().toLowerCase();
  const isSvg = /^<svg[\s>]|^<\?xml[\s\S]*<svg[\s>]/.test(head);
  if (isSvg) return bytes.length <= MAX_RAW_ICON_BYTES ? asDataUrl('image/svg+xml', buffer) : null;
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
    return mime && bytes.length <= MAX_RAW_ICON_BYTES ? asDataUrl(mime, buffer) : null;
  } finally {
    bitmap?.close();
  }
}

function fetchIconCandidate(url, timeoutMs) {
  if (/^data:image\//i.test(url) && url.length > MAX_FETCH_BYTES * 4) return null;
  return fetchWithTimeout(url, async response => {
    const bytes = await readBoundedBody(response, MAX_FETCH_BYTES);
    return bytes && blobToCompactDataUrl(new Blob([bytes], {
      type: response.headers.get('content-type') || ''
    }));
  }, timeoutMs);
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
  const available = tabs.filter(tab => toOrigin(tab.url) === origin && tab.favIconUrl);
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

async function fetchIconDataUrl(origin, pageUrl) {
  const tried = new Set();
  async function tryIcon(url, timeoutMs) {
    if (!url || tried.has(url)) return null;
    tried.add(url);
    return fetchIconCandidate(url, timeoutMs);
  }

  const fromTab = await tryIcon(await findTabFaviconUrl(origin, pageUrl));
  if (fromTab) return fromTab;
  const fromRoot = await tryIcon(`${origin}/favicon.ico`, 3000);
  if (fromRoot) return fromRoot;

  const links = await fetchWithTimeout(pageUrl, async response => {
    if (!/html/i.test(response.headers.get('content-type') || '')) {
      if (response.body) void response.body.cancel().catch(() => {});
      return [];
    }
    const bytes = await readBoundedBody(response, MAX_HTML_BYTES, true);
    return extractIconLinksFromHtml(new TextDecoder().decode(bytes), response.url || pageUrl);
  });
  for (const url of links || []) {
    const dataUrl = await tryIcon(url);
    if (dataUrl) return dataUrl;
  }

  const local = new URL(chrome.runtime.getURL('/_favicon/'));
  local.searchParams.set('pageUrl', pageUrl);
  local.searchParams.set('size', '64');
  return tryIcon(local.href);
}

function fetchAndCacheIcon(origin, pageUrl, force = false) {
  if (toOrigin(origin) !== origin || !origin) return Promise.resolve(null);
  pageUrl = toOrigin(pageUrl) === origin ? pageUrl : origin;
  if (inFlightIconFetches.has(origin)) return inFlightIconFetches.get(origin);
  const request = (async () => {
    if (!(await loadFavorites()).some(f => f.url === origin)) return null;
    const cached = (await loadIconCache())[origin];
    if (!force && typeof cached === 'string' && cached.startsWith('data:image/')) return cached;
    const dataUrl = await fetchIconDataUrl(origin, pageUrl);
    return dataUrl ? setCachedIcon(origin, dataUrl) : null;
  })().finally(() => inFlightIconFetches.delete(origin));
  inFlightIconFetches.set(origin, request);
  return request;
}

function logStorageError(error) {
  console.warn('Site Favorites:', error);
}

chrome.bookmarks.onCreated.addListener((_id, bookmark) => {
  return addOrEnsureFavorite(bookmark?.url, bookmark?.title).catch(logStorageError);
});
chrome.bookmarks.onChanged.addListener((_id, changes) => {
  return addOrEnsureFavorite(changes?.url, changes?.title).catch(logStorageError);
});

chrome.runtime.onInstalled.addListener(() => queueFavorites(async () => {
  const stored = await readStorage(STORAGE_KEY, null, Array.isArray);
  if (!stored) await saveFavorites([]);
  const origins = new Set((stored || []).map(f => f.url));
  await queueCache(async () => {
    const cache = await readStorage(ICON_CACHE_KEY, null, isCache);
    const keys = Object.keys(cache || {});
    const kept = keys.filter(origin => origins.has(origin));
    if (!cache || kept.length !== keys.length) {
      await chrome.storage.local.set({
        [ICON_CACHE_KEY]: Object.fromEntries(kept.map(origin => [origin, cache[origin]]))
      });
    }
  });
}).catch(logStorageError));

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return;
  let action;
  switch (message?.type) {
    case 'CACHE_ICON':
      action = fetchAndCacheIcon(message.origin, message.pageUrl, Boolean(message.force))
        .then(dataUrl => ({ ok: Boolean(dataUrl), dataUrl }));
      break;
    case 'REORDER_FAVORITES':
      if (!Array.isArray(message.orderedUrls)) return;
      action = reorderFavorites(message.orderedUrls);
      break;
    case 'DELETE_FAVORITE':
      if (typeof message.url !== 'string') return;
      action = deleteFavorite(message.url);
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
