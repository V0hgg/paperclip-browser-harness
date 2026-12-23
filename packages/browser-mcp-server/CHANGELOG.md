# Changelog — Paperclip Browser Bridge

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
