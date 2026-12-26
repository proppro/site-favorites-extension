const panel = document.getElementById('panel');
const grid = document.getElementById('grid');
const tooltip = document.getElementById('tooltip');
const itemTemplate = document.getElementById('fav-tpl').content.querySelector('.fav-item');
const STORAGE_KEY = 'favorites';
const SYNC_KEY = 'syncedFavorites';
const MODE_KEY = 'syncEnabled';
const ICON_PREFIX = 'icon:';
const GRID_COLS = 5;
const DRAG_THRESHOLD = 5;
const HOLD_GRACE_MS = 135;
const HOLD_DELETE_MS = 900;
const TOOLTIP_MARGIN = 6;
const TOOLTIP_GAP = 5;
const TOOLTIP_DELAY_MS = 140;
const TOOLTIP_WARM_MS = 140;
const requestedOrigins = new Set();
const itemsByUrl = new Map();
const letterIcons = new Map();
const moves = new WeakMap();
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let dragState = null;
let suppressNextFavRender = false;
let favoritesDirty = false;
let renderVersion = 0;
let syncEnabled = false;
let tooltipTarget = null;
let tooltipTimer = 0;
let tooltipWarmUntil = 0;

// A first sync can add thousands of sites. Only request missing icons near
// the visible rows, keeping the existing grid and drag positions intact.
const nearbyIcons = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting) continue;
    nearbyIcons.unobserve(target);
    if (target.isConnected && target.dataset.missing) requestIcon(target.closest('.fav-item').dataset.url);
  }
}, { root: panel, rootMargin: '150px 0px' });

