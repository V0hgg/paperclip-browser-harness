#!/usr/bin/env node
import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";

/**
 * Local relay between the Paperclip Chrome extension and the browser bridge.
 *
 * The browser bridge runs one stdio MCP process per tool call, so neither the
 * extension nor a single tool call can hold the other's connection. The relay
 * is a long-lived loopback process that stays up: the extension opens a
 * WebSocket to /extension, every tool call opens one to /client, and the relay
 * forwards Chrome DevTools Protocol style messages between them.
 */

export const DEFAULT_RELAY_PORT = 9333;

export interface RelayStatus {
  ok: boolean;
  extensionConnected: boolean;
  extensionVersion: string | null;
  clients: number;
}

/** Folder the user loads into Chrome once via chrome://extensions > Load unpacked. */
export function extensionDirectory(): string {
  return (
    process.env.PAPERCLIP_BROWSER_EXTENSION_DIR?.trim() ||
    path.join(
      os.homedir(),
      ".paperclip",
      "browser-bridge-runtime",
      "browser-mcp-server",
      "chrome-extension",
    )
  );
}

export function extensionNotConnectedMessage(): string {
  return (
    "Paperclip's Chrome extension is not connected. In Chrome, open chrome://extensions, " +
    'turn on Developer mode, click "Load unpacked" and choose ' +
    extensionDirectory() +
    ". Chrome keeps the extension after that. The bridge reconnects within a few seconds, " +
    "so retry this tool."
  );
}

type Role = "extension" | "client";

interface WsConnection {
  socket: Duplex;
  role: Role;
  buffer: Buffer;
  fragments: Buffer[];
  fragmentActive: boolean;
}

interface PendingCall {
  client: WsConnection;
  originalId: unknown;
  timer: NodeJS.Timeout;
}

const CALL_TIMEOUT_MS = 60_000;
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

function sendJson(connection: WsConnection, value: unknown): void {
  if (connection.socket.destroyed) return;
  try {
    connection.socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(value), "utf8")));
  } catch {
    connection.socket.destroy();
  }
}

/** Pulls every complete WebSocket frame out of the socket buffer. */
function readMessages(connection: WsConnection): string[] {
  const messages: string[] = [];
  for (;;) {
    const buffer = connection.buffer;
    if (buffer.length < 2) break;
    const final = (buffer[0] & 0x80) !== 0;
    const opcode = buffer[0] & 0x0f;
    const masked = (buffer[1] & 0x80) !== 0;
    let length = buffer[1] & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buffer.length < 4) break;
      length = buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buffer.length < 10) break;
      length = Number(buffer.readBigUInt64BE(2));
      offset = 10;
    }
    if (length > MAX_MESSAGE_BYTES) {
      connection.socket.destroy();
      return messages;
    }
    let mask: Buffer | null = null;
    if (masked) {
      if (buffer.length < offset + 4) break;
      mask = buffer.subarray(offset, offset + 4);
      offset += 4;
    }
    if (buffer.length < offset + length) break;
    const payload = Buffer.from(buffer.subarray(offset, offset + length));
    if (mask) {
      for (let index = 0; index < payload.length; index++) payload[index] ^= mask[index % 4];
    }
    connection.buffer = buffer.subarray(offset + length);
    if (opcode === 0x8) {
      connection.socket.end();
      break;
    }
    if (opcode === 0x9) {
      connection.socket.write(encodeFrame(0xa, payload));
      continue;
    }
    if (opcode === 0xa) continue;
    if (opcode === 0x1 || opcode === 0x2) {
      if (final) messages.push(payload.toString("utf8"));
      else {
        connection.fragments = [payload];
        connection.fragmentActive = true;
      }
      continue;
    }
    if (opcode === 0x0 && connection.fragmentActive) {
      connection.fragments.push(payload);
      if (final) {
        messages.push(Buffer.concat(connection.fragments).toString("utf8"));
        connection.fragments = [];
        connection.fragmentActive = false;
      }
    }
  }
  return messages;
}

export interface RelayHandle {
  server: http.Server;
  port: number;
  close(): Promise<void>;
}

