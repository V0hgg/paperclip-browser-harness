import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startRelayServer, type RelayHandle } from "./relay.js";

interface RelayMessage {
  [key: string]: unknown;
}

interface TestSocket {
  nextMessage(timeoutMs?: number): Promise<RelayMessage>;
  send(value: unknown): void;
  close(): void;
}

function connect(url: string): Promise<TestSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const queue: RelayMessage[] = [];
    const waiters: Array<(message: RelayMessage) => void> = [];
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as RelayMessage;
      const waiter = waiters.shift();
      if (waiter) waiter(message);
      else queue.push(message);
    });
    socket.addEventListener("error", () => reject(new Error("socket error")));
    socket.addEventListener("open", () => {
      resolve({
        send(value) {
          socket.send(JSON.stringify(value));
        },
        nextMessage(timeoutMs = 4_000) {
          const queued = queue.shift();
          if (queued) return Promise.resolve(queued);
          return new Promise((resolveMessage, rejectMessage) => {
            const timer = setTimeout(() => rejectMessage(new Error("timed out waiting for relay message")), timeoutMs);
            waiters.push((message) => {
              clearTimeout(timer);
              resolveMessage(message);
            });
          });
        },
        close() {
          socket.close();
        },
      });
    });
  });
}

interface Harness {
  targets: Array<{ id: string; tabId: number; type: string; url: string; title: string }>;
  calls: Array<{ tabId?: number; method: string; params: Record<string, unknown> }>;
  attachCalls: unknown[];
  detachCalls: unknown[];
  tabsUpdateCalls: unknown[];
  windowsUpdateCalls: unknown[];
  tabsCreateCalls: unknown[];
  tabsRemoveCalls: unknown[];
  scriptTargets: unknown[];
  openedOptions: number;
  emitDebuggerEvent(tabId: number, method: string, params: Record<string, unknown>): void;
}

function createChromeMock(relayPort: number): { chrome: Record<string, unknown>; harness: Harness } {
  const debuggerEventListeners: Array<(source: unknown, method: string, params: unknown) => void> = [];
  const debuggerDetachListeners: Array<(source: unknown) => void> = [];
  const tabRemovedListeners: Array<(tabId: number) => void> = [];

  const targets: Harness["targets"] = [
    { id: "TARGET-1", tabId: 11, type: "page", url: "https://example.test/", title: "Example" },
    { id: "TARGET-2", tabId: 12, type: "page", url: "https://two.test/", title: "Two" },
  ];
  const harness: Harness = {
    targets,
    calls: [],
    attachCalls: [],
    detachCalls: [],
    tabsUpdateCalls: [],
    windowsUpdateCalls: [],
    tabsCreateCalls: [],
    tabsRemoveCalls: [],
    scriptTargets: [],
    openedOptions: 0,
    emitDebuggerEvent(tabId, method, params) {
      for (const listener of debuggerEventListeners) listener({ tabId }, method, params);
    },
  };

  const chrome = {
    debugger: {
      getTargets: async () => targets.map((target) => ({ ...target })),
      attach: async (debuggee: unknown) => {
        harness.attachCalls.push(debuggee);
      },
      detach: async (debuggee: unknown) => {
        harness.detachCalls.push(debuggee);
      },
      sendCommand: async (debuggee: { tabId?: number }, method: string, params: Record<string, unknown>) => {
        harness.calls.push({ tabId: debuggee.tabId, method, params: params ?? {} });
        if (method === "Runtime.evaluate") return { result: { type: "number", value: 1 } };
        return {};
      },
      onEvent: { addListener: (listener: (typeof debuggerEventListeners)[number]) => debuggerEventListeners.push(listener) },
      onDetach: { addListener: (listener: (typeof debuggerDetachListeners)[number]) => debuggerDetachListeners.push(listener) },
    },
    tabs: {
      create: async (props: unknown) => {
        harness.tabsCreateCalls.push(props);
        targets.push({ id: "TARGET-50", tabId: 50, type: "page", url: "about:blank", title: "" });
        return { id: 50, windowId: 1 };
      },
      update: async (tabId: number, props: unknown) => {
        harness.tabsUpdateCalls.push([tabId, props]);
        return { id: tabId, windowId: 1 };
      },
      remove: async (tabId: number) => {
        harness.tabsRemoveCalls.push(tabId);
        const index = targets.findIndex((target) => target.tabId === tabId);
        if (index >= 0) targets.splice(index, 1);
      },
      onRemoved: { addListener: (listener: (tabId: number) => void) => tabRemovedListeners.push(listener) },
    },
    windows: {
      update: async (windowId: number, props: unknown) => {
        harness.windowsUpdateCalls.push([windowId, props]);
        return {};
      },
    },
    scripting: {
      executeScript: async (details: { target: unknown }) => {
        harness.scriptTargets.push(details.target);
        return [
          { frameId: 0, result: "main frame text" },
          { frameId: 1, result: "child frame text" },
        ];
      },
    },
    alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
    storage: {
      local: { get: async () => ({ relayPort }) },
      onChanged: { addListener: () => {} },
    },
    runtime: {
      getManifest: () => ({ version: "1.4.0-test" }),
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
      openOptionsPage: async () => {
        harness.openedOptions += 1;
      },
    },
    action: { onClicked: { addListener: () => {} } },
  };
  return { chrome, harness };
}

