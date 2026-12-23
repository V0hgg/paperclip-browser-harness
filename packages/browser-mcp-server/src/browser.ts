import fs from "node:fs";
import path from "node:path";
import { downloadDir, pdfDir, screenshotDir, tabStateDir, type BrowserMcpConfig } from "./config.js";
import type { CdpClient } from "./cdp.js";
import { buildSnapshot, type AxNode, type SnapshotEntry } from "./snapshot.js";

export interface BrowserTab {
  targetId: string;
  title: string;
  url: string;
  current: boolean;
}

interface ElementLocator {
  role: string;
  name: string;
  index: number;
}

interface TabStateFile {
  refs: Record<string, number>;
  /** Role/name/index of each ref, used to re-locate the element if its node is replaced. */
  locators?: Record<string, ElementLocator>;
  updatedAt: string;
}

interface TargetInfo {
  targetId: string;
  type: string;
  url: string;
  title: string;
}

interface BoxModel {
  model: { content: number[] };
}

interface KeyStroke {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
}

const KEY_STROKES: Record<string, KeyStroke> = {
  enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 },
  tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  end: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  space: { key: " ", code: "Space", windowsVirtualKeyCode: 32 },
};

const ALLOWED_URL = /^(https?:\/\/|about:blank)/i;

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

// Page text includes same-origin iframes: embedded apps render their content
// in a child document that the top document's innerText does not contain.
const PAGE_TEXT_EXPRESSION =
  "(() => {" +
  " const parts = [document.body ? document.body.innerText : ''];" +
  " for (const frame of document.querySelectorAll('iframe, frame')) {" +
  "  try { const doc = frame.contentDocument; if (doc && doc.body) parts.push(doc.body.innerText); } catch (error) {}" +
  " }" +
  " return parts.join('\\n');" +
  "})()";

const SELECT_FUNCTION = [
  "function (values) {",
  "  if (!(this instanceof HTMLSelectElement)) return { error: 'browser_select needs a <select> element; this ref is not one.' };",
  "  const wanted = values.map(String);",
  "  for (const option of this.options) {",
  "    if (wanted.includes(option.value) || wanted.includes(option.label) || wanted.includes(option.text.trim())) option.selected = true;",
  "  }",
  "  this.dispatchEvent(new Event('input', { bubbles: true }));",
  "  this.dispatchEvent(new Event('change', { bubbles: true }));",
  "  return { selected: Array.from(this.selectedOptions).map((option) => option.value) };",
  "}",
].join("\n");

export function normalizeUrl(input: string): string {
  const trimmed = input.trim();
  if (!ALLOWED_URL.test(trimmed)) {
    throw new Error(
      "browser_open only opens http, https and about:blank URLs. Received: " + trimmed,
    );
  }
  return trimmed;
}

/**
 * Tab and page operations on the Paperclip-owned Chrome. Every mutation is
 * persisted under the state directory because the stdio process is spawned
 * fresh for each tool call.
 */
export class BrowserSession {
  constructor(
    private readonly cdp: CdpClient,
    private readonly config: BrowserMcpConfig,
  ) {}

  private statePath(name: string): string {
    return path.join(this.config.stateDir, name);
  }

  private readCurrentTargetId(): string | null {
    try {
      const raw = fs.readFileSync(this.statePath("current-tab.json"), "utf8");
      const parsed = JSON.parse(raw) as { targetId?: unknown };
      return typeof parsed.targetId === "string" ? parsed.targetId : null;
    } catch {
      return null;
    }
  }

  private writeCurrentTargetId(targetId: string): void {
    fs.mkdirSync(this.config.stateDir, { recursive: true });
    fs.writeFileSync(
      this.statePath("current-tab.json"),
      JSON.stringify({ targetId }, null, 2) + "\n",
    );
  }

  private tabStatePath(targetId: string): string {
    return path.join(tabStateDir(this.config.stateDir), targetId + ".json");
  }

  private readTabState(targetId: string): TabStateFile | null {
    try {
      return JSON.parse(fs.readFileSync(this.tabStatePath(targetId), "utf8")) as TabStateFile;
    } catch {
      return null;
    }
  }

  private writeTabState(
    targetId: string,
    refs: Record<string, number>,
    locators: Record<string, ElementLocator>,
  ): void {
    fs.mkdirSync(tabStateDir(this.config.stateDir), { recursive: true });
    const state: TabStateFile = { refs, locators, updatedAt: new Date().toISOString() };
    fs.writeFileSync(this.tabStatePath(targetId), JSON.stringify(state, null, 2) + "\n");
  }

  async listTargets(): Promise<TargetInfo[]> {
    const result = await this.cdp.send<{ targetInfos: TargetInfo[] }>("Target.getTargets");
    return result.targetInfos.filter(
      (target) => target.type === "page" && !target.url.startsWith("devtools://"),
    );
  }

  async listTabs(): Promise<BrowserTab[]> {
    const current = this.readCurrentTargetId();
    const targets = await this.listTargets();
    return targets.map((target) => ({
      targetId: target.targetId,
      title: target.title,
      url: target.url,
      current: target.targetId === current,
    }));
  }

