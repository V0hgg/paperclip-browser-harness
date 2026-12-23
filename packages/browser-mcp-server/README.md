# Paperclip Browser MCP Server

First-party MCP server that lets a Paperclip agent drive a real Chrome browser
and, on macOS, the desktop. It runs as a supervised `local_stdio` tool
connection on the Paperclip server host, so the agent sandbox never restricts
it and the agent never receives raw browser credentials or Chrome debug ports.

## What the agent can do

| Tool | Risk | Purpose |
| --- | --- | --- |
| `browser_tabs` | Read | List tabs in the Paperclip Chrome window. |
| `browser_open` | Write | Open an http(s) URL and return a snapshot with element refs. |
| `browser_snapshot` | Read | Accessibility snapshot; interactive elements get refs `e1`, `e2`, ... |
| `browser_text` | Read | Visible page text. |
| `browser_screenshot` | Read | PNG screenshot as image content plus the saved file path. |
| `browser_click` | Write | Click an element by snapshot ref or CSS selector. |
| `browser_type` | Write | Type text, optionally focusing a ref and pressing Enter. |
| `browser_key` | Write | Press enter, tab, escape, arrows, space and similar keys. |
| `browser_close` | Destructive | Close a tab. |
| `browser_scroll` | Write | Scroll up, down, left or right with the mouse wheel. |
| `browser_history` | Write | Go back, forward or reload the tab. |
| `browser_wait` | Read | Wait for text, a CSS selector or a fixed delay (single-page apps). |
| `browser_hover` | Write | Move the mouse over an element ref to reveal menus or tooltips. |
| `browser_select` | Write | Choose options in a <select> element by ref and value or label. |
| `browser_eval` | Write | Evaluate a JavaScript expression in the page and return its value. |
| `browser_console` | Read | Recent console messages and uncaught errors for the tab. |
| `browser_network` | Read | Recent network requests with status codes and failures. |
| `browser_dialog` | Write | Report, accept or dismiss JavaScript alert, confirm and prompt dialogs. |
| `browser_upload` | Write | Set files on a file input from paths on the Paperclip host. |
| `browser_activate` | Write | Bring a tab to the front of its Chrome window. |
| `browser_perf` | Read | Chrome performance counters plus navigation timing for the tab. |
| `browser_storage` | Write | Cookies, localStorage or sessionStorage of the current page. |
| `browser_drag` | Write | Drag the mouse from one element to another (refs or CSS selectors). |
| `browser_downloads` | Read | List recent files in the Chrome Downloads folder (contains, waitMs, maxAgeMs). |
| `browser_pdf` | Read | Print the current page to a PDF file under <stateDir>/pdfs. |
| `desktop_screenshot` | Read | macOS screen capture. |
| `desktop_click`, `desktop_type`, `desktop_key` | Write | macOS synthetic input. |

## How the browser is owned

Chrome is launched by the bridge with its own user data directory under
`<stateDir>/profile` and `--remote-debugging-port=0`. Chrome writes the actual
port to `DevToolsActivePort` in that profile, and the bridge reads it there.
The bridge never attaches to a Chrome the user is already running, and it never
opens the user's live Chrome user data directory for writing.

## Chrome extension mode (your own Chrome)

With --extension the bridge stops launching Chrome. It sends every tool call
to the **Paperclip Browser Bridge** Chrome extension, which runs inside the
Chrome the user already has open and drives its tabs through `chrome.debugger`.
The agent therefore works in the user's real profile, with their existing
tabs and signed-in sessions, and no extra Chrome window or remote-debugging
port is created.

One-time setup per Chrome profile: open `chrome://extensions`, turn on
Developer mode, click **Load unpacked** and choose `chrome-extension/` from
this runtime folder (default `~/.paperclip/browser-bridge-runtime/browser-mcp-server/chrome-extension`).
Chrome keeps the unpacked extension after that, including across restarts.

