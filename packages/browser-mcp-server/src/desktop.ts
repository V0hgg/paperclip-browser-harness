import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { screenshotDir, type BrowserMcpConfig } from "./config.js";

const run = promisify(execFile);

const MAC_SCREENSHOT = "/usr/sbin/screencapture";
const MAC_OSASCRIPT = "/usr/bin/osascript";

const KEY_CODES: Record<string, number> = {
  enter: 36,
  tab: 48,
  escape: 53,
  backspace: 51,
  delete: 117,
  arrowup: 126,
  arrowdown: 125,
  arrowleft: 123,
  arrowright: 124,
  space: 49,
  home: 115,
  end: 119,
  pageup: 116,
  pagedown: 121,
};

export function assertDesktopSupported(): void {
  if (process.platform !== "darwin") {
    throw new Error("Desktop computer-use tools are currently supported on macOS only.");
  }
}

function permissionHint(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (/assistive access|not allowed|1743|1002/i.test(message)) {
    return new Error(
      "macOS blocked synthetic input. Grant Accessibility permission to the process running the Paperclip server " +
        "(System Settings > Privacy & Security > Accessibility), then retry. Details: " +
        message,
    );
  }
  return error instanceof Error ? error : new Error(message);
}

export async function captureDesktop(
  config: BrowserMcpConfig,
): Promise<{ path: string; data: string; width: number; height: number }> {
  assertDesktopSupported();
  fs.mkdirSync(screenshotDir(config.stateDir), { recursive: true });
  const file = path.join(
    screenshotDir(config.stateDir),
    new Date().toISOString().replace(/[:.]/g, "-") + "-desktop.png",
  );
  try {
    await run(MAC_SCREENSHOT, ["-x", "-t", "png", file], { timeout: 15_000 });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      "Screen capture failed. Grant Screen Recording permission to the process running the Paperclip server " +
        "(System Settings > Privacy & Security > Screen Recording), then retry. Details: " +
        message,
    );
  }
  const buffer = fs.readFileSync(file);
  return {
    path: file,
    data: buffer.toString("base64"),
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

export async function clickDesktop(x: number, y: number): Promise<void> {
  assertDesktopSupported();
  const script = 'tell application "System Events" to click at {' + Math.round(x) + ", " + Math.round(y) + "}";
  try {
    await run(MAC_OSASCRIPT, ["-e", script], { timeout: 15_000 });
  } catch (error) {
    throw permissionHint(error);
  }
}

export async function typeDesktop(text: string): Promise<void> {
  assertDesktopSupported();
  try {
    await run(
      MAC_OSASCRIPT,
      [
        "-e",
        "on run argv",
        "-e",
        'tell application "System Events" to keystroke (item 1 of argv)',
        "-e",
        "end run",
        text,
      ],
      { timeout: 15_000 },
    );
  } catch (error) {
    throw permissionHint(error);
  }
}

export async function keyDesktop(key: string): Promise<void> {
  assertDesktopSupported();
  const code = KEY_CODES[key.toLowerCase()];
  if (code === undefined) {
    throw new Error(
      "Unsupported desktop key " + key + ". Supported keys: " + Object.keys(KEY_CODES).join(", "),
    );
  }
  try {
    await run(
      MAC_OSASCRIPT,
      ["-e", 'tell application "System Events" to key code ' + code],
      { timeout: 15_000 },
    );
  } catch (error) {
    throw permissionHint(error);
  }
}