const relayHandles: RelayHandle[] = [];
const sockets: TestSocket[] = [];

afterEach(async () => {
  while (sockets.length > 0) sockets.pop()!.close();
  while (relayHandles.length > 0) await relayHandles.pop()!.close();
});

async function startHarness(): Promise<{
  relay: RelayHandle;
  extract: Harness;
  call: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>;
}> {
  const relay = await startRelayServer(0);
  relayHandles.push(relay);
  const { chrome, harness } = createChromeMock(relay.port);
  const scriptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "chrome-extension", "background.js");
  const source = fs.readFileSync(scriptPath, "utf8");
  const context = vm.createContext({
    chrome,
    WebSocket,
    fetch,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
  });
  vm.runInContext(source, context, { filename: "background.js" });

  const deadline = Date.now() + 4_000;
  let connected = false;
  while (Date.now() < deadline) {
    const status = (await (await fetch("http://127.0.0.1:" + relay.port + "/status")).json()) as {
      extensionConnected: boolean;
      extensionVersion: string | null;
    };
    if (status.extensionConnected && status.extensionVersion === "1.4.0-test") {
      connected = true;
      break;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 30));
  }
  if (!connected) throw new Error("extension script did not connect to the relay");

  return { relay, extract: harness, call: buildCall(relay.port, { value: 0 }) };
}

