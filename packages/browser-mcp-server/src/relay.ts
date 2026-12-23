#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Local relay between the Paperclip Chrome extension and the browser bridge.
 *
 * The browser bridge runs one stdio MCP process per tool call, so neither the
 * extension nor a single tool call can hold the other's connection. The relay
 * is a long-lived loopback process that stays up: each Chrome profile running
 * the extension opens a WebSocket to /extension, every tool call opens one to
 * /client, and the relay forwards Chrome DevTools Protocol style messages
 * between them.
 *
 * Security: the relay only listens on 127.0.0.1. Extension upgrades must come
 * from a chrome-extension:// origin (a web page cannot connect), and /client
 * upgrades must present the per-install token stored in the token file.
 */

export const DEFAULT_RELAY_PORT = 9333;

/**
 * Stable Chrome extension ID derived from the public key pinned in
 * chrome-extension/manifest.json. Only this extension may open /extension.
 */
export const EXTENSION_ID = "jgokjkpajkbkafhknkidmkalpibicpbn";
export const EXTENSION_ORIGIN = "chrome-extension://" + EXTENSION_ID;

function isAllowedExtensionOrigin(origin: string): boolean {
  if (process.env.PAPERCLIP_BROWSER_ALLOW_ANY_EXTENSION === "1") {
    return origin.startsWith("chrome-extension://");
  }
  return origin === EXTENSION_ORIGIN;
}
export const DEFAULT_TOKEN_FILE = path.join(
  os.homedir(),
  ".paperclip",
  "browser-bridge-relay-token",
);

export interface RelayStatus {
  ok: boolean;
  extensionConnected: boolean;
  extensionVersion: string | null;
  extensions: number;
  clients: number;
}

export interface RelayOptions {
  /** Required token for /client connections. null disables the check (tests, local debugging). */
  token?: string | null;
}

