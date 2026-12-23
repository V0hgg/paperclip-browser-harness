#!/usr/bin/env node
// Paperclip Browser Bridge - install and doctor helper.
//
//   node packages/browser-mcp-server/scripts/browser-bridge.mjs doctor
//   node packages/browser-mcp-server/scripts/browser-bridge.mjs install
//
// Environment:
//   PAPERCLIP_API_URL       Paperclip server URL (default http://127.0.0.1:3100)
//   PAPERCLIP_API_TOKEN     Bearer token when the instance is authenticated
//   PAPERCLIP_COMPANY_ID    Company to install into (default: first company)
//   PAPERCLIP_BROWSER_RELAY_PORT  Relay port (default 9333)
//   PAPERCLIP_BROWSER_CONNECTION_NAME  Connection name to create/find

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(scriptDir, "..");
const extensionDir = path.join(pkgDir, "chrome-extension");
const distDir = path.join(pkgDir, "dist");
const stdioEntry = path.join(distDir, "stdio.js");
const relayEntry = path.join(distDir, "relay.js");
const apiUrl = (process.env.PAPERCLIP_API_URL || "http://127.0.0.1:3100").replace(/\/$/, "");
const apiToken = process.env.PAPERCLIP_API_TOKEN || "";
const relayPort = Number(process.env.PAPERCLIP_BROWSER_RELAY_PORT) || 9333;
const defaultConnectionName = "Paperclip Browser (Chrome extension)";
const connectionName = process.env.PAPERCLIP_BROWSER_CONNECTION_NAME || defaultConnectionName;
const defaultNamespace = "browserext";
const minNode = [24, 11, 0];

function print(line) {
  process.stdout.write(line + "\n");
}

function readManifest() {
  return JSON.parse(fs.readFileSync(path.join(extensionDir, "manifest.json"), "utf8"));
}

function extensionIdFromKey(keyBase64) {
  const digest = crypto.createHash("sha256").update(Buffer.from(keyBase64, "base64")).digest("hex").slice(0, 32);
  let id = "";
  for (const ch of digest) id += String.fromCharCode(97 + parseInt(ch, 16));
  return id;
}

function nodeAtLeast(values) {
  const current = process.versions.node.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    if ((current[index] || 0) > values[index]) return true;
    if ((current[index] || 0) < values[index]) return false;
  }
  return true;
}

function tokenFilePath() {
  return process.env.PAPERCLIP_BROWSER_RELAY_TOKEN_FILE?.trim() || path.join(os.homedir(), ".paperclip", "browser-bridge-relay-token");
}

async function api(method, route, body) {
  const headers = { accept: "application/json" };
  if (apiToken) headers.authorization = "Bearer " + apiToken;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(apiUrl + "/api" + route, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  if (!response.ok) {
    const detail = typeof parsed === "string" ? parsed : JSON.stringify(parsed);
    throw new Error(method + " " + route + " -> HTTP " + response.status + " " + String(detail).slice(0, 300));
  }
  return parsed;
}

async function relayStatus() {
  try {
    const response = await fetch("http://127.0.0.1:" + relayPort + "/status", { signal: AbortSignal.timeout(900) });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

function ensureBuild() {
  if (fs.existsSync(stdioEntry) && fs.existsSync(relayEntry)) return { ok: true, built: false };
  const localTsc = path.join(pkgDir, "node_modules", ".bin", "tsc");
  let result;
  if (fs.existsSync(localTsc)) {
    result = spawnSync(localTsc, ["-p", "."], { cwd: pkgDir, encoding: "utf8" });
  } else {
    result = spawnSync("pnpm", ["--filter", "@paperclipai/browser-mcp-server", "build"], { cwd: repoRoot(), encoding: "utf8" });
  }
  const ok = fs.existsSync(stdioEntry) && fs.existsSync(relayEntry);
  return { ok, built: true, stderr: (result.stderr || "").slice(0, 500) };
}

function repoRoot() {
  let dir = pkgDir;
  for (let depth = 0; depth < 6; depth++) {
    if (fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) return dir;
    dir = path.dirname(dir);
  }
  return path.resolve(pkgDir, "..", "..");
}

async function ensureRelay() {
  const running = await relayStatus();
  if (running) return running;
  if (!fs.existsSync(relayEntry)) throw new Error("Relay is not built: " + relayEntry);
  const child = spawn(process.execPath, [relayEntry], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, PAPERCLIP_BROWSER_RELAY_PORT: String(relayPort) },
  });
  child.unref();
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const status = await relayStatus();
    if (status) return status;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error("Relay did not start on 127.0.0.1:" + relayPort);
}

function probeTools() {
  return new Promise((resolveTools, rejectTools) => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-bridge-probe-"));
    const child = spawn(process.execPath, [stdioEntry, "--extension", "--state-dir", stateDir], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    let buffer = "";
    let initialized = false;
    const timer = setTimeout(() => {
      child.kill();
      rejectTools(new Error("tools/list probe timed out"));
    }, 10000);
    const finish = (tools) => {
      clearTimeout(timer);
      child.kill();
      try {
        fs.rmSync(stateDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of the probe state directory.
      }
      resolveTools(tools);
    };
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === 1 && !initialized) {
          initialized = true;
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
        } else if (message.id === 2) {
          finish(message.result?.tools || []);
        }
      }
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      rejectTools(error);
    });
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "browser-bridge-installer", version: "1.0" } },
      }) + "\n",
    );
  });
}

