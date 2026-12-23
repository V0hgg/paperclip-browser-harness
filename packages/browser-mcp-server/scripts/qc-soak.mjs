#!/usr/bin/env node
// Quality-control soak for the Paperclip Browser Bridge: runs a mixed workload
// of read-only browser tools through the Paperclip gateway and reports latency
// (p50 / p95 / max), error rate and stability.
//
//   node packages/browser-mcp-server/scripts/qc-soak.mjs
//
// Environment: PAPERCLIP_API_URL, PAPERCLIP_API_TOKEN, PAPERCLIP_COMPANY_ID,
// PAPERCLIP_E2E_CONNECTION_ID, PAPERCLIP_E2E_AGENT_ID, QC_ITERATIONS (default 10),
// QC_P95_MS (default 3000), QC_MAX_MS (default 8000).

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(scriptDir, "e2e-fixture");
const apiUrl = (process.env.PAPERCLIP_API_URL || "http://127.0.0.1:3100").replace(/\/$/, "");
const apiToken = process.env.PAPERCLIP_API_TOKEN || "";
const portA = Number(process.env.E2E_PORT) || 8765;
const portB = Number(process.env.E2E_CROSS_PORT) || 8766;
const pageUrl = "http://127.0.0.1:" + portA + "/";
const iterations = Math.max(1, Number(process.env.QC_ITERATIONS) || 10);
const p95Limit = Number(process.env.QC_P95_MS) || 3000;
const maxLimit = Number(process.env.QC_MAX_MS) || 8000;
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

function startStatic(port) {
  return new Promise((resolveServer) => {
    const server = http.createServer((request, response) => {
      const requestPath = decodeURIComponent((request.url || "/").split("?")[0]);
      const relative = requestPath === "/" ? "index.html" : requestPath.replace(/^\/+/, "");
      const file = path.join(fixtureDir, relative);
      if (requestPath === "/missing.json" || !file.startsWith(fixtureDir) || !fs.existsSync(file)) {
        response.writeHead(404, { "content-type": "text/html" });
        response.end("Not found");
        return;
      }
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(fs.readFileSync(file));
    });
    server.listen(port, "127.0.0.1", () => resolveServer(server));
  });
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

function percentile(sorted, fraction) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
  return sorted[index];
}