  async resolveTargetId(tabId?: string): Promise<string> {
    const targets = await this.listTargets();
    if (tabId) {
      const match = targets.find((target) => target.targetId === tabId);
      if (!match) {
        throw new Error("Unknown tab " + tabId + ". Call browser_tabs to list open tabs.");
      }
      return match.targetId;
    }
    const current = this.readCurrentTargetId();
    if (current && targets.some((target) => target.targetId === current)) return current;
    const fallback = targets[0];
    if (!fallback) {
      throw new Error("No browser tab is open. Call browser_open first.");
    }
    this.writeCurrentTargetId(fallback.targetId);
    return fallback.targetId;
  }

  async attach(targetId: string): Promise<string> {
    const result = await this.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    await this.cdp.send("Page.enable", {}, result.sessionId);
    await this.cdp.send("Runtime.enable", {}, result.sessionId);
    return result.sessionId;
  }

  async evaluate<T>(sessionId: string, expression: string): Promise<T | null> {
    const result = await this.cdp.send<{
      result?: { value?: unknown };
      exceptionDetails?: unknown;
    }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (result.exceptionDetails) return null;
    return (result.result?.value ?? null) as T | null;
  }

  private async pageInfo(
    sessionId: string,
  ): Promise<{ title: string; url: string }> {
    const title = await this.evaluate<string>(sessionId, "document.title");
    const url = await this.evaluate<string>(sessionId, "location.href");
    return { title: title ?? "", url: url ?? "" };
  }

  private async navigate(sessionId: string, url: string): Promise<void> {
    const loaded = this.cdp
      .waitForEvent("Page.loadEventFired", sessionId, this.config.actionTimeoutMs)
      .catch(() => null);
    const result = await this.cdp.send<{ errorText?: string }>(
      "Page.navigate",
      { url },
      sessionId,
    );
    if (result.errorText) {
      throw new Error("Chrome could not open " + url + ": " + result.errorText);
    }
    await Promise.race([loaded, this.waitForDocumentComplete(sessionId, this.config.actionTimeoutMs)]);
  }

