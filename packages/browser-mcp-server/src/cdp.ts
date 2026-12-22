/**
 * A small Chrome DevTools Protocol client over the Node global WebSocket.
 *
 * The bridge only needs request/response calls plus a single load-event wait,
 * so this stays a thin wrapper instead of a full CDP library. Chrome exposes
 * one browser-level WebSocket; each tab is driven through an attached session
 * identifier ("flatten" mode), which is what the `sessionId` parameters below
 * select.
 */
export interface CdpClient {
  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<T>;
  waitForEvent(
    method: string,
    sessionId: string | null,
    timeoutMs: number,
  ): Promise<Record<string, unknown>>;
  close(): void;
}

interface EventWaiter {
  method: string;
  sessionId: string | null;
  resolve: (params: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export function connectCdp(webSocketUrl: string): Promise<CdpClient> {
  return new Promise((resolveConnection, rejectConnection) => {
    const socket = new WebSocket(webSocketUrl);
    const pending = new Map<
      number,
      { resolve: (value: unknown) => void; reject: (error: Error) => void }
    >();
    const waiters: EventWaiter[] = [];
    let nextId = 1;
    let connected = false;
    let closed = false;

    const failEverything = (error: Error) => {
      for (const call of pending.values()) call.reject(error);
      pending.clear();
      for (const waiter of waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
      }
    };

    const client: CdpClient = {
      send<T>(method: string, params: Record<string, unknown> = {}, sessionId?: string) {
        return new Promise<T>((resolveCall, rejectCall) => {
          if (closed) {
            rejectCall(new Error("Chrome DevTools connection is closed"));
            return;
          }
          const id = nextId++;
          pending.set(id, {
            resolve: (value) => resolveCall(value as T),
            reject: rejectCall,
          });
          const payload: Record<string, unknown> = { id, method, params };
          if (sessionId) payload.sessionId = sessionId;
          try {
            socket.send(JSON.stringify(payload));
          } catch (error) {
            pending.delete(id);
            rejectCall(error instanceof Error ? error : new Error(String(error)));
          }
        });
      },
      waitForEvent(method, sessionId, timeoutMs) {
        return new Promise<Record<string, unknown>>((resolveEvent, rejectEvent) => {
          if (closed) {
            rejectEvent(new Error("Chrome DevTools connection is closed"));
            return;
          }
          const timer = setTimeout(() => {
            const index = waiters.findIndex((waiter) => waiter.timer === timer);
            if (index >= 0) waiters.splice(index, 1);
            rejectEvent(new Error("Timed out waiting for " + method));
          }, timeoutMs);
          timer.unref?.();
          waiters.push({ method, sessionId, resolve: resolveEvent, reject: rejectEvent, timer });
        });
      },
      close() {
        if (closed) return;
        closed = true;
        try {
          socket.close();
        } catch {
          // The socket is already going away; nothing to clean up.
        }
        failEverything(new Error("Chrome DevTools connection is closed"));
      },
    };

    socket.addEventListener("open", () => {
      connected = true;
      resolveConnection(client);
    });

    socket.addEventListener("error", () => {
      if (connected) {
        closed = true;
        failEverything(new Error("Chrome DevTools connection failed"));
        return;
      }
      closed = true;
      rejectConnection(new Error("Could not connect to the Chrome DevTools endpoint"));
    });

    socket.addEventListener("close", () => {
      closed = true;
      failEverything(new Error("Chrome DevTools connection closed"));
    });

    socket.addEventListener("message", (event: { data: unknown }) => {
      const raw = typeof event.data === "string" ? event.data : String(event.data);
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }
      if (typeof message.id === "number") {
        const call = pending.get(message.id);
        if (!call) return;
        pending.delete(message.id);
        const protocolError = message.error as { message?: string } | undefined;
        if (protocolError) {
          call.reject(new Error(protocolError.message ?? "Chrome DevTools call failed"));
        } else {
          call.resolve(message.result);
        }
        return;
      }
      const method = typeof message.method === "string" ? message.method : null;
      if (!method) return;
      const sessionId = typeof message.sessionId === "string" ? message.sessionId : null;
      for (const waiter of waiters.slice()) {
        if (waiter.method !== method) continue;
        if (waiter.sessionId !== null && waiter.sessionId !== sessionId) continue;
        clearTimeout(waiter.timer);
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve((message.params ?? {}) as Record<string, unknown>);
      }
    });
  });
}
