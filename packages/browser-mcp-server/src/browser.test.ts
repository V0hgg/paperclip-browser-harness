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
        if (expression.startsWith("document.body")) return { result: { value: "Page text body" } } as T;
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
});
