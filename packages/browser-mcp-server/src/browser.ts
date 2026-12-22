import fs from "node:fs";
import path from "node:path";
import { tabStateDir, screenshotDir, type BrowserMcpConfig } from "./config.js";
import type { CdpClient } from "./cdp.js";
import { buildSnapshot, type AxNode, type SnapshotEntry } from "./snapshot.js";

export interface BrowserTab {
  targetId: string;
  title: string;
  url: string;
  current: boolean;
}

interface TabStateFile {
  refs: Record<string, number>;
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

  private writeTabState(targetId: string, refs: Record<string, number>): void {
    fs.mkdirSync(tabStateDir(this.config.stateDir), { recursive: true });
    const state: TabStateFile = { refs, updatedAt: new Date().toISOString() };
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
    await loaded;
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
    for (const entry of snapshot.entries) refs[entry.ref] = entry.backendNodeId;
    this.writeTabState(targetId, refs);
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
    const text = (await this.evaluate<string>(sessionId, "document.body ? document.body.innerText : ''")) ?? "";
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

  private async resolveRef(targetId: string, ref: string): Promise<number> {
    const state = this.readTabState(targetId);
    const backendNodeId = state?.refs[ref];
    if (typeof backendNodeId !== "number") {
      throw new Error(
        "Unknown element ref " + ref + ". Take a fresh browser_snapshot before acting.",
      );
    }
    return backendNodeId;
  }

  private async clickBackendNode(sessionId: string, backendNodeId: number): Promise<void> {
    await this.cdp.send("DOM.enable", {}, sessionId).catch(() => undefined);
    await this.cdp
      .send("DOM.scrollIntoViewIfNeeded", { backendNodeId }, sessionId)
      .catch(() => undefined);
    const box = await this.cdp.send<BoxModel>("DOM.getBoxModel", { backendNodeId }, sessionId);
    const quad = box.model.content;
    const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
    const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sessionId);
    await this.cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x, y, button: "left", clickCount: 1 },
      sessionId,
    );
    await this.cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x, y, button: "left", clickCount: 1 },
      sessionId,
    );
  }

  async click(
    ref: string,
    tabId?: string,
  ): Promise<{ targetId: string; ref: string; title: string; url: string }> {
    const targetId = await this.resolveTargetId(tabId);
    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    const backendNodeId = await this.resolveRef(targetId, ref);
    await this.clickBackendNode(sessionId, backendNodeId);
    const info = await this.pageInfo(sessionId);
    return { targetId, ref, ...info };
  }

  async type(
    text: string,
    options: { ref?: string; submit?: boolean; tabId?: string } = {},
  ): Promise<{ targetId: string; typed: number; submitted: boolean }> {
    const targetId = await this.resolveTargetId(options.tabId);
    this.writeCurrentTargetId(targetId);
    const sessionId = await this.attach(targetId);
    if (options.ref) {
      const backendNodeId = await this.resolveRef(targetId, options.ref);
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
