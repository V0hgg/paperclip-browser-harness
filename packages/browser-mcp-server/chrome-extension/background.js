// Paperclip Browser Bridge — Chrome extension service worker.
//
// Runs inside the user's own Chrome and connects to the local Paperclip relay
// on 127.0.0.1:9333. Paperclip's browser tools speak Chrome DevTools
// Protocol; this worker translates those calls onto chrome.debugger, which
// drives the tabs already open in this profile and the sessions already
// signed in here. Setup is one-time: chrome://extensions > Developer mode >
// Load unpacked > this folder.

const DEFAULT_RELAY_PORT = 9333;
let relayPort = DEFAULT_RELAY_PORT;
const RECONNECT_DELAY_MS = 2000;
const KEEPALIVE_MS = 20000;
const MAX_CONSOLE = 200;
const MAX_NETWORK = 200;
const MAX_PENDING = 500;

let socket = null;
let reconnectTimer = null;
let keepAliveTimer = null;

// A Chrome tab has one debugger target id; the bridge treats that target id
// as the CDP session id so every attach is one tab.
const targetToTab = new Map();
const tabToTarget = new Map();
const attachedTabs = new Set();

// Diagnostics kept per tab while the extension is attached: the bridge runs
// one short-lived process per tool call, so the buffers live here and the
// bridge reads them with the Paperclip.* methods below.
function diagnosticsFor(tabId) {
  let state = diagnostics.get(tabId);
  if (!state) {
    state = { console: [], requests: [], pendingRequests: new Map(), lastNetworkActivityAt: 0, dialog: null, lastDialog: null, autoDismiss: true };
    diagnostics.set(tabId, state);
  }
  return state;
}
const diagnostics = new Map();

function trimList(list, max) {
  if (list.length > max) list.splice(0, list.length - max);
}

function trimPending(map) {
  while (map.size > MAX_PENDING) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

function pickHeaders(headers) {
  const out = {};
  if (!headers) return out;
  let count = 0;
  for (const key of Object.keys(headers)) {
    if (count >= 25) break;
    out[key] = String(headers[key]).slice(0, 500);
    count += 1;
  }
  return out;
}

function previewArgs(args) {
  return (args || [])
    .map((arg) => {
      if (arg && arg.value !== undefined) return typeof arg.value === "string" ? arg.value : JSON.stringify(arg.value);
      if (arg && arg.description) return String(arg.description);
      if (arg && arg.type) return String(arg.type);
      return "";
    })
    .join(" ")
    .slice(0, 2000);
}

function recordEvent(tabId, method, params) {
  const state = diagnosticsFor(tabId);
  if (method === "Runtime.consoleAPICalled") {
    state.console.push({ at: Date.now(), level: params.type || "log", text: previewArgs(params.args) });
    trimList(state.console, MAX_CONSOLE);
  } else if (method === "Runtime.exceptionThrown") {
    const details = params.exceptionDetails || {};
    const text = (details.exception && details.exception.description) || details.text || "Uncaught exception";
    state.console.push({ at: Date.now(), level: "error", text: String(text).slice(0, 2000) });
    trimList(state.console, MAX_CONSOLE);
  } else if (method === "Log.entryAdded") {
    const entry = params.entry || {};
    state.console.push({ at: Date.now(), level: entry.level || "info", text: String(entry.text || "").slice(0, 2000) });
    trimList(state.console, MAX_CONSOLE);
  } else if (method === "Network.requestWillBeSent") {
    const request = params.request || {};
    state.lastNetworkActivityAt = Date.now();
    state.pendingRequests.set(params.requestId, {
      requestId: params.requestId,
      method: request.method || "GET",
      url: request.url || "",
      type: params.type || "",
      startedAt: Date.now(),
      requestHeaders: pickHeaders(request.headers),
      postData: typeof request.postData === "string" ? request.postData.slice(0, 2000) : "",
    });
    trimPending(state.pendingRequests);
  } else if (method === "Network.responseReceived") {
    const pending = state.pendingRequests.get(params.requestId);
    const response = params.response || {};
    state.lastNetworkActivityAt = Date.now();
    if (pending) {
      state.pendingRequests.delete(params.requestId);
      state.requests.push({
        requestId: params.requestId,
        at: pending.startedAt,
        method: pending.method,
        url: pending.url || response.url || "",
        status: response.status || 0,
        statusText: response.statusText || "",
        type: params.type || pending.type,
        mimeType: response.mimeType || "",
        failed: false,
        requestHeaders: pending.requestHeaders,
        postData: pending.postData,
        responseHeaders: pickHeaders(response.headers),
        elapsedMs: Date.now() - pending.startedAt,
      });
      trimList(state.requests, MAX_NETWORK);
    }
  } else if (method === "Network.loadingFailed") {
    const pending = state.pendingRequests.get(params.requestId);
    state.lastNetworkActivityAt = Date.now();
    if (pending) {
      state.pendingRequests.delete(params.requestId);
      state.requests.push({
        requestId: params.requestId,
        at: pending.startedAt,
        method: pending.method,
        url: pending.url,
        status: 0,
        type: params.type || pending.type,
        mimeType: "",
        failed: true,
        errorText: params.errorText || "failed",
        requestHeaders: pending.requestHeaders,
        postData: pending.postData,
        elapsedMs: Date.now() - pending.startedAt,
      });
      trimList(state.requests, MAX_NETWORK);
    }
  } else if (method === "Page.javascriptDialogOpening") {
    const info = {
      type: params.type || "alert",
      message: params.message || "",
      defaultPrompt: params.defaultPrompt || "",
      url: params.url || "",
      at: Date.now(),
    };
    state.lastDialog = info;
    if (state.autoDismiss === false) {
      state.dialog = Object.assign({ pending: true }, info);
    } else {
      state.dialog = Object.assign({ pending: false, autoDismissed: true }, info);
      chrome.debugger.sendCommand({ tabId }, "Page.handleJavaScriptDialog", { accept: false }).catch(() => {});
    }
  } else if (method === "Page.javascriptDialogClosed") {
    if (state.dialog && state.dialog.pending) state.dialog = null;
  }
}

function send(value) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(value));
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

