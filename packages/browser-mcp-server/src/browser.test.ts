import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BrowserSession, normalizeUrl } from "./browser.js";
import type { BrowserMcpConfig } from "./config.js";
import type { CdpClient } from "./cdp.js";

interface RecordedCall {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

function pngBuffer(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

function fakeCdp(): { cdp: CdpClient; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const cdp: CdpClient = {
    async send<T>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
      calls.push({ method, params, sessionId });
      if (method === "Target.getTargets") {
        return {
          targetInfos: [
            { targetId: "tab-1", type: "page", url: "https://example.test/", title: "Example" },
          ],
        } as T;
      }
      if (method === "Target.attachToTarget") return { sessionId: "session-1" } as T;
      if (method === "Runtime.evaluate") {
        const expression = String(params.expression);
        if (expression === "document.title") return { result: { value: "Example" } } as T;
        if (expression === "location.href") return { result: { value: "https://example.test/" } } as T;
        if (expression.includes("innerText")) return { result: { value: "Page text body" } } as T;
        return { result: { value: null } } as T;
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { role: { value: "button" }, name: { value: "Save" }, backendDOMNodeId: 42 },
          ],
        } as T;
      }
      if (method === "DOM.getBoxModel") {
        return { model: { content: [10, 20, 30, 20, 30, 40, 10, 40] } } as T;
      }
      if (method === "Page.printToPDF") return { data: Buffer.from("%PDF-1.4 test").toString("base64") } as T;
      if (method === "Page.captureScreenshot") {
        return { data: pngBuffer(640, 480).toString("base64") } as T;
      }
      if (method === "Target.createTarget") return { targetId: "tab-2" } as T;
      return {} as T;
    },
    async waitForEvent() {
      return {};
    },
    close() {
      // The fake connection has nothing to release.
    },
  };
  return { cdp, calls };
}

const tempDirs: string[] = [];

