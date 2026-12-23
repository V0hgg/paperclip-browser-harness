import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { startRelayServer, type RelayHandle } from "./relay.js";

interface RelayMessage {
  [key: string]: unknown;
}

interface TestSocket {
  socket: WebSocket;
  nextMessage(timeoutMs?: number): Promise<RelayMessage>;
  send(value: unknown): void;
  close(): void;
}

function connect(url: string): Promise<TestSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const queue: RelayMessage[] = [];
    const waiters: Array<(message: RelayMessage) => void> = [];
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as RelayMessage;
      const waiter = waiters.shift();
      if (waiter) waiter(message);
      else queue.push(message);
    });
    socket.addEventListener("error", () => reject(new Error("socket error")));
    socket.addEventListener("open", () => {
      resolve({
        socket,
        send(value) {
          socket.send(JSON.stringify(value));
        },
        nextMessage(timeoutMs = 2_000) {
          const queued = queue.shift();
          if (queued) return Promise.resolve(queued);
          return new Promise((resolveMessage, rejectMessage) => {
            const timer = setTimeout(() => rejectMessage(new Error("timed out waiting for relay message")), timeoutMs);
            waiters.push((message) => {
              clearTimeout(timer);
              resolveMessage(message);
            });
          });
        },
        close() {
          socket.close();
        },
      });
    });
  });
}

const handles: RelayHandle[] = [];

afterEach(async () => {
  while (handles.length > 0) await handles.pop()!.close();
});