function buildCall(port: number, counter: { value: number }) {
  return async (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> => {
    const socket = await connect("ws://127.0.0.1:" + port + "/client");
    sockets.push(socket);
    const id = ++counter.value;
    socket.send({ id, method, params, sessionId });
    const message = await socket.nextMessage();
    if (message.error) throw new Error(String((message.error as { message?: string }).message));
    return (message.result ?? {}) as Record<string, unknown>;
  };
}

describe("background.js extension script against the real relay", () => {
  it("translates targets, attach, console, exceptions, network filters and detail", async () => {
    const { extract, call } = await startHarness();

    const targets = await call("Target.getTargets");
    const infos = targets.targetInfos as Array<{ targetId: string }>;
    expect(infos.map((info) => info.targetId).sort()).toEqual(["TARGET-1", "TARGET-2"]);

    const attached = await call("Target.attachToTarget", { targetId: "TARGET-1", flatten: true });
    expect(attached.sessionId).toBe("TARGET-1");
    expect(extract.attachCalls).toContainEqual({ tabId: 11 });
    const enabledDomains = extract.calls.filter((entry) => entry.method.endsWith(".enable")).map((entry) => entry.method);
    expect(enabledDomains).toEqual(expect.arrayContaining(["Network.enable", "Log.enable", "Runtime.enable", "Page.enable"]));

    extract.emitDebuggerEvent(11, "Runtime.consoleAPICalled", { type: "log", args: [{ value: "hello-console" }] });
    extract.emitDebuggerEvent(11, "Runtime.exceptionThrown", {
      exceptionDetails: { exception: { description: "Error: boom-marker" } },
    });
    extract.emitDebuggerEvent(11, "Log.entryAdded", { entry: { level: "error", text: "Failed 404" } });
    const consoleResult = await call("Paperclip.getConsole", { limit: 10 }, "TARGET-1");
    const texts = (consoleResult.messages as Array<{ text: string }>).map((message) => message.text);
    expect(texts).toEqual(["hello-console", "Error: boom-marker", "Failed 404"]);

    extract.emitDebuggerEvent(11, "Network.requestWillBeSent", {
      requestId: "r1",
      request: { method: "POST", url: "https://example.test/api", headers: { "Content-Type": "application/json" }, postData: "{\"a\":1}" },
      type: "Fetch",
    });
    extract.emitDebuggerEvent(11, "Network.responseReceived", {
      requestId: "r1",
      response: { status: 200, statusText: "OK", mimeType: "application/json", headers: { "content-type": "application/json" } },
      type: "Fetch",
    });
    extract.emitDebuggerEvent(11, "Network.requestWillBeSent", {
      requestId: "r2",
      request: { method: "GET", url: "https://example.test/missing.json" },
      type: "Fetch",
    });
    extract.emitDebuggerEvent(11, "Network.responseReceived", {
      requestId: "r2",
      response: { status: 404, statusText: "Not Found", mimeType: "text/html", headers: {} },
      type: "Fetch",
    });
    extract.emitDebuggerEvent(11, "Network.requestWillBeSent", {
      requestId: "r3",
      request: { method: "GET", url: "https://blocked.test/x" },
      type: "Fetch",
    });
    extract.emitDebuggerEvent(11, "Network.loadingFailed", { requestId: "r3", errorText: "net::ERR_FAILED", type: "Fetch" });

    const slim = await call("Paperclip.getNetwork", { limit: 10 }, "TARGET-1");
    expect((slim.requests as unknown[]).length).toBe(3);
    expect(slim.inflight).toBe(0);
    expect(typeof slim.lastActivityAt).toBe("number");
    const firstSlim = (slim.requests as Array<Record<string, unknown>>)[0];
    expect(firstSlim.requestHeaders).toBeUndefined();

    const detail = await call("Paperclip.getNetwork", { limit: 10, detail: true }, "TARGET-1");
    const firstDetail = (detail.requests as Array<Record<string, unknown>>)[0];
    expect(firstDetail.postData).toBe("{\"a\":1}");
    expect((firstDetail.requestHeaders as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect((firstDetail.responseHeaders as Record<string, string>)["content-type"]).toBe("application/json");

    const failed = await call("Paperclip.getNetwork", { failedOnly: true, detail: true }, "TARGET-1");
    expect((failed.requests as Array<Record<string, unknown>>).map((entry) => entry.errorText)).toEqual(["net::ERR_FAILED"]);

    const filtered = await call("Paperclip.getNetwork", { urlContains: "missing" }, "TARGET-1");
    expect((filtered.requests as Array<Record<string, unknown>>).length).toBe(1);
  });

  it("auto-dismisses dialogs by default and accepts or dismisses them in manual mode", async () => {
    const { extract, call } = await startHarness();
    await call("Target.attachToTarget", { targetId: "TARGET-1", flatten: true });

    extract.emitDebuggerEvent(11, "Page.javascriptDialogOpening", {
      type: "alert",
      message: "hello dialog",
      url: "https://example.test/",
    });
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    const dismissCall = extract.calls.find((entry) => entry.method === "Page.handleJavaScriptDialog");
    expect(dismissCall?.params).toEqual({ accept: false });

    const status = await call("Paperclip.getDialog", {}, "TARGET-1");
    expect(status.autoDismiss).toBe(true);
    expect((status.lastDialog as { message: string }).message).toBe("hello dialog");
    expect((status.dialog as { pending: boolean }).pending).toBe(false);

    const manual = await call("Paperclip.setDialogAutoDismiss", { autoDismiss: false }, "TARGET-1");
    expect(manual.autoDismiss).toBe(false);

    extract.emitDebuggerEvent(11, "Page.javascriptDialogOpening", { type: "confirm", message: "sure?" });
    const pending = await call("Paperclip.getDialog", {}, "TARGET-1");
    expect((pending.dialog as { pending: boolean; type: string }).pending).toBe(true);
    const accepted = await call("Paperclip.handleDialog", { action: "accept" }, "TARGET-1");
    expect(accepted.handled).toBe("accept");
    const acceptCall = extract.calls.filter((entry) => entry.method === "Page.handleJavaScriptDialog").pop();
    expect(acceptCall?.params).toEqual({ accept: true });

    extract.emitDebuggerEvent(11, "Page.javascriptDialogOpening", { type: "prompt", message: "name?" });
    await call("Paperclip.handleDialog", { action: "accept", promptText: "hunter" }, "TARGET-1");
    const promptCall = extract.calls.filter((entry) => entry.method === "Page.handleJavaScriptDialog").pop();
    expect(promptCall?.params).toEqual({ accept: true, promptText: "hunter" });

    await expect(call("Paperclip.handleDialog", { action: "accept" }, "TARGET-1")).rejects.toThrow(
      /No JavaScript dialog is waiting/,
    );
  });

  it("reads all frame texts, activates tabs, creates and closes tabs", async () => {
    const { extract, call } = await startHarness();

    const frames = await call("Paperclip.getAllFramesText", {}, "TARGET-1");
    expect((frames.frames as Array<{ text: string }>).map((frame) => frame.text)).toEqual([
      "main frame text",
      "child frame text",
    ]);
    expect(extract.scriptTargets).toEqual([{ tabId: 11, allFrames: true }]);

    await call("Target.activateTarget", { targetId: "TARGET-2" });
    expect(extract.tabsUpdateCalls).toContainEqual([12, { active: true }]);
    expect(extract.windowsUpdateCalls).toContainEqual([1, { focused: true }]);

    const created = await call("Target.createTarget", { url: "about:blank" });
    expect(created.targetId).toBe("TARGET-50");
    expect(extract.tabsCreateCalls).toEqual([{ url: "about:blank", active: true }]);

    await call("Target.closeTarget", { targetId: "TARGET-50" });
    expect(extract.tabsRemoveCalls).toEqual([50]);
  });
});

