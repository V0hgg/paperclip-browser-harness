# Production readiness — Paperclip Browser Bridge (v1.5.2, 2026-12-23)

Scope: bridge package `packages/browser-mcp-server`, Chrome extension v1.4.0, relay, Paperclip connection (Hung profile, template `local.browser-hung-ext7`, 29 tools). Every "verified" line below has evidence from this machine in `codex/2026-12-23/paperclip-browser-harness-audit/audit-report.md` or was produced by the scripts named.

## Verification checklist

| Area | Item | Status | Evidence |
| --- | --- | --- | --- |
| Security | Extension ID pinned by manifest key; relay accepts only `chrome-extension://jgokjkpajkbkafhknkidmkalpibicpbn` | verified | scripts/e2e-resilience.mjs: web origin 403, wrong extension id 403, pinned extension 101 |
| Security | `/client` requires per-install token (0600 file) | verified | scripts/e2e-resilience.mjs: 401 without token, 101 with token; doctor checks token file 0600 |
| Security | Relay bound to 127.0.0.1 only | verified | lsof shows 127.0.0.1:9333 |
| Reliability | Relay killed → next gateway call auto-spawns relay, waits for extension reconnect, succeeds | verified | scripts/e2e-resilience.mjs: killed relay; one browser_tabs call returned 29 tabs in 1.46 s on a new relay pid |
| Reliability | Bridge waits up to 3.5 s for extension after relay spawn | implemented | src/extension.ts |
| Reliability | Multi-extension aggregation and routing | verified live | real Chrome + headless Chrome for Testing: extensions=2, 47 aggregated targets, per-extension routing PASS (scripts/e2e-multi-extension.mjs) |
| Reliability | Stale snapshot refs self-heal after DOM rebuild; removed element gives clear error | verified | unit tests + E2E "browser_click self-heal" PASS on real Chrome |
| Reliability | JS dialogs never block by default; manual mode accept/dismiss/prompt | verified | E2E dialog check + unit tests |
| Performance | Mixed workload latency | verified | QC soak 82 gateway calls, 0 errors, p50 129 ms, p95 411 ms, max 417 ms (scripts/qc-soak.mjs, QC SOAK PASS, exits 0) |
| Performance | Page metrics available to agents | verified | browser_perf: 36 metrics (JSHeapUsedSize, Nodes, LayoutCount…), navigation timing |
| Tests | Unit + relay + real background.js integration | verified | 27/27 vitest in 5 files; typecheck clean |
| Tests | Gateway E2E of all 25 browser tools + flows + error paths | verified | scripts/e2e-gateway.mjs: 28/28 checks, coverage 25/25 on real Chrome (extension v1.4.0), exits 0 in 21.0 s |
| Tests | Real Paperclip agent E2E | verified | issue HUN-31 (Lil Hunter) ran open → wait → console → network → click selector → eval → close with browser tools only; issue done, run succeeded, comment has the expected values |
| Desktop | `desktop_screenshot` through the gateway | verified | PNG 5120x2880 saved under `<stateDir>/screenshots`; `desktop_click`/`desktop_type`/`desktop_key` not fired (synthetic input on the live desktop) |
| Tests | Fresh clone from GitHub builds and tests | verified | shallow clone → pnpm install --frozen-lockfile filtered → typecheck → 27 tests → build PASS |
| Tests | CI workflow on GitHub Actions | partially verified | Browser Bridge CI passed on commit 0ad1cc98c in 26 s; later runs (v1.5.0) sit queued on GitHub's side |
| Real app QC | Read-only smoke on signed-in production SPA (workspace.sbx.oxu.dev → copilot.dev.oxu.dev iframe) | verified | browser_text 1412 chars incl. Copilot content; snapshot 667 chars with refs; screenshot saved 4640x2546; perf 36 metrics / load 680 ms / TTFB 303 ms; console 50 messages (earlier pass: 1525 chars, 2224 nodes / 108 MB heap / load 566 ms) |
| Onboarding | install (idempotent) + doctor | verified | mock Paperclip API: run1 created template (29 tools)+connection+install+catalog, run2 no duplicates; doctor 11/11 PASS on Node 24.14.1 with catalog 29 tools |
| Docs | SETUP, SECURITY, README, CHANGELOG, E2E_COVERAGE, PRODUCTION_READINESS | present | packages/browser-mcp-server/*.md |

## Research and standards applied

- Playwright best practices: test user-visible behaviour, isolate each test, use auto-waiting instead of fixed sleeps (https://playwright.dev/docs/best-practices, https://playwright.dev/docs/writing-tests). Applied: our E2E uses its own fixture servers and a dedicated new tab closed afterwards; browser_wait replaces sleep-based waits; the bridge re-resolves stale refs instead of failing.
- Playwright retries guidance: flaky tests hide real defects; prefer isolation and deterministic waits over blind retries (https://playwright.dev/docs/test-retries). Applied: QC soak asserts zero-error thresholds and p95 budgets rather than retrying failed calls.
- Chrome extension service workers: the worker can be stopped and restarted by Chrome, and code changes require a reload/new version (https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/basics). Applied: extension keeps state in the service worker, reconnects on close + 0.5 min alarm, 20 s ping keepalive; relay/pinned ID protect the socket.
- Market research (market-research.md): browser-use, ChromeDevTools/chrome-devtools-mcp, Stagehand, Nanobrowser, Playwright MCP capabilities, Skyvern, Midscene, Steel Browser, Browserless. Applied: console/network/perf/storage/dialog/upload/drag/pdf/downloads tools, multi-profile relay, token auth, options page, installer/doctor.

## Known limits and gaps (not hidden)

1. CI does not run the real-browser E2E: GitHub Actions runs typecheck, vitest (mocked chrome APIs) and build. A real-Chrome job (Chrome for Testing + extension + xvfb) is the top next engineering item. Also the latest workflow runs for the v1.5.0/v1.5.1 commits remained queued on GitHub's side at report time (external), while an earlier identical run passed in 26 s.
2. Cross-origin iframes: text is read through chrome.scripting allFrames (verified on the real Copilot Dev app), but snapshot refs, clicks, typing and evaluation inside a cross-origin iframe are not supported (only top frame + same-origin frames).
3. Downloads: chrome.debugger rejects Page.setDownloadBehavior ("cannot access browser-level commands"), so files land in the user's normal Downloads folder; browser_downloads lists recent files there (maxAgeMs default 10 min, name/size/mtime only).
4. Dialogs in manual mode: a synchronous click that opens a dialog blocks that one tool call until the dialog is accepted/dismissed (auto mode avoids this and is the default).
5. Multi-profile was verified with a second headless Chrome for Testing instance, not with two signed-in user profiles. Loading the extension in another profile is required for that profile's tabs to appear.
6. Relay is single-user (loopback + token + pinned origin). Do not expose it beyond 127.0.0.1; there is no multi-tenant auth or per-agent isolation.
7. desktop_* tools are macOS-only and depend on Screen Recording / Accessibility permissions for the Paperclip process. desktop_screenshot was verified through the gateway on this Mac (PNG 5120x2880); desktop_click, desktop_type and desktop_key were not fired because they inject synthetic input into the live user desktop.
8. No load test with many concurrent agents; soak covered one agent and sequential calls (82 calls). No long-duration (hours) soak.
9. Distribution: unpacked extension zip attached to the GitHub release; not on Chrome Web Store or signed CRX. Bridge package is not published to npm.
10. No automated accessibility assertions (contrast/ARIA) beyond snapshot refs.

## Prioritised next improvements

1. Real-browser CI job (Chrome for Testing headless with the extension + fixture servers + e2e-gateway/qc-soak) so every push proves the extension and bridge together.
2. Cross-origin iframe actions (e.g. extension-assisted click/type inside OOPIF via chrome.scripting or frame-target attachment).
3. Actionability wait for click/type (visible + enabled polling like Playwright auto-wait) to cut flaky clicks on SPA transitions.
4. Session recording/screencast for proof artifacts; storage-state export/import for test isolation.
5. Chrome Web Store listing (or Enterprise policy install) and npm publish of the bridge package.
6. Concurrent-agent load test and a multi-hour soak with latency baseline alerts.