async function resolveCompany() {
  if (process.env.PAPERCLIP_COMPANY_ID) return process.env.PAPERCLIP_COMPANY_ID;
  const raw = await api("GET", "/companies");
  const companies = Array.isArray(raw) ? raw : raw?.companies || [];
  if (companies.length === 0) throw new Error("No companies found at " + apiUrl + ". Start Paperclip and onboard a company first.");
  if (companies.length > 1) {
    print("Multiple companies found; using " + companies[0].name + " (" + companies[0].id + "). Set PAPERCLIP_COMPANY_ID to choose another.");
  }
  return companies[0].id;
}

function templateTools(tools) {
  return tools.map((tool) => ({
    name: tool.name,
    title: tool.title ?? null,
    description: tool.description ?? null,
    inputSchema: tool.inputSchema ?? null,
    annotations: tool.annotations ?? null,
  }));
}

async function commandInstall() {
  const build = ensureBuild();
  if (!build.ok) throw new Error("Build failed. Run: pnpm --filter @paperclipai/browser-mcp-server build\n" + (build.stderr || ""));
  if (build.built) print("Built packages/browser-mcp-server.");

  const companyId = await resolveCompany();
  const status = await ensureRelay();
  print("Relay: 127.0.0.1:" + relayPort + " | extensionConnected=" + status.extensionConnected + " | version=" + (status.extensionVersion || "none"));

  const tools = await probeTools();
  if (tools.length === 0) throw new Error("The browser bridge returned no tools from tools/list.");
  const templateId = "local.browser-bridge-extension";
  const templatesRaw = await api("GET", "/companies/" + companyId + "/tools/stdio-templates");
  const templates = templatesRaw?.templates || [];
  const existingTemplate = templates.find((template) => template.templateId === templateId);
  const existingNames = (existingTemplate?.tools || []).map((tool) => tool.name).sort().join(",");
  const wantedNames = tools.map((tool) => tool.name).sort().join(",");
  if (!existingTemplate) {
    await api("POST", "/companies/" + companyId + "/tools/stdio-templates", {
      templateId,
      name: "Paperclip Browser Bridge (Chrome extension)",
      description: "Drives the user's own Chrome through the Paperclip Browser Bridge extension. Installed by scripts/browser-bridge.mjs.",
      command: process.execPath,
      args: [stdioEntry, "--extension", "--state-dir", path.join(os.homedir(), ".paperclip", "browser-bridge")],
      envKeys: [],
      tools: templateTools(tools),
    });
    print("Created stdio template " + templateId + " with " + tools.length + " tools.");
  } else if (existingNames !== wantedNames) {
    print("Template " + templateId + " exists with an older tool list; reusing it. Create a new template id or delete the old one to refresh the schema.");
  } else {
    print("Stdio template " + templateId + " already present (" + tools.length + " tools).");
  }

  const connectionsRaw = await api("GET", "/companies/" + companyId + "/tools/connections");
  const connections = connectionsRaw?.connections || [];
  let connection = connections.find(
    (candidate) => candidate.name === connectionName && candidate.config?.templateId === templateId,
  );
  if (!connection) {
    const config = { templateId, agentAccessConfigured: true, paperclipPeerToolNamespace: defaultNamespace };
    const created = await api("POST", "/companies/" + companyId + "/tools/connections", {
      name: connectionName,
      transport: "local_stdio",
      authKind: "none",
      config,
      transportConfig: config,
    });
    connection = created?.connection || created;
    print("Created tool connection " + connection.id + " (" + connectionName + ").");
  } else {
    print("Tool connection already present (" + connection.id + ").");
  }
  const connectionId = connection.id;

  await api("PUT", "/tool-connections/" + connectionId + "/installs", {
    installs: [{ targetType: "company", targetId: companyId }],
  });
  try {
    await api("POST", "/tool-connections/" + connectionId + "/catalog/refresh", {});
  } catch (error) {
    print("Warning: catalog refresh failed: " + error.message);
  }
  let toolCount = 0;
  try {
    const catalog = await api("GET", "/tool-connections/" + connectionId + "/catalog");
    toolCount = (catalog?.catalog || []).length;
  } catch {
    toolCount = 0;
  }
  print("Installed: company=" + companyId + " connection=" + connectionId + " catalogTools=" + toolCount);
  print("Chrome extension folder: " + extensionDir);
  print("Next: chrome://extensions > Developer mode > Load unpacked > select that folder. Then run: browser-bridge.mjs doctor");
  if (!status.extensionConnected) {
    print("Note: the Chrome extension is not connected yet; after loading it, the relay reconnects within a few seconds.");
  }
}

