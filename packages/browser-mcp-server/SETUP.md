# Paperclip Browser Bridge — setup for new users

This folder is a standalone MCP tool server plus a Chrome extension. The extension runs inside **your own Chrome** (your profile, your logins, your open tabs). Paperclip agents talk to it through a small loopback relay on your computer. Nothing leaves your machine.

## What you need

- macOS, Linux or Windows with Google Chrome 116 or newer.
- Node.js 24.11 or newer and pnpm 9 (`corepack enable pnpm`).
- A running Paperclip instance with at least one company. From a fresh install:

  `
  npx paperclipai@latest onboard --yes
  `

  Paperclip serves its API on `http://127.0.0.1:3100` by default.

## Install in four steps

1. Clone this repository (or your own fork) and install dependencies:

   `
   git clone https://github.com/V0hgg/paperclip-browser-harness.git
   cd paperclip-browser-harness
   pnpm install
   `

2. Load the Chrome extension once:

   - Open `chrome://extensions`, turn on **Developer mode**.
   - Click **Load unpacked** and choose `packages/browser-mcp-server/chrome-extension`.
   - The card is named **Paperclip Browser Bridge** (v1.4.0). Pin it from the extensions menu if you like; clicking the toolbar icon opens its options page (relay port + live status).

3. Run the installer:

   `
   node packages/browser-mcp-server/scripts/browser-bridge.mjs install
   `

   It builds the package when needed, starts the relay if it is not running, reads the bridge's 29 tools from `tools/list`, creates the stdio template `local.browser-bridge-extension`, creates the tool connection **Paperclip Browser (Chrome extension)** in your company, installs it for the whole company, and refreshes the catalog. Re-running it is safe (idempotent).
   Useful environment variables: `PAPERCLIP_API_URL` (default `http://127.0.0.1:3100`), `PAPERCLIP_API_TOKEN` for authenticated instances, `PAPERCLIP_COMPANY_ID`, `PAPERCLIP_BROWSER_RELAY_PORT`.

4. Check everything:

   `
   node packages/browser-mcp-server/scripts/browser-bridge.mjs doctor
   `

   Every line should print `[PASS]`, except a `[WARN]` when the extension version differs from the manifest (click the reload icon on the extension card). The tools then appear to your Paperclip agents as `app_mcp_browserext_<tool>_<hash>` (namespace `browserext`).

## Using the browser tools

Give agents short, explicit briefs. Name the browser tools and forbid shell workarounds when the task is purely a browser journey. Example:

> Use the browser tools (app_mcp_browserext_browser_*) to open http://127.0.0.1:8765/ in my Chrome, wait for text "ready-marker", click the button labelled "Press me", read the page text and post the result as a comment.

A typical loop: `browser_tabs` → `browser_open` → `browser_snapshot` (returns refs `e1`, `e2`, …) → `browser_click` / `browser_type` → `browser_wait` → `browser_text` or `browser_screenshot`. Every action accepts a snapshot ref or a CSS selector. Use `browser_console` and `browser_network` to see errors and requests, `browser_perf` for timings, `browser_storage` for cookies/storage, `browser_dialog` for alert/confirm/prompt, `browser_upload` for file inputs, `browser_drag` for drag and drop, `browser_pdf` to print a page and `browser_downloads` to list recent files in your Chrome Downloads folder. Snapshot refs self-heal: if a button is re-rendered, clicking the old ref still works by re-locating it by role and name.

Chrome shows an "is debugging this browser" bar on tabs an agent touches. Close DevTools on a tab before asking an agent to drive it.

## Multiple Chrome profiles

Load the same unpacked extension folder in every Chrome profile you want agents to drive (each profile has its own `chrome://extensions` page). All of them connect to the same relay; `browser_tabs` lists tabs from every connected profile and each call is routed to the profile that owns the tab.

## Changing the relay port

By default the relay listens on `127.0.0.1:9333`. If that port is busy: open the extension options (toolbar icon or `chrome://extensions` → Details → Extension options), set the new port, then start Paperclip (or the relay) with `PAPERCLIP_BROWSER_RELAY_PORT=<port>` so the bridge uses the same port.

## Updating

`
git pull
pnpm install
pnpm --filter @paperclipai/browser-mcp-server build
`

Then click the reload icon on the extension card in `chrome://extensions` (or restart Chrome), restart the relay (kill the `dist/relay.js` process; the next browser tool starts the new one automatically or run the installer again), and run `doctor`.

## Verify the installation yourself

`
pnpm --filter @paperclipai/browser-mcp-server typecheck
pnpm --filter @paperclipai/browser-mcp-server test
pnpm --filter @paperclipai/browser-mcp-server build
`

The vitest suite includes a Node integration test that loads the real `chrome-extension/background.js` against a real relay with mocked Chrome APIs.

## How it works

`
Paperclip agent tool call
  -> Paperclip gateway -> local stdio MCP process (dist/stdio.js, one per call)
  -> WebSocket ws://127.0.0.1:9333/client?token=…   (relay, 0600 token file)
  -> WebSocket /extension (Chrome extension service worker, pinned extension ID)
  -> chrome.debugger.sendCommand({tabId}, CDP method) on your real Chrome tab
`

Because the MCP process is short-lived, the relay and the extension hold the long-lived state: the per-tab console and network ring buffers, dialog state, and the target→tab map all live in the extension service worker.

