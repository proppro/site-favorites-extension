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
- **Context Menu Actions**: Right-click any icon to **Refresh Icon** (`刷新图标`) or **Delete** (`删除`).
- **Privacy-First**: Zero third-party favicon lookup services—all data and cached icons stay strictly on your local device.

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
- **Reorder**: Drag and drop icons anywhere in the 5-column grid.
- **Manage**: Right-click an icon to refresh its cached favicon or remove it from the tray.

## Project Structure

```text
site-favorites-extension/
├── manifest.json       # Extension manifest (MV3)
├── background.js       # Bookmark listener, serialized storage queues, and icon cacher
├── popup.html          # Tray popup markup
├── popup.css           # Windows 11 tray-inspired styling with light/dark support
├── popup.js            # 5-column grid rendering, drag-and-drop, and context menu
└── icons/              # Extension toolbar icons (16, 32, 48, 128 px)
```
