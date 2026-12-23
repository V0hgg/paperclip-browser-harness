# Changelog — Paperclip Browser Bridge

## v1.5.2 — 2026-12-23 (full-app E2E; extension stays v1.4.0)

- scripts/e2e-gateway.mjs expanded to 28 checks: all 25 browser tools plus hash navigation, multi-tab current switching, browser_open by tabId with newTab:false, non-current tab close, and error paths (invalid URL, unknown tab, non-select element, unsupported key, drag missing target, wait selector timeout, missing back-history entry). The script no longer hangs after printing PASS: it closes keep-alive fixture sockets and exits explicitly (exit 0 in 21.0 s).
- New scripts/e2e-resilience.mjs: /client without token -> 401, web-page origin -> 403, wrong extension id -> 403, client with token -> 101, relay SIGTERM -> next gateway call auto-spawns the relay, waits for the extension reconnect and returns the tab list (5/5 PASS, 1.46 s recovery).
- scripts/qc-soak.mjs exits cleanly after printing results (same keep-alive fix): 82 calls, 0 errors, p50 129 ms, p95 411 ms, max 417 ms.
- E2E_COVERAGE.md: feature -> test -> result -> evidence matrix for the whole app, including explicitly untested items and reasons.
- Verified this pass on real Chrome (extension v1.4.0): real Paperclip agent run HUN-31 using browser tools only, desktop_screenshot (5120x2880), production SPA read-only smoke, doctor 11/11, fresh clone install/typecheck/vitest/build.

## v1.5.1 — 2026-12-23 (production QC)

- scripts/qc-soak.mjs: mixed read-only workload through the gateway with per-tool latency (p50/p95/max), error rate and pass thresholds. Result on real Chrome: 82 calls, 0 errors, p50 137 ms, p95 411 ms, max 415 ms.
- Resilience verified: relay killed -> one gateway call auto-spawned the relay, waited for the extension reconnect and returned 29 tabs in 1.31 s.
- Read-only production SPA smoke (workspace.sbx.oxu.dev embedding copilot.dev.oxu.dev): cross-origin iframe text included in browser_text, snapshot refs, 564 KB screenshot, 2224 DOM nodes / 108 MB heap / 566 ms load, 20 console messages.
- PRODUCTION_READINESS.md: verification checklist, research/standards applied, known limits and prioritised next improvements.

## v1.5.0 — 2026-12-23 (bridge; extension stays v1.4.0)

- Self-healing snapshot refs: refs store role, name and occurrence index; stale backend node ids are re-located in a fresh accessibility tree (detached nodes detected via DOM.resolveNode + isConnected). Removed elements raise a clear error.
- New tool browser_downloads: lists recent files in the Chrome Downloads folder with contains/waitMs/maxAgeMs (chrome.debugger rejects browser-level download redirect, so downloads stay in the normal folder).
- New tool browser_pdf: prints the page to PDF under <stateDir>/pdfs.
- doctor and e2e now pick the browser connection with the largest catalog when several exist.
- scripts/e2e-gateway.mjs covers all 25 browser tools (27 checks); scripts/e2e-multi-extension.mjs verifies aggregation and routing across two connected Chrome instances.
- Tests: 27 vitest tests (self-heal, stale-ref error, downloads listing, PDF).

## v1.4.0 — 2026-12-23 (extension + bridge)

- Extension: pinned public key / fixed ID jgokjkpajkbkafhknkidmkalpibicpbn; relay enforces that origin; icons, toolbar action, options page with live relay status and relay port.
- Bridge: waits for the extension to reconnect after spawning the relay; relative extension directory; token-authenticated /client; multi-extension relay routing.
- Tooling: scripts/browser-bridge.mjs install|doctor; GitHub Actions workflow; SETUP.md, SECURITY.md; integration test loading the real background.js against a real relay; full gateway E2E.

## v1.3.0 — 2026-12-23 (extension + bridge)

- New tools: browser_perf, browser_storage, browser_drag; browser_wait networkIdle; browser_network urlContains/detail; cross-origin iframe text via chrome.scripting allFrames.
- Relay token auth for /client (0600 token file), multi-extension support, configurable relay port via extension options.

## v1.2.0 — 2026-12-23

- Dialogs auto-dismiss by default, last dialog recorded; manual mode to accept/dismiss/prompt.

## v1.1.0 — 2026-12-23

- New tools: browser_console, browser_network, browser_dialog, browser_upload, browser_activate. CSS selectors alongside snapshot refs for click/type/hover/select.

## v1.0.0 — 2026-12-23

- Initial Chrome extension + loopback relay: browser_tabs/open/snapshot/text/screenshot/click/type/key/close plus desktop_* tools.
