import os from "node:os";
import path from "node:path";
import { defaultChromeUserDataDir } from "./profiles.js";
import { DEFAULT_RELAY_PORT } from "./relay.js";

/**
 * Operator-tunable settings for the Paperclip browser bridge. The bridge runs
 * as a supervised local stdio MCP server on the Paperclip host, so these come
 * from the connection's template command line or environment, never from the
 * agent.
 */
export interface BrowserMcpConfig {
  /** Directory that holds the Chrome profile copies, tab refs and screenshots. */
  stateDir: string;
  /** Explicit Chrome executable. When null the bridge searches the usual install paths. */
  chromePath: string | null;
  /** Run Chrome without a visible window. */
  headless: boolean;
  startupTimeoutMs: number;
  actionTimeoutMs: number;
  /** Desktop (screen capture and synthetic input) tools are macOS-only. */
  desktopEnabled: boolean;
  /**
   * The user's Chrome profile to boot from: a directory name ("Profile 2"), a
   * display name ("Hung") or the signed-in email. When null the bridge uses a
   * dedicated empty Paperclip profile.
   */
  profile: string | null;
  /** The user's Chrome user data directory that holds the real profiles. */
  chromeUserDataDir: string;
  /**
   * Drive the user's own Chrome through the Paperclip Chrome extension instead
   * of launching a separate Chrome from a copied profile. The extension lives
   * in the Chrome profile the user actually uses.
   */
  extension: boolean;
  /** Loopback port shared by the Chrome extension and this bridge. */
  relayPort: number;
}

export const DEFAULT_STARTUP_TIMEOUT_MS = 20_000;
export const DEFAULT_ACTION_TIMEOUT_MS = 20_000;

export function defaultStateDir(): string {
  return path.join(os.homedir(), ".paperclip", "browser-bridge");
}

export function chromeProfileDir(stateDir: string): string {
  return path.join(stateDir, "profile");
}

export function tabStateDir(stateDir: string): string {
  return path.join(stateDir, "tabs");
}

export function screenshotDir(stateDir: string): string {
  return path.join(stateDir, "screenshots");
}

/**
 * Where Chrome saves downloads. chrome.debugger cannot redirect downloads
 * (browser-level commands are rejected), so browser_downloads reads the real
 * Downloads folder with a recency filter. Override with PAPERCLIP_BROWSER_DOWNLOAD_DIR.
 */
export function downloadDir(_stateDir: string): string {
  return process.env.PAPERCLIP_BROWSER_DOWNLOAD_DIR?.trim() || path.join(os.homedir(), "Downloads");
}

/** Folder browser_pdf writes printed pages to. */
export function pdfDir(stateDir: string): string {
  return path.join(stateDir, "pdfs");
}

function parseBoolean(value: string | undefined): boolean {
  return value === "1" || value?.toLowerCase() === "true";
}

function parseTimeout(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parsePort(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 && parsed < 65536 ? parsed : fallback;
}

function argumentValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index >= 0 && index + 1 < argv.length) return argv[index + 1];
  const prefix = flag + "=";
  const inline = argv.find((argument) => argument.startsWith(prefix));
  return inline ? inline.slice(prefix.length) : undefined;
}

export function readConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv.slice(2),
): BrowserMcpConfig {
  const profile = argumentValue(argv, "--profile") ?? env.PAPERCLIP_BROWSER_PROFILE?.trim() ?? null;
  return {
    stateDir:
      (argumentValue(argv, "--state-dir") ?? env.PAPERCLIP_BROWSER_STATE_DIR?.trim()) ||
      defaultStateDir(),
    chromePath: env.PAPERCLIP_BROWSER_CHROME_PATH?.trim() || null,
    headless:
      argv.includes("--headless") || parseBoolean(env.PAPERCLIP_BROWSER_HEADLESS),
    startupTimeoutMs: parseTimeout(env.PAPERCLIP_BROWSER_STARTUP_TIMEOUT_MS, DEFAULT_STARTUP_TIMEOUT_MS),
    actionTimeoutMs: parseTimeout(env.PAPERCLIP_BROWSER_ACTION_TIMEOUT_MS, DEFAULT_ACTION_TIMEOUT_MS),
    desktopEnabled: !argv.includes("--no-desktop") && env.PAPERCLIP_BROWSER_DESKTOP !== "0",
    profile: profile && profile.length > 0 ? profile : null,
    chromeUserDataDir:
      env.PAPERCLIP_BROWSER_USER_DATA_DIR?.trim() || defaultChromeUserDataDir(),
    extension: argv.includes("--extension") || parseBoolean(env.PAPERCLIP_BROWSER_EXTENSION),
    relayPort: parsePort(env.PAPERCLIP_BROWSER_RELAY_PORT, DEFAULT_RELAY_PORT),
  };
}
