#!/usr/bin/env node
// End-to-end check of every Paperclip browser tool on the real Chrome
// connection, driven through the Paperclip gateway test-call API.
//
//   node packages/browser-mcp-server/scripts/e2e-gateway.mjs
//
// Environment:
//   PAPERCLIP_API_URL            default http://127.0.0.1:3100
//   PAPERCLIP_API_TOKEN          optional bearer token
//   PAPERCLIP_COMPANY_ID         default: first company
//   PAPERCLIP_E2E_CONNECTION_ID  default: first connection whose templateId contains "browser"
//   PAPERCLIP_E2E_AGENT_ID       default: first agent in the company
//   E2E_PORT / E2E_CROSS_PORT    fixture servers, default 8765 / 8766
//
// The script opens one new tab in the connected Chrome, runs every browser
// tool, asserts the results, closes that tab and exits non-zero on failure.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(scriptDir, "e2e-fixture");
const apiUrl = (process.env.PAPERCLIP_API_URL || "http://127.0.0.1:3100").replace(/\/$/, "");
const apiToken = process.env.PAPERCLIP_API_TOKEN || "";
const portA = Number(process.env.E2E_PORT) || 8765;
const portB = Number(process.env.E2E_CROSS_PORT) || 8766;
const pageUrl = "http://127.0.0.1:" + portA + "/";
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

const MIME = { ".html": "text/html; charset=utf-8", ".json": "application/json", ".js": "text/javascript" };

function startStatic(port) {
  return new Promise((resolveServer) => {
    const server = http.createServer((request, response) => {
      const requestPath = decodeURIComponent((request.url || "/").split("?")[0]);
      const relative = requestPath === "/" ? "index.html" : requestPath.replace(/^\/+/, "");
      const file = path.join(fixtureDir, relative);
      if (requestPath === "/missing.json" || !file.startsWith(fixtureDir) || !fs.existsSync(file)) {
        response.writeHead(404, { "content-type": "text/html" });
        response.end("<h1>Not found</h1>");
        return;
      }
      response.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream" });
      response.end(fs.readFileSync(file));
    });
    server.listen(port, "127.0.0.1", () => resolveServer(server));
  });
}