The bridge runs as one stdio process per tool call, so a small loopback relay
(`dist/relay.js`, started on demand and left running) sits between the
extension and the bridge. The extension connects as a WebSocket client to
`ws://127.0.0.1:9333/extension`, each tool call connects to `/client`, and
`GET /status` reports whether the extension is connected. The relay listens on
loopback only. When the extension is not connected the tool error names the
folder to load.

The relay refuses WebSocket upgrades that carry a web page Origin header, so a
website open in any browser cannot connect to it. Only the Chrome extension
origin and local processes without an Origin header are accepted.

Chrome shows its "started debugging this browser" bar on a tab the agent
touches. DevTools on the same tab blocks the extension, so close DevTools for
tabs the agent needs to drive.

## Chrome profiles

Without `--profile` the bridge uses a dedicated empty Paperclip profile. With
`--profile <dir|name|email>` (for example `Hung`, `Profile 2` or
`hunter@silvertiger.ae`) the bridge finds that profile in the user's Chrome
user data directory, copies it into `<stateDir>/profiles/`, and launches Chrome
from the copy. The agent therefore sees that person's real tabs, cookies and
signed-in sessions, and anything the agent changes stays in the copy.

Chrome 159 on macOS encrypts cookies with a Keychain key bound to the user data
directory (`KeychainKeyProviderUserDataDirProtection`). In a copied profile
that key is unavailable, so every copied cookie fails to decrypt and is
dropped. The bridge launches Chrome with
`--disable-features=KeychainKeyProviderUserDataDirProtection`, which makes
Chrome fall back to the older keychain password; copied sign-ins then survive.

Chrome 136 and later also refuses remote debugging on the default user data
directory. That is why the bridge copies the profile instead of attaching to
the running Chrome: an attached browser answers 404 on `/json/*` and shows a
"Allow remote debugging?" consent sheet.

The process that runs the Paperclip server needs macOS **App Data** access
(System Settings > Privacy & Security > Files & Folders, or Full Disk Access)
to read `~/Library/Application Support/Google/Chrome`. Without it every
profile lookup returns "Chrome profile … was not found. Available profiles:
none." and the tool message names the permission.

Tab element refs are persisted per tab under `<stateDir>/tabs` because the
gateway spawns one stdio process per tool call. Refs stay valid until the next
snapshot of that tab.

## Configuration

| Environment variable | Default | Meaning |
| --- | --- | --- |
| `PAPERCLIP_BROWSER_STATE_DIR` | `~/.paperclip/browser-bridge` | Profile, refs and screenshot storage. |
| `--profile` / `PAPERCLIP_BROWSER_PROFILE` | none | User Chrome profile (directory, display name or email) to copy and boot from. |
| `--state-dir` | see above | Command-line form of the state directory. |
| `PAPERCLIP_BROWSER_USER_DATA_DIR` | `~/Library/Application Support/Google/Chrome` | Where to look up the user's Chrome profiles. |
| `PAPERCLIP_BROWSER_CHROME_PATH` | auto-detect | Chrome executable. |
| `PAPERCLIP_BROWSER_HEADLESS` | off | Run Chrome without a window. |
| `PAPERCLIP_BROWSER_DESKTOP` / `--no-desktop` | on | Hide the macOS desktop tools. |
| `PAPERCLIP_BROWSER_STARTUP_TIMEOUT_MS` | 20000 | Chrome start deadline. |
| `PAPERCLIP_BROWSER_ACTION_TIMEOUT_MS` | 20000 | Navigation and load deadline. |
| `--extension` / `PAPERCLIP_BROWSER_EXTENSION` | off | Drive the user's own open Chrome through the Paperclip Chrome extension. |
| `PAPERCLIP_BROWSER_RELAY_PORT` | 9333 | Loopback port shared by the extension and the bridge. |
| `PAPERCLIP_BROWSER_EXTENSION_DIR` | runtime `chrome-extension/` folder | Folder named in the not-connected tool error. |

