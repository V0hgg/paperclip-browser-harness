#!/usr/bin/env node
// Resilience and security E2E for the Paperclip Browser Bridge.
// Proves: /client without token -> 401, web-page and wrong-extension origins
// -> 403, and killing the relay is repaired by the next gateway call (the
// bridge auto-spawns a new relay, waits for the extension to reconnect).
//
//   node packages/browser-mcp-server/scripts/e2e-resilience.mjs

import { execSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const apiUrl = (process.env.PAPERCLIP_API_URL || "http://127.0.0.1:3100").replace(/\/$/, "");
const apiToken = process.env.PAPERCLIP_API_TOKEN || "";
const relayPort = Number(process.env.PAPERCLIP_BROWSER_RELAY_PORT) || 9333;
const tokenFile = process.env.PAPERCLIP_BROWSER_RELAY_TOKEN_FILE?.trim() || path.join(os.homedir(), ".paperclip", "browser-bridge-relay-token");
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function rawHandshake(requestPath, origin) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: relayPort });
    let data = "";
    socket.setTimeout(4000, () => {
      socket.destroy();
      reject(new Error("handshake timed out"));
    });
    socket.on("connect", () => {
      let request =
        "GET " + requestPath + " HTTP/1.1\r\nHost: 127.0.0.1:" + relayPort +
        "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n";
      if (origin) request += "Origin: " + origin + "\r\n";
      socket.write(request + "\r\n");
    });
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
      if (data.includes("\r\n\r\n") || data.includes("\r\n")) {
        socket.destroy();
        resolve(data.split("\r\n")[0]);
      }
    });
    socket.on("error", reject);
    socket.on("close", () => resolve(data.split("\r\n")[0]));
  });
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

async function api(method, route, body) {
  const headers = { accept: "application/json" };
  if (apiToken) headers.authorization = "Bearer " + apiToken;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(apiUrl + "/api" + route, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(method + " " + route + " -> HTTP " + response.status);
  return response.json();
}

function relayPids() {
  try {
    const out = execSync("pgrep -f 'browser-mcp-server/dist/relay.js' || true", { encoding: "utf8" });
    return out.split("\n").map((line) => Number(line.trim())).filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
}

async function main() {
  const results = [];
  const check = async (name, run) => {
    try {
      const detail = await run();
      results.push({ name, ok: true, detail: detail || "" });
    } catch (error) {
      results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
  };

  const before = await relayStatus();
  expect(before && before.extensionConnected, "relay or extension is not connected before the resilience test");

  await check("client without token is rejected (401)", async () => {
    const line = await rawHandshake("/client");
    expect(line.includes("401"), "expected 401, got: " + line);
    return line;
  });

  await check("web-page origin on /extension is rejected (403)", async () => {
    const line = await rawHandshake("/extension", "https://evil.example");
    expect(line.includes("403"), "expected 403, got: " + line);
    return line;
  });

  await check("wrong extension id on /extension is rejected (403)", async () => {
    const line = await rawHandshake("/extension", "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(line.includes("403"), "expected 403, got: " + line);
    return line;
  });

  const token = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, "utf8").trim() : "";
  await check("client with token is accepted (101)", async () => {
    expect(token.length >= 16, "token file missing or empty");
    const line = await rawHandshake("/client?token=" + encodeURIComponent(token));
    expect(line.includes("101"), "expected 101 with token, got: " + line);
    return line;
  });

  let recoveryMs = 0;
  await check("relay kill -> next gateway call auto-recovers", async () => {
    const pidsBefore = relayPids();
    expect(pidsBefore.length > 0, "no relay process found to kill");
    for (const pid of pidsBefore) process.kill(pid, "SIGTERM");
    await sleep(600);
    expect((await relayStatus()) === null, "relay still reachable after kill");

    const raw = await api("GET", "/companies");
    const companyId = process.env.PAPERCLIP_COMPANY_ID || (Array.isArray(raw) ? raw : raw?.companies || [])[0]?.id;
    const rawConnections = await api("GET", "/companies/" + companyId + "/tools/connections");
    let connectionId = process.env.PAPERCLIP_E2E_CONNECTION_ID || null;
    let bestCount = -1;
    for (const candidate of (rawConnections?.connections || []).filter(
      (entry) => typeof entry.config?.templateId === "string" && entry.config.templateId.includes("browser"),
    )) {
      try {
        const catalog = await api("GET", "/tool-connections/" + candidate.id + "/catalog");
        const count = (catalog?.catalog || []).length;
        if (count > bestCount) {
          bestCount = count;
          connectionId = candidate.id;
        }
      } catch {
        // Skip unreadable catalogs.
      }
    }
    let agentId = process.env.PAPERCLIP_E2E_AGENT_ID || null;
    if (!agentId) {
      const rawAgents = await api("GET", "/companies/" + companyId + "/agents");
      const agents = Array.isArray(rawAgents) ? rawAgents : rawAgents?.agents || [];
      agentId = (agents.find((candidate) => candidate.status !== "terminated") || agents[0])?.id;
    }
    expect(connectionId && agentId, "no browser connection or agent");

    const started = Date.now();
    const reply = await api("POST", "/tool-connections/" + connectionId + "/test-calls", {
      agentId,
      toolName: "browser_tabs",
      parameters: {},
    });
    recoveryMs = Date.now() - started;
    expect(!reply.error, "gateway call failed after relay kill: " + JSON.stringify(reply.error));
    const tabs = JSON.parse(String(reply.result.content)).tabs;
    expect(Array.isArray(tabs) && tabs.length > 0, "no tabs returned after recovery");
    expect(tabs.length > 0, "empty tab list");
    const statusAfter = await relayStatus();
    expect(statusAfter?.extensionConnected === true, "extension not reconnected after recovery");
    const pidsAfter = relayPids();
    expect(pidsAfter.length > 0 && !pidsAfter.some((pid) => pidsBefore.includes(pid)), "relay was not restarted as a new process");
    return "returned " + tabs.length + " tabs in " + recoveryMs + " ms; new relay pid " + pidsAfter[pidsAfter.length - 1];
  });

  let failed = 0;
  for (const result of results) {
    if (!result.ok) failed += 1;
    process.stdout.write("[" + (result.ok ? "PASS" : "FAIL") + "] " + result.name + (result.detail ? " - " + result.detail : "") + "\n");
  }
  process.stdout.write(failed === 0 ? "E2E resilience: all checks passed.\n" : "E2E resilience: " + failed + " check(s) failed.\n");
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((error) => {
  process.stderr.write("E2E resilience error: " + (error instanceof Error ? error.message : String(error)) + "\n");
  process.exit(1);
});