/** Folder the user loads into Chrome once via chrome://extensions > Load unpacked. */
export function extensionDirectory(): string {
  return (
    process.env.PAPERCLIP_BROWSER_EXTENSION_DIR?.trim() ||
    path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "chrome-extension")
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

/** Reads the relay token, creating a random one in a 0600 file on first run. */
export function ensureRelayToken(
  tokenFile: string = process.env.PAPERCLIP_BROWSER_RELAY_TOKEN_FILE?.trim() || DEFAULT_TOKEN_FILE,
): string | null {
  if (process.env.PAPERCLIP_BROWSER_RELAY_AUTH === "0") return null;
  try {
    const existing = fs.readFileSync(tokenFile, "utf8").trim();
    if (existing.length >= 16) return existing;
  } catch {
    // No token yet; create one below.
  }
  try {
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
    const token = crypto.randomBytes(24).toString("hex");
    fs.writeFileSync(tokenFile, token + "\n", { mode: 0o600 });
    fs.chmodSync(tokenFile, 0o600);
    return token;
  } catch {
    return null;
  }
}

type Role = "extension" | "client";

interface WsConnection {
  socket: Duplex;
  role: Role;
  buffer: Buffer;
  fragments: Buffer[];
  fragmentActive: boolean;
}

interface ExtensionInfo {
  version: string | null;
  port: number | null;
}

interface ExtReply {
  result?: Record<string, unknown>;
  error?: { message?: string };
}

interface ExtensionCall {
  conn: WsConnection;
  resolve: (reply: ExtReply) => void;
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

export function startRelayServer(
  port: number = DEFAULT_RELAY_PORT,
  options: RelayOptions = {},
): Promise<RelayHandle> {
  const token = options.token ?? null;
  const extensions = new Set<WsConnection>();
  const extensionInfo = new Map<WsConnection, ExtensionInfo>();
  const clients = new Set<WsConnection>();
  const ownerByTarget = new Map<string, WsConnection>();
  const extensionCalls = new Map<string, ExtensionCall>();
  let callSequence = 0;
  let lastActiveExtension: WsConnection | null = null;

  const failExtensionCalls = (conn: WsConnection, message: string) => {
    for (const [callId, call] of extensionCalls) {
      if (call.conn !== conn) continue;
      clearTimeout(call.timer);
      extensionCalls.delete(callId);
      call.resolve({ error: { message } });
    }
  };

  const forwardToExtension = (
    conn: WsConnection,
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
  ): Promise<ExtReply> => {
    return new Promise((resolveCall) => {
      if (!extensions.has(conn)) {
        resolveCall({ error: { message: extensionNotConnectedMessage() } });
        return;
      }
      const callId = "ext-" + ++callSequence;
      const timer = setTimeout(() => {
        if (!extensionCalls.delete(callId)) return;
        resolveCall({
          error: {
            message: "Chrome extension did not answer within " + CALL_TIMEOUT_MS / 1000 + " seconds.",
          },
        });
      }, CALL_TIMEOUT_MS);
      timer.unref?.();
      extensionCalls.set(callId, {
        conn,
        timer,
        resolve: (reply) => {
          clearTimeout(timer);
          resolveCall(reply);
        },
      });
      sendJson(conn, { type: "call", id: callId, method, params, sessionId });
    });
  };

  const refreshTargetsFor = (conn: WsConnection) => {
    void forwardToExtension(conn, "Target.getTargets", {}).then((reply) => {
      if (reply.error) return;
      const infos = (reply.result?.targetInfos as Array<{ targetId?: string }>) ?? [];
      for (const info of infos) {
        if (info && typeof info.targetId === "string") ownerByTarget.set(info.targetId, conn);
      }
    });
  };

  const pickOwner = (params: Record<string, unknown>, sessionId: unknown): WsConnection | undefined => {
    const hint =
      typeof params.targetId === "string"
        ? params.targetId
        : typeof sessionId === "string"
          ? sessionId
          : undefined;
    if (hint) {
      const owner = ownerByTarget.get(hint);
      if (owner && extensions.has(owner)) return owner;
    }
    if (lastActiveExtension && extensions.has(lastActiveExtension)) return lastActiveExtension;
    let fallback: WsConnection | undefined;
    for (const extension of extensions) fallback = extension;
    return fallback;
  };

  const handleExtensionMessage = (connection: WsConnection, message: Record<string, unknown>) => {
    if (message.type === "hello") {
      const info = (message.info ?? {}) as Record<string, unknown>;
      extensionInfo.set(connection, {
        version: typeof info.version === "string" ? info.version : null,
        port: typeof info.port === "number" ? info.port : null,
      });
      lastActiveExtension = connection;
      refreshTargetsFor(connection);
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
      const call = extensionCalls.get(String(message.id));
      if (!call) return;
      extensionCalls.delete(String(message.id));
      call.resolve({
        ...(message.error ? { error: message.error as { message?: string } } : {}),
        ...(message.error ? {} : { result: (message.result ?? {}) as Record<string, unknown> }),
      });
    }
  };

  const handleClientMessage = async (connection: WsConnection, message: Record<string, unknown>) => {
    const id = message.id;
    const method = typeof message.method === "string" ? message.method : "";
    const params = (message.params ?? {}) as Record<string, unknown>;
    const sessionId = typeof message.sessionId === "string" ? message.sessionId : undefined;
    if (extensions.size === 0) {
      sendJson(connection, { id, error: { message: extensionNotConnectedMessage() } });
      return;
    }
    if (method === "Target.getTargets") {
      const conns = [...extensions];
      const replies = await Promise.all(
        conns.map((conn) => forwardToExtension(conn, method, params, sessionId)),
      );
      const targetInfos: unknown[] = [];
      let firstError: { message?: string } | undefined;
      replies.forEach((reply, index) => {
        if (reply.error) {
          firstError = firstError ?? reply.error;
          return;
        }
        const infos = (reply.result?.targetInfos as unknown[]) ?? [];
        for (const info of infos) {
          const targetId = (info as { targetId?: string })?.targetId;
          if (typeof targetId === "string") ownerByTarget.set(targetId, conns[index]);
          targetInfos.push(info);
        }
      });
      if (targetInfos.length === 0 && firstError) {
        sendJson(connection, { id, error: firstError });
      } else {
        sendJson(connection, { id, result: { targetInfos } });
      }
      return;
    }
    const owner = pickOwner(params, sessionId);
    if (!owner) {
      sendJson(connection, { id, error: { message: extensionNotConnectedMessage() } });
      return;
    }
    lastActiveExtension = owner;
    const reply = await forwardToExtension(owner, method, params, sessionId);
    if (reply.error) {
      sendJson(connection, { id, error: reply.error });
      return;
    }
    const created = reply.result?.targetId;
    if (method === "Target.createTarget" && typeof created === "string") {
      ownerByTarget.set(created, owner);
    }
    sendJson(connection, { id, result: reply.result ?? {} });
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
    else void handleClientMessage(connection, message);
  };

  const server = http.createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/status") {
      let version: string | null = null;
      for (const info of extensionInfo.values()) if (info.version) version = info.version;
      const status: RelayStatus = {
        ok: true,
        extensionConnected: extensions.size > 0,
        extensionVersion: version,
        extensions: extensions.size,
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
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const role: Role | null =
      url.pathname === "/extension" ? "extension" : url.pathname === "/client" ? "client" : null;
    const key = request.headers["sec-websocket-key"];
    if (!role || typeof key !== "string") {
      socket.destroy();
      return;
    }
    // Browser pages always send an Origin header. Only the Chrome extension
    // (chrome-extension:// origin) and local processes (no Origin) may connect.
    const origin = request.headers.origin;
    if (typeof origin === "string" && !isAllowedExtensionOrigin(origin)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (role === "client" && token !== null) {
      const presented = url.searchParams.get("token") ?? "";
      const expected = Buffer.from(token, "utf8");
      const actual = Buffer.from(presented, "utf8");
      const valid = actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
      if (!valid) {
        socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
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
      extensions.add(connection);
      extensionInfo.set(connection, { version: null, port: null });
      lastActiveExtension = connection;
    } else {
      clients.add(connection);
    }
    socket.on("data", (chunk: Buffer) => {
      connection.buffer = Buffer.concat([connection.buffer, chunk]);
      for (const raw of readMessages(connection)) handleMessage(connection, raw);
    });
    socket.on("close", () => {
      if (role === "extension") {
        extensions.delete(connection);
        extensionInfo.delete(connection);
        if (lastActiveExtension === connection) lastActiveExtension = null;
        for (const [targetId, owner] of ownerByTarget) {
          if (owner === connection) ownerByTarget.delete(targetId);
        }
        failExtensionCalls(connection, extensionNotConnectedMessage());
      } else {
        clients.delete(connection);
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
            for (const call of extensionCalls.values()) clearTimeout(call.timer);
            extensionCalls.clear();
            for (const client of clients) client.socket.destroy();
            for (const extension of extensions) extension.socket.destroy();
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
  const token = ensureRelayToken();
  startRelayServer(port, { token }).then(
    (handle) => {
      console.log(
        "Paperclip browser relay listening on 127.0.0.1:" + handle.port +
          (token ? " (client token required)" : " (client token disabled)"),
      );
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

