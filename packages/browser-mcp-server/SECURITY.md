# Security and threat model — Paperclip Browser Bridge

The bridge gives Paperclip agents the same reach over Chrome that you have in that profile: reading tabs, page text, screenshots, cookies and web storage, console output and network metadata, running JavaScript in pages, typing and clicking, uploading files from this computer, and handling dialogs. Treat the Paperclip instance and the agents you connect to it as trusted code running with your browser session.

## Boundaries

| Surface | Exposure | Protection |
| --- | --- | --- |
| Relay HTTP/WebSocket | 127.0.0.1:9333 only (loopback, never 0.0.0.0) | OS loopback; no remote clients |
| `/client` (bridge to relay) | Local processes | Per-install random token in `~/.paperclip/browser-bridge-relay-token`, mode 0600, sent as `?token=`, compared with `timingSafeEqual`. Missing or wrong token gets HTTP 401. |
| `/extension` (Chrome to relay) | Local processes / browser pages | Upgrade requires `Origin: chrome-extension://jgokjkpajkbkafhknkidmkalpibicpbn`, the ID pinned by the public key in `chrome-extension/manifest.json`. Web page origins get HTTP 403; other extensions or unpacked copies without the pinned key get 403. |
| `/status` | Local processes | Returns only connection counts and extension version; no tab data. |
| Token file | Your Unix user | Created by the relay with mode 0600; override path with `PAPERCLIP_BROWSER_RELAY_TOKEN_FILE`. Setting `PAPERCLIP_BROWSER_RELAY_AUTH=0` disables the token (local debugging only). |

A local process running as your user can still read the token file — the token protects against unrelated local processes and accidents, not against malware already running as you. The same is true of any desktop automation tool.

## What agents can read

- `browser_storage` returns cookie values (including httpOnly), localStorage and sessionStorage. `browser_network` with `detail: true` returns request and response headers and POST bodies. `browser_console` returns page console output. `browser_eval` runs arbitrary JavaScript in the page. `browser_upload` attaches files from this computer to file inputs; paths are checked for existence, not restricted to a folder.
- `browser_downloads` lists recent file names, sizes and times from your real Chrome Downloads folder (only files newer than maxAgeMs, default 10 minutes). `browser_pdf` writes PDFs into the bridge state folder.
- Only install the connection for agents and people you trust with your browser profile. To scope it down, edit the connection's installs (company-wide vs specific agents) in Paperclip; do not create it for untrusted agents.

## Extension permissions

`debugger` (drives tabs through the Chrome DevTools Protocol), `tabs` (list/activate/create tabs), `scripting` (read text of cross-origin iframes), `storage` (remember the relay port), `alarms`, and host permission `<all_urls>` (the tabs an agent may drive). The extension has no network access beyond `ws://127.0.0.1:<relay port>`; it does not send data to any remote server.

## Known limits

- Cross-origin iframes: their text is read through `chrome.scripting` (text only). Snapshot refs, clicks and evaluation work in the top frame and same-origin frames; cross-origin iframe DOM is not addressable for clicks.
- Dialogs: auto-dismissed by default (handled, reported in `lastDialog`). In `manual` mode a synchronous click that opens a dialog blocks that tool call until the dialog is handled with `browser_dialog`; trigger such dialogs asynchronously (for example through `browser_eval` + setTimeout) when you need to accept them.
- DevTools open on a tab detaches the extension from that tab; close DevTools for tabs an agent should drive.
- The relay is designed for a single user on one computer; it has no multi-tenant authentication and must not be exposed beyond loopback.
- `desktop_*` tools use macOS screen capture and synthetic input (System Events) and need macOS Screen Recording and Accessibility permissions for the process running Paperclip.