async function api(method, route, body) {
  const headers = { accept: "application/json" };
  if (apiToken) headers.authorization = "Bearer " + apiToken;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(apiUrl + "/api" + route, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await response.text();
  let parsed = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = raw;
  }
  if (!response.ok) {
    throw new Error(method + " " + route + " -> HTTP " + response.status + " " + String(typeof parsed === "string" ? parsed : JSON.stringify(parsed)).slice(0, 240));
  }
  return parsed;
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

async function main() {
  const serverA = await startStatic(portA);
  const serverB = await startStatic(portB);
  const results = [];
  const invoked = new Set();
  let targetId = null;

  async function call(tool, parameters) {
    invoked.add(tool);
    const raw = await api("POST", "/tool-connections/" + connectionId + "/test-calls", {
      agentId,
      toolName: tool,
      parameters: parameters || {},
    });
    if (raw.error) return { ok: false, error: String(raw.error.message || JSON.stringify(raw.error)) };
    const content = raw.result ? raw.result.content : null;
    if (typeof content === "string") {
      try {
        return { ok: true, value: JSON.parse(content) };
      } catch {
        // Image results arrive as a JSON block followed by a plain-text note line.
        const firstLine = content.split("\n")[0];
        try {
          return { ok: true, value: JSON.parse(firstLine) };
        } catch {
          return { ok: true, value: content };
        }
      }
    }
    return { ok: true, value: content };
  }

  async function check(name, run) {
    try {
      const detail = await run();
      results.push({ name, ok: true, detail: detail || "" });
    } catch (error) {
      results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
  }

  async function ok(tool, parameters) {
    const reply = await call(tool, parameters);
    if (!reply.ok) throw new Error(tool + " failed: " + reply.error);
    return reply.value;
  }

  let companyId = process.env.PAPERCLIP_COMPANY_ID || null;
  let connectionId = process.env.PAPERCLIP_E2E_CONNECTION_ID || null;
  let agentId = process.env.PAPERCLIP_E2E_AGENT_ID || null;
  try {
    if (!companyId) {
      const raw = await api("GET", "/companies");
      const companies = Array.isArray(raw) ? raw : raw?.companies || [];
      if (companies.length === 0) throw new Error("No company found at " + apiUrl);
      companyId = companies[0].id;
    }
    if (!connectionId) {
      const raw = await api("GET", "/companies/" + companyId + "/tools/connections");
      const candidates = (raw?.connections || []).filter(
        (candidate) => typeof candidate.config?.templateId === "string" && candidate.config.templateId.includes("browser"),
      );
      let best = null;
      let bestCount = -1;
      for (const candidate of candidates) {
        try {
          const catalog = await api("GET", "/tool-connections/" + candidate.id + "/catalog");
          const count = (catalog?.catalog || []).length;
          if (count > bestCount) {
            best = candidate;
            bestCount = count;
          }
        } catch {
          // Skip connections whose catalog cannot be read.
        }
      }
      if (!best) throw new Error("No browser tool connection found; run scripts/browser-bridge.mjs install first");
      connectionId = best.id;
      process.stdout.write("selected connection: " + best.name + " (" + bestCount + " tools)\n");
    }
    if (!agentId) {
      const raw = await api("GET", "/companies/" + companyId + "/agents");
      const agents = Array.isArray(raw) ? raw : raw?.agents || [];
      const agent = agents.find((candidate) => candidate.status !== "terminated") || agents[0];
      if (!agent) throw new Error("No agent found in company");
      agentId = agent.id;
    }
    process.stdout.write("connection=" + connectionId + " agent=" + agentId + " page=" + pageUrl + "\n");

    // --- open / tabs / snapshot ---
    const opened = await call("browser_open", { url: pageUrl, newTab: true });
    if (!opened.ok) throw new Error("browser_open failed: " + opened.error);
    targetId = opened.value.targetId;
    results.push({ name: "browser_open", ok: true, detail: opened.value.title });
    expect(opened.value.title === "Paperclip Ext Test", "unexpected title " + opened.value.title);
    expect(String(opened.value.snapshot).includes("Hello Paperclip"), "snapshot missing heading");

    await check("browser_tabs", async () => {
      const value = await ok("browser_tabs", {});
      expect(value.tabs.some((tab) => tab.targetId === targetId), "opened tab not listed");
      return value.tabs.length + " tabs";
    });

    let pressRef = "e1";
    let nameRef = "e2";
    let colorRef = "e3";
    await check("browser_snapshot", async () => {
      const value = await ok("browser_snapshot", {});
      expect(String(value.snapshot).includes("Hello Paperclip"), "missing heading");
      const press = String(value.snapshot).match(/^(e\d+) button "Press me"/m);
      const name = String(value.snapshot).match(/^(e\d+) textbox "Your name"/m);
      const color = String(value.snapshot).match(/^(e\d+) combobox "Color"/m);
      expect(press && name && color, "interactive refs missing");
      pressRef = press[1];
      nameRef = name[1];
      colorRef = color[1];
      return pressRef + " " + nameRef + " " + colorRef;
    });

    await check("browser_wait", async () => {
      const text = await ok("browser_wait", { text: "ready-marker", timeoutMs: 5000 });
      expect(typeof text.waitedMs === "number", "no waitedMs");
      await ok("browser_wait", { selector: "#spacer", timeoutMs: 3000 });
      await ok("browser_wait", { networkIdle: true, timeoutMs: 6000 });
      await ok("browser_wait", { ms: 100 });
      const timedOut = await call("browser_wait", { text: "never-there-xyz", timeoutMs: 500 });
      expect(!timedOut.ok && timedOut.error.includes("Timed out"), "missing timeout error");
      const selectorTimeout = await call("browser_wait", { selector: "#never-there-selector", timeoutMs: 400 });
      expect(!selectorTimeout.ok && selectorTimeout.error.includes("selector #never-there-selector"), "missing selector timeout error");
      return "text/selector/networkIdle/ms + text/selector timeouts";
    });

    await check("browser_text", async () => {
      const value = await ok("browser_text", {});
      expect(String(value.text).includes("same-origin-frame-text"), "same-origin iframe text missing");
      expect(String(value.text).includes("cross-origin-frame-text"), "cross-origin iframe text missing");
      return String(value.text).length + " chars";
    });

    await check("browser_click", async () => {
      await ok("browser_click", { ref: pressRef });
      const out = await ok("browser_eval", { expression: "document.getElementById('out').textContent" });
      expect(out.value === "clicked", "click ref did not run handler: " + JSON.stringify(out.value));
      await ok("browser_click", { selector: "#confirm-btn" });
      const dismissed = await ok("browser_eval", { expression: "document.getElementById('out').textContent" });
      expect(dismissed.value === "dismissed", "auto-dismissed confirm should yield dismissed, got " + JSON.stringify(dismissed.value));
      const missing = await call("browser_click", { selector: "#nope" });
      expect(!missing.ok && missing.error.includes("No element matches"), "bad selector error missing");
      const stale = await call("browser_click", { ref: "e999" });
      expect(!stale.ok && stale.error.includes("Unknown element ref"), "stale ref error missing");
      return "ref + selector + confirm auto-dismiss + errors";
    });

    await check("browser_type", async () => {
      const typed = await ok("browser_type", { selector: "#name", text: "hunter" });
      expect(typed.typed === 6, "typed count");
      const value = await ok("browser_eval", { expression: "document.getElementById('name').value" });
      expect(value.value === "hunter", "input value " + JSON.stringify(value.value));
      await ok("browser_type", { ref: nameRef, text: "Z" });
      const withRef = await ok("browser_eval", { expression: "document.getElementById('name').value" });
      expect(String(withRef.value).includes("Z"), "ref typing did not insert");
      return "selector + ref";
    });

    await check("browser_key", async () => {
      await ok("browser_click", { selector: "#name" });
      const pressed = await ok("browser_key", { key: "tab" });
      expect(pressed.key === "tab", "pressed echo " + JSON.stringify(pressed));
      const active = await ok("browser_eval", { expression: "document.activeElement.id" });
      expect(active.value === "color", "Tab focus expected #color, got " + JSON.stringify(active.value));
      return "tab moves focus to #color";
    });

    await check("browser_eval", async () => {
      const value = await ok("browser_eval", { expression: "({title: document.title, count: document.querySelectorAll('button').length})" });
      expect(value.value.title === "Paperclip Ext Test", "title mismatch");
      expect(value.value.count >= 4, "button count");
      const failed = await call("browser_eval", { expression: "(() => { throw new Error('boom') })()" });
      expect(!failed.ok && failed.error.includes("Page JavaScript error"), "eval exception not surfaced");
      return "value + exception";
    });

    await check("browser_scroll", async () => {
      await ok("browser_eval", { expression: "window.scrollTo(0, 0); document.title" });
      const down = await ok("browser_scroll", { direction: "down", amount: 1000 });
      expect(down.scroll.y === 1000, "scroll down y=" + down.scroll.y);
      const up = await ok("browser_scroll", { direction: "up", amount: 1000 });
      expect(up.scroll.y === 0, "scroll up y=" + up.scroll.y);
      return "0 -> 1000 -> 0";
    });

    await check("browser_hover", async () => {
      await ok("browser_hover", { selector: "#hover-target" });
      const display = await ok("browser_eval", { expression: "getComputedStyle(document.getElementById('hover-menu')).display" });
      expect(display.value === "block", "hover menu display " + JSON.stringify(display.value));
      await ok("browser_hover", { ref: pressRef });
      const hovered = await ok("browser_eval", { expression: "document.querySelector('#btn:hover') !== null" });
      expect(hovered.value === true, "ref hover did not match :hover");
      return "selector + ref";
    });

    await check("browser_select", async () => {
      const bySelector = await ok("browser_select", { selector: "#color", values: ["green"] });
      expect(bySelector.selected[0] === "green", "selector select");
      const byRef = await ok("browser_select", { ref: colorRef, values: ["blue"] });
      expect(byRef.selected[0] === "blue", "ref select");
      const value = await ok("browser_eval", { expression: "document.getElementById('color').value" });
      expect(value.value === "blue", "select value " + JSON.stringify(value.value));
      return "selector + ref";
    });

    await check("browser_screenshot", async () => {
      const viewport = await ok("browser_screenshot", {});
      expect(viewport.type === "image" && viewport.data.startsWith("iVBOR"), "viewport png missing");
      const full = await ok("browser_screenshot", { fullPage: true });
      expect(full.type === "image" && full.data.startsWith("iVBOR"), "full page png missing");
      const buffer = Buffer.from(full.data, "base64");
      const height = buffer.readUInt32BE(20);
      expect(height > 2000, "full page height " + height + " should exceed viewport");
      return "viewport " + viewport.data.length + " b64 | fullPage height " + height;
    });

    await check("browser_pdf", async () => {
      const pdf = await ok("browser_pdf", {});
      const header = fs.readFileSync(String(pdf.path)).subarray(0, 5).toString();
      expect(header === "%PDF-", "pdf header " + JSON.stringify(header));
      expect(Number(pdf.size) > 500, "pdf too small: " + pdf.size);
      return "size " + pdf.size + " at " + pdf.path;
    });

    await check("browser_upload", async () => {
      const fixture = path.join(fixtureDir, "frame.html");
      const uploaded = await ok("browser_upload", { selector: "#file", files: [fixture] });
      expect(uploaded.files[0] === fixture, "upload echo");
      const name = await ok("browser_eval", { expression: "document.getElementById('file').files[0].name" });
      expect(name.value === "frame.html", "file name " + JSON.stringify(name.value));
      const missing = await call("browser_upload", { selector: "#file", files: ["/tmp/definitely-missing-file-xyz"] });
      expect(!missing.ok && missing.error.includes("does not exist"), "missing file error");
      return "frame.html attached + missing file rejected";
    });

    await check("browser_downloads", async () => {
      const started = Date.now();
      await ok("browser_click", { selector: "#download-link" });
      const result = await ok("browser_downloads", { contains: "pc-sample", waitMs: 8000 });
      const matched = result.matched || [];
      expect(matched.length >= 1, "download not found; files=" + JSON.stringify((result.files || []).map((file) => file.name)));
      expect(matched[0].size > 0, "empty download");
      expect(matched[0].mtimeMs >= started - 3000, "matched download is stale: " + matched[0].mtimeMs);
      return matched[0].name + " " + matched[0].size + " bytes";
    });

    await check("browser_drag", async () => {
      const dragged = await ok("browser_drag", { fromSelector: "#drag-src", toSelector: "#drag-dst" });
      expect(typeof dragged.from.x === "number", "drag coords");
      const out = await ok("browser_eval", { expression: "document.getElementById('drag-out').textContent" });
      expect(out.value === "dropped", "drag result " + JSON.stringify(out.value));
      return "dropped";
    });

    await check("browser_activate", async () => {
      const activated = await ok("browser_activate", {});
      expect(activated.activated === true && activated.targetId === targetId, "activate result");
      return activated.title;
    });

    await check("browser_perf", async () => {
      const perf = await ok("browser_perf", {});
      expect(Object.keys(perf.metrics).length > 10, "metrics count " + Object.keys(perf.metrics).length);
      expect(typeof perf.metrics.JSHeapUsedSize === "number", "JSHeapUsedSize missing");
      expect(typeof perf.timing.domContentLoadedMs === "number", "timing missing");
      return Object.keys(perf.metrics).length + " metrics, nodes=" + perf.metrics.Nodes;
    });

    await check("browser_storage", async () => {
      const cookies = await ok("browser_storage", { kind: "cookies" });
      expect(cookies.cookies.some((cookie) => cookie.name === "pc_test" && cookie.value === "1"), "pc_test cookie missing");
      const local = await ok("browser_storage", { kind: "local" });
      expect(local.entries.theme === "dark", "localStorage theme");
      const session = await ok("browser_storage", { kind: "session" });
      expect(session.entries.sid === "abc123", "sessionStorage sid");
      await ok("browser_storage", { kind: "local", clear: true });
      const length = await ok("browser_eval", { expression: "localStorage.length" });
      expect(length.value === 0, "localStorage not cleared");
      return "cookies + local + session + clear";
    });

    await check("browser_console", async () => {
      const console1 = await ok("browser_console", { limit: 50 });
      const texts = console1.messages.map((message) => message.text).join("\n");
      expect(texts.includes("console-marker"), "console-marker missing");
      expect(texts.includes("console-error-marker"), "console-error-marker missing");
      expect(texts.includes("boom-marker"), "uncaught boom-marker missing");
      await ok("browser_console", { limit: 50, clear: true });
      const cleared = await ok("browser_console", { limit: 10 });
      expect(cleared.messages.length === 0, "console not cleared");
      return console1.messages.length + " messages then cleared";
    });

    await check("browser_network", async () => {
      const all = await ok("browser_network", { limit: 100 });
      const urls = all.requests.map((request) => request.url).join("\n");
      expect(urls.includes("/missing.json"), "missing.json request not recorded");
      expect(all.requests.some((request) => request.status === 404), "404 status missing");
      expect(all.requests.some((request) => request.failed === true), "failed request missing");
      const failed = await ok("browser_network", { failedOnly: true });
      expect(failed.requests.length > 0 && failed.requests.every((request) => request.failed === true), "failedOnly filter");
      const detail = await ok("browser_network", { urlContains: "missing.json", detail: true });
      expect(detail.requests.length === 1, "urlContains filter");
      expect(typeof detail.requests[0].requestHeaders === "object", "request headers missing in detail");
      expect(typeof detail.requests[0].responseHeaders === "object", "response headers missing in detail");
      return all.requests.length + " requests, " + failed.requests.length + " failed";
    });

    await check("browser_dialog", async () => {
      const status = await ok("browser_dialog", { action: "status" });
      expect(status.lastDialog && status.lastDialog.type === "confirm", "last dialog should be confirm from earlier click");
      expect(status.autoDismiss === true, "autoDismiss default should be true");
      await ok("browser_dialog", { action: "manual" });
      await ok("browser_eval", { expression: "setTimeout(() => document.getElementById('confirm-btn').click(), 100); 'scheduled'" });
      await sleep(800);
      const pending = await ok("browser_dialog", { action: "status" });
      expect(pending.dialog && pending.dialog.pending === true && pending.dialog.type === "confirm", "confirm not pending");
      const accepted = await ok("browser_dialog", { action: "accept" });
      expect(accepted.handled === "accept", "accept echo");
      await sleep(200);
      const confirmed = await ok("browser_eval", { expression: "document.getElementById('out').textContent" });
      expect(confirmed.value === "confirmed", "confirm accepted value " + JSON.stringify(confirmed.value));
      await ok("browser_eval", { expression: "setTimeout(() => document.getElementById('prompt-btn').click(), 100); 'scheduled'" });
      await sleep(800);
      const prompt = await ok("browser_dialog", { action: "status" });
      expect(prompt.dialog && prompt.dialog.pending === true && prompt.dialog.type === "prompt", "prompt not pending");
      await ok("browser_dialog", { action: "accept", promptText: "hunter" });
      await sleep(200);
      const promptValue = await ok("browser_eval", { expression: "document.getElementById('out').textContent" });
      expect(promptValue.value === "hunter", "prompt value " + JSON.stringify(promptValue.value));
      await ok("browser_eval", { expression: "setTimeout(() => document.getElementById('confirm-btn').click(), 100); 'scheduled'" });
      await sleep(800);
      await ok("browser_dialog", { action: "dismiss" });
      await sleep(200);
      const dismissed = await ok("browser_eval", { expression: "document.getElementById('out').textContent" });
      expect(dismissed.value === "dismissed", "dismiss value " + JSON.stringify(dismissed.value));
      const restored = await ok("browser_dialog", { action: "auto" });
      expect(restored.autoDismiss === true, "auto restore");
      const none = await call("browser_dialog", { action: "accept" });
      expect(!none.ok && none.error.includes("No JavaScript dialog is waiting"), "no-dialog error missing");
      return "status/manual/accept/prompt/dismiss/auto + errors";
    });

    await check("browser_click self-heal", async () => {
      await ok("browser_eval", { expression: "(() => { const old = document.getElementById('btn'); const fresh = old.cloneNode(true); old.replaceWith(fresh); document.getElementById('out').textContent = 'idle'; return 'rebuilt'; })()" });
      await ok("browser_click", { ref: pressRef });
      const out = await ok("browser_eval", { expression: "document.getElementById('out').textContent" });
      expect(out.value === "clicked", "self-heal click did not trigger handler: " + JSON.stringify(out.value));
      await ok("browser_eval", { expression: "(() => { const b = document.createElement('button'); b.id='temp-btn'; b.textContent='Temp'; document.body.appendChild(b); return 'added'; })()" });
      const snap = await ok("browser_snapshot", {});
      const match = String(snap.snapshot).match(/^(e\d+) button "Temp"/m);
      expect(Boolean(match), "temp button not in snapshot");
      await ok("browser_eval", { expression: "document.getElementById('temp-btn').remove(); 'removed'" });
      const gone = await call("browser_click", { ref: match[1] });
      expect(!gone.ok && gone.error.includes("no longer on the page"), "gone ref error: " + JSON.stringify(gone.error));
      return "rebuilt DOM click healed; removed element reports clear error";
    });

    await check("browser_history", async () => {
      await ok("browser_click", { selector: "#next" });
      const page2 = await ok("browser_eval", { expression: "location.pathname + '|' + document.title" });
      expect(page2.value === "/page2.html|Page Two", "navigation to page2 failed");
      const back = await ok("browser_history", { action: "back" });
      expect(back.url === pageUrl && back.title === "Paperclip Ext Test", "history back " + JSON.stringify(back.url));
      const forward = await ok("browser_history", { action: "forward" });
      expect(forward.url.endsWith("/page2.html"), "history forward " + JSON.stringify(forward.url));
      const reload = await ok("browser_history", { action: "reload" });
      expect(reload.title === "Page Two", "reload title");
      await ok("browser_history", { action: "back" });
      const blank = await ok("browser_history", { action: "back" });
      expect(blank.url === "about:blank", "expected initial about:blank history entry, got " + JSON.stringify(blank.url));
      const noBack = await call("browser_history", { action: "back" });
      expect(!noBack.ok && noBack.error.includes("no back history entry"), "history back past start should fail clearly: " + JSON.stringify(noBack.error));
      return "click link -> back -> forward -> reload -> back -> about:blank + no-entry error";
    });

    await check("browser_network clear", async () => {
      await ok("browser_network", { limit: 100, clear: true });
      return "cleared";
    });

    await check("flows: hash + multi-tab", async () => {
      const hashStart = Date.now();
      const hashed = await ok("browser_open", { url: pageUrl + "#spacer", newTab: false });
      expect(hashed.url.endsWith("#spacer"), "hash url " + hashed.url);
      expect(Date.now() - hashStart < 2500, "hash navigation took too long: " + (Date.now() - hashStart) + "ms");
      const hash = await ok("browser_eval", { expression: "location.hash" });
      expect(hash.value === "#spacer", "hash value " + JSON.stringify(hash.value));

      const second = await ok("browser_open", { url: pageUrl + "page2.html", newTab: true });
      expect(second.targetId !== targetId, "second tab should have a new targetId");
      let tabs = await ok("browser_tabs", {});
      expect(tabs.tabs.some((tab) => tab.targetId === second.targetId && tab.current === true), "new tab should be current");
      expect(tabs.tabs.some((tab) => tab.targetId === targetId && tab.current === false), "first tab should not be current");

      const refreshed = await ok("browser_open", { tabId: targetId, url: pageUrl + "?nav=1", newTab: false });
      expect(refreshed.targetId === targetId && refreshed.url.includes("nav=1"), "navigate existing tab failed: " + refreshed.url);
      tabs = await ok("browser_tabs", {});
      expect(tabs.tabs.some((tab) => tab.targetId === targetId && tab.current === true), "navigated tab should be current");

      await ok("browser_activate", { tabId: second.targetId });
      tabs = await ok("browser_tabs", {});
      expect(tabs.tabs.some((tab) => tab.targetId === second.targetId && tab.current === true), "activate should make second tab current");

      await ok("browser_close", { tabId: second.targetId });
      tabs = await ok("browser_tabs", {});
      expect(!tabs.tabs.some((tab) => tab.targetId === second.targetId), "second tab still listed");
      expect(tabs.tabs.some((tab) => tab.targetId === targetId), "first tab should remain open");
      await ok("browser_activate", { tabId: targetId });
      return "hash open fast; new tab; open by tabId; activate; close non-current; reselect first";
    });

    await check("error paths", async () => {
      const badUrl = await call("browser_open", { url: "file:///etc/passwd" });
      expect(!badUrl.ok && badUrl.error.includes("only opens http, https and about:blank"), "invalid url: " + JSON.stringify(badUrl.error));
      const unknownTab = await call("browser_snapshot", { tabId: "NOPE-TAB-ID" });
      expect(!unknownTab.ok && unknownTab.error.includes("Unknown tab"), "unknown tab: " + JSON.stringify(unknownTab.error));
      const notSelect = await call("browser_select", { selector: "#name", values: ["x"] });
      expect(!notSelect.ok && notSelect.error.includes("needs a <select> element"), "not-select: " + JSON.stringify(notSelect.error));
      const badKey = await call("browser_key", { key: "f13" });
      expect(!badKey.ok && badKey.error.includes("Unsupported key"), "unsupported key: " + JSON.stringify(badKey.error));
      const badDrag = await call("browser_drag", { fromSelector: "#drag-src", toSelector: "#missing-drop" });
      expect(!badDrag.ok && badDrag.error.includes("No element matches CSS selector"), "drag missing target: " + JSON.stringify(badDrag.error));
      return "invalid URL, unknown tab, non-select, unsupported key, drag missing target";
    });

    await check("browser_close", async () => {
      const closed = await ok("browser_close", { tabId: targetId });
      expect(closed.closed === true, "close echo");
      const tabs = await ok("browser_tabs", {});
      expect(!tabs.tabs.some((tab) => tab.targetId === targetId), "tab still listed after close");
      return "only the test tab closed";
    });
  } finally {
    if (targetId) {
      try {
        await call("browser_close", { tabId: targetId });
      } catch {
        // Tab may already be closed.
      }
    }
    serverA.close();
    serverB.close();
    serverA.closeAllConnections?.();
    serverB.closeAllConnections?.();
  }

  const expectedTools = [
    "browser_tabs", "browser_open", "browser_snapshot", "browser_text", "browser_screenshot", "browser_click",
    "browser_type", "browser_key", "browser_close", "browser_scroll", "browser_history", "browser_wait",
    "browser_hover", "browser_select", "browser_eval", "browser_console", "browser_network", "browser_dialog",
    "browser_upload", "browser_activate", "browser_perf", "browser_storage", "browser_drag",
    "browser_downloads", "browser_pdf",
  ];
  let failed = 0;
  for (const result of results) {
    if (!result.ok) failed += 1;
    process.stdout.write("[" + (result.ok ? "PASS" : "FAIL") + "] " + result.name + (result.detail ? " - " + result.detail : "") + "\n");
  }
  const missingTools = expectedTools.filter((tool) => !invoked.has(tool));
  process.stdout.write("Tool coverage: " + (expectedTools.length - missingTools.length) + "/" + expectedTools.length + (missingTools.length ? " (missing: " + missingTools.join(", ") + ")" : "") + "\n");
  process.stdout.write(failed === 0 && missingTools.length === 0 ? "E2E: all checks passed.\n" : "E2E: " + failed + " check(s) failed.\n");
  // Chrome keeps fixture sockets alive and fetch keeps gateway sockets pooled,
  // so close them explicitly instead of waiting for idle timeouts.
  await new Promise((resolveFlush) => process.stdout.write("", resolveFlush));
  process.exit(failed === 0 && missingTools.length === 0 ? 0 : 1);
}

main().catch((error) => {
  process.stderr.write("E2E error: " + (error instanceof Error ? error.message : String(error)) + "\n");
  process.exit(1);
});

