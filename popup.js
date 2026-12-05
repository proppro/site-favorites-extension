const panel = document.getElementById('panel');
const grid = document.getElementById('grid');
const tpl = document.getElementById('fav-tpl');
const contextMenu = document.getElementById('context-menu');
const refreshBtn = document.getElementById('refresh-icon-btn');
const deleteBtn = document.getElementById('delete-btn');
const STORAGE_KEY = 'favorites';
const ICON_CACHE_KEY = 'iconCache';
const GRID_COLS = 5;
const DRAG_THRESHOLD = 5;
const requestedOrigins = new Set();
const letterIcons = new Map();
const moves = new WeakMap();
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let currentContextTarget = null;
let dragState = null;
let suppressNextFavRender = false;
let favoritesDirty = false;
let renderVersion = 0;

const localIconMap = new Map(Object.entries({
  'github.com': 'github.png',
  'www.github.com': 'github.png',
  'bilibili.com': 'bilibili.png',
  'www.bilibili.com': 'bilibili.png',
  'cn.bing.com': 'bing.png',
  'www.cn.bing.com': 'bing.png',
  'kimi.com': 'kimi.png',
  'www.kimi.com': 'kimi.png',
  'www.deepseek.com': 'deepseek.png',
  'chat.deepseek.com': 'deepseek.png',
  'www.chat.deepseek.com': 'deepseek.png',
  'www.iconfont.cn': 'iconfont.png',
  'zcode.z.ai': 'zcode.png'
}));

