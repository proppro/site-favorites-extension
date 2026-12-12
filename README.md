# Site Favorites

<p>
  <img src="icons/icon128.png" alt="Site Favorites icon" width="64" height="64" />
</p>

A lightweight Chrome Extension (Manifest V3) that turns your bookmarked websites into a clean, Windows 11 tray-style quick-launch panel.

## Features

- **Auto-Collect from Bookmarks**: Automatically captures newly created or updated HTTP/HTTPS bookmarks by origin (`chrome.bookmarks`), keeping earlier favorites first.
- **5-Column Tray Layout**: Compact 5-icons-per-row grid with a subtle frosted glass backdrop and automatic light/dark theme adaptation.
- **Instant Local Icon Cache**: Automatically fetches site favicons in the background (from active tabs, `/favicon.ico`, page `<link>` tags, or Chrome's built-in `_favicon` cache) and stores compact Base64 icons locally in `chrome.storage.local` for instant offline rendering.
- **Smooth Drag-and-Drop Reordering**: Drag icons freely across rows with smooth FLIP animations; custom order persists automatically.
- **Hold-to-Delete (Frost Dissolve)**: Press and hold any icon in place for 0.9s to dissolve and remove it with a subtle frost-poof animation—no context menus or extra UI clutter.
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

- **Add a site**: Bookmark any webpage in Chrome—its site icon is automatically added to the panel.
- **Open a site**: Click any icon to open its homepage in a new tab.
- **Reorder**: Drag icons freely across the 5-column grid.
- **Remove**: Press and hold an icon in place for 0.9s until it dissolves; release early or start dragging to cancel.

### Icon cache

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
├── background.js       # Bookmark listener, serialized writes, and per-site icon cache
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
node tests/benchmark.cjs "$check/base"
```

The benchmark runs the same generated 64×64 PNGs in both versions, with the popup closed. It measures the worker handling another bookmark for an already cached site and saving one changed icon. It reports the median per-operation time across seven batches of five operations after one warm-up batch. It excludes startup, migration, network fetches and popup rendering.

One local run in Chrome for Testing 160 on Windows gave these results in milliseconds per operation. Results vary by browser, machine and icon size.

| Sites | Repeat bookmark v1.4 | v1.5.0 | Write one icon v1.4 | v1.5.0 |
| ---: | ---: | ---: | ---: | ---: |
| 100 | 1.08 | 0.18 | 2.16 | 0.30 |
| 1,000 | 10.98 | 0.18 | 33.48 | 0.66 |
| 2,000 | 17.94 | 0.20 | 64.64 | 1.02 |
| 3,000 | 30.90 | 0.24 | 96.70 | 1.70 |

At 3,000 sites, Chrome reported 2,670,930 bytes of local storage in v1.4 and 2,912,810 bytes in v1.5.0. The benchmark includes one check timestamp per site. Visiting sites adds a short source hash.