async function main() {
  const serverA = await startStatic(portA);
  const serverB = await startStatic(portB);
  const samples = new Map();
  let targetId = null;
  let totalCalls = 0;
  let totalErrors = 0;

  let companyId = process.env.PAPERCLIP_COMPANY_ID || null;
  let connectionId = process.env.PAPERCLIP_E2E_CONNECTION_ID || null;
  let agentId = process.env.PAPERCLIP_E2E_AGENT_ID || null;
  let connectionName = "";
  const call = async (tool, parameters) => {
    const started = Date.now();
    let ok = false;
    let error = "";
    let raw = null;
    try {
      raw = await api("POST", "/tool-connections/" + connectionId + "/test-calls", {
        agentId,
        toolName: tool,
        parameters: parameters || {},
      });
      if (raw.error) error = String(raw.error.message || JSON.stringify(raw.error));
      else ok = true;
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    }
    const elapsed = Date.now() - started;
    totalCalls += 1;
    if (!ok) totalErrors += 1;
    if (!samples.has(tool)) samples.set(tool, { latencies: [], errors: 0 });
    const entry = samples.get(tool);
    entry.latencies.push(elapsed);
    if (!ok) entry.errors += 1;
    if (!ok) process.stdout.write("  error: " + tool + " -> " + error.slice(0, 120) + "\n");
    return { ok, elapsed, raw: ok ? raw : null };
  };

  try {
    if (!companyId) {
      const raw = await api("GET", "/companies");
      companyId = (Array.isArray(raw) ? raw : raw?.companies || [])[0]?.id;
    }
    if (!connectionId) {
      const raw = await api("GET", "/companies/" + companyId + "/tools/connections");
      const candidates = (raw?.connections || []).filter(
        (candidate) => typeof candidate.config?.templateId === "string" && candidate.config.templateId.includes("browser"),
      );
      let bestCount = -1;
      for (const candidate of candidates) {
        try {
          const catalog = await api("GET", "/tool-connections/" + candidate.id + "/catalog");
          const count = (catalog?.catalog || []).length;
          if (count > bestCount) {
            bestCount = count;
            connectionId = candidate.id;
            connectionName = candidate.name;
          }
        } catch {
          // Skip unreadable catalogs.
        }
      }
    }
    if (!agentId) {
      const raw = await api("GET", "/companies/" + companyId + "/agents");
      const agents = Array.isArray(raw) ? raw : raw?.agents || [];
      agentId = (agents.find((candidate) => candidate.status !== "terminated") || agents[0])?.id;
    }
    if (!connectionId || !agentId) throw new Error("No browser connection or agent found; run browser-bridge.mjs install first");
    process.stdout.write("QC soak: connection=" + (connectionName || connectionId) + " iterations=" + iterations + "\n");

    const opened = await call("browser_open", { url: pageUrl, newTab: true });
    if (!opened.ok || !opened.raw?.result?.content) throw new Error("could not open the fixture page");
    targetId = JSON.parse(String(opened.raw.result.content)).targetId;
    await sleep(900);

    for (let index = 0; index < iterations; index++) {
      await call("browser_eval", { expression: "document.title" });
      await call("browser_text", {});
      await call("browser_snapshot", {});
      await call("browser_scroll", { direction: "down", amount: 600 });
      await call("browser_scroll", { direction: "up", amount: 600 });
      await call("browser_perf", {});
      await call("browser_console", { limit: 20 });
      await call("browser_network", { limit: 30 });
    }
  } finally {
    if (targetId) {
      try {
        await call("browser_close", { tabId: targetId });
      } catch {
        // Best-effort cleanup.
      }
    }
    serverA.close();
    serverB.close();
    serverA.closeAllConnections?.();
    serverB.closeAllConnections?.();
  }

  const allLatencies = [];
  let worstP95 = 0;
  let worstTool = "";
  process.stdout.write("\nTool                    calls  errors   p50    p95    max\n");
  for (const [tool, entry] of samples) {
    const sorted = [...entry.latencies].sort((a, b) => a - b);
    allLatencies.push(...entry.latencies);
    const p95 = percentile(sorted, 0.95);
    if (p95 > worstP95) {
      worstP95 = p95;
      worstTool = tool;
    }
    process.stdout.write(
      (tool + "                        ").slice(0, 22) +
        "  " + String(entry.latencies.length).padStart(4) +
        "  " + String(entry.errors).padStart(5) +
        "  " + String(percentile(sorted, 0.5)).padStart(5) +
        "  " + String(p95).padStart(5) +
        "  " + String(sorted[sorted.length - 1]).padStart(5) + "\n",
    );
  }
  const allSorted = [...allLatencies].sort((a, b) => a - b);
  const overallP50 = percentile(allSorted, 0.5);
  const overallP95 = percentile(allSorted, 0.95);
  const overallMax = allSorted[allSorted.length - 1] || 0;
  const errorRate = totalCalls === 0 ? 1 : totalErrors / totalCalls;
  process.stdout.write(
    "\nOverall: calls=" + totalCalls + " errors=" + totalErrors +
      " errorRate=" + (errorRate * 100).toFixed(1) + "%" +
      " p50=" + overallP50 + "ms p95=" + overallP95 + "ms max=" + overallMax + "ms\n",
  );
  const failures = [];
  if (totalErrors > 0) failures.push(totalErrors + " call(s) failed");
  if (overallP95 > p95Limit) failures.push("p95 " + overallP95 + "ms > " + p95Limit + "ms");
  if (overallMax > maxLimit) failures.push("max " + overallMax + "ms > " + maxLimit + "ms");
  if (failures.length > 0) {
    process.stdout.write("QC SOAK FAIL: " + failures.join("; ") + " (worst p95: " + worstTool + ")\n");
  } else {
    process.stdout.write("QC SOAK PASS: errorRate 0%, p95 " + overallP95 + "ms <= " + p95Limit + "ms, max " + overallMax + "ms <= " + maxLimit + "ms\n");
  }
  // Chrome keeps fixture sockets alive and fetch keeps gateway sockets pooled,
  // so close them explicitly instead of waiting for idle timeouts.
  await new Promise((resolveFlush) => process.stdout.write("", resolveFlush));
  process.exit(failures.length > 0 ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write("QC soak error: " + (error instanceof Error ? error.message : String(error)) + "\n");
  process.exit(1);
});