function hostname(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

function labelForSite(url, title) {
  const trimmed = typeof title === 'string' ? title.trim() : '';
  if (trimmed && trimmed !== url) return trimmed;
  return hostname(url) || url;
}

function generateLetterIcon(host) {
  const [first = '?'] = host.replace(/^www\./, '');
  const letter = first.toUpperCase().replace(/[<>&"'\u0000-\u001f\uD800-\uDFFF]/gu, '?');
  if (!letterIcons.has(letter)) {
    const hue = (letter.codePointAt(0) * 29 + 205) % 360;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="t" x1="0" y1="0" x2="1" y2="1"><stop stop-color="hsl(${hue},78%,60%)"/><stop offset="1" stop-color="hsl(${(hue + 14) % 360},72%,44%)"/></linearGradient></defs><rect width="64" height="64" rx="16" fill="url(#t)"/><rect x="1.5" y="1.5" width="61" height="61" rx="14.5" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="2"/><text x="32" y="33.5" text-anchor="middle" dominant-baseline="central" font-family="'Segoe UI Variable',system-ui,sans-serif" font-weight="600" font-size="33" fill="#fff">${letter}</text></svg>`;
    letterIcons.set(letter, `data:image/svg+xml,${encodeURIComponent(svg)}`);
  }
  return letterIcons.get(letter);
}

function positionTooltip(item) {
  const label = item.dataset.label;
  if (!label) return false;
  const panelRect = panel.getBoundingClientRect();
  const rect = item.getBoundingClientRect();
  const boundsLeft = Math.max(0, panelRect.left);
  const boundsTop = Math.max(0, panelRect.top);
  const boundsRight = Math.min(document.documentElement.clientWidth, panelRect.right);
  const boundsBottom = Math.min(document.documentElement.clientHeight, panelRect.bottom);
  if (rect.bottom <= boundsTop || rect.top >= boundsBottom) return false;

  tooltip.textContent = label;
  const fullMaxW = Math.max(40, boundsRight - boundsLeft - TOOLTIP_MARGIN * 2);
  tooltip.style.maxWidth = `${fullMaxW}px`;
  const tipW = tooltip.offsetWidth;
  const tipH = tooltip.offsetHeight;

  const anchorTop = Math.max(rect.top, boundsTop);
  const anchorBottom = Math.min(rect.bottom, boundsBottom);
  const spaceAbove = anchorTop - (boundsTop + TOOLTIP_MARGIN);
  const spaceBelow = (boundsBottom - TOOLTIP_MARGIN) - anchorBottom;

  let left;
  let top;
  let shift = 0;

  if (spaceAbove >= tipH + TOOLTIP_GAP) {
    top = anchorTop - tipH - TOOLTIP_GAP;
    left = rect.left + (rect.width - tipW) / 2;
    left = Math.max(boundsLeft + TOOLTIP_MARGIN, Math.min(left, boundsRight - tipW - TOOLTIP_MARGIN));
    shift = 3;
  } else if (spaceBelow >= tipH + TOOLTIP_GAP) {
    top = anchorBottom + TOOLTIP_GAP;
    left = rect.left + (rect.width - tipW) / 2;
    left = Math.max(boundsLeft + TOOLTIP_MARGIN, Math.min(left, boundsRight - tipW - TOOLTIP_MARGIN));
    shift = -3;
  } else {
    // Single-row compact popup: place beside the icon within panel bounds.
    const spaceRight = (boundsRight - TOOLTIP_MARGIN) - rect.right - TOOLTIP_GAP;
    const spaceLeft = rect.left - (boundsLeft + TOOLTIP_MARGIN) - TOOLTIP_GAP;
    const placeRight = spaceRight >= spaceLeft;
    const sideMaxW = Math.max(36, placeRight ? spaceRight : spaceLeft);
    tooltip.style.maxWidth = `${sideMaxW}px`;
    const sideTipW = tooltip.offsetWidth;
    const sideTipH = tooltip.offsetHeight;
    top = Math.max(boundsTop + TOOLTIP_MARGIN,
      Math.min(rect.top + (rect.height - sideTipH) / 2, boundsBottom - sideTipH - TOOLTIP_MARGIN));
    left = placeRight
      ? Math.min(boundsRight - sideTipW - TOOLTIP_MARGIN, rect.right + TOOLTIP_GAP)
      : Math.max(boundsLeft + TOOLTIP_MARGIN, rect.left - sideTipW - TOOLTIP_GAP);
    shift = 0;
  }

  tooltip.style.left = `${Math.round(left)}px`;
  tooltip.style.top = `${Math.round(top)}px`;
  tooltip.style.setProperty('--tip-shift', `${shift}px`);
  return true;
}

function showTooltip(item) {
  if (!item?.isConnected || dragState) return;
  clearTimeout(tooltipTimer);
  tooltipTimer = 0;
  if (tooltipTarget && tooltipTarget !== item) {
    tooltipTarget.removeAttribute('aria-describedby');
  }
  tooltipTarget = item;
  if (!positionTooltip(item)) {
    hideTooltip(true);
    return;
  }
  item.setAttribute('aria-describedby', 'tooltip');
  tooltip.setAttribute('aria-hidden', 'false');
  tooltip.classList.add('visible');
}

function scheduleTooltip(item, immediate = false) {
  if (!item?.isConnected || dragState) return;
  clearTimeout(tooltipTimer);
  tooltipTimer = 0;
  const warm = tooltip.classList.contains('visible') || performance.now() < tooltipWarmUntil;
  if (immediate || warm) {
    showTooltip(item);
    return;
  }
  tooltipTarget = item;
  tooltipTimer = setTimeout(() => {
    tooltipTimer = 0;
    if (tooltipTarget === item) showTooltip(item);
  }, TOOLTIP_DELAY_MS);
}

function hideTooltip(resetWarm = false) {
  clearTimeout(tooltipTimer);
  tooltipTimer = 0;
  if (tooltip.classList.contains('visible')) {
    tooltipWarmUntil = resetWarm ? 0 : performance.now() + TOOLTIP_WARM_MS;
  } else if (resetWarm) {
    tooltipWarmUntil = 0;
  }
  if (tooltipTarget) {
    tooltipTarget.removeAttribute('aria-describedby');
    tooltipTarget = null;
  }
  tooltip.classList.remove('visible');
  tooltip.setAttribute('aria-hidden', 'true');
}

function requestIcon(url, repair = false) {
  if (requestedOrigins.has(url)) return;
  requestedOrigins.add(url);
  chrome.runtime.sendMessage({ type: 'CACHE_ICON', origin: url, pageUrl: url, repair }).catch(() => {});
}

function setIconSource(img, src, host, url) {
  if (img.getAttribute('src') === src) return;
  img.onerror = () => {
    img.onerror = null;
    img.src = generateLetterIcon(host);
    if (url && img.isConnected) requestIcon(url, true);
  };
  img.src = src;
}

function applyIconToImg(img, url, cached, requestMissing = true) {
  nearbyIcons.unobserve(img);
  delete img.dataset.missing;
  const host = hostname(url);
  const validCached = typeof cached === 'string' && cached.startsWith('data:image/') ? cached : null;
  setIconSource(img, validCached || generateLetterIcon(host), host, validCached && url);
  if (!requestMissing || validCached) return;
  if (syncEnabled) {
    img.dataset.missing = '1';
    nearbyIcons.observe(img);
  } else requestIcon(url);
}

function openFavorite(url) {
  chrome.tabs.create({ url }).then(() => window.close()).catch(console.warn);
}

async function render(favs) {
  const version = ++renderVersion;
  try {
    // On a list update, existing buttons already have their icons.
    let legacy;
    let sync = syncEnabled;
    if (!Array.isArray(favs)) {
      // The other mode may contain thousands of sites. Leave that list in storage.
      const settings = await chrome.storage.local.get([MODE_KEY, 'iconCache']);
      if (version !== renderVersion) return;
      sync = settings[MODE_KEY] === true;
      const key = sync ? SYNC_KEY : STORAGE_KEY;
      const { [key]: list } = await chrome.storage.local.get(key);
      if (version !== renderVersion) return;
      favs = Array.isArray(list) ? list : [];
      legacy = settings.iconCache;
    }
    if (sync) favs = favs.filter(f => !f.hidden);
    const keys = favs.filter(f => !itemsByUrl.has(f.url)).map(f => ICON_PREFIX + f.url);
    const state = keys.length ? await chrome.storage.local.get(keys) : {};
    if (version !== renderVersion) return;
    if (dragState || suppressNextFavRender) {
      favoritesDirty = true;
      return;
    }
    favoritesDirty = false;
    syncEnabled = sync;
    const urls = new Set(favs.map(f => f.url));
    for (const [url, item] of itemsByUrl) {
      if (urls.has(url)) continue;
      if (tooltipTarget === item) hideTooltip(true);
      nearbyIcons.unobserve(item.querySelector('.fav-icon'));
      item.remove();
      itemsByUrl.delete(url);
      requestedOrigins.delete(url);
    }
    let cursor = grid.firstElementChild;
    const tail = document.createDocumentFragment();
    for (const { url, title } of favs) {
      let item = itemsByUrl.get(url);
      if (!item) {
        item = itemTemplate.cloneNode(true);
        item.dataset.url = url;
        itemsByUrl.set(url, item);
        // The popup can open while the worker is migrating v1.4 data.
        applyIconToImg(item.querySelector('.fav-icon'), url, state[ICON_PREFIX + url] ?? legacy?.[url]);
      }
      const label = labelForSite(url, title);
      if (item.dataset.label !== label) {
        item.dataset.label = label;
        item.setAttribute('aria-label', label);
      }
      if (!cursor) tail.appendChild(item);
      else if (item !== cursor) grid.insertBefore(item, cursor);
      else cursor = cursor.nextElementSibling;
    }
    if (tail.firstChild) grid.appendChild(tail);
    if (tooltipTarget && tooltip.classList.contains('visible')) showTooltip(tooltipTarget);
  } catch (error) {
    console.warn('Site Favorites:', error);
  }
}

function cleanupHoldVisual(item) {
  if (!item) return;
  item.classList.remove('is-holding');
  const icon = item.querySelector('.fav-icon');
  if (icon) {
    icon.style.transform = '';
    icon.style.opacity = '';
    icon.style.filter = '';
  }
  item.querySelector('.hold-mist')?.remove();
}

function updateHoldVisual(item, ratio) {
  item.classList.add('is-holding');
  let mist = item.querySelector('.hold-mist');
  if (!mist) {
    mist = document.createElement('span');
    mist.className = 'hold-mist';
    mist.setAttribute('aria-hidden', 'true');
    item.appendChild(mist);
  }
  mist.style.opacity = `${(ratio * 0.95).toFixed(3)}`;
  const icon = item.querySelector('.fav-icon');
  if (reducedMotion.matches) {
    mist.style.transform = '';
    if (icon) {
      icon.style.filter = `grayscale(${(ratio * 0.9).toFixed(2)})`;
      icon.style.opacity = `${(1 - ratio * 0.72).toFixed(3)}`;
    }
    return;
  }
  mist.style.transform = `scale(${(0.7 + ratio * 0.45).toFixed(3)})`;
  if (icon) {
    icon.style.filter = `blur(${(ratio * 4.2).toFixed(2)}px) grayscale(${(ratio * 0.9).toFixed(2)})`;
    icon.style.transform = `scale(${(1 - ratio * 0.42).toFixed(3)})`;
    icon.style.opacity = `${(1 - ratio * 0.72).toFixed(3)}`;
  }
}

function spawnFrostPoof(x, y) {
  if (reducedMotion.matches) return;
  const styles = getComputedStyle(document.documentElement);
  const rose = styles.getPropertyValue('--poof-rose').trim() || 'rgb(190 38 70 / 52%)';
  const frost = styles.getPropertyValue('--poof-frost').trim() || 'rgb(120 120 132 / 42%)';
  for (let i = 0; i < 14; i++) {
    const particle = document.createElement('span');
    particle.className = 'frost-poof';
    const size = 4 + Math.random() * 6;
    particle.style.width = `${size}px`;
    particle.style.height = `${size}px`;
    particle.style.left = `${x - size / 2}px`;
    particle.style.top = `${y - size / 2}px`;
    particle.style.background = i % 4 === 0 ? rose : frost;
    document.body.appendChild(particle);
    const angle = (Math.PI * 2 * i) / 14 + (Math.random() - 0.5) * 0.4;
    const dist = 12 + Math.random() * 18;
    const animation = particle.animate([
      { transform: 'translate(0, 0) scale(0.9)', opacity: 0.85 },
      { transform: `translate(${Math.cos(angle) * dist}px, ${Math.sin(angle) * dist - 4}px) scale(0.2)`, opacity: 0 }
    ], {
      duration: 340 + Math.random() * 140,
      easing: 'cubic-bezier(0.16, 1, 0.3, 1)',
      fill: 'forwards'
    });
    animation.onfinish = () => particle.remove();
  }
}

function tickHold(state) {
  if (dragState !== state || state.active) return;
  const elapsed = performance.now() - state.downTime;
  if (elapsed >= HOLD_GRACE_MS) {
    state.holdStarted = true;
    const ratio = Math.min(1, (elapsed - HOLD_GRACE_MS) / (HOLD_DELETE_MS - HOLD_GRACE_MS));
    updateHoldVisual(state.item, ratio);
    if (ratio >= 1) {
      const rect = state.item.getBoundingClientRect();
      const item = state.item;
      dragState = null;
      if (grid.hasPointerCapture(state.pointerId)) grid.releasePointerCapture(state.pointerId);
      cleanupHoldVisual(item);
      spawnFrostPoof(rect.left + rect.width / 2, rect.top + rect.height / 2);
      void deleteFavoriteItem(item);
      return;
    }
  }
  state.holdFrame = requestAnimationFrame(() => tickHold(state));
}

function startDrag(event, item) {
  if (event.button !== 0 || dragState || suppressNextFavRender) return;
  hideTooltip(true);
  const rect = item.getBoundingClientRect();
  const index = [...grid.children].indexOf(item);
  dragState = { pointerId: event.pointerId, item, startX: event.clientX, startY: event.clientY,
    x: event.clientX, y: event.clientY, offsetX: event.clientX - rect.left, offsetY: event.clientY - rect.top,
    startIndex: index, currentIndex: index, downTime: performance.now(),
    active: false, holdStarted: false, holdFrame: 0, frame: 0 };
  // Capture on the stable grid; moving the button itself in the DOM cannot release this capture.
  try { grid.setPointerCapture(event.pointerId); } catch { /* window listeners still handle in-popup events */ }
  dragState.holdFrame = requestAnimationFrame(() => tickHold(dragState));
}

function targetSlotIndex(x, y, rect, tileSize, gap, total) {
  const stride = tileSize + gap;
  const rows = Math.max(1, Math.ceil(total / GRID_COLS));
  const col = Math.max(0, Math.min(GRID_COLS - 1, Math.floor((x - rect.left + gap / 2) / stride)));
  const row = Math.max(0, Math.min(rows - 1, Math.floor((y - rect.top + gap / 2) / stride)));
  return Math.min(row * GRID_COLS + col, total - 1);
}

function animateSiblings(siblings, first) {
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

function moveToSlot(item, from, to, animate) {
  const children = grid.children;
  const before = children[from < to ? to + 1 : to] || null;
  const siblings = [];
  for (let i = Math.min(from, to); i <= Math.max(from, to); i++) {
    if (i !== from) siblings.push(children[i]);
  }
  const first = animate ? siblings.map(el => el.getBoundingClientRect()) : [];
  for (const el of siblings) moves.get(el)?.cancel();
  grid.insertBefore(item, before);
  if (animate) animateSiblings(siblings, first);
}

function removeItemAnimated(item) {
  const siblings = [];
  for (let el = item.nextElementSibling; el; el = el.nextElementSibling) siblings.push(el);
  const animate = !reducedMotion.matches && siblings.length > 0;
  const first = animate ? siblings.map(el => el.getBoundingClientRect()) : [];
  for (const el of siblings) moves.get(el)?.cancel();
  item.remove();
  if (animate) animateSiblings(siblings, first);
}

function updateDragSlot(state) {
  const total = grid.children.length;
  if (total < 2) return;
  const parsedGap = parseFloat(getComputedStyle(grid).columnGap);
  const gap = Number.isFinite(parsedGap) ? parsedGap : 4;
  const target = targetSlotIndex(state.x, state.y, grid.getBoundingClientRect(),
    state.item.offsetWidth, gap, total);
  if (target === state.currentIndex) return;
  moveToSlot(state.item, state.currentIndex, target, !reducedMotion.matches);
  state.currentIndex = target;
}

function scrollDuringDrag(state) {
  if (dragState !== state) return;
  if (panel.scrollHeight > panel.clientHeight) {
    const rect = panel.getBoundingClientRect();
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
    if (state.holdFrame) {
      cancelAnimationFrame(state.holdFrame);
      state.holdFrame = 0;
    }
    cleanupHoldVisual(state.item);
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
    if (panel.scrollHeight > panel.clientHeight) {
      state.frame = requestAnimationFrame(() => scrollDuringDrag(state));
    }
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
    const result = await chrome.runtime.sendMessage({ type: 'REORDER_FAVORITES', orderedUrls, sync: syncEnabled });
    if (!result?.ok || !sameOrder(result.favorites, orderedUrls)) favoritesDirty = true;
  } catch (error) {
    favoritesDirty = true;
    console.warn('Site Favorites:', error);
  } finally {
    suppressNextFavRender = false;
    if (favoritesDirty) void render();
  }
}

async function deleteFavoriteItem(item) {
  if (tooltipTarget === item) hideTooltip(true);
  const url = item.dataset.url;
  nearbyIcons.unobserve(item.querySelector('.fav-icon'));
  removeItemAnimated(item);
  itemsByUrl.delete(url);
  requestedOrigins.delete(url);
  const remainingUrls = [...grid.children].map(el => el.dataset.url);
  suppressNextFavRender = true;
  try {
    const result = await chrome.runtime.sendMessage({ type: 'DELETE_FAVORITE', url, sync: syncEnabled });
    if (!result?.ok || !sameOrder(result.favorites, remainingUrls)) favoritesDirty = true;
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
  if (state.holdFrame) cancelAnimationFrame(state.holdFrame);
  cleanupHoldVisual(state.item);
  state.ghost?.remove();
  state.item.classList.remove('drag-placeholder');
  grid.classList.remove('is-dragging');
  if (grid.hasPointerCapture(state.pointerId)) grid.releasePointerCapture(state.pointerId);
  const changed = state.currentIndex !== state.startIndex;
  if (canceled) {
    if (changed || favoritesDirty) void render();
  } else if (!state.active) {
    if (state.holdStarted) {
      if (favoritesDirty) void render();
    } else {
      openFavorite(state.item.dataset.url);
    }
  } else if (changed) {
    void saveDragOrder();
  } else if (favoritesDirty) {
    void render();
  }
}

grid.addEventListener('pointerdown', event => {
  const item = event.target.closest?.('.fav-item');
  if (item) startDrag(event, item);
});
grid.addEventListener('pointerover', event => {
  if (dragState || event.pointerType === 'touch') return;
  const item = event.target.closest?.('.fav-item');
  if (!item || item === tooltipTarget) return;
  scheduleTooltip(item);
});
grid.addEventListener('pointerout', event => {
  const item = event.target.closest?.('.fav-item');
  if (!item || item.contains(event.relatedTarget)) return;
  if (tooltipTarget === item) hideTooltip(false);
});
grid.addEventListener('focusin', event => {
  if (dragState) return;
  const item = event.target.closest?.('.fav-item');
  if (item?.matches(':focus-visible')) scheduleTooltip(item, true);
});
grid.addEventListener('focusout', event => {
  const item = event.target.closest?.('.fav-item');
  if (item && tooltipTarget === item) hideTooltip(true);
});
grid.addEventListener('click', event => {
  // Pointer clicks are handled on pointerup; retain keyboard/assistive clicks.
  const item = event.target.closest?.('.fav-item');
  if (item && event.detail === 0) openFavorite(item.dataset.url);
});
document.addEventListener('contextmenu', event => event.preventDefault());

window.addEventListener('pointerup', event => finishDrag(event));
window.addEventListener('pointercancel', event => finishDrag(event, true));
grid.addEventListener('lostpointercapture', event => finishDrag(event, true));
window.addEventListener('blur', () => {
  hideTooltip(true);
  finishDrag(null, true);
});
window.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  if (dragState) {
    event.preventDefault();
    finishDrag(null, true);
  } else if (tooltip.classList.contains('visible')) {
    event.preventDefault();
    hideTooltip(true);
  }
});

panel.addEventListener('pointermove', event => {
  if (!dragState && event.pointerType !== 'touch') {
    const hovered = event.target.closest?.('.fav-item');
    if (hovered && hovered !== tooltipTarget) scheduleTooltip(hovered);
    else if (!hovered && tooltipTarget && !tooltipTarget.matches(':focus-visible')) hideTooltip(false);
  }
  if (reducedMotion.matches) return;
  panel.style.setProperty('--gx', `${event.clientX}px`);
  panel.style.setProperty('--gy', `${event.clientY}px`);
  panel.classList.add('pointer-active');
});
panel.addEventListener('pointerleave', () => {
  panel.classList.remove('pointer-active');
  hideTooltip(true);
});
panel.addEventListener('scroll', () => {
  hideTooltip(true);
  if (!dragState) return;
  if (dragState.active) updateDragSlot(dragState);
  else finishDrag(null, true);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  for (const [key, change] of Object.entries(changes)) {
    if (!key.startsWith(ICON_PREFIX)) continue;
    const url = key.slice(ICON_PREFIX.length);
    const item = itemsByUrl.get(url);
    if (item) applyIconToImg(item.querySelector('.fav-icon'), url, change.newValue, false);
  }
  if (changes[MODE_KEY]) {
    hideTooltip(true);
    if (dragState) finishDrag(null, true);
    void render();
    return;
  }
  const list = changes[syncEnabled ? SYNC_KEY : STORAGE_KEY];
  if (list) {
    const visible = syncEnabled ? list.newValue?.filter(f => !f.hidden) : list.newValue;
    if (suppressNextFavRender && sameOrder(visible, [...grid.children].map(el => el.dataset.url))) return;
    if (dragState || suppressNextFavRender) favoritesDirty = true;
    else void render(list.newValue);
  }
});

void render();
