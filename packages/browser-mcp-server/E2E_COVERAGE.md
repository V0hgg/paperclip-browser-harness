# E2E coverage matrix — Paperclip Browser Bridge (v1.5.2, 2026-12-23)

Scope: bridge package `packages/browser-mcp-server` (v1.5.2), Chrome extension v1.4.0, relay, Paperclip connection `Paperclip Browser — Hung` (template `local.browser-hung-ext7`, 29 tools: 25 browser + 4 desktop) on the real Mac with the Hung-profile Chrome.

Legend: **PASS** = asserted by the named run on this machine. **NOT EXERCISED** = deliberately not run; the reason is stated in the last section. Evidence for every row is collected in `codex/2026-12-23/paperclip-browser-harness-audit/audit-report.md` (Pass 10) and in the script logs it quotes.

## How to reproduce

Run from the repository root with Node >= 24.11:

```bash
pnpm --filter @paperclipai/browser-mcp-server typecheck
pnpm --filter @paperclipai/browser-mcp-server test
pnpm --filter @paperclipai/browser-mcp-server build
node packages/browser-mcp-server/scripts/browser-bridge.mjs doctor
node packages/browser-mcp-server/scripts/e2e-gateway.mjs        # 28 checks, 25/25 tools, ~21 s
node packages/browser-mcp-server/scripts/e2e-resilience.mjs     # 5 checks, ~2 s, restarts the relay
node packages/browser-mcp-server/scripts/qc-soak.mjs            # 82 calls, ~17 s
```

`e2e-gateway.mjs` and `qc-soak.mjs` start their own fixture servers on 127.0.0.1:8765/8766, open one new tab through the bridge, and close only that tab afterwards. `e2e-resilience.mjs` kills the relay and proves one gateway call brings it back.

## Result summary

| Area | What was proven | Result | Evidence |
| --- | --- | --- | --- |
| Browser tools | All 25 browser tools through the Paperclip gateway on real Chrome, plus multi-tab, hash navigation and error paths | PASS 28/28 checks, tool coverage 25/25, 21.0 s, exit 0 | `scripts/e2e-gateway.mjs` |
| Security and resilience | `/client` without token 401; web-page origin 403; wrong extension id 403; token 101; relay kill -> next gateway call auto-recovers relay and extension reconnect | PASS 5/5 | `scripts/e2e-resilience.mjs` |
| Installer and doctor | Live doctor 11/11 PASS, catalog 29 tools, extension v1.4.0 matches manifest | PASS | `scripts/browser-bridge.mjs doctor` |
| Installer idempotency | Two `install` runs against a mock Paperclip API: first creates template (29 tools), connection, install and catalog; second creates no duplicates | PASS | Pass 9 record |
| Real agent E2E | Lil Hunter ran an issue using browser tools only (open fixture, wait text, console, network, click selector, eval, close) and posted the result comment | PASS (HUN-31 done, run succeeded) | Paperclip issue HUN-31 |
| Real production SPA | Read-only smoke on signed-in `workspace.sbx.oxu.dev` -> `copilot.dev.oxu.dev`: text incl. cross-origin iframe content, snapshot, screenshot, perf, console, network | PASS | Pass 10 record |
| Desktop | `desktop_screenshot` through the gateway | PASS (PNG 5120x2880 saved under `<stateDir>/screenshots`) | Pass 10 record |
| Desktop input | `desktop_click`, `desktop_type`, `desktop_key` | NOT EXERCISED | Would inject synthetic input into the live user desktop |
| Performance / soak | Mixed workload, 10 iterations, per-tool latency and error rate | PASS: 82 calls, 0 errors, p50 129 ms, p95 411 ms, max 417 ms; exits 0 in 17.2 s | `scripts/qc-soak.mjs` |
| Unit and integration | 27 vitest tests in 5 files (browser, relay, snapshot, profiles, real `background.js` against real relay) + `tsc --noEmit` | PASS 27/27, typecheck clean | `src/*.test.ts` |
| Fresh clone | Shallow clone of `V0hgg/paperclip-browser-harness` -> frozen-lockfile filtered install -> typecheck -> vitest -> build | PASS on the v1.5.2 release commit | Pass 10 record |
| CI | GitHub Actions `browser-bridge-ci.yml` runs typecheck, vitest and build | NOT EXERCISED for real browser (CI has no Chrome) | Workflow covers unit/build only |

