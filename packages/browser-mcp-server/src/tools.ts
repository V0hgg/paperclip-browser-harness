import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { BrowserSession } from "./browser.js";
import { ensureBrowser } from "./chrome.js";
import type { BrowserMcpConfig } from "./config.js";
import type { CdpClient } from "./cdp.js";
import { captureDesktop, clickDesktop, keyDesktop, typeDesktop } from "./desktop.js";

export type BrowserToolResult = CallToolResult;

export interface BrowserToolDefinition {
  name: string;
  description: string;
  schema: z.ZodObject;
  annotations: ToolAnnotations;
  execute: (input: Record<string, unknown>) => Promise<BrowserToolResult>;
}

export interface BrowserToolOptions {
  config: BrowserMcpConfig;
  /** Overridden in tests with a fake CDP connection. */
  connect?: (config: BrowserMcpConfig) => Promise<CdpClient>;
}

type ToolRisk = "read" | "write" | "destructive";

function annotationsFor(title: string, risk: ToolRisk, openWorld: boolean): ToolAnnotations {
  if (risk === "read") return { title, readOnlyHint: true, openWorldHint: openWorld };
  if (risk === "write") return { title, readOnlyHint: false, destructiveHint: false, openWorldHint: openWorld };
  return { title, readOnlyHint: false, destructiveHint: true, openWorldHint: openWorld };
}

function formatText(value: unknown): BrowserToolResult {
  return {
    content: [{
      type: "text",
      text: typeof value === "string" ? value : JSON.stringify(value, null, 2),
    }],
  };
}

function formatError(error: unknown): BrowserToolResult {
  return {
    isError: true,
    content: [{
      type: "text",
      text: error instanceof Error ? error.message : String(error),
    }],
  };
}

function formatImage(data: string, note: string): BrowserToolResult {
  return {
    content: [
      { type: "image", data, mimeType: "image/png" },
      { type: "text", text: note },
    ],
  };
}

function makeTool<TSchema extends z.ZodRawShape>(
  name: string,
  description: string,
  risk: ToolRisk,
  openWorld: boolean,
  schema: z.ZodObject<TSchema>,
  execute: (input: z.infer<typeof schema>) => Promise<BrowserToolResult>,
): BrowserToolDefinition {
  return {
    name,
    description,
    schema,
    annotations: annotationsFor(description, risk, openWorld),
    execute: async (input) => {
      try {
        const parsed = schema.parse(input);
        return await execute(parsed);
      } catch (error) {
        return formatError(error);
      }
    },
  };
}