async function refreshTargets() {
  const targets = await chrome.debugger.getTargets();
  targetToTab.clear();
  tabToTarget.clear();
  for (const target of targets) {
    if (target.type !== "page" || typeof target.tabId !== "number" || target.tabId < 0) continue;
    targetToTab.set(target.id, target.tabId);
    tabToTarget.set(target.tabId, target.id);
  }
  return targets;
}

async function tabIdForTarget(targetId) {
  if (typeof targetId !== "string" || targetId.length === 0) {
    throw new Error("Missing tab target id.");
  }
  await refreshTargets();
  const tabId = targetToTab.get(targetId);
  if (tabId === undefined) {
    throw new Error("Unknown tab " + targetId + ". Call browser_tabs to list the open tabs.");
  }
  return tabId;
}

async function enableDiagnosticsDomains(tabId) {
  for (const domain of ["Network.enable", "Log.enable", "Runtime.enable", "Page.enable"]) {
    try {
      await chrome.debugger.sendCommand({ tabId }, domain, {});
    } catch {
      // A domain the tab cannot provide must not stop the attach itself.
    }
  }
}

async function attachTab(tabId) {
  if (attachedTabs.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
    attachedTabs.add(tabId);
    await enableDiagnosticsDomains(tabId);
    return;
  } catch (error) {
    const message = errorMessage(error);
    if (!/already attached/i.test(message)) {
      throw new Error("Chrome could not attach to this tab: " + message);
    }
  }
  // Something is already attached. If it is this extension from an earlier
  // service worker run, commands still reach the tab.
  try {
    await chrome.debugger.sendCommand(
      { tabId },
      "Runtime.evaluate",
      { expression: "1", returnByValue: true },
    );
    attachedTabs.add(tabId);
    await enableDiagnosticsDomains(tabId);
  } catch (error) {
    throw new Error(
      "DevTools or another extension is attached to this tab, so Paperclip cannot control it. " +
        "Close DevTools for the tab and retry. (" + errorMessage(error) + ")",
    );
  }
}

async function detachTab(tabId) {
  attachedTabs.delete(tabId);
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // Not attached; nothing to release.
  }
}