macOS desktop tools need the process running the Paperclip server to hold
Accessibility permission (for synthetic input through System Events) and Screen
Recording permission (for `desktop_screenshot`). Without them the tools return
a message that names the exact System Settings pane, or the System Events
error `-25200` / `not allowed assistive access` when the permission is missing.
The screen must also be unlocked and awake: a sleeping display captures as an
all-black image.

## Run it directly

    node packages/browser-mcp-server/dist/stdio.js

The server speaks the stdio MCP protocol: newline-delimited JSON-RPC on stdin
and stdout.

## Production notes (v1.3)

- Extension options: right-click the Paperclip Browser Bridge extension > Options to change the relay port (default 9333). The extension reconnects automatically.
- Multi-profile: every Chrome profile that loads the extension connects to the same relay; browser_tabs lists tabs from all of them and calls are routed to the profile that owns the tab.
- Relay security: the relay listens on 127.0.0.1 only, refuses non chrome-extension Origin upgrades with 403, and requires a per-install token on /client connections. The token is created on first relay start in ~/.paperclip/browser-bridge-relay-token (mode 0600); the bridge reads it automatically. Set PAPERCLIP_BROWSER_RELAY_AUTH=0 only for local debugging.
- Extension path in errors is resolved relative to the installed package (dist/../chrome-extension), so it works from any install directory; PAPERCLIP_BROWSER_EXTENSION_DIR overrides it.
- browser_text includes iframe content: same-origin frames through the page, cross-origin frames through chrome.scripting allFrames.
- browser_network detail=true returns request/response headers and postData (values can be sensitive). networkIdle wait uses the extension request counter.

## Installing for a new machine and security

See [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md) for the QC checklist and known limits, [SETUP.md](SETUP.md) for the fresh-machine install (clone, build, load the unpacked extension, run the installer, doctor) and [SECURITY.md](SECURITY.md) for the threat model and known limits.

- Installer / doctor: `node scripts/browser-bridge.mjs install` then `node scripts/browser-bridge.mjs doctor` (or `pnpm --filter @paperclipai/browser-mcp-server bridge:doctor`).
- Extension v1.4.0 pins its Chrome extension ID through the public key in `chrome-extension/manifest.json`; the relay only accepts that origin (`chrome-extension://jgokjkpajkbkafhknkidmkalpibicpbn`).
- Tests: `pnpm --filter @paperclipai/browser-mcp-server test` runs 27 vitest tests, including a Node integration test that loads the real `chrome-extension/background.js` against a real relay with mocked Chrome APIs (`src/extension-script.test.ts`).
- CI: `.github/workflows/browser-bridge-ci.yml` runs typecheck, tests and build for changes to this package.

## v1.5 notes

- Self-healing snapshot refs: every ref stores its role, name and occurrence index. If the element's node was replaced or re-rendered, click/type/hover/select/upload/drag re-locate it in a fresh accessibility tree instead of failing; a removed element reports a clear "no longer on the page" error.
- browser_downloads lists recent files in your real Chrome Downloads folder (Chrome does not let chrome.debugger redirect downloads); contains/waitMs/maxAgeMs filter and wait for a finished download. Override the folder with PAPERCLIP_BROWSER_DOWNLOAD_DIR.
- browser_pdf prints the page to PDF under <stateDir>/pdfs.
- scripts/e2e-multi-extension.mjs verifies several Chrome profiles/extensions connected to one relay (aggregated tabs, routed calls).
- scripts/e2e-resilience.mjs checks the relay security probes (401/403/101) and relay kill -> gateway auto-recovery; scripts/qc-soak.mjs runs the mixed-workload latency/error soak.
- E2E_COVERAGE.md is the full coverage matrix (feature -> test -> result -> evidence) with the untested items and their reasons.
- 27 vitest tests; E2E covers 25 browser tools (plus 4 desktop tools = 29 in the catalog).
