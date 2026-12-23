import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectCdp, type CdpClient } from "./cdp.js";
import type { BrowserMcpConfig } from "./config.js";
import { DEFAULT_TOKEN_FILE, type RelayStatus } from "./relay.js";

/**
 * Connects the bridge to the Paperclip Chrome extension through the local
 * relay. The extension runs inside the user's own Chrome, so the agent drives
 * the tabs they already have open with the profile they are already signed
 * into, and no extra Chrome window is launched.
 */

function relayStatusUrl(port: number): string {
  return "http://127.0.0.1:" + port + "/status";
}

async function relayStatus(port: number): Promise<RelayStatus | null> {
  try {
    const response = await fetch(relayStatusUrl(port), { signal: AbortSignal.timeout(700) });
    if (!response.ok) return null;
    return (await response.json()) as RelayStatus;
  } catch {
    return null;
  }
}

function relayEntryPath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "relay.js");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

/** Starts the loopback relay in the background when it is not already running. */
async function startRelay(port: number): Promise<void> {
  const child = spawn(process.execPath, [relayEntryPath()], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, PAPERCLIP_BROWSER_RELAY_PORT: String(port) },
  });
  child.unref();
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    if (await relayStatus(port)) return;
    await delay(100);
  }
  throw new Error(
    "The Paperclip browser relay did not start on 127.0.0.1:" + port + ". Run " + relayEntryPath() + " manually to see the error.",
  );
}

export async function ensureRelay(port: number): Promise<RelayStatus> {
  const running = await relayStatus(port);
  if (running) return running;
  await startRelay(port);
  return (await relayStatus(port)) ?? { ok: true, extensionConnected: false, extensionVersion: null, extensions: 0, clients: 0 };
}

function readRelayToken(): string | null {
  const tokenFile = process.env.PAPERCLIP_BROWSER_RELAY_TOKEN_FILE?.trim() || DEFAULT_TOKEN_FILE;
  try {
    const token = fs.readFileSync(tokenFile, "utf8").trim();
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

/** Returns a CDP client whose calls the relay forwards to the Chrome extension. */
export async function connectExtensionBrowser(config: BrowserMcpConfig): Promise<CdpClient> {
  await ensureRelay(config.relayPort);
  const token = readRelayToken();
  const query = token ? "?token=" + encodeURIComponent(token) : "";
  return connectCdp("ws://127.0.0.1:" + config.relayPort + "/client" + query);
}

