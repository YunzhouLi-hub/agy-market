# Isolated host acceptance fixture

Build from the repository root after installing its existing build dependencies:

```powershell
node scripts/acceptance/build-host-fixture.mjs --output C:/absolute/new-empty-directory
node --test packages/plugin/test/host-acceptance-fixture.test.mjs
```

The builder refuses nonempty output and records an incomplete build with `BUILDING.json`. A successful build has `fixture.json` and `READY.sha256`; the preload verifies this descriptor checksum before starting. A failed build must be inspected and a new empty output chosen. There is no overwrite/reset option.

`wrapper/` is the only directory intended for explicit registration with Antigravity. Its distinct plugin name is `agy-p5-20261208`. Its MCP configuration launches `home/.gemini/config/plugins/agy-market/server/index.mjs` with an isolated home and a `NODE_OPTIONS` preload. Building does not deploy or register anything. Do not copy the isolated market over the daily market.

Before writing output, the builder imports the production `TOOL_DEFINITIONS` and validates every complete host tool name (`mcp_agy-p5-20261208_agy-market_<tool>`) against `^[a-zA-Z0-9_-]{1,64}$`. Any invalid or duplicate name stops the build. The names are recorded as `hostToolNames` in `fixture.json` and compared with the packaged server's real `tools/list` response in regression. The short wrapper name prevents host registration from silently dropping long management tool names; no tool filtering or `enabledTools` override is used.

The baseline `0.1.18` and target `0.1.19` are test labels, not published releases; they stay fixed when the source release advances. The current worktree production server, bundled shared modules, compiled TOML parser, and compiled UI are packaged. Server imports receive the same standalone path rewrite as `install-local.mjs`; no production security or runtime behavior is replaced. Only the target manifest/package/UI version markers differ. `fixture.json` records the source version and commit, worktree snapshot status, file inventories, command, environment, and release archive digest.

The single catalog entry is `agy-acceptance__host-fixture__fixture`. It contains a static skill, manifest, README, icon, program marker, configuration and data; it contains no executable third-party code. Its immutable commits, trees and Git blob hashes are computed from the fixture bytes. Set `control.json` to `{"extensionVersion":2}` outside the host to make the fixture branch advance from `1.0.0` to `2.0.0`. The official market release fixture always advertises `0.1.19`. The release archive and checksum use the genuine updater's official URL, extraction and SHA-256 validation path.

`preload.mjs` intercepts fetch and Node HTTP(S) transport because production outbound requests use HTTPS streams. Exact fixture URLs are served from memory/local files. Unexpected URLs, DNS names and direct socket requests fail explicitly; there is no real-network fallback. The preload is outside the replaceable market directory and is inherited by supervisor children and the detached update worker.

`trace.jsonl` and stderr record fixture provenance, PID, parent PID, process role, loaded manifest version, and exact expected request URLs. Rejected inputs are recorded only by SHA-256, without raw URLs or credentials. This trace verifies process continuity; it does not prove host rendering or host plugin activation. The automated regression covers real MCP install/update/rollback/config preservation/self-update and transport isolation. Actual Antigravity UI acceptance must be recorded separately in `docs/HOST-ACCEPTANCE.md`.