async function waitForTargetOfTab(tabId) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const targets = await chrome.debugger.getTargets();
    const match = targets.find(
      (target) => target.tabId === tabId && target.type === "page",
    );
    if (match) {
      targetToTab.set(match.id, tabId);
      tabToTarget.set(tabId, match.id);
      return match;
    }
    if (Date.now() > deadline) {
      throw new Error("Chrome did not expose a debug target for the new tab.");
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
}

async function execute(method, params, sessionId) {
  if (method === "Target.getTargets") {
    const targets = await refreshTargets();
    return {
      targetInfos: targets
        .filter(
          (target) =>
            target.type === "page" && typeof target.tabId === "number" && target.tabId >= 0,
        )
        .map((target) => ({
          targetId: target.id,
          type: "page",
          url: target.url,
          title: target.title,
        })),
    };
  }
  if (method === "Target.createTarget") {
    const url = typeof params.url === "string" && params.url.length > 0 ? params.url : "about:blank";
    const tab = await chrome.tabs.create({ url, active: true });
    const target = await waitForTargetOfTab(tab.id);
    return { targetId: target.id };
  }
  if (method === "Target.closeTarget") {
    const tabId = await tabIdForTarget(params.targetId);
    await detachTab(tabId);
    diagnostics.delete(tabId);
    await chrome.tabs.remove(tabId);
    return {};
  }
  if (method === "Target.attachToTarget") {
    const tabId = await tabIdForTarget(params.targetId);
    await attachTab(tabId);
    return { sessionId: String(params.targetId) };
  }
  if (method === "Target.activateTarget") {
    const tabId = await tabIdForTarget(params.targetId);
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (tab && typeof tab.windowId === "number") {
      try {
        await chrome.windows.update(tab.windowId, { focused: true });
      } catch {
        // The window may have closed; the tab update still counts.
      }
    }
    return {};
  }
  if (method === "Paperclip.getConsole") {
    const tabId = await tabIdForTarget(sessionId);
    const state = diagnosticsFor(tabId);
    const limit = Math.max(1, Math.min(Number(params.limit) || 100, MAX_CONSOLE));
    const messages = state.console.slice(-limit);
    if (params.clear === true) state.console = [];
    return { messages };
  }
  if (method === "Paperclip.getNetwork") {
    const tabId = await tabIdForTarget(sessionId);
    const state = diagnosticsFor(tabId);
    const limit = Math.max(1, Math.min(Number(params.limit) || 100, MAX_NETWORK));
    let source = params.failedOnly === true ? state.requests.filter((entry) => entry.failed) : state.requests;
    if (typeof params.urlContains === "string" && params.urlContains.length > 0) {
      source = source.filter((entry) => entry.url.includes(params.urlContains));
    }
    const requests = source.slice(-limit).map((entry) => {
      if (params.detail === true) return entry;
      const slim = Object.assign({}, entry);
      delete slim.requestHeaders;
      delete slim.responseHeaders;
      delete slim.postData;
      return slim;
    });
    const result = {
      requests,
      inflight: state.pendingRequests.size,
      lastActivityAt: state.lastNetworkActivityAt || null,
    };
    if (params.clear === true) state.requests = [];
    return result;
  }
  if (method === "Paperclip.getAllFramesText") {
    const tabId = await tabIdForTarget(sessionId);
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: () => (document.body ? document.body.innerText : ""),
      });
      return {
        frames: (results || []).map((item) => ({ frameId: item.frameId, text: String(item.result || "") })),
      };
    } catch (error) {
      return { frames: [], error: errorMessage(error) };
    }
  }
  if (method === "Paperclip.getDialog") {
    const tabId = await tabIdForTarget(sessionId);
    const state = diagnosticsFor(tabId);
    return { dialog: state.dialog, lastDialog: state.lastDialog, autoDismiss: state.autoDismiss !== false };
  }
  if (method === "Paperclip.setDialogAutoDismiss") {
    const tabId = await tabIdForTarget(sessionId);
    const state = diagnosticsFor(tabId);
    state.autoDismiss = params.autoDismiss !== false;
    return { autoDismiss: state.autoDismiss };
  }
  if (method === "Paperclip.handleDialog") {
    const tabId = await tabIdForTarget(sessionId);
    const state = diagnosticsFor(tabId);
    if (!state.dialog || state.dialog.pending === false) {
      const last = state.lastDialog;
      const suffix = last ? " Last dialog: " + last.type + " " + JSON.stringify(last.message) + "." : "";
      throw new Error(
        "No JavaScript dialog is waiting on this tab." + suffix +
          (state.autoDismiss !== false
            ? " Dialogs are auto-dismissed by default; call browser_dialog with action manual before triggering one to handle it yourself."
            : ""),
      );
    }
    const accept = params.action === "accept";
    const commandParams = { accept };
    if (accept && typeof params.promptText === "string") commandParams.promptText = params.promptText;
    await chrome.debugger.sendCommand({ tabId }, "Page.handleJavaScriptDialog", commandParams);
    state.dialog = null;
    return { handled: params.action };
  }
  const tabId = await tabIdForTarget(sessionId);
  const result = await chrome.debugger.sendCommand({ tabId }, method, params || {});
  return result ?? {};
}