## Browser tools (25/25 exercised)

| Tool | Scenario exercised | Result |
| --- | --- | --- |
| `browser_open` | Open fixture in a new tab (`newTab: true`); hash navigation `#spacer` (fast); navigate existing tab by `tabId` with `newTab: false`; invalid URL `file:///etc/passwd` rejected | PASS |
| `browser_tabs` | Lists tabs; `current` flag after opening a new tab, navigating by tabId and `browser_activate`; unknown `tabId` reports "Unknown tab" on other tools | PASS |
| `browser_snapshot` | Accessibility snapshot with interactive refs (`e1` button, `e2` textbox, `e3` combobox); unknown tabId rejected | PASS |
| `browser_text` | Page text incl. same-origin and cross-origin iframe text (`cross-origin-frame-text`) | PASS (284 chars) |
| `browser_wait` | `text`, `selector`, `networkIdle: true`, `ms`; text timeout and selector timeout return clear errors | PASS |
| `browser_click` | By ref, by CSS selector, confirm auto-dismissed, missing selector and stale ref errors; self-healing ref after DOM rebuild; removed element gives clear error | PASS |
| `browser_type` | By selector and by snapshot ref | PASS |
| `browser_key` | Tab key moves focus to `#color`; unsupported key `f13` rejected ("Unsupported key") | PASS |
| `browser_eval` | Expression value plus exception path | PASS |
| `browser_scroll` | Scroll 0 -> 1000 -> 0 | PASS |
| `browser_hover` | By selector and by snapshot ref | PASS |
| `browser_select` | By selector and by ref; non-`<select>` element rejected ("needs a <select> element") | PASS |
| `browser_screenshot` | Viewport (163900 b64 chars) and `fullPage` (height 7244); production SPA saved a 4640x2546 PNG | PASS |
| `browser_pdf` | Writes PDF under `<stateDir>/pdfs` (77728 bytes) | PASS |
| `browser_upload` | Attaches `frame.html` to a file input; missing host file rejected | PASS |
| `browser_downloads` | Finds the fresh fixture download in the Chrome Downloads folder (`pc-sample (4).txt`, 600 bytes) | PASS |
| `browser_drag` | Drags `#drag-src` to its drop target ("dropped"); missing drop target selector rejected | PASS (one transient timeout on the first expanded run, not reproduced in two later runs) |
| `browser_activate` | Activates a tab and its `current` flag follows | PASS |
| `browser_perf` | 36 Chrome metrics plus timing (fixture: nodes=165; production SPA: domContentLoaded 329 ms, load 680 ms, ttfb 303 ms, 266 nodes) | PASS |
| `browser_storage` | Reads cookies, localStorage and sessionStorage, then clears | PASS |
| `browser_console` | Captures `console-marker`, `console-error-marker` and uncaught `boom-marker`, then clears | PASS (6 messages) |
| `browser_network` | Records 7 requests, 1 failed (`/missing.json` 404 and `127.0.0.1:9` failure), `failedOnly`, `urlContains`, `detail: true` headers, and clear | PASS |
| `browser_dialog` | `status`, `manual`, `accept`, `prompt` with text, `dismiss`, `auto` (default) and no-dialog error | PASS |
| `browser_history` | Click link -> back -> forward -> reload -> back to initial `about:blank` -> clear "no back history entry" error | PASS |
| `browser_close` | Closes the test tab by explicit `tabId`; multi-tab flow closes a non-current tab and keeps the first tab; only the test tab is closed | PASS |

Desktop tools (4):

| Tool | Scenario exercised | Result |
| --- | --- | --- |
| `desktop_screenshot` | Direct gateway call; returns image/png (5120x2880) and saves to `<stateDir>/screenshots` | PASS (Screen Recording permission present for the Paperclip process) |
| `desktop_click` | — | NOT EXERCISED (synthetic input on the live desktop) |
| `desktop_type` | — | NOT EXERCISED (synthetic input on the live desktop) |
| `desktop_key` | — | NOT EXERCISED (synthetic input on the live desktop) |

## Cross-cutting flows