async function commandDoctor() {
  const results = [];
  const record = (ok, message, warn) => results.push({ ok, message, warn: Boolean(warn) });
  const manifest = (() => {
    try {
      return readManifest();
    } catch {
      return null;
    }
  })();

  record(nodeAtLeast(minNode), "Node " + process.versions.node + " (needs >= " + minNode.join(".") + ")");
  record(fs.existsSync(stdioEntry) && fs.existsSync(relayEntry), "Built dist/ (stdio.js, relay.js)" + (fs.existsSync(stdioEntry) ? "" : " - run: pnpm --filter @paperclipai/browser-mcp-server build"));
  record(Boolean(manifest), "Chrome extension manifest readable at " + extensionDir);
  if (manifest) {
    const manifestId = manifest.key ? extensionIdFromKey(manifest.key) : null;
    let relayExtensionId = null;
    try {
      const relayModule = await import(pathToFileURL(relayEntry).href);
      relayExtensionId = relayModule.EXTENSION_ID || null;
    } catch {
      relayExtensionId = null;
    }
    record(
      Boolean(manifestId) && manifestId === relayExtensionId,
      "Extension ID pinned in manifest (" + (manifestId || "missing key") + ") matches relay (" + (relayExtensionId || "unknown") + ")",
    );
  }
  const tokenFile = tokenFilePath();
  let tokenModeOk = false;
  try {
    const stat = fs.statSync(tokenFile);
    tokenModeOk = (stat.mode & 0o077) === 0;
  } catch {
    tokenModeOk = false;
  }
  record(tokenModeOk, "Relay token file " + tokenFile + " exists with 0600 permissions");

  const status = await relayStatus();
  record(Boolean(status), "Relay reachable on 127.0.0.1:" + relayPort);
  if (status) {
    record(Boolean(status.extensionConnected), "Chrome extension connected (connected=" + status.extensionConnected + ", version=" + (status.extensionVersion || "none") + ", extensions=" + status.extensions + ")");
    if (manifest && status.extensionVersion) {
      const sameVersion = status.extensionVersion === manifest.version;
      record(
        sameVersion,
        sameVersion
          ? "Extension version " + status.extensionVersion + " matches manifest " + manifest.version
          : "Extension version " + status.extensionVersion + " differs from manifest " + manifest.version + " - reload the extension in chrome://extensions",
        true,
      );
    }
  }

  let companyId = null;
  try {
    companyId = await resolveCompany();
    record(true, "Paperclip API reachable at " + apiUrl + " (company " + companyId + ")");
  } catch (error) {
    record(false, "Paperclip API at " + apiUrl + ": " + error.message);
  }
  if (companyId) {
    try {
      const connectionsRaw = await api("GET", "/companies/" + companyId + "/tools/connections");
      const connections = connectionsRaw?.connections || [];
      const candidates = connections.filter(
        (candidate) =>
          typeof candidate.config?.templateId === "string" &&
          (candidate.config.templateId.includes("browser") || candidate.name === connectionName),
      );
      let connection = null;
      let connectionToolCount = 0;
      for (const candidate of candidates) {
        try {
          const catalog = await api("GET", "/tool-connections/" + candidate.id + "/catalog");
          const count = (catalog?.catalog || []).length;
          if (count > connectionToolCount) {
            connection = candidate;
            connectionToolCount = count;
          }
        } catch {
          // Skip connections whose catalog cannot be read.
        }
      }
      record(
        Boolean(connection),
        connection
          ? "Browser connection found: " + connection.name + " (" + connection.id + ", template " + connection.config.templateId + ", " + connectionToolCount + " tools)"
          : "No browser connection found - run: browser-bridge.mjs install",
      );
      if (connection) {
        record(connectionToolCount >= 20, "Catalog lists " + connectionToolCount + " browser tools");
      }
    } catch (error) {
      record(false, "Could not list tool connections: " + error.message);
    }
  }

  let failed = 0;
  for (const result of results) {
    const label = result.ok ? "PASS" : result.warn ? "WARN" : "FAIL";
    if (!result.ok && !result.warn) failed += 1;
    print("[" + label + "] " + result.message);
  }
  print(failed === 0 ? "Doctor: no failures." : "Doctor: " + failed + " check(s) failed.");
  return failed === 0 ? 0 : 1;
}

async function main() {
  const command = process.argv[2] || "doctor";
  if (command === "install") {
    await commandInstall();
  } else if (command === "doctor") {
    const code = await commandDoctor();
    process.exitCode = code;
  } else {
    print("Usage: browser-bridge.mjs <install|doctor>");
    process.exitCode = 2;
  }
}

main().catch((error) => {
  process.stderr.write("Error: " + (error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
});

