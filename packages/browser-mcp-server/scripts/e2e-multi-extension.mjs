import fs from "node:fs";
const token = fs.readFileSync("/Users/hunter/.paperclip/browser-bridge-relay-token", "utf8").trim();
function connect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket("ws://127.0.0.1:9333/client?token=" + encodeURIComponent(token));
    let id = 0;
    const pending = new Map();
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result);
      }
    });
    ws.addEventListener("open", () => resolve({
      call(method, params = {}, sessionId) {
        const callId = ++id;
        return new Promise((r, j) => {
          pending.set(callId, { resolve: r, reject: j });
          ws.send(JSON.stringify({ id: callId, method, params, sessionId }));
        });
      },
      close() { ws.close(); },
    }));
    ws.addEventListener("error", () => reject(new Error("ws error")));
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const status = await (await fetch("http://127.0.0.1:9333/status")).json();
console.log("status:", JSON.stringify(status));
if (status.extensions < 2) { console.log("MULTI-EXT FAIL: expected >= 2 extensions"); process.exit(1); }

const c = await connect();
const targets = (await c.call("Target.getTargets")).targetInfos;
console.log("aggregated targets:", targets.length);
const httpsTargets = targets.filter((t) => typeof t.url === "string" && t.url.startsWith("https://"));
console.log("https targets (real Chrome):", httpsTargets.length, httpsTargets.slice(0, 3).map((t) => t.url.slice(0, 50)));
console.log("about:blank targets:", targets.filter((t) => t.url === "about:blank").length);
const realTab = httpsTargets[0];
console.log("real-chrome tab found:", realTab ? realTab.url.slice(0, 70) : "NO");
if (!realTab) { console.log("MULTI-EXT FAIL: real Chrome tab missing from aggregate"); process.exit(1); }

const created = await c.call("Target.createTarget", { url: "about:blank" });
const cftTarget = created.targetId;
await c.call("Target.attachToTarget", { targetId: cftTarget, flatten: true });
await c.call("Target.attachToTarget", { targetId: realTab.targetId, flatten: true });
await sleep(500);

const evalIn = async (targetId, expression) => {
  const res = await c.call("Runtime.evaluate", { expression, returnByValue: true }, targetId);
  return res.result ? res.result.value : JSON.stringify(res);
};
const realHref = await evalIn(realTab.targetId, "location.href");
const cftHref = await evalIn(cftTarget, "location.href");
console.log("real target routed href:", String(realHref).slice(0, 80));
console.log("new target routed href:", cftHref);
const ok = String(realHref) === realTab.url && String(cftHref) === "about:blank";
console.log(ok ? "MULTI-EXT PASS: aggregate + per-extension routing verified" : "MULTI-EXT FAIL: routing mismatch");
await c.call("Target.closeTarget", { targetId: cftTarget });
c.close();
process.exit(ok ? 0 : 1);

