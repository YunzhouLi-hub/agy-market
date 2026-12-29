<div align="center">

<img src="packages/plugin/assets/logo.svg" alt="AGY Market Logo" width="80" />

# AGY Market

**In-App Community Extension Marketplace for Google Antigravity**

Offline Catalog, Personalized Recommendations, Existing Extension Adoption, Static Security Review & Multi-Mirror Acceleration

[![Version](https://img.shields.io/badge/Version-v0.2.5-3b82f6?style=flat-square)](packages/plugin/plugin.json)
[![CI](https://github.com/YunzhouLi-hub/agy-market/actions/workflows/ci.yml/badge.svg?style=flat-square)](https://github.com/YunzhouLi-hub/agy-market/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-MIT-10b981?style=flat-square)](LICENSE)
[![Catalog](https://img.shields.io/badge/Catalog-latest-0ea5e9?style=flat-square)](https://github.com/YunzhouLi-hub/agy-market/releases/tag/catalog-latest)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18.18%20(20%2B)-22c55e?style=flat-square)](package.json)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-475569?style=flat-square)](package.json)

[简体中文](./README.md) | **English**

[Visual Preview](#visual-preview) | [Key Features](#key-features) | [Existing Extensions](#adopting-installed-extensions) | [Quick Start](#quick-start) | [Configuration](#configuration)

</div>

---

<a id="visual-preview"></a>

## Visual Preview

| Obsidian Dark Workspace & Fan Recommendations | Porcelain Light Theme & English UI |
| :---: | :---: |
| ![AGY Market Dark Theme](docs/assets/preview-dark.png) | ![AGY Market Light Theme](docs/assets/preview-light.png) |

<div align="center">
  <strong>Rich README Detail Preview Modal (Centered Badges, GFM Tables, Collapsible Details & Code Blocks)</strong>
  <br/><br/>
  <img src="docs/assets/preview-detail.png" alt="AGY Market README Detail Modal" width="760" />
</div>

---

<a id="key-features"></a>

## Key Features

| Module | Capabilities | Notes |
| :--- | :--- | :--- |
| **Three-Form Workspace** | `global` sidebar, `aux_pane`, and `/find-plugin` inline chat cards | Single-file bundle via `@modelcontextprotocol/ext-apps` (`< 1 MiB`) |
| **Fan Recommendation Deck** | Local behavior scoring, gentle edge fade & **2s dwell extract zoom** | 0 Tokens & purely local; unclipped foreground zoom & collapsible header |
| **Fixed Docks & Pagination** | Sticky top search/category bar & bottom-pinned pagination dock | Supports `20 / 50 / 100` items per page with independent list scrolling |
| **Zero-Token Everyday Use** | Search, 4-status filters, security scan, install/uninstall, cloud sync | Only calls model tools when explicitly invoking `/find-plugin` or AI Search |
| **Installed Adoption** | Discovers pre-existing plugins/skills & brings them under management | Covers `.gemini/config/*` & `.agents/skills` with self-uninstall guard |
| **Static Security Review** | Shows declared capabilities, rule evidence, review steps, and scan coverage | Quarantines standalone setup scripts (`*.blocked`) and supports SHA-256 snapshot rollback |
| **Cross-Ecosystem Bridge** | Aggregates 37+ lists, Cline, Templates, MCP Registry & Open VSX | Auto-converts Claude Code / Cursor plugins & Gemini CLI extensions cleanly |
| **Resilient Networking** | Custom proxy / direct / mirror fallback + LRU image cache (300 MiB by default, adjustable from 50 to 2048 MiB) | Exports JSON manifests (Dry-Run diff), Private Gist & WebDAV sync |

---

<a id="adopting-installed-extensions"></a>

## Adopting Pre-Existing Installed Extensions

Extensions and skills placed on disk manually prior to installing AGY Market can be managed seamlessly:

1. **Read-Only Discovery & Catalog Matching**: Scans `.gemini/config/plugins`, `.gemini/config/skills`, `.agents/skills`, `.gemini/config/sidecars`, and `.agy-market/patches`, reading `plugin.json`, `SKILL.md` frontmatter, and `.git/config` origins to match items against the `13,195+` catalog index automatically.
2. **Adoption and Updates by Type**: In **Installed**, switch between **Plugins** and **Skills & MCP**. Each group has its own filters and pagination. Click **Adopt This Group** or **Adopt** on a card to run a local static scan and save the management record.
3. **Unified Management**: Adopted items support details, backup export, and uninstall. Use **Confirm source** to verify the repository, branch, and subdirectory before enabling updates. Records adopted by earlier versions also require confirmation.
4. **Connect Extensions from Other Local Agents**: The Installed view starts with Antigravity global extensions. Select **Scan Local Extensions**, review the results, and connect compatible selections. Skills and native plugins use Antigravity discovery manifests to reuse their source folders. Standalone MCP servers add only a connection definition. Conflicting, incompatible, and credential-bearing entries show why they need follow-up.

AGY Market checks stable releases every 30 minutes while its MCP service runs, even when the page is closed. The banner offers **Update now** and **Remind tomorrow**. The latter defers the current version for 24 hours. **Updates & Diagnostics** shows the source, check times and errors. Checks reuse a local cache across restarts and retry failures within five minutes. Manual checks and installation revalidate the release. Extension checks are configured separately under **Installed**. If the reported version goes backwards, **Check release again** verifies the last known update before installation. A damaged cache triggers a fresh check and a recovery notice. Each channel respects its own retry deadline. Installation checks update the same cache. For unsigned releases, AGY Market checks the GitHub API and the official checksum file when manifests are unavailable, disagree or report an older version. It also checks the checksum file for the selected version before downloading the ZIP. Conflicting checksums for the same version pause installation until the affected sources agree or a newer version is confirmed.

Release builds read `latest.json` from GitHub Releases and the `release-channel` branch. Optional npm and R2 distribution requires signed manifests. See the [release settings](./README.md#市场发布渠道) for the GitHub Actions variables and secrets.

For a global installation, enable **Automatically update AGY Market to the latest release** in **Settings & Backup** to install stable releases automatically. This option is off by default. After SHA-256 verification, the background service switches versions and reloads the market page while Antigravity stays open. Backups and installation logs are stored in the adjacent `.agy-market-self-update` directory.

---

<a id="quick-start"></a>

## Quick Start

Each release ZIP includes the latest [public catalog](https://github.com/YunzhouLi-hub/agy-market/releases/tag/catalog-latest) available at build time. You can browse and search plugins, themes, skills and MCP servers offline on first launch. Installing extensions requires a connection. Catalog updates sync independently of application releases. The development installation below uses the repository's bundled catalog.

- **Version**: `v0.2.5`
- **Runtime**: `Node.js >= 18.18.0` (`20+` recommended, zero runtime `node_modules` dependencies inside the plugin)
- **Platforms**: `Windows` / `macOS` / `Linux`

```bash
git clone https://github.com/YunzhouLi-hub/agy-market.git
cd agy-market
npm install
npm run build      # Build single-file web/dist/app.html
npm run validate   # Validate manifest & bundle size (< 8 MiB)
npm test           # Run all 31 cross-platform unit tests
npm run install:local
```

After running `npm run install:local`, reload `agy-market_agy-market` inside Antigravity MCP Servers settings (or restart Antigravity) to apply any updates.

---

<a id="configuration"></a>

## Configuration & Publishing

- **Network routes.** README and icon requests can use the proxies and mirrors configured under **Settings & Backup**. The catalog uses direct HTTPS. Installs download a pinned GitHub commit and verify each file against the Git tree.
- **Catalog Rebuilds**: Run `npm run build:catalog` (online) or `npm run build:catalog:offline` (offline seed/overrides). GitHub Actions checks new candidates every six hours and publishes `catalog-latest` separately from the application. The first batch defaults to 64 candidates and four isolated workers. Each run can process up to six batches of up to 96 candidates with at most six concurrent workers, subject to time and API quotas. Expand “Queue and section changes” for wait times, verification coverage and net growth. Reports retain eight rounds of statistics. The official catalog uses the newest valid snapshot by generation time. Returning to the page checks for stale data. Failed syncs can retry after 15 minutes or on manual refresh.
- **DSH Market Compatibility** — Search for `dsh-market` to find native Antigravity plugins and standalone skills selected from [DSH Market](https://dshmarket.com/). AGY Market installs from the original repository and package directory after verifying the GitHub commit and showing a security report. Native plugin manifests can live at the root or in `.antigravity-plugin/`.
- **GitHub access and snapshots.** The PAT is sent only to GitHub's API, and the settings page shows whether it is saved. Patch snapshots are limited to Antigravity application directories. For portable installs, set `AGY_MARKET_PATCH_ROOTS` in the MCP server environment to replace the defaults with absolute local directories. Separate paths with semicolons on Windows or colons on macOS and Linux.
- **License**: Released under the [MIT License](LICENSE).
