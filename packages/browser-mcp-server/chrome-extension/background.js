// Paperclip Browser Bridge — Chrome extension service worker.
//
// Runs inside the user's own Chrome and connects to the local Paperclip relay
// on 127.0.0.1:9333. Paperclip's browser tools speak Chrome DevTools
// Protocol; this worker translates those calls onto chrome.debugger, which
// drives the tabs already open in this profile and the sessions already
// signed in here. Setup is one-time: chrome://extensions > Developer mode >
// Load unpacked > this folder.

const RELAY_PORT = 9333;
const RECONNECT_DELAY_MS = 2000;
const KEEPALIVE_MS = 20000;

let socket = null;
let reconnectTimer = null;
let keepAliveTimer = null;

// A Chrome tab has one debugger target id; the bridge treats that target id
// as the CDP session id so every attach is one tab.
const targetToTab = new Map();
const tabToTarget = new Map();
const attachedTabs = new Set();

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

async function attachTab(tabId) {
  if (attachedTabs.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
    attachedTabs.add(tabId);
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
    await chrome.tabs.remove(tabId);
    return {};
  }
  if (method === "Target.attachToTarget") {
    const tabId = await tabIdForTarget(params.targetId);
    await attachTab(tabId);
    return { sessionId: String(params.targetId) };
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
    next = new WebSocket("ws://127.0.0.1:" + RELAY_PORT + "/extension");
  } catch {
    scheduleReconnect();
    return;
  }
  socket = next;
  next.addEventListener("open", () => {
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
  send({
    type: "event",
    method,
    params: params ?? {},
    sessionId: tabToTarget.get(source.tabId) ?? null,
  });
});

chrome.debugger.onDetach.addListener((source) => {
  if (typeof source.tabId === "number") attachedTabs.delete(source.tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attachedTabs.delete(tabId);
  const targetId = tabToTarget.get(tabId);
  if (targetId) targetToTab.delete(targetId);
  tabToTarget.delete(tabId);
});

chrome.alarms.create("paperclip-reconnect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "paperclip-reconnect") connect();
});
chrome.runtime.onStartup.addListener(() => connect());
chrome.runtime.onInstalled.addListener(() => connect());

connect();