export function createToolDefinitions(options: BrowserToolOptions): BrowserToolDefinition[] {
  const connect = options.connect ?? ensureBrowser;

  async function withBrowser<T>(run: (session: BrowserSession) => Promise<T>): Promise<T> {
    const cdp = await connect(options.config);
    try {
      return await run(new BrowserSession(cdp, options.config));
    } finally {
      cdp.close();
    }
  }

  const tabId = z.string().trim().min(1).optional();
  const ref = z.string().trim().min(1);

  const definitions: BrowserToolDefinition[] = [
    makeTool(
      "browser_tabs",
      "List the tabs open in the Paperclip Chrome browser.",
      "read",
      true,
      z.object({}),
      async () =>
        formatText({ tabs: await withBrowser((session) => session.listTabs()) }),
    ),
    makeTool(
      "browser_open",
      "Open an http(s) URL in the Paperclip Chrome browser and return a snapshot of the loaded page with element refs.",
      "write",
      true,
      z.object({
        url: z.string().trim().min(1),
        tabId: tabId,
        newTab: z.boolean().optional(),
        maxChars: z.number().int().positive().max(20000).optional(),
      }),
      async ({ url, tabId: targetTab, newTab, maxChars }) =>
        withBrowser(async (session) => {
          const opened = await session.open(url, { tabId: targetTab, newTab });
          const snapshot = await session.snapshot(opened.targetId, { maxChars });
          return formatText({
            targetId: snapshot.targetId,
            title: snapshot.title,
            url: snapshot.url,
            snapshot: snapshot.text,
          });
        }),
    ),
    makeTool(
      "browser_snapshot",
      "Read the current page as a numbered accessibility snapshot. Each interactive element gets a ref (e1, e2, ...) for browser_click and browser_type.",
      "read",
      true,
      z.object({
        tabId: tabId,
        maxChars: z.number().int().positive().max(20000).optional(),
      }),
      async ({ tabId: targetTab, maxChars }) =>
        withBrowser(async (session) => {
          const snapshot = await session.snapshot(targetTab, { maxChars });
          return formatText({
            targetId: snapshot.targetId,
            title: snapshot.title,
            url: snapshot.url,
            snapshot: snapshot.text,
          });
        }),
    ),
    makeTool(
      "browser_text",
      "Read the visible text of the current page, including content inside iframes (cross-origin frames when the extension allows it).",
      "read",
      true,
      z.object({
        tabId: tabId,
        maxChars: z.number().int().positive().max(40000).optional(),
      }),
      async ({ tabId: targetTab, maxChars }) =>
        withBrowser(async (session) => {
          const page = await session.pageText(targetTab, maxChars);
          return formatText(page);
        }),
    ),
    makeTool(
      "browser_screenshot",
      "Take a PNG screenshot of the current page and return the image plus the saved file path.",
      "read",
      true,
      z.object({
        tabId: tabId,
        fullPage: z.boolean().optional(),
      }),
      async ({ tabId: targetTab, fullPage }) =>
        withBrowser(async (session) => {
          const shot = await session.screenshot(targetTab, { fullPage });
          return formatImage(
            shot.data,
            "Screenshot saved to " + shot.path + " (" + shot.width + "x" + shot.height + ")",
          );
        }),
    ),
    makeTool(
      "browser_click",
      "Click an element of the current page. Give a snapshot ref (e1, e2, ...) or a CSS selector. Take a fresh browser_snapshot after the page changes.",
      "write",
      true,
      z.object({ ref: ref.optional(), selector: z.string().trim().min(1).optional(), tabId: tabId }),
      async ({ ref: elementRef, selector, tabId: targetTab }) =>
        withBrowser(async (session) => formatText(await session.click({ ref: elementRef, selector }, targetTab))),
    ),
    makeTool(
      "browser_type",
      "Type text into the current page. With a ref or CSS selector, focuses that element first; submit presses Enter afterwards.",
      "write",
      true,
      z.object({
        text: z.string().min(1),
        ref: ref.optional(),
        selector: z.string().trim().min(1).optional(),
        submit: z.boolean().optional(),
        tabId: tabId,
      }),
      async ({ text, ref: elementRef, selector, submit, tabId: targetTab }) =>
        withBrowser(async (session) =>
          formatText(await session.type(text, { ref: elementRef, selector, submit, tabId: targetTab })),
        ),
    ),
    makeTool(
      "browser_key",
      "Press a key in the current page: enter, tab, escape, backspace, delete, arrowup, arrowdown, arrowleft, arrowright, home, end, pageup, pagedown, space.",
      "write",
      true,
      z.object({ key: z.string().trim().min(1), tabId: tabId }),
      async ({ key, tabId: targetTab }) =>
        withBrowser(async (session) => formatText(await session.pressKey(key, targetTab))),
    ),
    makeTool(
      "browser_close",
      "Close a tab in the Paperclip Chrome browser.",
      "destructive",
      true,
      z.object({ tabId: tabId }),
      async ({ tabId: targetTab }) =>
        withBrowser(async (session) => formatText(await session.close(targetTab))),
    ),
    makeTool(
      "browser_scroll",
      "Scroll the page with the mouse wheel. direction is up, down, left or right; amount is pixels (default about 85% of the viewport). Returns the new scroll position.",
      "write",
      true,
      z.object({
        direction: z.enum(["up", "down", "left", "right"]),
        amount: z.number().int().positive().max(20000).optional(),
        tabId: tabId,
      }),
      async ({ direction, amount, tabId: targetTab }) =>
        withBrowser(async (session) => formatText(await session.scroll(direction, { amount, tabId: targetTab }))),
    ),
    makeTool(
      "browser_history",
      "Move through the tab history: action is back, forward or reload. Returns the resulting title and URL.",
      "write",
      true,
      z.object({
        action: z.enum(["back", "forward", "reload"]),
        tabId: tabId,
      }),
      async ({ action, tabId: targetTab }) =>
        withBrowser(async (session) => formatText(await session.history(action, targetTab))),
    ),
    makeTool(
      "browser_wait",
      "Wait until text or a CSS selector appears on the page, until network activity goes idle (networkIdle=true: no request in flight for 500 ms), or for a fixed number of milliseconds. Use after actions that trigger loading or rendering in single-page apps. Give text, selector, networkIdle or ms; timeoutMs defaults to 10000.",
      "read",
      true,
      z.object({
        text: z.string().min(1).optional(),
        selector: z.string().min(1).optional(),
        ms: z.number().int().positive().max(60000).optional(),
        networkIdle: z.boolean().optional(),
        timeoutMs: z.number().int().positive().max(60000).optional(),
        tabId: tabId,
      }),
      async ({ text, selector, ms, networkIdle, timeoutMs, tabId: targetTab }) =>
        withBrowser(async (session) =>
          formatText(await session.wait({ text, selector, ms, networkIdle, timeoutMs, tabId: targetTab })),
        ),
    ),
    makeTool(
      "browser_hover",
      "Move the mouse over an element by snapshot ref (e1, e2, ...) or CSS selector to reveal menus or tooltips. Take a fresh browser_snapshot afterwards if the page changed.",
      "write",
      true,
      z.object({ ref: ref.optional(), selector: z.string().trim().min(1).optional(), tabId: tabId }),
      async ({ ref: elementRef, selector, tabId: targetTab }) =>
        withBrowser(async (session) => formatText(await session.hover({ ref: elementRef, selector }, targetTab))),
    ),
    makeTool(
      "browser_select",
      "Choose one or more options in a <select> element by snapshot ref or CSS selector. values match an option value, label or visible text. Returns the selected option values.",
      "write",
      true,
      z.object({ ref: ref.optional(), selector: z.string().trim().min(1).optional(), values: z.array(z.string().min(1)).min(1), tabId: tabId }),
      async ({ ref: elementRef, selector, values, tabId: targetTab }) =>
        withBrowser(async (session) => formatText(await session.select({ ref: elementRef, selector }, values, targetTab))),
    ),
    makeTool(
      "browser_eval",
      "Evaluate a JavaScript expression in the page and return its value. Use for page state checks that the snapshot does not show; prefer browser_snapshot for normal reading and clicking.",
      "write",
      true,
      z.object({ expression: z.string().min(1), tabId: tabId }),
      async ({ expression, tabId: targetTab }) =>
        withBrowser(async (session) => formatText(await session.evaluateInPage(expression, targetTab))),
    ),
    makeTool(
      "browser_console",
      "Read recent console messages and uncaught errors for the tab, captured since the bridge attached to it. clear=true empties the buffer afterwards.",
      "read",
      true,
      z.object({
        tabId: tabId,
        limit: z.number().int().positive().max(200).optional(),
        clear: z.boolean().optional(),
      }),
      async ({ tabId: targetTab, limit, clear }) =>
        withBrowser(async (session) => formatText(await session.consoleMessages({ tabId: targetTab, limit, clear }))),
    ),
    makeTool(
      "browser_network",
      "Read recent network requests for the tab with method, URL, status, type and failure text. failedOnly=true lists only failed requests; urlContains filters by URL substring; detail=true adds request and response headers and postData. clear=true empties the buffer afterwards.",
      "read",
      true,
      z.object({
        tabId: tabId,
        limit: z.number().int().positive().max(200).optional(),
        failedOnly: z.boolean().optional(),
        urlContains: z.string().min(1).optional(),
        detail: z.boolean().optional(),
        clear: z.boolean().optional(),
      }),
      async ({ tabId: targetTab, limit, failedOnly, urlContains, detail, clear }) =>
        withBrowser(async (session) =>
          formatText(await session.networkRequests({ tabId: targetTab, limit, failedOnly, urlContains, detail, clear })),
        ),
    ),
    makeTool(
      "browser_dialog",
      "JavaScript alert, confirm and prompt dialogs. Dialogs are auto-dismissed by default so they never block tools; status shows the last one (type, message). Switch with action manual to keep dialogs open, then accept or dismiss them (promptText fills a prompt) or action auto to restore auto-dismiss.",
      "write",
      true,
      z.object({
        action: z.enum(["status", "accept", "dismiss", "auto", "manual"]).optional(),
        promptText: z.string().optional(),
        tabId: tabId,
      }),
      async ({ action, promptText, tabId: targetTab }) =>
        withBrowser(async (session) => formatText(await session.dialog({ action, promptText, tabId: targetTab }))),
    ),
    makeTool(
      "browser_upload",
      "Set files on a file input (snapshot ref or CSS selector). files are absolute paths on the Paperclip host computer.",
      "write",
      true,
      z.object({
        files: z.array(z.string().min(1)).min(1),
        ref: ref.optional(),
        selector: z.string().trim().min(1).optional(),
        tabId: tabId,
      }),
      async ({ files, ref: elementRef, selector, tabId: targetTab }) =>
        withBrowser(async (session) => formatText(await session.upload(files, { ref: elementRef, selector, tabId: targetTab }))),
    ),
    makeTool(
      "browser_activate",
      "Bring a tab to the front of its Chrome window so the user can see it.",
      "write",
      true,
      z.object({ tabId: tabId }),
      async ({ tabId: targetTab }) =>
        withBrowser(async (session) => formatText(await session.activateTab(targetTab))),
    ),
    makeTool(
      "browser_perf",
      "Read performance data for the tab: Chrome counters (JSHeapUsedSize, Nodes, Documents, LayoutCount, RecalcStyleCount, LayoutDuration, RecalcStyleDuration, ScriptDuration, TaskDuration, JSEventListeners, ...) plus navigation timing (ttfbMs, domContentLoadedMs, loadMs, first-paint, domNodes).",
      "read",
      true,
      z.object({ tabId: tabId }),
      async ({ tabId: targetTab }) =>
        withBrowser(async (session) => formatText(await session.perf(targetTab))),
    ),
    makeTool(
      "browser_storage",
      "Read cookies for the current page, or its localStorage / sessionStorage entries. kind defaults to cookies. clear=true empties local or session storage afterwards (cookies are read-only). Values can contain session data; treat them as sensitive.",
      "write",
      true,
      z.object({
        kind: z.enum(["cookies", "local", "session"]).optional(),
        clear: z.boolean().optional(),
        tabId: tabId,
      }),
      async ({ kind, clear, tabId: targetTab }) =>
        withBrowser(async (session) => formatText(await session.storage({ kind, clear, tabId: targetTab }))),
    ),
    makeTool(
      "browser_drag",
      "Drag the mouse from one element to another. Give fromRef/fromSelector and toRef/toSelector; both elements should be visible in the viewport (scroll first if needed).",
      "write",
      true,
      z.object({
        fromRef: ref.optional(),
        fromSelector: z.string().trim().min(1).optional(),
        toRef: ref.optional(),
        toSelector: z.string().trim().min(1).optional(),
        tabId: tabId,
      }),
      async ({ fromRef, fromSelector, toRef, toSelector, tabId: targetTab }) =>
        withBrowser(async (session) =>
          formatText(await session.drag({ fromRef, fromSelector, toRef, toSelector, tabId: targetTab })),
        ),
    ),
    makeTool(
      "browser_downloads",
      "List files recently saved to this computer's Chrome Downloads folder (name, size, mtime). Chrome does not let the bridge redirect downloads, so files land in the normal Downloads folder; only files newer than maxAgeMs (default 10 minutes) are returned. contains filters by filename substring; waitMs polls up to that many milliseconds for a matching finished file.",
      "read",
      true,
      z.object({
        contains: z.string().min(1).optional(),
        waitMs: z.number().int().positive().max(60000).optional(),
        maxAgeMs: z.number().int().positive().max(86400000).optional(),
        tabId: tabId,
      }),
      async ({ contains, waitMs, maxAgeMs, tabId: targetTab }) =>
        withBrowser(async (session) => formatText(await session.downloads({ contains, waitMs, maxAgeMs, tabId: targetTab }))),
    ),
    makeTool(
      "browser_pdf",
      "Print the current page to a PDF file saved under the bridge pdf folder. Returns the file path, size, title and URL.",
      "read",
      true,
      z.object({ tabId: tabId }),
      async ({ tabId: targetTab }) =>
        withBrowser(async (session) => formatText(await session.pdf({ tabId: targetTab }))),
    ),
    makeTool(
      "desktop_screenshot",
      "Capture the macOS desktop screen as a PNG image and return it with the saved file path.",
      "read",
      true,
      z.object({}),
      async () => {
        requireDesktop(options.config);
        const shot = await captureDesktop(options.config);
        return formatImage(
          shot.data,
          "Desktop screenshot saved to " + shot.path + " (" + shot.width + "x" + shot.height + ")",
        );
      },
    ),
    makeTool(
      "desktop_click",
      "Click at screen coordinates on the macOS desktop. Requires Accessibility permission for the Paperclip server process.",
      "write",
      true,
      z.object({
        x: z.number().int().nonnegative(),
        y: z.number().int().nonnegative(),
      }),
      async ({ x, y }) => {
        requireDesktop(options.config);
        await clickDesktop(x, y);
        return formatText({ clicked: { x, y } });
      },
    ),
    makeTool(
      "desktop_type",
      "Type text into the focused application on the macOS desktop. Requires Accessibility permission for the Paperclip server process.",
      "write",
      true,
      z.object({ text: z.string().min(1) }),
      async ({ text }) => {
        requireDesktop(options.config);
        await typeDesktop(text);
        return formatText({ typed: text.length });
      },
    ),
    makeTool(
      "desktop_key",
      "Press a key in the focused application on the macOS desktop: enter, tab, escape, backspace, delete, arrowup, arrowdown, arrowleft, arrowright, space, home, end, pageup, pagedown.",
      "write",
      true,
      z.object({ key: z.string().trim().min(1) }),
      async ({ key }) => {
        requireDesktop(options.config);
        await keyDesktop(key);
        return formatText({ pressed: key });
      },
    ),
  ];

  return definitions;
}

function requireDesktop(config: BrowserMcpConfig): void {
  if (!config.desktopEnabled) throw new Error("Desktop tools are disabled for this connection.");
}
