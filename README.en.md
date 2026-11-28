<div align="center">

<img src="packages/plugin/assets/logo.svg" alt="AGY Market Logo" width="88" />

# AGY Market

**In-App Community Extension Marketplace for Google Antigravity (MCP App + Zero-Dependency Node.js MCP Server + Companion Skill)**

[![Version](https://img.shields.io/badge/version-v0.1.0-10b981?style=flat-square)](packages/plugin/plugin.json)
[![CI Verify](https://github.com/YunzhouLi-hub/agy-market/actions/workflows/ci.yml/badge.svg)](https://github.com/YunzhouLi-hub/agy-market/actions/workflows/ci.yml)
[![Sync Catalog](https://github.com/YunzhouLi-hub/agy-market/actions/workflows/sync-catalog.yml/badge.svg)](https://github.com/YunzhouLi-hub/agy-market/actions/workflows/sync-catalog.yml)
[![Catalog](https://img.shields.io/badge/catalog-13%2C195%2B_items-0ea5e9?style=flat-square)](packages/registry/sources.json)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18.18%20(20%2B)-22c55e?style=flat-square)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square)](LICENSE)

[简体中文主页](./README.md) · [Visual Preview](#visual-showcase) · [PRD Specification](./docs/PRD.md)

</div>

---

## Visual Showcase

| Obsidian Dark Workspace & Fan Recommendations | Light Theme & English Localization |
| :---: | :---: |
| ![AGY Market Dark Theme](docs/assets/preview-dark.png) | ![AGY Market Light Theme](docs/assets/preview-light.png) |

<div align="center">
  <strong>Rich README Detail Preview Modal (Centered Badges, GFM Tables, Collapsible Details & Code Blocks)</strong>
  <br/><br/>
  <img src="docs/assets/preview-detail.png" alt="AGY Market README Detail Modal" width="760" />
</div>

---

## Version & Runtime Matrix

| Item | Value | Notes |
| :--- | :--- | :--- |
| **Current Version** | `v0.1.0` | Synced across [`plugin.json`](packages/plugin/plugin.json) and workspace packages |
| **Catalog Coverage** | `13,195+` | 850+ plugins, 77+ themes/patches, 12,268+ Skills & MCP servers |
| **Runtime Requirement** | `Node.js >= 18.18.0` (`20+` recommended) | Zero runtime `node_modules` inside the standalone distributed plugin |
| **UI Protocol** | `SEP-1865 MCP Apps` | Single-file inline UI (`web/dist/app.html` &lt; `1 MiB`) |
| **Supported Platforms** | Windows / macOS / Linux | Strictly read-only toward host settings; never modifies `~/.gemini/config/config.json` |

---

## Core Capabilities

1. **Three-Form Obsidian Liquid-Glass UI**: Single-file bundle (`< 1 MiB`) supporting Antigravity's full **Global** sidebar pane, **Auxiliary Pane (`aux_pane`)**, and `/find-plugin` **Inline Chat Cards**, with full Dark/Light themes and EN/ZH localization.
2. **Behavior-Driven Fan Recommendation Deck & Sticky Pagination**:
   - Scores recent local searches, category clicks, inspected items, favorites, and installed extensions (0 Tokens, never leaves your machine).
   - Arranged in a radial arc fan with progressive edge fade/blur, slide highlight glow, **260ms hover-dwell pull-out card drawer**, and one-click collapse.
   - Sticky top search/category/filter dock paired with independent grid scrolling and **`20 / 50 / 100` items per page** pagination.
3. **Rich GitHub README Previewer**: Safely renders `<div align="center">`, theme-aware `<picture>` logos, nested/reference badges, GFM tables, ordered/task lists, collapsible `<details>` panels, and multi-batch proxied SVG/PNG assets.
4. **0-Token Everyday Operations**: Browsing, filtering (`all / not-installed / installed / updatable`), static scanning, installing, uninstalling, update diffs, and cloud sync all execute via `_meta.ui.visibility: ["app"]`.
5. **9-Rule Static Scanner, Pure-Node Unpacker & Snapshot Rollback**: Pure-Node `.zip` & `.tar.gz` extraction blocking Zip-Slip and symlinks; quarantines install scripts (`*.blocked`); creates pre/post-patch SHA-256 snapshots for lossless rollback; supports Windows atomic staging under host file locks.
6. **Multi-Ecosystem Ingestion & Conversion**: Daily ingestion across 14 registries & GitHub Topics discovery with automatic **Claude Code Plugin** and **Gemini CLI Extension** translation.
7. **Resilient Networking & Cloud Sync**: Configurable 4-tier route fallback (`proxy -> direct -> mirror/jsDelivr -> cache/seed`), HTTP 200 HTML-hijack rejection, circuit breaker, `50 MiB` LRU image cache, plus Private GitHub Gist & WebDAV backup sync.

---

## Quick Start

```bash
git clone https://github.com/YunzhouLi-hub/agy-market.git
cd agy-market
npm install
npm run build      # Build single-file web/dist/app.html
npm run validate   # Validate manifest & bundle size (< 8 MiB)
npm test           # Cross-platform test runner across 30 unit tests
npm run install:local
```

After running `npm run install:local`, reload `agy-market_agy-market` inside Antigravity MCP Servers settings (or restart Antigravity) to pick up any server or UI updates.

For full technical architecture and security specifications, see [docs/PRD.md](./docs/PRD.md). Released under the [MIT License](LICENSE).
