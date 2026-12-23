import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { connectCdp, type CdpClient } from "./cdp.js";
import { chromeProfileDir, type BrowserMcpConfig } from "./config.js";
import { connectExtensionBrowser } from "./extension.js";
import {
  copyChromeProfile,
  profileCopyDir,
  resolveChromeProfile,
  type ChromeProfileInfo,
} from "./profiles.js";

/**
 * Chrome installations the bridge can drive. The bridge only launches its own
 * Chrome process; it never attaches to the browser the user is looking at,
 * because Chrome refuses remote debugging on its default data directory.
 */
const CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

export function resolveChromeExecutable(config: BrowserMcpConfig): string {
  const candidates = [config.chromePath, ...CHROME_CANDIDATES].filter(
    (candidate): candidate is string => Boolean(candidate),
  );
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    "Chrome was not found. Set PAPERCLIP_BROWSER_CHROME_PATH to the browser executable.",
  );
}

export interface DevToolsActivePort {
  port: number;
  browserPath: string;
}

/** Chrome writes this file into its user data directory once remote debugging listens. */
export function readDevToolsActivePort(profileDir: string): DevToolsActivePort | null {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(profileDir, "DevToolsActivePort"), "utf8");
  } catch {
    return null;
  }
  const [portLine, browserLine] = raw.split("\n");
  const port = Number(portLine?.trim());
  if (!Number.isInteger(port) || port <= 0) return null;
  return { port, browserPath: browserLine?.trim() ?? "" };
}

async function devToolsVersion(port: number): Promise<{ webSocketDebuggerUrl?: string } | null> {
  try {
    const response = await fetch("http://127.0.0.1:" + port + "/json/version", {
      signal: AbortSignal.timeout(1_500),
    });
    if (!response.ok) return null;
    return (await response.json()) as { webSocketDebuggerUrl?: string };
  } catch {
    return null;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function chromeArgs(
  config: BrowserMcpConfig,
  userDataDir: string,
  profileDirectoryName?: string,
): string[] {
  const args = [
    "--remote-debugging-port=0",
    "--user-data-dir=" + userDataDir,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    // Chrome 159 encrypts cookies with a key that is bound to the user data
    // directory once KeychainKeyProviderUserDataDirProtection is active. That
    // key is unavailable to the copied profile browsers the bridge launches,
    // so every copied cookie failed to decrypt and was dropped. Disabling the
    // feature keeps the keychain-backed v10 key, which the copied profile can
    // read, and the user's own sign-ins survive the copy.
    "--disable-features=KeychainKeyProviderUserDataDirProtection",
    "--window-size=1440,900",
  ];
  if (profileDirectoryName) args.push("--profile-directory=" + profileDirectoryName);
  if (config.headless) args.push("--headless=new");
  return args;
}

interface LaunchTarget {
  userDataDir: string;
  profileDirectoryName?: string;
}

/**
 * Turns a "profile not found" failure into an actionable message when the cause
 * is macOS blocking the Paperclip server from reading Chrome's data directory.
 */
function describeProfileLookupError(error: unknown, config: BrowserMcpConfig): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (/Available profiles: none/.test(message)) {
    return new Error(
      message +
        ". The Paperclip server could not read " +
        config.chromeUserDataDir +
        ". If Paperclip runs as a background service on macOS, allow its Node process under " +
        "System Settings > Privacy & Security > Files & Folders (App Data) or Full Disk Access, then retry.",
    );
  }
  return error instanceof Error ? error : new Error(message);
}

/**
 * Works out where Chrome should keep its data. With a user profile selected the
 * bridge boots from a copy of that real profile, so the agent sees the user's
 * own sign-ins, storage and settings without touching the live browser.
 */
function resolveLaunchTarget(config: BrowserMcpConfig): LaunchTarget {
  if (!config.profile) {
    const userDataDir = chromeProfileDir(config.stateDir);
    fs.mkdirSync(userDataDir, { recursive: true });
    return { userDataDir };
  }
  try {
    const profile: ChromeProfileInfo = resolveChromeProfile(config.chromeUserDataDir, config.profile);
    return {
      userDataDir: profileCopyDir(config.stateDir, profile),
      profileDirectoryName: profile.dir,
    };
  } catch (error) {
    throw describeProfileLookupError(error, config);
  }
}

async function waitForBrowserPort(
  config: BrowserMcpConfig,
  target: LaunchTarget,
  childExited: () => boolean,
): Promise<number> {
  const deadline = Date.now() + config.startupTimeoutMs;
  while (Date.now() < deadline) {
    const activePort = readDevToolsActivePort(target.userDataDir);
    if (activePort) {
      const version = await devToolsVersion(activePort.port);
      if (version?.webSocketDebuggerUrl) return activePort.port;
    }
    if (childExited()) break;
    await delay(150);
  }
  throw new Error(
    "Chrome did not start with a DevTools endpoint within " +
      config.startupTimeoutMs +
      " ms. Close any Paperclip browser window using the same profile and retry.",
  );
}

async function ensureChromePort(config: BrowserMcpConfig): Promise<number> {
  const target = resolveLaunchTarget(config);

  // Reuse the bridge's Chrome when it is already listening on this profile.
  const existing = readDevToolsActivePort(target.userDataDir);
  if (existing) {
    const version = await devToolsVersion(existing.port);
    if (version?.webSocketDebuggerUrl) return existing.port;
  }

  if (config.profile) {
    // Refresh the copy only when starting Chrome, so a running browser never
    // sees its files replaced underneath it.
    const profile = resolveChromeProfile(config.chromeUserDataDir, config.profile);
    copyChromeProfile(config.chromeUserDataDir, profile, config.stateDir);
  }

  const executable = resolveChromeExecutable(config);
  const child = spawn(
    executable,
    chromeArgs(config, target.userDataDir, target.profileDirectoryName),
    { detached: true, stdio: "ignore" },
  );
  let exited = false;
  child.on("exit", () => {
    exited = true;
  });
  child.on("error", () => {
    exited = true;
  });
  child.unref();
  return waitForBrowserPort(config, target, () => exited);
}

/** Start (or reuse) the Paperclip Chrome instance and connect to its browser endpoint. */
export async function ensureBrowser(config: BrowserMcpConfig): Promise<CdpClient> {
  fs.mkdirSync(config.stateDir, { recursive: true });
  if (config.extension) return connectExtensionBrowser(config);
  const port = await ensureChromePort(config);
  const version = await devToolsVersion(port);
  if (!version?.webSocketDebuggerUrl) {
    throw new Error("Chrome DevTools endpoint did not report a browser WebSocket URL");
  }
  return connectCdp(version.webSocketDebuggerUrl);
}