async function handleCall(message) {
  try {
    const result = await execute(message.method, message.params || {}, message.sessionId);
    send({ type: "result", id: message.id, result: result ?? {} });
  } catch (error) {
    send({ type: "result", id: message.id, error: { message: errorMessage(error) } });
  }
}

async function handleMessage(raw) {
  let message;
  try {
    message = JSON.parse(String(raw));
  } catch {
    return;
  }
  if (!message || typeof message !== "object") return;
  if (message.type === "call") await handleCall(message);
}

function stopKeepAlive() {
  if (keepAliveTimer !== null) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

function startKeepAlive() {
  stopKeepAlive();
  keepAliveTimer = setInterval(() => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "ping" }));
    }
  }, KEEPALIVE_MS);
}

function scheduleReconnect() {
  if (reconnectTimer !== null) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, RECONNECT_DELAY_MS);
}

function connect() {
  if (
    socket &&
    (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }
  let next;
  try {
    next = new WebSocket("ws://127.0.0.1:" + relayPort + "/extension");
  } catch {
    scheduleReconnect();
    return;
  }
  socket = next;
  next.addEventListener("open", () => {
    send({
      type: "hello",
      info: {
        name: "Paperclip Browser Bridge",
        version: chrome.runtime.getManifest().version,
        port: relayPort,
      },
    });
    startKeepAlive();
  });
  next.addEventListener("message", (event) => {
    void handleMessage(event.data);
  });
  next.addEventListener("close", () => {
    if (socket === next) socket = null;
    stopKeepAlive();
    scheduleReconnect();
  });
  next.addEventListener("error", () => {
    try {
      next.close();
    } catch {
      // Closing an already failed socket; reconnect is scheduled on close.
    }
  });
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (typeof source.tabId !== "number") return;
  recordEvent(source.tabId, method, params || {});
  send({
    type: "event",
    method,
    params: params ?? {},
    sessionId: tabToTarget.get(source.tabId) ?? null,
  });
});

chrome.debugger.onDetach.addListener((source) => {
  if (typeof source.tabId === "number") {
    attachedTabs.delete(source.tabId);
    diagnostics.delete(source.tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attachedTabs.delete(tabId);
  diagnostics.delete(tabId);
  const targetId = tabToTarget.get(tabId);
  if (targetId) targetToTab.delete(targetId);
  tabToTarget.delete(tabId);
});

chrome.alarms.create("paperclip-reconnect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "paperclip-reconnect") connect();
});
chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());
chrome.runtime.onStartup.addListener(() => connect());
chrome.runtime.onInstalled.addListener(() => connect());

async function loadRelayPort() {
  try {
    const stored = await chrome.storage.local.get("relayPort");
    const port = Number(stored.relayPort);
    if (Number.isInteger(port) && port > 0 && port < 65536) relayPort = port;
  } catch {
    // Keep the default port when storage is unavailable.
  }
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local" || !changes.relayPort) return;
  const port = Number(changes.relayPort.newValue);
  if (!Number.isInteger(port) || port <= 0 || port >= 65536 || port === relayPort) return;
  relayPort = port;
  if (socket) {
    try {
      socket.close();
    } catch {
      // Already closed.
    }
    socket = null;
  }
  connect();
});

loadRelayPort().finally(() => connect());