function hostname(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

async function loadState() {
  const state = await chrome.storage.local.get([STORAGE_KEY, ICON_CACHE_KEY]);
  return { favs: Array.isArray(state[STORAGE_KEY]) ? state[STORAGE_KEY] : [],
    iconCache: state[ICON_CACHE_KEY] || {} };
}

function generateLetterIcon(host, size = 64) {
  const letter = (host.replace(/^www\./, '')[0] || '?').toUpperCase();
  if (letterIcons.has(letter)) return letterIcons.get(letter);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  const hue = (letter.charCodeAt(0) * 23) % 360;
  const tint = ctx.createLinearGradient(0, 0, size, size);
  tint.addColorStop(0, `hsl(${hue} 65% 91%)`);
  tint.addColorStop(1, `hsl(${hue} 55% 73%)`);
  ctx.fillStyle = tint;
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = `hsl(${hue} 40% 23%)`;
  ctx.font = `600 ${Math.round(size * 0.57)}px system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(letter, size / 2, size / 2);
  const dataUrl = canvas.toDataURL();
  letterIcons.set(letter, dataUrl);
  return dataUrl;
}

function setIconSource(img, src, host) {
  if (img.getAttribute('src') === src) return;
  img.onerror = () => {
    img.onerror = null;
    img.src = generateLetterIcon(host);
  };
  img.src = src;
  img.classList.add('visible');
}

function applyIconToImg(img, url, iconCache, requestMissing = true) {
  const host = hostname(url);
  const cached = iconCache[url];
  const asset = localIconMap.get(host);
  const src = typeof cached === 'string' && cached.startsWith('data:image/') ? cached :
    asset ? chrome.runtime.getURL(`icons/${asset}`) : generateLetterIcon(host);
  setIconSource(img, src, host);
  if (!requestMissing || cached || asset || requestedOrigins.has(url)) return;
  requestedOrigins.add(url);
  // The worker publishes success through storage.onChanged and deduplicates ongoing fetches.
  chrome.runtime.sendMessage({ type: 'CACHE_ICON', origin: url, pageUrl: url }).catch(() => {});
}

function openFavorite(url) {
  chrome.tabs.create({ url }).then(() => window.close()).catch(console.warn);
}

async function render() {
  const version = ++renderVersion;
  try {
    const { favs, iconCache } = await loadState();
    if (version !== renderVersion) return;
    if (dragState || suppressNextFavRender) {
      favoritesDirty = true;
      return;
    }
    favoritesDirty = false;
    hideContextMenu();
    const fragment = document.createDocumentFragment();
    favs.forEach((favorite, index) => {
      const node = tpl.content.cloneNode(true);
      const item = node.querySelector('.fav-item');
      item.dataset.url = favorite.url;
      item.dataset.index = String(index);
      item.title = favorite.title || hostname(favorite.url) || favorite.url;
      item.setAttribute('aria-label', item.title);
      applyIconToImg(node.querySelector('.fav-icon'), favorite.url, iconCache);
      item.addEventListener('pointerdown', event => startDrag(event, item));
      item.addEventListener('click', event => {
        // Pointer clicks are handled on pointerup; retain keyboard/assistive clicks.
        if (event.detail === 0) openFavorite(item.dataset.url);
      });
      item.addEventListener('contextmenu', event => {
        event.preventDefault();
        if (dragState) return;
        const rect = item.getBoundingClientRect();
        showContextMenu(item, event.clientX || rect.left, event.clientY || rect.bottom);
      });
      fragment.appendChild(node);
    });
    grid.replaceChildren(fragment);
  } catch (error) {
    console.warn('Site Favorites:', error);
  }
}

function startDrag(event, item) {
  if (event.button !== 0 || dragState || suppressNextFavRender) return;
  hideContextMenu();
  const rect = item.getBoundingClientRect();
  const index = Number(item.dataset.index);
  dragState = { pointerId: event.pointerId, item, startX: event.clientX, startY: event.clientY,
    offsetX: event.clientX - rect.left, offsetY: event.clientY - rect.top,
    startIndex: index, currentIndex: index, active: false, frame: 0 };
  // Capture on the stable grid; moving the button itself in the DOM cannot release this capture.
  try { grid.setPointerCapture(event.pointerId); } catch { /* window listeners still handle in-popup events */ }
}

function targetSlotIndex(x, y, rect, tileSize, gap, total) {
  const stride = tileSize + gap;
  const rows = Math.max(1, Math.ceil(total / GRID_COLS));
  const col = Math.max(0, Math.min(GRID_COLS - 1, Math.floor((x - rect.left + gap / 2) / stride)));
  const row = Math.max(0, Math.min(rows - 1, Math.floor((y - rect.top + gap / 2) / stride)));
  return Math.min(row * GRID_COLS + col, total - 1);
}

function moveToSlot(gridEl, item, index, animate) {
  const siblings = [...gridEl.children].filter(el => el !== item);
  const first = animate ? siblings.map(el => el.getBoundingClientRect()) : [];
  for (const el of siblings) moves.get(el)?.cancel();
  gridEl.insertBefore(item, siblings[index] || null);
  [...gridEl.children].forEach((el, i) => { el.dataset.index = String(i); });
  if (!animate) return;
  const last = siblings.map(el => el.getBoundingClientRect());
  siblings.forEach((el, i) => {
    const dx = first[i].left - last[i].left;
    const dy = first[i].top - last[i].top;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
    moves.set(el, el.animate(
      [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0, 0)' }],
      { duration: 180, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
    ));
  });
}

function updateDragSlot(state) {
  const parsedGap = parseFloat(getComputedStyle(grid).columnGap);
  const gap = Number.isFinite(parsedGap) ? parsedGap : 4;
  const target = targetSlotIndex(state.x, state.y, grid.getBoundingClientRect(),
    state.item.offsetWidth, gap, grid.children.length);
  if (target === state.currentIndex) return;
  moveToSlot(grid, state.item, target, !reducedMotion.matches);
  state.currentIndex = target;
}

function scrollDuringDrag(state) {
  if (dragState !== state) return;
  const rect = panel.getBoundingClientRect();
  if (panel.scrollHeight > panel.clientHeight) {
    const edge = 28;
    const delta = state.y < rect.top + edge ? -Math.min(14, rect.top + edge - state.y) :
      state.y > rect.bottom - edge ? Math.min(14, state.y - rect.bottom + edge) : 0;
    if (delta) panel.scrollTop += delta;
  }
  state.frame = requestAnimationFrame(() => scrollDuringDrag(state));
}

window.addEventListener('pointermove', event => {
  const state = dragState;
  if (!state || event.pointerId !== state.pointerId) return;
  state.x = event.clientX;
  state.y = event.clientY;
  if (!state.active) {
    if (Math.hypot(state.x - state.startX, state.y - state.startY) < DRAG_THRESHOLD) return;
    state.active = true;
    state.ghost = state.item.cloneNode(true);
    state.ghost.classList.add('drag-ghost');
    state.ghost.inert = true;
    state.ghost.setAttribute('aria-hidden', 'true');
    state.ghost.style.width = `${state.item.offsetWidth}px`;
    state.ghost.style.height = `${state.item.offsetHeight}px`;
    document.body.appendChild(state.ghost);
    state.item.classList.add('drag-placeholder');
    grid.classList.add('is-dragging');
    state.frame = requestAnimationFrame(() => scrollDuringDrag(state));
  }
  state.ghost.style.left = `${state.x - state.offsetX}px`;
  state.ghost.style.top = `${state.y - state.offsetY}px`;
  updateDragSlot(state);
});

function sameOrder(favorites, urls) {
  return Array.isArray(favorites) && favorites.length === urls.length &&
    favorites.every((favorite, i) => favorite.url === urls[i]);
}

async function saveDragOrder() {
  const orderedUrls = [...grid.children].map(el => el.dataset.url);
  suppressNextFavRender = true;
  try {
    const result = await chrome.runtime.sendMessage({ type: 'REORDER_FAVORITES', orderedUrls });
    if (!result?.ok || !sameOrder(result.favorites, orderedUrls)) favoritesDirty = true;
  } catch (error) {
    favoritesDirty = true;
    console.warn('Site Favorites:', error);
  } finally {
    suppressNextFavRender = false;
    if (favoritesDirty) void render();
  }
}

function finishDrag(event, canceled = false) {
  const state = dragState;
  if (!state || (event && event.pointerId !== state.pointerId)) return;
  dragState = null;
  if (state.frame) cancelAnimationFrame(state.frame);
  state.ghost?.remove();
  state.item.classList.remove('drag-placeholder');
  grid.classList.remove('is-dragging');
  if (grid.hasPointerCapture(state.pointerId)) grid.releasePointerCapture(state.pointerId);
  const changed = state.currentIndex !== state.startIndex;
  if (canceled) {
    if (changed || favoritesDirty) void render();
  } else if (!state.active) {
    openFavorite(state.item.dataset.url);
  } else if (changed) {
    void saveDragOrder();
  } else if (favoritesDirty) {
    void render();
  }
}

window.addEventListener('pointerup', event => finishDrag(event));
window.addEventListener('pointercancel', event => finishDrag(event, true));
grid.addEventListener('lostpointercapture', event => finishDrag(event, true));
window.addEventListener('blur', () => finishDrag(null, true));
window.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  if (dragState) {
    event.preventDefault();
    finishDrag(null, true);
  } else if (currentContextTarget) {
    event.preventDefault();
    const item = currentContextTarget;
    hideContextMenu();
    item.focus();
  }
});

function showContextMenu(item, x, y) {
  currentContextTarget = item;
  contextMenu.style.visibility = 'hidden';
  contextMenu.classList.remove('hidden');
  const rect = contextMenu.getBoundingClientRect();
  const clamp = (point, limit, size) => Math.max(6, Math.min(point, limit - size - 6));
  contextMenu.style.left = `${clamp(x, window.innerWidth, rect.width)}px`;
  contextMenu.style.top = `${clamp(y, window.innerHeight, rect.height)}px`;
  contextMenu.style.visibility = 'visible';
  refreshBtn.focus({ preventScroll: true });
}

function hideContextMenu() {
  contextMenu.classList.add('hidden');
  currentContextTarget = null;
}

refreshBtn.addEventListener('click', async () => {
  const item = currentContextTarget;
  hideContextMenu();
  if (!item || item.classList.contains('refreshing')) return;
  const origin = item.dataset.url;
  item.classList.add('refreshing');
  try {
    const result = await chrome.runtime.sendMessage({ type: 'CACHE_ICON', origin, pageUrl: origin, force: true });
    if (result?.ok) setIconSource(item.querySelector('.fav-icon'), result.dataUrl, hostname(origin));
  } catch (error) {
    console.warn('Site Favorites:', error);
  } finally {
    item.classList.remove('refreshing');
  }
});

deleteBtn.addEventListener('click', () => {
  const url = currentContextTarget?.dataset.url;
  hideContextMenu();
  if (url) chrome.runtime.sendMessage({ type: 'DELETE_FAVORITE', url }).catch(console.warn);
});

document.addEventListener('click', event => {
  if (!contextMenu.contains(event.target)) hideContextMenu();
});
panel.addEventListener('pointermove', event => {
  if (reducedMotion.matches) return;
  panel.style.setProperty('--gx', `${event.clientX}px`);
  panel.style.setProperty('--gy', `${event.clientY}px`);
  panel.classList.add('pointer-active');
});
panel.addEventListener('pointerleave', () => panel.classList.remove('pointer-active'));
panel.addEventListener('scroll', () => {
  hideContextMenu();
  if (dragState?.active) updateDragSlot(dragState);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes[ICON_CACHE_KEY]) {
    const { newValue = {}, oldValue = {} } = changes[ICON_CACHE_KEY];
    for (const item of grid.children) {
      const url = item.dataset.url;
      if (oldValue[url] !== newValue[url]) applyIconToImg(item.querySelector('.fav-icon'), url, newValue, false);
    }
  }
  if (changes[STORAGE_KEY]) {
    if (suppressNextFavRender && sameOrder(changes[STORAGE_KEY].newValue, [...grid.children].map(el => el.dataset.url))) return;
    if (dragState || suppressNextFavRender) favoritesDirty = true;
    else void render();
  }
});

void render();
