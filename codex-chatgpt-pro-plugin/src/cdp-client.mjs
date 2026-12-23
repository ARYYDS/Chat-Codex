export const now = () => performance.now();
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function listTargets(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`CDP /json -> ${response.status}`);
  return response.json();
}

export async function connectToPage(port, { matchUrl, retries = 30, delayMs = 100 } = {}) {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const targets = await listTargets(port);
      const pages = targets.filter((target) => target.type === "page" && target.webSocketDebuggerUrl);
      const target =
        (matchUrl && pages.find((page) => (page.url || "").startsWith(matchUrl))) || pages[0];
      if (target) return await CdpSession.open(target.webSocketDebuggerUrl);
    } catch {
      // Chrome may still be starting; retry below.
    }
    await sleep(delayMs);
  }
  throw new Error("No inspectable page target on CDP endpoint.");
}

export async function evaluate(cdp, expression) {
  const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (exceptionDetails) {
    throw new Error(
      exceptionDetails.exception?.description || exceptionDetails.text || "evaluate failed",
    );
  }
  return result.value;
}

export async function clickAt(cdp, x, y) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    clickCount: 1,
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    clickCount: 1,
  });
}

export class CdpSession {
  constructor(ws, { timeoutMs = 15000 } = {}) {
    this.ws = ws;
    this.nextId = 1;
    this.defaultTimeoutMs = timeoutMs;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener("message", (event) => this.#onMessage(event));
    ws.addEventListener("close", () => this.#rejectAll(new Error("CDP WebSocket closed")));
    ws.addEventListener("error", (event) =>
      this.#rejectAll(new Error(`CDP socket error: ${event?.message || "unknown"}`)),
    );
  }

  static open(wsUrl, { connectTimeoutMs = 10000, timeoutMs = 15000 } = {}) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch {}
        reject(new Error(`CDP socket connect timeout after ${connectTimeoutMs}ms`));
      }, connectTimeoutMs);

      ws.addEventListener("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(new CdpSession(ws, { timeoutMs }));
      });
      ws.addEventListener("error", (event) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`CDP socket error: ${event?.message || "unknown"}`));
      });
    });
  }

  #rejectAll(err, filterSessionId = undefined) {
    for (const [id, entry] of this.pending.entries()) {
      if (filterSessionId !== undefined && entry.sessionId !== filterSessionId) continue;
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
  }

  send(method, params = {}, { timeoutMs = this.defaultTimeoutMs, sessionId = undefined } = {}) {
    if (!this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error(`CDP WebSocket not open for ${method}`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP command timeout after ${timeoutMs}ms: ${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, sessionId });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(handler);
    return () => this.listeners.get(method)?.delete(handler);
  }

  async close() {
    this.#rejectAll(new Error("CDP session closed"));
    try {
      this.ws.close();
    } catch {
      // Already closed.
    }
  }

  #onMessage(event) {
    let message;
    try {
      message = JSON.parse(typeof event.data === "string" ? event.data : event.data.toString());
    } catch {
      return;
    }

    if (message.method === "Target.detachedFromTarget" && message.params?.sessionId) {
      this.#rejectAll(new Error(`Target detached (${message.params.sessionId})`), message.params.sessionId);
    } else if (message.method === "Target.targetCrashed" || message.method === "Inspector.targetCrashed") {
      this.#rejectAll(new Error("Target crashed"), message.sessionId);
    }

    if (message.id && this.pending.has(message.id)) {
      const entry = this.pending.get(message.id);
      clearTimeout(entry.timer);
      this.pending.delete(message.id);
      if (message.error) {
        const err = new Error(`${message.error.message} (code ${message.error.code})`);
        err.cdpCode = message.error.code;
        entry.reject(err);
      } else {
        entry.resolve(message.result);
      }
      return;
    }

    if (!message.method) return;
    const handlers = this.listeners.get(message.method);
    if (handlers) for (const handler of [...handlers]) handler(message.params);
  }
}