function configForTempState(): BrowserMcpConfig {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-browser-test-"));
  tempDirs.push(stateDir);
  return {
    stateDir,
    chromePath: null,
    headless: true,
    startupTimeoutMs: 1_000,
    actionTimeoutMs: 1_000,
    desktopEnabled: false,
    profile: null,
    chromeUserDataDir: "",
    extension: false,
    relayPort: 9333,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("normalizeUrl", () => {
  it("accepts http, https and about:blank", () => {
    expect(normalizeUrl("https://example.test/path")).toBe("https://example.test/path");
    expect(normalizeUrl("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
    expect(normalizeUrl("about:blank")).toBe("about:blank");
  });

  it("rejects local file and script schemes", () => {
    expect(() => normalizeUrl("file:///etc/passwd")).toThrow(/only opens http, https/);
    expect(() => normalizeUrl("javascript:alert(1)")).toThrow(/only opens http, https/);
  });
});

describe("BrowserSession", () => {
  it("saves snapshot refs so a later process can click them", async () => {
    const config = configForTempState();
    const first = fakeCdp();
    const snapshot = await new BrowserSession(first.cdp, config).snapshot();
    expect(snapshot.text).toContain('e1 button "Save"');
    expect(snapshot.entries[0]).toMatchObject({ ref: "e1", backendNodeId: 42 });

    const second = fakeCdp();
    await new BrowserSession(second.cdp, config).click("e1");
    const mouse = second.calls.filter((call) => call.method === "Input.dispatchMouseEvent");
    expect(mouse.map((call) => [call.params.type, call.params.x, call.params.y])).toEqual([
      ["mouseMoved", 20, 30],
      ["mousePressed", 20, 30],
      ["mouseReleased", 20, 30],
    ]);
  });

  it("rejects a ref that is not in the latest snapshot", async () => {
    const config = configForTempState();
    const { cdp } = fakeCdp();
    await expect(new BrowserSession(cdp, config).click("e9")).rejects.toThrow(/Unknown element ref e9/);
  });

  it("opens a new tab and reports its size for screenshots", async () => {
    const config = configForTempState();
    const { cdp, calls } = fakeCdp();
    const session = new BrowserSession(cdp, config);
    const opened = await session.open("https://example.test/");
    expect(opened).toMatchObject({ targetId: "tab-2", title: "Example" });
    expect(calls.some((call) => call.method === "Page.navigate")).toBe(true);
    const shot = await session.screenshot();
    expect(shot).toMatchObject({ width: 640, height: 480 });
    expect(fs.existsSync(shot.path)).toBe(true);
  });

  it("re-resolves a stale ref by role and name after the DOM is rebuilt", async () => {
    const config = configForTempState();
    const { cdp: first } = fakeCdp();
    const snapshot = await new BrowserSession(first, config).snapshot();
    expect(snapshot.entries[0]).toMatchObject({ ref: "e1", role: "button", name: "Save", index: 0, backendNodeId: 42 });

    const calls: RecordedCall[] = [];
    const healed: CdpClient = {
      async send<T>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
        calls.push({ method, params, sessionId });
        if (method === "Target.getTargets") {
          return { targetInfos: [{ targetId: "tab-1", type: "page", url: "https://example.test/", title: "Example" }] } as T;
        }
        if (method === "Target.attachToTarget") return { sessionId: "session-1" } as T;
        if (method === "DOM.describeNode") throw new Error("No node with given id found");
        if (method === "Accessibility.getFullAXTree") {
          return { nodes: [{ role: { value: "button" }, name: { value: "Save" }, backendDOMNodeId: 77 }] } as T;
        }
        if (method === "DOM.getBoxModel") return { model: { content: [10, 20, 30, 20, 30, 40, 10, 40] } } as T;
        if (method === "Runtime.evaluate") {
          const expression = String(params.expression);
          if (expression === "document.title") return { result: { value: "Example" } } as T;
          if (expression === "location.href") return { result: { value: "https://example.test/" } } as T;
          return { result: { value: null } } as T;
        }
        return {} as T;
      },
      async waitForEvent() {
        return {};
      },
      close() {},
    };

    const result = await new BrowserSession(healed, config).click("e1");
    expect(result.ref).toBe("e1");
    expect(calls.find((call) => call.method === "DOM.getBoxModel")?.params.backendNodeId).toBe(77);
    expect(calls.some((call) => call.method === "Input.dispatchMouseEvent" && call.params.type === "mousePressed")).toBe(true);
    const state = JSON.parse(fs.readFileSync(path.join(config.stateDir, "tabs", "tab-1.json"), "utf8"));
    expect(state.refs.e1).toBe(77);
    expect(state.locators.e1).toEqual({ role: "button", name: "Save", index: 0 });
  });

  it("reports a clear error when a stale ref is really gone", async () => {
    const config = configForTempState();
    const { cdp: first } = fakeCdp();
    await new BrowserSession(first, config).snapshot();
    const calls: string[] = [];
    const gone: CdpClient = {
      async send<T>(method: string, _params: Record<string, unknown> = {}, _sessionId?: string): Promise<T> {
        calls.push(method);
        if (method === "Target.getTargets") {
          return { targetInfos: [{ targetId: "tab-1", type: "page", url: "https://example.test/", title: "Example" }] } as T;
        }
        if (method === "Target.attachToTarget") return { sessionId: "session-1" } as T;
        if (method === "DOM.describeNode") throw new Error("No node with given id found");
        if (method === "Accessibility.getFullAXTree") return { nodes: [] } as T;
        return {} as T;
      },
      async waitForEvent() {
        return {};
      },
      close() {},
    };
    await expect(new BrowserSession(gone, config).click("e1")).rejects.toThrow(/no longer on the page/);
  });

  it("lists recent files in the downloads directory and filters by name", async () => {
    const config = configForTempState();
    const downloadsDir = path.join(config.stateDir, "fake-downloads");
    fs.mkdirSync(downloadsDir, { recursive: true });
    fs.writeFileSync(path.join(downloadsDir, "report-2026.pdf"), "%PDF-1.4 sample");
    fs.writeFileSync(path.join(downloadsDir, "old-file.txt"), "old");
    const oldTime = new Date(Date.now() - 3 * 60 * 60 * 1000);
    fs.utimesSync(path.join(downloadsDir, "old-file.txt"), oldTime, oldTime);
    const previous = process.env.PAPERCLIP_BROWSER_DOWNLOAD_DIR;
    process.env.PAPERCLIP_BROWSER_DOWNLOAD_DIR = downloadsDir;
    try {
      const { cdp } = fakeCdp();
      const session = new BrowserSession(cdp, config);
      await session.snapshot();
      const listed = await session.downloads({ contains: "report" });
      expect((listed.matched as Array<{ name: string }>)[0].name).toBe("report-2026.pdf");
      expect(listed.directory).toBe(downloadsDir);
      const recent = (listed.files as Array<{ name: string }>).map((file) => file.name);
      expect(recent).toContain("report-2026.pdf");
      expect(recent).not.toContain("old-file.txt");
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_BROWSER_DOWNLOAD_DIR;
      else process.env.PAPERCLIP_BROWSER_DOWNLOAD_DIR = previous;
    }
  });

  it("prints the page to a PDF file", async () => {
    const config = configForTempState();
    const { cdp } = fakeCdp();
    const session = new BrowserSession(cdp, config);
    await session.snapshot();
    const printed = await session.pdf();
    const file = String(printed.path);
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readFileSync(file).subarray(0, 5).toString()).toBe("%PDF-");
    expect(printed.size).toBe(Buffer.byteLength("%PDF-1.4 test"));
  });
});