  /**
   * Resolves once document.readyState is "complete". Chrome skips the load
   * event for same-document navigations such as #hash changes, so the bridge
   * also polls the document instead of relying on Page.loadEventFired alone.
   */
  private async waitForDocumentComplete(sessionId: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const state = await this.evaluate<string>(sessionId, "document.readyState");
      if (state === "complete") return;
      if (Date.now() >= deadline) return;
      await delay(150);
    }
  }

  async open(
    rawUrl: string,
    options: { newTab?: boolean; tabId?: string } = {},
  ): Promise<{ targetId: string; title: string; url: string }> {
    const url = normalizeUrl(rawUrl);
    let targetId: string;

    if (options.tabId) {
      targetId = await this.resolveTargetId(options.tabId);
    } else if (options.newTab === false) {
      targetId = await this.resolveTargetId();
    } else {
      const created = await this.cdp.send<{ targetId: string }>("Target.createTarget", {
        url: "about:blank",
      });
      targetId = created.targetId;
    }

    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    await this.navigate(sessionId, url);
    const info = await this.pageInfo(sessionId);
    return { targetId, ...info };
  }

  async snapshot(
    tabId?: string,
    options: { maxChars?: number } = {},
  ): Promise<{ targetId: string; title: string; url: string; text: string; entries: SnapshotEntry[]; truncated: boolean }> {
    const targetId = await this.resolveTargetId(tabId);
    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    await this.cdp.send("Accessibility.enable", {}, sessionId);
    const tree = await this.cdp.send<{ nodes: AxNode[] }>(
      "Accessibility.getFullAXTree",
      {},
      sessionId,
    );
    const snapshot = buildSnapshot(tree.nodes ?? [], { maxChars: options.maxChars });
    const refs: Record<string, number> = {};
    const locators: Record<string, ElementLocator> = {};
    for (const entry of snapshot.entries) {
      refs[entry.ref] = entry.backendNodeId;
      locators[entry.ref] = { role: entry.role, name: entry.name, index: entry.index };
    }
    this.writeTabState(targetId, refs, locators);
    const info = await this.pageInfo(sessionId);
    return { targetId, ...info, ...snapshot };
  }

  async pageText(
    tabId?: string,
    maxChars = 8_000,
  ): Promise<{ targetId: string; title: string; url: string; text: string; truncated: boolean }> {
    const targetId = await this.resolveTargetId(tabId);
    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    let text = (await this.evaluate<string>(sessionId, PAGE_TEXT_EXPRESSION)) ?? "";
    for (const frameText of await this.frameTexts(sessionId)) {
      if (!text.includes(frameText)) text = text.length > 0 ? text + "\n" + frameText : frameText;
    }
    const truncated = text.length > maxChars;
    const info = await this.pageInfo(sessionId);
    return {
      targetId,
      ...info,
      text: truncated ? text.slice(0, maxChars) + "\n... (text truncated)" : text,
      truncated,
    };
  }

  async screenshot(
    tabId?: string,
    options: { fullPage?: boolean } = {},
  ): Promise<{ targetId: string; path: string; data: string; width: number; height: number }> {
    const targetId = await this.resolveTargetId(tabId);
    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    const captured = await this.cdp.send<{ data: string }>(
      "Page.captureScreenshot",
      { format: "png", captureBeyondViewport: options.fullPage === true },
      sessionId,
    );
    fs.mkdirSync(screenshotDir(this.config.stateDir), { recursive: true });
    const file = path.join(
      screenshotDir(this.config.stateDir),
      new Date().toISOString().replace(/[:.]/g, "-") + "-" + targetId.slice(0, 8) + ".png",
    );
    const buffer = Buffer.from(captured.data, "base64");
    fs.writeFileSync(file, buffer);
    return { targetId, path: file, data: captured.data, width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }

  /**
   * DOM.describeNode still answers for a node that was replaced or removed, so
   * staleness is checked on the resolved object: a detached node reports
   * isConnected === false and must be re-located.
   */
  private async nodeStillExists(sessionId: string, backendNodeId: number): Promise<boolean> {
    try {
      await this.cdp.send("DOM.enable", {}, sessionId).catch(() => undefined);
      await this.cdp.send("Runtime.enable", {}, sessionId).catch(() => undefined);
      const resolved = await this.cdp.send<{ object?: { objectId?: string } }>(
        "DOM.resolveNode",
        { backendNodeId },
        sessionId,
      );
      const objectId = resolved.object?.objectId;
      if (!objectId) return false;
      const connected = await this.cdp.send<{ result?: { value?: unknown } }>(
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration: "function () { return this.isConnected === true; }",
          returnByValue: true,
        },
        sessionId,
      );
      return connected.result?.value === true;
    } catch {
      return false;
    }
  }

  /**
   * Resolves a snapshot ref to a backendNodeId. If the DOM was rebuilt and the
   * stored node id is stale, the element is found again in a fresh
   * accessibility tree by its role, name and occurrence index, and the stored
   * state is updated so later calls are fast.
   */
  private async resolveElementRef(sessionId: string, targetId: string, ref: string): Promise<number> {
    const state = this.readTabState(targetId);
    if (!state) {
      throw new Error("Unknown element ref " + ref + ". Take a fresh browser_snapshot before acting.");
    }
    const stored = state.refs[ref];
    if (typeof stored === "number" && (await this.nodeStillExists(sessionId, stored))) {
      return stored;
    }
    const locator = state.locators?.[ref];
    if (locator) {
      await this.cdp.send("Accessibility.enable", {}, sessionId).catch(() => undefined);
      const tree = await this.cdp.send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree", {}, sessionId);
      const fresh = buildSnapshot(tree.nodes ?? []);
      const sameName = fresh.entries.filter((entry) => entry.role === locator.role && entry.name === locator.name);
      const match = sameName[locator.index] ?? (sameName.length === 1 ? sameName[0] : undefined);
      if (match) {
        state.refs[ref] = match.backendNodeId;
        state.locators = state.locators ?? {};
        state.locators[ref] = { role: match.role, name: match.name, index: match.index };
        state.updatedAt = new Date().toISOString();
        fs.writeFileSync(this.tabStatePath(targetId), JSON.stringify(state, null, 2) + "\n");
        return match.backendNodeId;
      }
      throw new Error(
        "Element ref " + ref + " (" + locator.role + " " + JSON.stringify(locator.name) +
          ") is no longer on the page. Take a fresh browser_snapshot before acting.",
      );
    }
    throw new Error("Unknown element ref " + ref + ". Take a fresh browser_snapshot before acting.");
  }

  /**
   * Resolves an element from a snapshot ref or from a CSS selector. Selectors
   * let agents act on elements the snapshot does not list as interactive, for
   * example a div that only shows a menu on hover.
   */
  private async backendNodeIdFor(
    sessionId: string,
    targetId: string,
    target: { ref?: string; selector?: string },
  ): Promise<number> {
    if (target.ref) return this.resolveElementRef(sessionId, targetId, target.ref);
    if (target.selector) {
      const document = await this.cdp.send<{ root: { nodeId: number } }>(
        "DOM.getDocument",
        { depth: 0 },
        sessionId,
      );
      const query = await this.cdp.send<{ nodeId: number }>(
        "DOM.querySelector",
        { nodeId: document.root.nodeId, selector: target.selector },
        sessionId,
      );
      if (!query.nodeId) throw new Error("No element matches CSS selector " + target.selector);
      const described = await this.cdp.send<{ node: { backendNodeId?: number } }>(
        "DOM.describeNode",
        { nodeId: query.nodeId },
        sessionId,
      );
      if (typeof described.node?.backendNodeId !== "number") {
        throw new Error("Could not resolve CSS selector " + target.selector + " to a page element.");
      }
      return described.node.backendNodeId;
    }
    throw new Error("Give a ref from browser_snapshot or a CSS selector.");
  }

  private async clickBackendNode(sessionId: string, backendNodeId: number): Promise<void> {
    const point = await this.locateElement(sessionId, backendNodeId);
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y }, sessionId);
    await this.cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 },
      sessionId,
    );
    await this.cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 },
      sessionId,
    );
  }

  private async locateElement(sessionId: string, backendNodeId: number): Promise<{ x: number; y: number }> {
    await this.cdp.send("DOM.enable", {}, sessionId).catch(() => undefined);
    await this.cdp
      .send("DOM.scrollIntoViewIfNeeded", { backendNodeId }, sessionId)
      .catch(() => undefined);
    const box = await this.cdp.send<BoxModel>("DOM.getBoxModel", { backendNodeId }, sessionId);
    const quad = box.model.content;
    return {
      x: (quad[0] + quad[2] + quad[4] + quad[6]) / 4,
      y: (quad[1] + quad[3] + quad[5] + quad[7]) / 4,
    };
  }

  async click(
    target: string | { ref?: string; selector?: string },
    tabId?: string,
  ): Promise<{ targetId: string; ref: string; title: string; url: string }> {
    const wanted = typeof target === "string" ? { ref: target } : target;
    const label = wanted.ref ?? wanted.selector ?? "";
    const targetId = await this.resolveTargetId(tabId);
    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    const backendNodeId = await this.backendNodeIdFor(sessionId, targetId, wanted);
    await this.clickBackendNode(sessionId, backendNodeId);
    const info = await this.pageInfo(sessionId);
    return { targetId, ref: label, ...info };
  }

  async type(
    text: string,
    options: { ref?: string; selector?: string; submit?: boolean; tabId?: string } = {},
  ): Promise<{ targetId: string; typed: number; submitted: boolean }> {
    const targetId = await this.resolveTargetId(options.tabId);
    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    if (options.ref || options.selector) {
      const backendNodeId = await this.backendNodeIdFor(sessionId, targetId, {
        ref: options.ref,
        selector: options.selector,
      });
      await this.clickBackendNode(sessionId, backendNodeId);
    }
    await this.cdp.send("Input.insertText", { text }, sessionId);
    if (options.submit) await this.pressKeyOn(sessionId, "enter");
    return { targetId, typed: text.length, submitted: options.submit === true };
  }

  private async pressKeyOn(sessionId: string, key: string): Promise<void> {
    const stroke = KEY_STROKES[key.toLowerCase()];
    if (!stroke) {
      throw new Error(
        "Unsupported key " + key + ". Supported keys: " + Object.keys(KEY_STROKES).join(", "),
      );
    }
    await this.cdp.send(
      "Input.dispatchKeyEvent",
      {
        type: "keyDown",
        key: stroke.key,
        code: stroke.code,
        windowsVirtualKeyCode: stroke.windowsVirtualKeyCode,
        nativeVirtualKeyCode: stroke.windowsVirtualKeyCode,
      },
      sessionId,
    );
    await this.cdp.send(
      "Input.dispatchKeyEvent",
      {
        type: "keyUp",
        key: stroke.key,
        code: stroke.code,
        windowsVirtualKeyCode: stroke.windowsVirtualKeyCode,
        nativeVirtualKeyCode: stroke.windowsVirtualKeyCode,
      },
      sessionId,
    );
  }

  async pressKey(key: string, tabId?: string): Promise<{ targetId: string; key: string }> {
    const targetId = await this.resolveTargetId(tabId);
    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    await this.pressKeyOn(sessionId, key);
    return { targetId, key };
  }

  private async viewportSize(sessionId: string): Promise<{ width: number; height: number }> {
    try {
      const metrics = await this.cdp.send<{
        cssLayoutViewport?: { clientWidth: number; clientHeight: number };
        layoutViewport?: { clientWidth: number; clientHeight: number };
      }>("Page.getLayoutMetrics", {}, sessionId);
      const viewport = metrics.cssLayoutViewport ?? metrics.layoutViewport;
      if (viewport && viewport.clientWidth > 0 && viewport.clientHeight > 0) {
        return { width: viewport.clientWidth, height: viewport.clientHeight };
      }
    } catch {
      // Fall through to a common desktop viewport.
    }
    return { width: 1280, height: 800 };
  }

  /** Scrolls with a real mouse wheel event so nested scroll areas respond too. */
  async scroll(
    direction: "up" | "down" | "left" | "right",
    options: { amount?: number; tabId?: string } = {},
  ): Promise<{
    targetId: string;
    direction: string;
    amount: number;
    scroll: { x: number; y: number };
    title: string;
    url: string;
  }> {
    const targetId = await this.resolveTargetId(options.tabId);
    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    const viewport = await this.viewportSize(sessionId);
    const vertical = direction === "up" || direction === "down";
    const amount = options.amount ?? Math.round((vertical ? viewport.height : viewport.width) * 0.85);
    const deltaY = direction === "down" ? amount : direction === "up" ? -amount : 0;
    const deltaX = direction === "right" ? amount : direction === "left" ? -amount : 0;
    await this.cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mouseWheel", x: viewport.width / 2, y: viewport.height / 2, deltaX, deltaY },
      sessionId,
    );
    await delay(250);
    const position =
      (await this.evaluate<{ x: number; y: number }>(
        sessionId,
        "({ x: Math.round(window.scrollX), y: Math.round(window.scrollY) })",
      )) ?? { x: 0, y: 0 };
    const info = await this.pageInfo(sessionId);
    return { targetId, direction, amount, scroll: position, ...info };
  }

  async history(
    action: "back" | "forward" | "reload",
    tabId?: string,
  ): Promise<{ targetId: string; action: string; title: string; url: string }> {
    const targetId = await this.resolveTargetId(tabId);
    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    const before = await this.evaluate<string>(sessionId, "location.href");
    if (action === "reload") {
      await this.cdp.send("Page.reload", {}, sessionId);
      await delay(300);
    } else {
      const history = await this.cdp.send<{
        currentIndex: number;
        entries: Array<{ id: number }>;
      }>("Page.getNavigationHistory", {}, sessionId);
      const entry = history.entries?.[history.currentIndex + (action === "back" ? -1 : 1)];
      if (!entry) throw new Error("This tab has no " + action + " history entry.");
      await this.cdp.send("Page.navigateToHistoryEntry", { entryId: entry.id }, sessionId);
    }
    const deadline = Date.now() + this.config.actionTimeoutMs;
    for (;;) {
      const state = await this.evaluate<string>(sessionId, "document.readyState");
      const href = await this.evaluate<string>(sessionId, "location.href");
      if (state === "complete" && (action === "reload" || href !== before)) break;
      if (Date.now() >= deadline) break;
      await delay(150);
    }
    const info = await this.pageInfo(sessionId);
    return { targetId, action, ...info };
  }

  /**
   * Waits for text or a CSS selector to appear, or for a fixed delay. Useful
   * for single-page apps where content renders after the load event.
   */
  async wait(options: {
    text?: string;
    selector?: string;
    ms?: number;
    networkIdle?: boolean;
    timeoutMs?: number;
    tabId?: string;
  }): Promise<{ targetId: string; waitedMs: number; title: string; url: string }> {
    const targetId = await this.resolveTargetId(options.tabId);
    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    const started = Date.now();
    if (options.networkIdle && !options.text && !options.selector) {
      const idleTimeout = Math.min(options.timeoutMs ?? 10_000, 60_000);
      const deadline = Date.now() + idleTimeout;
      for (;;) {
        const snapshot = await this.cdp.send<{ inflight?: number; lastActivityAt?: number | null }>(
          "Paperclip.getNetwork",
          { limit: 1 },
          sessionId,
        );
        const inflight = snapshot.inflight ?? 0;
        const lastActivityAt = snapshot.lastActivityAt ?? 0;
        if (inflight === 0 && Date.now() - lastActivityAt >= 500) {
          const info = await this.pageInfo(sessionId);
          return { targetId, waitedMs: Date.now() - started, ...info };
        }
        if (Date.now() >= deadline) {
          const info = await this.pageInfo(sessionId);
          throw new Error(
            "Timed out after " + idleTimeout + " ms waiting for network idle on " + info.url +
              " (" + inflight + " request(s) still in flight)",
          );
        }
        await delay(150);
      }
    }
    if (options.ms && !options.text && !options.selector) {
      await delay(Math.min(options.ms, 60_000));
      const info = await this.pageInfo(sessionId);
      return { targetId, waitedMs: Date.now() - started, ...info };
    }
    const timeoutMs = Math.min(options.timeoutMs ?? 10_000, 60_000);
    const expression = options.selector
      ? "Boolean(document.querySelector(" + JSON.stringify(options.selector) + "))"
      : "(() => { const text = " +
        JSON.stringify(options.text ?? "") +
        "; const parts = [document.body ? document.body.innerText : ''];" +
        " for (const frame of document.querySelectorAll('iframe, frame')) {" +
        "  try { const doc = frame.contentDocument; if (doc && doc.body) parts.push(doc.body.innerText); } catch (error) {}" +
        " }" +
        " return parts.join('\\n').includes(text); })()";
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let found = await this.evaluate<boolean>(sessionId, expression);
      if (found !== true && options.text && !options.selector) {
        const frames = await this.frameTexts(sessionId);
        found = frames.some((frameText) => frameText.includes(options.text ?? ""));
      }
      if (found === true) {
        const info = await this.pageInfo(sessionId);
        return { targetId, waitedMs: Date.now() - started, ...info };
      }
      if (Date.now() >= deadline) {
        const info = await this.pageInfo(sessionId);
        throw new Error(
          "Timed out after " +
            timeoutMs +
            " ms waiting for " +
            (options.selector
              ? "selector " + options.selector
              : 'text "' + (options.text ?? "") + '"') +
            " on " +
            info.url,
        );
      }
      await delay(200);
    }
  }

  async hover(
    target: string | { ref?: string; selector?: string },
    tabId?: string,
  ): Promise<{ targetId: string; ref: string; title: string; url: string }> {
    const wanted = typeof target === "string" ? { ref: target } : target;
    const label = wanted.ref ?? wanted.selector ?? "";
    const targetId = await this.resolveTargetId(tabId);
    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    const backendNodeId = await this.backendNodeIdFor(sessionId, targetId, wanted);
    const point = await this.locateElement(sessionId, backendNodeId);
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y }, sessionId);
    const info = await this.pageInfo(sessionId);
    return { targetId, ref: label, ...info };
  }

  async select(
    target: string | { ref?: string; selector?: string },
    values: string[],
    tabId?: string,
  ): Promise<{ targetId: string; ref: string; selected: string[]; title: string; url: string }> {
    const wanted = typeof target === "string" ? { ref: target } : target;
    const label = wanted.ref ?? wanted.selector ?? "";
    const targetId = await this.resolveTargetId(tabId);
    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    const backendNodeId = await this.backendNodeIdFor(sessionId, targetId, wanted);
    await this.cdp.send("DOM.enable", {}, sessionId).catch(() => undefined);
    const resolved = await this.cdp.send<{ object?: { objectId?: string } }>(
      "DOM.resolveNode",
      { backendNodeId },
      sessionId,
    );
    const objectId = resolved.object?.objectId;
    if (!objectId) {
      throw new Error("Could not resolve " + label + " to a page element. Take a fresh browser_snapshot.");
    }
    const outcome = await this.cdp.send<{
      result?: { value?: { selected?: string[]; error?: string } };
      exceptionDetails?: { text?: string };
    }>(
      "Runtime.callFunctionOn",
      { objectId, functionDeclaration: SELECT_FUNCTION, arguments: [{ value: values }], returnByValue: true },
      sessionId,
    );
    if (outcome.exceptionDetails) {
      throw new Error("browser_select failed: " + (outcome.exceptionDetails.text ?? "script error"));
    }
    const value = outcome.result?.value;
    if (!value || value.error) {
      throw new Error(value?.error ?? "browser_select failed: the element is not a <select>.");
    }
    const info = await this.pageInfo(sessionId);
    return { targetId, ref: label, selected: value.selected ?? [], ...info };
  }

  /** Evaluates JavaScript in the page and returns its value. */
  async evaluateInPage(expression: string, tabId?: string): Promise<{ targetId: string; value: unknown }> {
    const targetId = await this.resolveTargetId(tabId);
    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    const outcome = await this.cdp.send<{
      result?: { value?: unknown; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      sessionId,
    );
    if (outcome.exceptionDetails) {
      throw new Error(
        "Page JavaScript error: " +
          (outcome.exceptionDetails.exception?.description ?? outcome.exceptionDetails.text ?? "unknown error"),
      );
    }
    return { targetId, value: outcome.result?.value ?? outcome.result?.description ?? null };
  }

  /** Recent console output and uncaught errors captured by the Chrome extension for this tab. */
  async consoleMessages(
    options: { tabId?: string; limit?: number; clear?: boolean } = {},
  ): Promise<{ targetId: string; messages: unknown[] }> {
    const targetId = await this.resolveTargetId(options.tabId);
    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    const result = await this.cdp.send<{ messages?: unknown[] }>(
      "Paperclip.getConsole",
      { limit: options.limit ?? 100, clear: options.clear === true },
      sessionId,
    );
    return { targetId, messages: result.messages ?? [] };
  }

  /** Recent network requests for this tab with status codes and failures. */
  async networkRequests(
    options: {
      tabId?: string;
      limit?: number;
      failedOnly?: boolean;
      clear?: boolean;
      urlContains?: string;
      detail?: boolean;
    } = {},
  ): Promise<{ targetId: string; requests: unknown[] }> {
    const targetId = await this.resolveTargetId(options.tabId);
    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    const result = await this.cdp.send<{ requests?: unknown[] }>(
      "Paperclip.getNetwork",
      {
        limit: options.limit ?? 100,
        failedOnly: options.failedOnly === true,
        clear: options.clear === true,
        urlContains: options.urlContains,
        detail: options.detail === true,
      },
      sessionId,
    );
    return { targetId, requests: result.requests ?? [] };
  }

  /**
   * Reads dialog state for a tab or controls it. Dialogs are auto-dismissed by
   * default and kept as lastDialog so they never block a tool call; switch to
   * manual mode to accept or dismiss a dialog yourself. This method attaches
   * without re-enabling Page/Runtime so it does not disturb an open dialog.
   */
  async dialog(
    options: { action?: "status" | "accept" | "dismiss" | "auto" | "manual"; promptText?: string; tabId?: string } = {},
  ): Promise<Record<string, unknown>> {
    const targetId = await this.resolveTargetId(options.tabId);
    this.writeCurrentTargetId(targetId);
    const attached = await this.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    const sessionId = attached.sessionId;
    const action = options.action ?? "status";
    if (action === "auto" || action === "manual") {
      const result = await this.cdp.send<{ autoDismiss?: boolean }>(
        "Paperclip.setDialogAutoDismiss",
        { autoDismiss: action === "auto" },
        sessionId,
      );
      return { targetId, autoDismiss: result.autoDismiss === true };
    }
    if (action === "status") {
      const status = await this.cdp.send<{ dialog?: unknown; lastDialog?: unknown; autoDismiss?: boolean }>(
        "Paperclip.getDialog",
        {},
        sessionId,
      );
      return {
        targetId,
        dialog: status.dialog ?? null,
        lastDialog: status.lastDialog ?? null,
        autoDismiss: status.autoDismiss !== false,
      };
    }
    const handled = await this.cdp.send<{ handled?: string }>(
      "Paperclip.handleDialog",
      { action, promptText: options.promptText },
      sessionId,
    );
    return { targetId, handled: handled.handled ?? action };
  }

  /** Sets files on a file input (snapshot ref or CSS selector) from paths on this computer. */
  async upload(
    files: string[],
    options: { ref?: string; selector?: string; tabId?: string } = {},
  ): Promise<{ targetId: string; files: string[]; title: string; url: string }> {
    for (const file of files) {
      if (!fs.existsSync(file)) {
        throw new Error("Upload file does not exist on the Paperclip host: " + file);
      }
    }
    const targetId = await this.resolveTargetId(options.tabId);
    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    const backendNodeId = await this.backendNodeIdFor(sessionId, targetId, {
      ref: options.ref,
      selector: options.selector,
    });
    await this.cdp.send("DOM.enable", {}, sessionId).catch(() => undefined);
    await this.cdp.send("DOM.setFileInputFiles", { files, backendNodeId }, sessionId);
    const info = await this.pageInfo(sessionId);
    return { targetId, files, ...info };
  }

  /** Brings a tab to the front of its Chrome window. */
  async activateTab(
    tabId?: string,
  ): Promise<{ targetId: string; activated: boolean; title: string; url: string }> {
    const targetId = await this.resolveTargetId(tabId);
    this.writeCurrentTargetId(targetId);
    await this.cdp.send("Target.activateTarget", { targetId });
    const sessionId = await this.attach(targetId);
    const info = await this.pageInfo(sessionId);
    return { targetId, activated: true, ...info };
  }

  private async frameTexts(sessionId: string): Promise<string[]> {
    try {
      const result = await this.cdp.send<{ frames?: Array<{ text?: string }> }>(
        "Paperclip.getAllFramesText",
        {},
        sessionId,
      );
      return (result.frames ?? [])
        .map((frame) => (frame.text ?? "").trim())
        .filter((text) => text.length > 0);
    } catch {
      return [];
    }
  }

  /** Performance counters and navigation timing for a tab. */
  async perf(tabId?: string): Promise<Record<string, unknown>> {
    const targetId = await this.resolveTargetId(tabId);
    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    await this.cdp.send("Performance.enable", {}, sessionId).catch(() => undefined);
    const result = await this.cdp.send<{ metrics?: Array<{ name: string; value: number }> }>(
      "Performance.getMetrics",
      {},
      sessionId,
    );
    const metrics: Record<string, number> = {};
    for (const metric of result.metrics ?? []) metrics[metric.name] = metric.value;
    const timing =
      (await this.evaluate<Record<string, unknown> | null>(
        sessionId,
        "(() => {" +
          " const out = {};" +
          " const navigation = performance.getEntriesByType('navigation')[0];" +
          " if (navigation) {" +
          "  out.domContentLoadedMs = Math.round(navigation.domContentLoadedEventEnd);" +
          "  out.loadMs = Math.round(navigation.loadEventEnd);" +
          "  out.ttfbMs = Math.round(navigation.responseStart);" +
          "  out.transferSize = navigation.transferSize;" +
          " }" +
          " for (const entry of performance.getEntriesByType('paint')) out[entry.name] = Math.round(entry.startTime);" +
          " out.domNodes = document.getElementsByTagName('*').length;" +
          " return out;" +
          "})()",
      )) ?? {};
    const info = await this.pageInfo(sessionId);
    return { targetId, metrics, timing, ...info };
  }

  /** Reads cookies for the current page or its local/session storage. */
  async storage(
    options: { kind?: "cookies" | "local" | "session"; clear?: boolean; tabId?: string } = {},
  ): Promise<Record<string, unknown>> {
    const kind = options.kind ?? "cookies";
    const targetId = await this.resolveTargetId(options.tabId);
    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    const info = await this.pageInfo(sessionId);
    if (kind === "cookies") {
      const list = await this.cdp.send<{ cookies?: Array<Record<string, unknown>> }>(
        "Network.getCookies",
        { urls: [info.url] },
        sessionId,
      );
      const cookies = (list.cookies ?? []).map((cookie) => ({
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path,
        expires: cookie.expires,
        httpOnly: cookie.httpOnly,
        secure: cookie.secure,
        sameSite: cookie.sameSite,
        session: cookie.session,
      }));
      return { targetId, kind, cookies, ...info };
    }
    const storageName = kind === "local" ? "localStorage" : "sessionStorage";
    const expression =
      "(() => { const store = window." +
      storageName +
      "; const entries = {}; for (let index = 0; index < store.length; index++) { const key = store.key(index); entries[key] = String(store.getItem(key) ?? '').slice(0, 500); }" +
      (options.clear ? " store.clear();" : "") +
      " return entries; })()";
    const entries = (await this.evaluate<Record<string, string>>(sessionId, expression)) ?? {};
    return { targetId, kind, entries, cleared: options.clear === true, ...info };
  }

  /** Drags the mouse from one element to another (both refs or CSS selectors). */
  async drag(
    options: {
      fromRef?: string;
      fromSelector?: string;
      toRef?: string;
      toSelector?: string;
      tabId?: string;
    },
  ): Promise<Record<string, unknown>> {
    if (!options.fromRef && !options.fromSelector) {
      throw new Error("browser_drag needs fromRef or fromSelector.");
    }
    if (!options.toRef && !options.toSelector) {
      throw new Error("browser_drag needs toRef or toSelector.");
    }
    const targetId = await this.resolveTargetId(options.tabId);
    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    const fromId = await this.backendNodeIdFor(sessionId, targetId, {
      ref: options.fromRef,
      selector: options.fromSelector,
    });
    const toId = await this.backendNodeIdFor(sessionId, targetId, {
      ref: options.toRef,
      selector: options.toSelector,
    });
    const fromBox = await this.cdp.send<BoxModel>("DOM.getBoxModel", { backendNodeId: fromId }, sessionId);
    const toBox = await this.cdp.send<BoxModel>("DOM.getBoxModel", { backendNodeId: toId }, sessionId);
    const quadCenter = (quad: number[]) => ({
      x: (quad[0] + quad[2] + quad[4] + quad[6]) / 4,
      y: (quad[1] + quad[3] + quad[5] + quad[7]) / 4,
    });
    const from = quadCenter(fromBox.model.content);
    const to = quadCenter(toBox.model.content);
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x, y: from.y }, sessionId);
    await this.cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, clickCount: 1 },
      sessionId,
    );
    const steps = 6;
    for (let step = 1; step <= steps; step++) {
      const x = from.x + ((to.x - from.x) * step) / steps;
      const y = from.y + ((to.y - from.y) * step) / steps;
      await this.cdp.send(
        "Input.dispatchMouseEvent",
        { type: "mouseMoved", x, y, button: "left", buttons: 1 },
        sessionId,
      );
      await delay(30);
    }
    await this.cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x: to.x, y: to.y, button: "left", buttons: 0, clickCount: 1 },
      sessionId,
    );
    const info = await this.pageInfo(sessionId);
    return { targetId, from, to, ...info };
  }

  /**
   * Lists recent files in the user's Chrome Downloads folder (downloads cannot
   * be redirected through chrome.debugger), optionally waiting for a file
   * whose name contains a substring.
   */
  async downloads(
    options: { contains?: string; waitMs?: number; maxAgeMs?: number; tabId?: string } = {},
  ): Promise<Record<string, unknown>> {
    const targetId = await this.resolveTargetId(options.tabId);
    this.writeCurrentTargetId(targetId);
    const directory = downloadDir(this.config.stateDir);
    const maxAgeMs = options.maxAgeMs ?? 600_000;
    const listFiles = () => {
      try {
        const oldestAllowed = Date.now() - maxAgeMs;
        return fs
          .readdirSync(directory)
          .filter((name) => !name.startsWith("."))
          .map((name) => {
            const stat = fs.statSync(path.join(directory, name));
            return {
              name,
              size: stat.size,
              mtimeMs: Math.round(stat.mtimeMs),
              partial: name.endsWith(".crdownload"),
            };
          })
          .filter((file) => file.mtimeMs >= oldestAllowed)
          .sort((left, right) => right.mtimeMs - left.mtimeMs);
      } catch {
        return [];
      }
    };
    const contains = options.contains ?? "";
    const matched = (files: Array<{ name: string; partial: boolean }>) =>
      files.filter((file) => !file.partial && file.name.includes(contains));
    const started = Date.now();
    let files = listFiles();
    if (options.waitMs && matched(files).length === 0) {
      const deadline = Date.now() + Math.min(options.waitMs, 60_000);
      while (Date.now() < deadline) {
        await delay(250);
        files = listFiles();
        if (matched(files).length > 0) break;
      }
    }
    return {
      targetId,
      directory,
      files,
      matched: matched(files),
      waitedMs: Date.now() - started,
      maxAgeMs,
    };
  }

  /** Prints the current page to PDF and saves it under <stateDir>/pdfs. */
  async pdf(options: { tabId?: string } = {}): Promise<Record<string, unknown>> {
    const targetId = await this.resolveTargetId(options.tabId);
    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    const printed = await this.cdp.send<{ data?: string }>(
      "Page.printToPDF",
      { printBackground: true, preferCSSPageSize: true },
      sessionId,
    );
    if (!printed.data) throw new Error("Chrome returned no PDF data for this page.");
    const buffer = Buffer.from(printed.data, "base64");
    const directory = pdfDir(this.config.stateDir);
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(
      directory,
      "page-" + new Date().toISOString().replace(/[:.]/g, "-") + "-" + targetId.slice(0, 8) + ".pdf",
    );
    fs.writeFileSync(file, buffer);
    const info = await this.pageInfo(sessionId);
    return { targetId, path: file, size: buffer.length, ...info };
  }

  async close(tabId?: string): Promise<{ targetId: string; closed: boolean }> {
    const targetId = await this.resolveTargetId(tabId);
    await this.cdp.send("Target.closeTarget", { targetId });
    try {
      fs.unlinkSync(this.tabStatePath(targetId));
    } catch {
      // The tab state file is best-effort cleanup.
    }
    const current = this.readCurrentTargetId();
    if (current === targetId) {
      const remaining = await this.listTargets();
      if (remaining[0]) this.writeCurrentTargetId(remaining[0].targetId);
    }
    return { targetId, closed: true };
  }
}