| Flow | Scenario | Result |
| --- | --- | --- |
| Multi-tab | New tab becomes current; navigate first tab by `tabId` with `newTab: false` makes it current; `browser_activate` switches; closing non-current tab keeps the other | PASS |
| Hash navigation | `browser_open` with `#spacer` lands on the hash in under 2.5 s and `location.hash` matches | PASS |
| Error paths | Invalid URL, unknown tabId, non-`<select>` select, unsupported key, missing drag target, wait text timeout, wait selector timeout, missing element click, stale ref, missing upload file, no-dialog error, no back-history entry | PASS |
| Self-healing refs | Clone `#btn` node -> old ref still clicks; remove temp button -> "no longer on the page" error | PASS |
| Dialog handling | Default auto-dismiss; manual mode accept/prompt/dismiss; last-dialog status | PASS |
| Installer / doctor | Live 11/11 doctor PASS; 29-tool catalog; install idempotent against mock API | PASS |
| Security probes | `/client` no token 401; `/extension` web origin 403; `/extension` wrong extension id 403; `/client?token` 101; relay bound to 127.0.0.1; token file 0600 | PASS |
| Relay recovery | SIGTERM relay -> one `browser_tabs` gateway call auto-spawns a new relay, waits for extension reconnect, returns 29 tabs (1.46 s) | PASS |
| Agent-driven run | Real Paperclip issue HUN-31 assigned to Lil Hunter executed the 7 browser steps in order with prefixed MCP tools only and posted the expected results comment | PASS |
| Production SPA (read-only) | `browser_text` 1412 chars incl. Copilot content, `browser_snapshot` 667 chars, `browser_screenshot` saved 4640x2546, `browser_perf` 36 metrics, `browser_console` 50 messages, `browser_network` 0 recorded (debugger attached after page load) | PASS |
| Fresh clone | Clone -> `pnpm install --frozen-lockfile --filter @paperclipai/browser-mcp-server...` -> typecheck -> vitest -> build | PASS |

## Not exercised (with reasons)

1. `desktop_click`, `desktop_type`, `desktop_key`: firing them would inject synthetic mouse/keyboard input into the user's live desktop session. `desktop_screenshot` proved the Screen Recording side; Accessibility permission for input remains a manual check.
2. Options-page relay port change and live status UI: changing the port from the options page would reconfigure the running bridge and disconnect Chrome. The extension's `chrome.storage.local.relayPort` path is covered by `src/extension-script.test.ts` with a mocked Chrome API.
3. Actions inside cross-origin iframes (OOPIF): text is verified via `chrome.scripting.executeScript({allFrames: true})`, but snapshot refs, clicks, typing and eval are top-frame (plus same-origin frames) only.
4. Multi-profile with two signed-in user profiles: multi-extension aggregation/routing was verified live with the real Chrome plus a headless Chrome for Testing instance (`scripts/e2e-multi-extension.mjs`, Pass 8: 47 aggregated targets, per-extension routing PASS). A second signed-in profile needs the extension loaded there manually.
5. Chrome Web Store / signed CRX installation and npm publish: distribution is the unpacked extension zip on GitHub Releases; the bridge is not published to npm.
6. Real-browser CI job: GitHub Actions runs typecheck, vitest (mocked Chrome APIs) and build only; the real-Chrome E2E is run locally with the commands above. Recent workflow runs also sat queued on GitHub's side (external).
7. Other browsers/OS: only Chrome (and Chrome for Testing) on macOS were tested; the `desktop_*` tools are macOS-only.
8. Load and long-duration soak: one agent, sequential calls (82 calls over ~17 s); no concurrent-agent load test and no multi-hour soak.
9. Download redirect: Chrome's debugger API rejects `Page.setDownloadBehavior`, so files stay in the user's normal Downloads folder and `browser_downloads` reads recent files there.
10. Automated accessibility assertions (contrast/ARIA audit): none; snapshot refs verify the accessibility tree only.
11. Manual-mode dialog blocking: a synchronous click that opens a dialog blocks that tool call until accepted or dismissed (auto mode is the default and does not block).
12. Real user tabs: only the bridge's own temporary tab and read-only production SPA inspection were used; user tabs are otherwise untouched.
