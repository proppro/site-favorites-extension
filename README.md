# Site Favorites

<p>
  <img src="icons/icon128.png" alt="Site Favorites icon" width="64" height="64" />
</p>

A lightweight Chrome Extension (Manifest V3) that turns your bookmarked websites into a clean, Windows 11 tray-style quick-launch panel.

## Features

- **Two bookmark modes** let you collect new sites independently or follow all Chrome bookmarks.
- **5-Column Tray Layout**: Compact 5-icons-per-row grid with a subtle frosted glass backdrop and automatic light/dark theme adaptation.
- **Instant Local Icon Cache**: Automatically fetches site favicons in the background (from active tabs, `/favicon.ico`, page `<link>` tags, or Chrome's built-in `_favicon` cache) and stores compact Base64 icons locally in `chrome.storage.local` for instant offline rendering.
- **Smooth Drag-and-Drop Reordering**: Drag icons freely across rows with smooth FLIP animations; custom order persists automatically.
- **Hold to remove or hide** an icon in place for 0.9s. The panel keeps its original layout and gestures.
- **Automatic icon maintenance** keeps the last working image during refresh and retries failed checks.

## Installation (Developer Mode)

1. Clone or download this repository:
   ```bash
   git clone https://github.com/proppro/site-favorites-extension.git
   ```
2. Open Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the `site-favorites-extension` folder.

## Usage

Right-click the **extension icon in Chrome's toolbar** and open **同步模式**. Version 1.6 uses the `contextMenus` permission only for this toolbar menu. The selection is saved locally.

| Menu choice | Sites shown | Hold for 0.9 seconds |
| --- | --- | --- |
| 独立收藏（默认） | Your existing panel plus sites bookmarked or given a new URL while this mode is active | Remove the site from the independent list |
| 同步浏览器书签 | Existing and new HTTP(S) bookmarks from all folders, grouped by origin | Hide the site in this mode |
| 恢复所有隐藏的网站 | Restore hidden sites to their saved positions in sync mode | |

Sync is one-way. The extension never edits, moves or deletes Chrome bookmarks. When several bookmarks share an origin, the first supplies the title. Removing the last bookmark removes the site from the synced list. Bookmarks from different subdomains, protocols or non-default ports count as separate sites.

Each mode keeps its own order. Switching back to independent mode restores its previous list. Selecting sync again checks the current bookmark tree and retains the order and hidden state of sites still present. The extension handles ordinary bookmark edits incrementally and reconciles the tree after imports, folder deletions and browser startup. A worker restart rebuilds its in-memory index on the next bookmark edit.

- **Add a site** by bookmarking an HTTP(S) page in Chrome.
- **Open a site**: Click any icon to open its homepage in a new tab.
- **Reorder**: Drag icons freely across the 5-column grid.
- **Remove or hide** by holding an icon until it dissolves. Release early or start dragging to cancel.

### Icon cache

Both modes share the per-site cache. For missing synced icons the extension tries Chrome's local favicon for the bookmarked page first, then the tab icon and website. It uses the site origin for network fallback instead of fetching the full bookmarked path. Opening a large synced list requests missing icons near the visible rows as you scroll.

Since 1.4.1, each icon has its own `icon:<origin>` key. The worker copies icons for saved favorites before removing the old `iconCache` object. An interrupted migration retries on the next storage operation. Keep the same extension ID when upgrading to retain local data.

Version 1.5 updates the website favicon shown on a browser tab. Changes to a logo in the page body alone do not affect it.

- When Chrome reports a new favicon URL for a saved site, the worker requests it and updates any open popup. This can include temporary badges. For an unchanged URL, a visit can trigger revalidation once every 24 hours.
- Every 30 minutes while Chrome runs, an alarm selects up to 12 sites whose last check was at least 30 days ago or whose check history is missing. Old installations are checked gradually. A sleeping device or a large backlog can delay checks.
- The popup requests a repair if a cached image cannot be displayed. Failed refreshes keep the previous image and schedule a retry after 24 hours. A missing icon can retry sooner when the popup reopens. Downloads share a limit of three concurrent sites.

The extension uses the `alarms` permission for scheduling and `offscreen` to test image decoding when the worker cannot do so. It can contact saved sites and their icon hosts even without an open tab. Requests omit cookies and referrers. The worker skips private tabs and stores a short hash of the observed icon URL for comparison. No external favicon lookup service is used.

## Project Structure

```text
site-favorites-extension/
├── manifest.json       # Extension manifest (MV3)
├── background.js       # Serialized writes, mode-specific storage and shared icon cache
├── bookmarks.js        # Toolbar menu, bookmark index and one-way synchronization
├── decode.html / .js   # Offscreen image decoding
├── popup.html          # Tray popup markup
├── popup.css           # Windows 11 tray-inspired styling with light/dark support
├── popup.js            # 5-column grid rendering, drag-and-drop sorting, and hold-to-delete
├── icons/              # Extension toolbar icons (16, 32, 48, 128 px)
└── tests/              # Browser regression tests and cache benchmark
```

## Browser checks

Run in PowerShell with Node.js and Git. Playwright uses temporary browser profiles. The extension itself has no npm dependencies.

```powershell
$check = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid()))
git archive --format=zip -o "$check/base.zip" b0bff2d
Expand-Archive "$check/base.zip" "$check/base"
npm install --prefix $check.FullName playwright@1.66.0
$env:NODE_PATH = "$check/node_modules"
& "$check/node_modules/.bin/playwright.cmd" install chromium --no-shell
node tests/extension.cjs
node tests/maintenance.cjs
node tests/sync.cjs
node tests/benchmark.cjs "$check/base"
```

### Bookmark sync performance

Version 1.6.1 tracks each site's first bookmark separately from additional pages. Edits to additional pages update the index without rebuilding the panel list. Adjacent bookmark events waiting for storage can share one write. A mode switch, reorder, hide or rescan separates batches. Opening the popup now reads just the selected list.

To compare with the original 1.6.0 build, extract its ZIP and run `node tests/sync-benchmark.cjs <folder>` with the folder containing the original manifest. The test uses isolated Chrome profiles, a simulated initial tree, a warm index and a closed popup. It checks the stored site list, titles, IDs and order.

One local run in Chrome for Testing 160 on Windows measured the following times in milliseconds. The first row replays 100 same-site add, rename and remove cycles sequentially and reports the median of five runs. The second replays 200 title changes together. The third concurrently creates 300 real Chrome bookmarks and waits for the extension to finish saving. The two burst tests are single runs. Neither includes opening the popup or downloading icons.

| Operation | Sites before test | 1.6.0 | 1.6.1 | Speedup |
| --- | ---: | ---: | ---: | ---: |
| Same-site edits | 5,000 | 165.2 | 0.5 | 330× |
| Title changes | 5,000 | 13,258 | 80.1 | 166× |
| New Chrome bookmarks | 5,000 | 21,927.5 | 178.4 | 123× |
| New Chrome bookmarks | 1,000 | 4,205.7 | 78.3 | 54× |

The 5,000-site creation test wrote the synced list twice instead of 300 times. Batch size depends on event timing. Individual edits and smaller lists have different costs.

### Icon cache performance

The benchmark runs the same generated 64×64 PNGs in both versions, with the popup closed. It measures the worker handling another bookmark for an already cached site and saving one changed icon. It reports the median per-operation time across seven batches of five operations after one warm-up batch. It excludes startup, migration, network fetches and popup rendering.

One local run in Chrome for Testing 160 on Windows gave these results in milliseconds per operation. Results vary by browser, machine and icon size.

| Sites | Repeat bookmark v1.4 | v1.5.0 | Write one icon v1.4 | v1.5.0 |
| ---: | ---: | ---: | ---: | ---: |
| 100 | 1.08 | 0.18 | 2.16 | 0.30 |
| 1,000 | 10.98 | 0.18 | 33.48 | 0.66 |
| 2,000 | 17.94 | 0.20 | 64.64 | 1.02 |
| 3,000 | 30.90 | 0.24 | 96.70 | 1.70 |

At 3,000 sites, Chrome reported 2,670,930 bytes of local storage in v1.4 and 2,912,810 bytes in v1.5.0. The benchmark includes one check timestamp per site. Visiting sites adds a short source hash.