describe("browser relay", () => {
  it("tells the caller how to connect the extension when none is connected", async () => {
    const relay = await startRelayServer(0);
    handles.push(relay);
    const client = await connect("ws://127.0.0.1:" + relay.port + "/client");
    client.send({ id: 1, method: "Target.getTargets", params: {} });
    const reply = await client.nextMessage();
    expect(reply.id).toBe(1);
    const error = reply.error as { message?: string };
    expect(error.message).toContain("Chrome extension is not connected");
    expect(error.message).toContain("chrome-extension");
    client.close();
  });

  it("forwards a call to the extension, returns its result and broadcasts events", async () => {
    const relay = await startRelayServer(0);
    handles.push(relay);
    const extension = await connect("ws://127.0.0.1:" + relay.port + "/extension");
    const client = await connect("ws://127.0.0.1:" + relay.port + "/client");

    client.send({ id: 7, method: "Target.getTargets", params: {}, sessionId: "tab-1" });
    const call = await extension.nextMessage();
    expect(call.type).toBe("call");
    expect(call.method).toBe("Target.getTargets");
    expect(call.sessionId).toBe("tab-1");

    extension.send({ type: "result", id: call.id, result: { targetInfos: [{ targetId: "tab-1" }] } });
    const result = await client.nextMessage();
    expect(result.id).toBe(7);
    expect(result.result).toEqual({ targetInfos: [{ targetId: "tab-1" }] });

    extension.send({
      type: "event",
      method: "Page.loadEventFired",
      params: { timestamp: 1 },
      sessionId: "tab-1",
    });
    const event = await client.nextMessage();
    expect(event.method).toBe("Page.loadEventFired");
    expect(event.sessionId).toBe("tab-1");

    extension.send({ type: "ping" });
    expect(await extension.nextMessage()).toEqual({ type: "pong" });

    extension.close();
    client.close();
  });

  it("fails pending calls when the extension disconnects", async () => {
    const relay = await startRelayServer(0);
    handles.push(relay);
    const extension = await connect("ws://127.0.0.1:" + relay.port + "/extension");
    const client = await connect("ws://127.0.0.1:" + relay.port + "/client");
    client.send({ id: 3, method: "Target.getTargets", params: {} });
    await extension.nextMessage();
    extension.close();
    const reply = await client.nextMessage();
    expect(reply.id).toBe(3);
    expect((reply.error as { message?: string }).message).toContain("not connected");
    client.close();
  });

  it("refuses WebSocket upgrades that come from a web page origin", async () => {
    const relay = await startRelayServer(0);
    handles.push(relay);
    const status = await new Promise<number>((resolveStatus, rejectStatus) => {
      const request = http.request({
        host: "127.0.0.1",
        port: relay.port,
        path: "/client",
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
          Origin: "https://evil.example",
        },
      });
      request.on("response", (response) => {
        response.resume();
        resolveStatus(response.statusCode ?? 0);
      });
      request.on("upgrade", () => rejectStatus(new Error("upgrade should have been refused")));
      request.on("error", rejectStatus);
      request.end();
    });
    expect(status).toBe(403);
  });

  function rawUpgradeStatus(port: number, path: string, origin?: string): Promise<number> {
    return new Promise<number>((resolveStatus, rejectStatus) => {
      const headers: Record<string, string> = {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
      };
      if (origin) headers.Origin = origin;
      const request = http.request({ host: "127.0.0.1", port, path, headers });
      request.on("response", (response) => {
        response.resume();
        resolveStatus(response.statusCode ?? 0);
      });
      request.on("upgrade", () => rejectStatus(new Error("upgrade should have been refused")));
      request.on("error", rejectStatus);
      request.end();
    });
  }

  it("requires the install token on /client connections when configured", async () => {
    const relay = await startRelayServer(0, { token: "test-token-0123456789" });
    handles.push(relay);
    expect(await rawUpgradeStatus(relay.port, "/client")).toBe(401);
    expect(await rawUpgradeStatus(relay.port, "/client?token=wrong-token-0123456789")).toBe(401);

    const client = await connect("ws://127.0.0.1:" + relay.port + "/client?token=test-token-0123456789");
    client.send({ id: 1, method: "Target.getTargets", params: {} });
    const reply = await client.nextMessage();
    expect(reply.id).toBe(1);
    expect((reply.error as { message?: string }).message).toContain("not connected");
    client.close();
  });

  it("aggregates tabs across extensions and routes calls to the owning extension", async () => {
    const relay = await startRelayServer(0);
    handles.push(relay);
    const extA = await connect("ws://127.0.0.1:" + relay.port + "/extension");
    extA.send({ type: "hello", info: { version: "1.3.0" } });
    const refreshA = await extA.nextMessage();
    expect(refreshA.method).toBe("Target.getTargets");
    extA.send({ type: "result", id: refreshA.id, result: { targetInfos: [{ targetId: "tab-A" }] } });

    const extB = await connect("ws://127.0.0.1:" + relay.port + "/extension");
    extB.send({ type: "hello", info: { version: "1.3.0" } });
    const refreshB = await extB.nextMessage();
    extB.send({ type: "result", id: refreshB.id, result: { targetInfos: [{ targetId: "tab-B" }] } });

    const client = await connect("ws://127.0.0.1:" + relay.port + "/client");
    client.send({ id: 1, method: "Target.getTargets", params: {} });
    const [callA, callB] = await Promise.all([extA.nextMessage(), extB.nextMessage()]);
    extA.send({
      type: "result",
      id: callA.id,
      result: { targetInfos: [{ targetId: "tab-A", type: "page", url: "https://a.test/", title: "A" }] },
    });
    extB.send({
      type: "result",
      id: callB.id,
      result: { targetInfos: [{ targetId: "tab-B", type: "page", url: "https://b.test/", title: "B" }] },
    });
    const tabsReply = await client.nextMessage();
    expect(tabsReply.id).toBe(1);
    const targetIds = ((tabsReply.result as { targetInfos: Array<{ targetId: string }> }).targetInfos).map(
      (info) => info.targetId,
    );
    expect(targetIds.sort()).toEqual(["tab-A", "tab-B"]);

    client.send({ id: 2, method: "Runtime.evaluate", params: { expression: "1" }, sessionId: "tab-B" });
    const routed = await extB.nextMessage();
    expect(routed.method).toBe("Runtime.evaluate");
    expect(routed.sessionId).toBe("tab-B");
    extB.send({ type: "result", id: routed.id, result: { result: { value: 1 } } });
    const evalReply = await client.nextMessage();
    expect(evalReply.id).toBe(2);
    expect(evalReply.result).toEqual({ result: { value: 1 } });

    extA.close();
    extB.close();
    client.close();
  });
});