export function startRelayServer(port: number = DEFAULT_RELAY_PORT): Promise<RelayHandle> {
  let extension: WsConnection | null = null;
  let extensionVersion: string | null = null;
  const clients = new Set<WsConnection>();
  const pending = new Map<string, PendingCall>();
  let callSequence = 0;

  const failAllPending = (message: string) => {
    for (const [callId, call] of pending) {
      clearTimeout(call.timer);
      pending.delete(callId);
      sendJson(call.client, { id: call.originalId, error: { message } });
    }
  };

  const handleExtensionMessage = (connection: WsConnection, message: Record<string, unknown>) => {
    if (message.type === "hello") {
      const info = (message.info ?? {}) as Record<string, unknown>;
      extensionVersion = typeof info.version === "string" ? info.version : null;
      return;
    }
    if (message.type === "ping") {
      sendJson(connection, { type: "pong" });
      return;
    }
    if (message.type === "event") {
      const event = { method: message.method, params: message.params, sessionId: message.sessionId };
      for (const client of clients) sendJson(client, event);
      return;
    }
    if (message.type === "result") {
      const callId = String(message.id);
      const call = pending.get(callId);
      if (!call) return;
      pending.delete(callId);
      clearTimeout(call.timer);
      if (message.error) {
        sendJson(call.client, { id: call.originalId, error: message.error });
      } else {
        sendJson(call.client, { id: call.originalId, result: message.result ?? {} });
      }
    }
  };

  const handleClientMessage = (connection: WsConnection, message: Record<string, unknown>) => {
    const id = message.id;
    if (!extension) {
      sendJson(connection, { id, error: { message: extensionNotConnectedMessage() } });
      return;
    }
    const callId = "call-" + ++callSequence;
    const timer = setTimeout(() => {
      const call = pending.get(callId);
      if (!call) return;
      pending.delete(callId);
      sendJson(call.client, {
        id: call.originalId,
        error: {
          message: "Chrome extension did not answer within " + CALL_TIMEOUT_MS / 1000 + " seconds.",
        },
      });
    }, CALL_TIMEOUT_MS);
    timer.unref?.();
    pending.set(callId, { client: connection, originalId: id, timer });
    sendJson(extension, {
      type: "call",
      id: callId,
      method: message.method,
      params: message.params ?? {},
      sessionId: message.sessionId,
    });
  };

  const handleMessage = (connection: WsConnection, raw: string) => {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;
    if (connection.role === "extension") handleExtensionMessage(connection, message);
    else handleClientMessage(connection, message);
  };

  const server = http.createServer((request, response) => {
    if (request.url === "/status") {
      const status: RelayStatus = {
        ok: true,
        extensionConnected: extension !== null,
        extensionVersion,
        clients: clients.size,
      };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(status));
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "Not found" }));
  });

  server.on("upgrade", (request, socket) => {
    const role: Role | null =
      request.url === "/extension" ? "extension" : request.url === "/client" ? "client" : null;
    const key = request.headers["sec-websocket-key"];
    if (!role || typeof key !== "string") {
      socket.destroy();
      return;
    }
    // Browser pages always send an Origin header. Only the Chrome extension
    // (chrome-extension:// origin) and local Node processes (no Origin) may
    // connect; a web page must not be able to drive the user's tabs.
    const origin = request.headers.origin;
    if (typeof origin === "string" && !origin.startsWith("chrome-extension://")) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash("sha1")
      .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        "Sec-WebSocket-Accept: " + accept + "\r\n\r\n",
    );
    const connection: WsConnection = {
      socket,
      role,
      buffer: Buffer.alloc(0),
      fragments: [],
      fragmentActive: false,
    };
    if (role === "extension") {
      const previous = extension;
      extension = connection;
      previous?.socket.destroy();
    } else {
      clients.add(connection);
    }
    socket.on("data", (chunk: Buffer) => {
      connection.buffer = Buffer.concat([connection.buffer, chunk]);
      for (const raw of readMessages(connection)) handleMessage(connection, raw);
    });
    socket.on("close", () => {
      if (role === "extension") {
        if (extension === connection) {
          extension = null;
          extensionVersion = null;
        }
        failAllPending(extensionNotConnectedMessage());
      } else {
        clients.delete(connection);
      }
      for (const [callId, call] of pending) {
        if (call.client !== connection) continue;
        clearTimeout(call.timer);
        pending.delete(callId);
      }
    });
    socket.on("error", () => socket.destroy());
  });

  return new Promise((resolveServer, rejectServer) => {
    server.once("error", rejectServer);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      const boundPort = typeof address === "object" && address ? address.port : port;
      resolveServer({
        server,
        port: boundPort,
        close: () =>
          new Promise<void>((resolveClose) => {
            for (const call of pending.values()) clearTimeout(call.timer);
            pending.clear();
            for (const client of clients) client.socket.destroy();
            extension?.socket.destroy();
            server.close(() => resolveClose());
          }),
      });
    });
  });
}

const isEntryPoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  const port = Number(process.env.PAPERCLIP_BROWSER_RELAY_PORT) || DEFAULT_RELAY_PORT;
  startRelayServer(port).then(
    (handle) => {
      console.log("Paperclip browser relay listening on 127.0.0.1:" + handle.port);
    },
    (error) => {
      console.error(
        "Paperclip browser relay failed to start:",
        error instanceof Error ? error.message : error,
      );
      process.exit(1);
    },
  );
}

