import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { validateCdpUrl, validateCdpWsUrl } from "./cdp.mjs";

const REMOTE_OBJECT_ID_RE = /^(-?\d+)\.(\d+)\.(\d+)$/;
const MAX_INSPECT_DEPTH = 8;
const MAX_INSPECT_NODES = 64;

export class CdpError extends Error {
  constructor(message, { code, cdpCode, method, sessionId, data, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "CdpError";
    this.code = code || "CDP_ERROR";
    if (cdpCode !== undefined) this.cdpCode = cdpCode;
    if (method) this.method = method;
    if (sessionId) this.sessionId = sessionId;
    if (data !== undefined) this.data = data;
  }
}

export function parseRemoteObjectId(objectId) {
  if (typeof objectId !== "string") return null;
  const match = REMOTE_OBJECT_ID_RE.exec(objectId);
  if (!match) return null;
  return {
    isolateId: match[1],
    executionContextId: Number(match[2]),
    objectSeq: Number(match[3]),
  };
}

/**
 * Cycle-safe, depth-capped error and object inspector (defeats Error.cause cycle #3337).
 */
export function safeInspectError(input, opts = {}) {
  const maxDepth = Math.max(
    1,
    Math.min(Number(opts.maxDepth ?? MAX_INSPECT_DEPTH), MAX_INSPECT_DEPTH)
  );
  const maxNodes = Math.max(
    1,
    Math.min(Number(opts.maxNodes ?? MAX_INSPECT_NODES), MAX_INSPECT_NODES)
  );
  const seen = new WeakSet();
  let nodes = 0;

  function walk(val, depth) {
    if (nodes >= maxNodes) return "[MaxNodesExceeded]";
    if (val === null || val === undefined) return val;
    const t = typeof val;
    if (t === "string") return val.length > 2048 ? `${val.slice(0, 2048)}...[truncated]` : val;
    if (t === "number" || t === "boolean") return val;
    if (t === "bigint" || t === "symbol" || t === "function") return String(val);
    if (depth >= maxDepth) return `[MaxDepth:${maxDepth}]`;
    if (seen.has(val)) return "[Circular]";
    seen.add(val);
    nodes += 1;

    if (val instanceof Error) {
      const out = {
        name: String(val.name || "Error"),
        message: String(val.message || ""),
      };
      if (val.code !== undefined) out.code = val.code;
      if (typeof val.stack === "string") {
        out.stack = val.stack.split("\n").slice(0, 12).join("\n");
      }
      if ("cause" in val && val.cause !== undefined) {
        out.cause = walk(val.cause, depth + 1);
      }
      return out;
    }

    if (Array.isArray(val)) {
      return val.slice(0, 32).map((item) => walk(item, depth + 1));
    }

    const out = {};
    const keys = Object.keys(val).slice(0, 32);
    for (const k of keys) {
      out[k] = walk(val[k], depth + 1);
    }
    return out;
  }

  return walk(input, 0);
}

function toCallArguments(args = []) {
  return args.map((arg) => {
    if (arg === undefined) return {};
    if (typeof arg === "number") {
      if (Number.isNaN(arg)) return { unserializableValue: "NaN" };
      if (arg === Infinity) return { unserializableValue: "Infinity" };
      if (arg === -Infinity) return { unserializableValue: "-Infinity" };
      if (Object.is(arg, -0)) return { unserializableValue: "-0" };
    }
    return { value: arg };
  });
}

function buildFunctionDeclaration(fn) {
  if (typeof fn === "function") {
    return fn.toString();
  }
  if (typeof fn === "string") {
    const trimmed = fn.trim();
    if (
      /^(?:async\s+)?function\b/.test(trimmed) ||
      /^(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.test(trimmed)
    ) {
      return trimmed;
    }
    return `function() { return (${trimmed}); }`;
  }
  throw new TypeError("fn must be a function or function source string");
}

const SHIFTED_PUNCT = {
  "!": ["Digit1", 49], "@": ["Digit2", 50], "#": ["Digit3", 51],
  "$": ["Digit4", 52], "%": ["Digit5", 53], "^": ["Digit6", 54],
  "&": ["Digit7", 55], "*": ["Digit8", 56], "(": ["Digit9", 57],
  ")": ["Digit0", 48], "_": ["Minus", 189], "+": ["Equal", 187],
  "{": ["BracketLeft", 219], "}": ["BracketRight", 221], "|": ["Backslash", 220],
  ":": ["Semicolon", 186], '"': ["Quote", 222], "<": ["Comma", 188],
  ">": ["Period", 190], "?": ["Slash", 191], "~": ["Backquote", 192],
};

const PLAIN_PUNCT = {
  "-": ["Minus", 189], "=": ["Equal", 187], "[": ["BracketLeft", 219],
  "]": ["BracketRight", 221], "\\": ["Backslash", 220], ";": ["Semicolon", 186],
  "'": ["Quote", 222], ",": ["Comma", 188], ".": ["Period", 190],
  "/": ["Slash", 191], "`": ["Backquote", 192],
};

function describeAsciiKey(ch) {
  const codePoint = ch.charCodeAt(0);
  if (ch === "\n" || ch === "\r") {
    return { key: "Enter", code: "Enter", vk: 13, modifiers: 0, text: "\r" };
  }
  if (ch === "\t") {
    return { key: "Tab", code: "Tab", vk: 9, modifiers: 0, text: "" };
  }
  if (ch === " ") {
    return { key: " ", code: "Space", vk: 32, modifiers: 0, text: " " };
  }
  if (codePoint >= 65 && codePoint <= 90) {
    return { key: ch, code: `Key${ch}`, vk: codePoint, modifiers: 8, text: ch };
  }
  if (codePoint >= 97 && codePoint <= 122) {
    const upper = ch.toUpperCase();
    return { key: ch, code: `Key${upper}`, vk: upper.charCodeAt(0), modifiers: 0, text: ch };
  }
  if (codePoint >= 48 && codePoint <= 57) {
    return { key: ch, code: `Digit${ch}`, vk: codePoint, modifiers: 0, text: ch };
  }
  if (SHIFTED_PUNCT[ch]) {
    const [code, vk] = SHIFTED_PUNCT[ch];
    return { key: ch, code, vk, modifiers: 8, text: ch };
  }
  if (PLAIN_PUNCT[ch]) {
    const [code, vk] = PLAIN_PUNCT[ch];
    return { key: ch, code, vk, modifiers: 0, text: ch };
  }
  return { key: ch, code: "", vk: codePoint, modifiers: 0, text: ch };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class CleanCdpClient extends EventEmitter {
  #ws;
  #nextId = 1;
  #pending = new Map();
  #sessions = new Map();
  #frameToSession = new Map();
  #targetToSession = new Map();
  #autoAttachHooks = new Set();
  #autoAttachEnabled = false;
  #waitForDebuggerOnStart = false;
  #heartbeatTimer = null;
  #heartbeatInFlight = false;
  #closed = false;

  constructor({
    ws,
    wsUrl,
    cdpUrl = null,
    defaultTimeoutMs = 15000,
    heartbeatMs = 20000,
    waitForDebuggerOnStart = false,
  }) {
    super();
    this.#ws = ws;
    this.wsUrl = wsUrl;
    this.cdpUrl = cdpUrl;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.heartbeatMs = heartbeatMs;
    this.#waitForDebuggerOnStart = Boolean(waitForDebuggerOnStart);
    this.lastHeartbeatOkAt = null;
    this.heartbeatFailures = 0;

    this.#bindWsListeners();
    if (this.heartbeatMs > 0) {
      this.#scheduleHeartbeat();
    }
  }

  get closed() {
    return this.#closed;
  }

  get pendingCount() {
    return this.#pending.size;
  }

  #bindWsListeners() {
    this.#ws.addEventListener("message", (ev) => {
      this.#handleMessage(ev.data);
    });
    this.#ws.addEventListener("error", (ev) => {
      const err = new CdpError("CDP WebSocket error", {
        code: "CDP_WS_ERROR",
        data: ev?.message || String(ev?.type || "error"),
      });
      this.#rejectAllPending(err);
      if (this.listenerCount("error") > 0) {
        this.emit("error", err);
      }
    });
    this.#ws.addEventListener("close", (ev) => {
      this.#closed = true;
      this.#clearHeartbeat();
      const err = new CdpError(
        `CDP WebSocket closed (code=${ev?.code ?? "unknown"})`,
        { code: "CDP_WS_CLOSED", data: { code: ev?.code, reason: ev?.reason } }
      );
      this.#rejectAllPending(err);
      this.emit("close", { code: ev?.code, reason: ev?.reason });
    });
  }

  #clearHeartbeat() {
    if (this.#heartbeatTimer) {
      clearTimeout(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }
  }

  #scheduleHeartbeat() {
    this.#clearHeartbeat();
    if (this.#closed || this.heartbeatMs <= 0) return;
    this.#heartbeatTimer = setTimeout(async () => {
      if (this.#closed || this.#heartbeatInFlight) return;
      this.#heartbeatInFlight = true;
      try {
        const version = await this.send("Browser.getVersion", {}, { timeoutMs: 5000 });
        this.lastHeartbeatOkAt = Date.now();
        this.heartbeatFailures = 0;
        this.emit("heartbeat", { ok: true, browser: version.product, at: this.lastHeartbeatOkAt });
      } catch (err) {
        this.heartbeatFailures += 1;
        this.emit("heartbeatError", { error: safeInspectError(err), failures: this.heartbeatFailures });
      } finally {
        this.#heartbeatInFlight = false;
        this.#scheduleHeartbeat();
      }
    }, this.heartbeatMs);
    this.#heartbeatTimer.unref?.();
  }

  #rejectAllPending(err) {
    for (const [id, entry] of this.#pending) {
      clearTimeout(entry.timer);
      this.#pending.delete(id);
      entry.reject(err);
    }
  }

  #rejectSessionPending(sessionId, err) {
    if (!sessionId) return;
    for (const [id, entry] of this.#pending) {
      if (entry.sessionId === sessionId) {
        clearTimeout(entry.timer);
        this.#pending.delete(id);
        entry.reject(err);
      }
    }
  }

  #cleanupSession(sessionId) {
    const rec = this.#sessions.get(sessionId);
    if (!rec) return;
    this.#sessions.delete(sessionId);
    if (rec.targetId && this.#targetToSession.get(rec.targetId) === sessionId) {
      this.#targetToSession.delete(rec.targetId);
    }
    for (const fId of rec.frames) {
      if (this.#frameToSession.get(fId) === sessionId) {
        this.#frameToSession.delete(fId);
      }
    }
  }

  #handleMessage(raw) {
    let msg;
    try {
      const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
      msg = JSON.parse(text);
    } catch {
      return;
    }

    if (msg.id !== undefined) {
      const entry = this.#pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.#pending.delete(msg.id);
      if (msg.error) {
        entry.reject(
          new CdpError(
            `${entry.method} failed (${msg.error.code}): ${msg.error.message}`,
            {
              code: "CDP_RPC_ERROR",
              cdpCode: msg.error.code,
              method: entry.method,
              sessionId: entry.sessionId,
              data: msg.error.data,
            }
          )
        );
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }

    if (typeof msg.method === "string") {
      this.#handleEvent(msg.method, msg.params ?? {}, msg.sessionId ?? null);
    }
  }

  #handleEvent(method, params, sessionId) {
    if (method === "Target.attachedToTarget") {
      const childSessionId = params.sessionId;
      const targetInfo = params.targetInfo || {};
      const targetId = targetInfo.targetId || null;
      if (childSessionId) {
        this.#registerSession(childSessionId, targetInfo);
        this.#onAutoAttachedTarget({
          sessionId: childSessionId,
          targetInfo,
          waitingForDebugger: Boolean(params.waitingForDebugger),
        });
      }
      if (targetId && childSessionId) {
        this.#targetToSession.set(targetId, childSessionId);
      }
    } else if (method === "Target.detachedFromTarget") {
      const detachedSid = params.sessionId;
      this.#rejectSessionPending(
        detachedSid,
        new CdpError(`Target session detached: ${detachedSid}`, {
          code: "CDP_SESSION_DETACHED",
          sessionId: detachedSid,
        })
      );
      this.#cleanupSession(detachedSid);
      this.emit("sessionDetached", { sessionId: detachedSid, targetId: params.targetId });
    } else if (method === "Target.targetDestroyed") {
      const targetId = params.targetId;
      for (const [sid, rec] of [...this.#sessions.entries()]) {
        if (rec.targetId === targetId) {
          this.#rejectSessionPending(
            sid,
            new CdpError(`Target destroyed: ${targetId}`, {
              code: "CDP_TARGET_DESTROYED",
              sessionId: sid,
            })
          );
          this.#cleanupSession(sid);
        }
      }
      this.emit("targetDestroyed", { targetId });
    } else if (method === "Target.targetCrashed") {
      const targetId = params.targetId;
      for (const [sid, rec] of [...this.#sessions.entries()]) {
        if (rec.targetId === targetId) {
          this.#rejectSessionPending(
            sid,
            new CdpError(`Target crashed: ${targetId} (${params.status || "crashed"})`, {
              code: "CDP_TARGET_CRASHED",
              sessionId: sid,
              data: params,
            })
          );
        }
      }
      this.emit("targetCrashed", { targetId, status: params.status, errorCode: params.errorCode });
    } else if (method === "Inspector.targetCrashed" && sessionId) {
      this.#rejectSessionPending(
        sessionId,
        new CdpError(`Inspector target crashed on session ${sessionId}`, {
          code: "CDP_TARGET_CRASHED",
          sessionId,
        })
      );
      this.emit("targetCrashed", { sessionId, targetId: this.#sessions.get(sessionId)?.targetId });
    } else if (method === "Page.frameAttached" && sessionId && params.frameId) {
      this.#indexFrame(sessionId, params.frameId, false);
    } else if (method === "Page.frameNavigated" && sessionId && params.frame?.id) {
      const isMain = !params.frame.parentId;
      this.#indexFrame(sessionId, params.frame.id, isMain);
      this.#sessions.get(sessionId)?.isolatedWorlds.delete(params.frame.id);
    } else if (method === "Page.frameDetached" && params.frameId) {
      const ownerSid = this.#frameToSession.get(params.frameId);
      if (ownerSid) {
        this.#sessions.get(ownerSid)?.frames.delete(params.frameId);
        this.#sessions.get(ownerSid)?.isolatedWorlds.delete(params.frameId);
        this.#frameToSession.delete(params.frameId);
      }
    }

    this.emit("event", { method, params, sessionId });
    this.emit(method, params, sessionId);
  }

  #registerSession(sessionId, targetInfo = {}) {
    if (!this.#sessions.has(sessionId)) {
      this.#sessions.set(sessionId, {
        sessionId,
        targetId: targetInfo.targetId || null,
        targetInfo,
        mainFrameId: null,
        frames: new Set(),
        isolatedWorlds: new Map(),
      });
    } else if (targetInfo?.targetId) {
      const rec = this.#sessions.get(sessionId);
      rec.targetInfo = targetInfo;
      rec.targetId = targetInfo.targetId;
    }
    if (targetInfo?.targetId) {
      this.#targetToSession.set(targetInfo.targetId, sessionId);
    }
  }

  #indexFrame(sessionId, frameId, isMain = false) {
    if (!frameId || !sessionId) return;
    if (!this.#sessions.has(sessionId)) {
      this.#registerSession(sessionId, {});
    }
    const rec = this.#sessions.get(sessionId);
    rec.frames.add(frameId);
    if (isMain) rec.mainFrameId = frameId;
    this.#frameToSession.set(frameId, sessionId);
  }

  #onAutoAttachedTarget({ sessionId, targetInfo, waitingForDebugger }) {
    const run = async () => {
      try {
        if (this.#autoAttachEnabled) {
          const t = targetInfo?.type || "";
          if (t === "page" || t === "iframe" || t === "worker" || t === "service_worker" || t === "shared_worker") {
            await this.send(
              "Target.setAutoAttach",
              { autoAttach: true, waitForDebuggerOnStart: this.#waitForDebuggerOnStart, flatten: true },
              { sessionId, timeoutMs: 3000 }
            ).catch(() => {});
          }
        }
        for (const hook of this.#autoAttachHooks) {
          await Promise.race([
            Promise.resolve(hook({ sessionId, targetInfo, waitingForDebugger })),
            sleep(2500),
          ]).catch(() => {});
        }
      } finally {
        // Empirical Pitfall #4: ALWAYS resume EVERY waitingForDebugger:true target
        // (including internal browser_ui, other, and component service_worker targets).
        if (waitingForDebugger && !this.#closed) {
          await this.send("Runtime.runIfWaitingForDebugger", {}, { sessionId, timeoutMs: 3000 }).catch(() => {});
        }
      }
    };
    void run();
  }

  send(method, params = {}, sessionOrOpts = undefined) {
    if (this.#closed || this.#ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        new CdpError(`Cannot send ${method}: CDP WebSocket is not open`, {
          code: "CDP_WS_CLOSED",
          method,
        })
      );
    }

    const opts = typeof sessionOrOpts === "string" ? { sessionId: sessionOrOpts } : sessionOrOpts || {};
    const sessionId = opts.sessionId || undefined;
    const timeoutMs =
      typeof opts.timeoutMs === "number" && opts.timeoutMs > 0 ? opts.timeoutMs : this.defaultTimeoutMs;
    const id = this.#nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;

    return new Promise((resolve, reject) => {
      let aborted = false;
      const onAbort = () => {
        if (aborted) return;
        aborted = true;
        const entry = this.#pending.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          this.#pending.delete(id);
          reject(new CdpError(`CDP command aborted: ${method}`, { code: "CDP_ABORTED", method, sessionId }));
        }
      };

      if (opts.signal?.aborted) {
        onAbort();
        return;
      }
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        const entry = this.#pending.get(id);
        if (!entry) return;
        this.#pending.delete(id);
        opts.signal?.removeEventListener("abort", onAbort);
        reject(new CdpError(`CDP command timed out after ${timeoutMs}ms: ${method}`, {
          code: "CDP_TIMEOUT",
          method,
          sessionId,
        }));
      }, timeoutMs);
      timer.unref?.();

      this.#pending.set(id, {
        resolve: (val) => {
          opts.signal?.removeEventListener("abort", onAbort);
          resolve(val);
        },
        reject: (err) => {
          opts.signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
        timer,
        sessionId: sessionId || null,
        method,
        createdAt: Date.now(),
      });

      try {
        this.#ws.send(JSON.stringify(payload));
      } catch (sendErr) {
        clearTimeout(timer);
        this.#pending.delete(id);
        opts.signal?.removeEventListener("abort", onAbort);
        reject(new CdpError(`Failed to send CDP command ${method}`, {
          code: "CDP_SEND_FAILED",
          method,
          sessionId,
          cause: sendErr,
        }));
      }
    });
  }

  addAutoAttachHook(fn) {
    this.#autoAttachHooks.add(fn);
    return () => this.#autoAttachHooks.delete(fn);
  }

  async enableAutoAttach({
    waitForDebuggerOnStart = this.#waitForDebuggerOnStart,
    flatten = true,
    onAttached = null,
  } = {}) {
    this.#autoAttachEnabled = true;
    this.#waitForDebuggerOnStart = Boolean(waitForDebuggerOnStart);
    if (typeof onAttached === "function") {
      this.#autoAttachHooks.add(onAttached);
    }
    await this.send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: this.#waitForDebuggerOnStart,
      flatten: Boolean(flatten),
    });
    // Dummy Target.getTargetInfo flush to drain Chromium attach races.
    await this.send("Target.getTargetInfo", {}).catch(() => {});
  }

  async getMainFrameId(sessionId, { timeoutMs } = {}) {
    const res = await this.send("Page.getFrameTree", {}, { sessionId, timeoutMs });
    const walkTree = (node, isRoot) => {
      if (!node?.frame?.id) return;
      this.#indexFrame(sessionId, node.frame.id, isRoot);
      if (Array.isArray(node.childFrames)) {
        for (const child of node.childFrames) walkTree(child, false);
      }
    };
    walkTree(res.frameTree, true);
    const mainId = res.frameTree?.frame?.id;
    if (!mainId) {
      throw new CdpError("Unable to resolve main frameId from Page.getFrameTree", {
        code: "CDP_NO_MAIN_FRAME",
        sessionId,
      });
    }
    return mainId;
  }

  getSessionForFrame(frameId) {
    return this.#frameToSession.get(frameId) ?? null;
  }

  getSessionInfo(sessionId) {
    const rec = this.#sessions.get(sessionId);
    if (!rec) return null;
    return {
      sessionId: rec.sessionId,
      targetId: rec.targetId,
      targetInfo: rec.targetInfo,
      mainFrameId: rec.mainFrameId,
      frames: [...rec.frames],
    };
  }

  listSessions() {
    return [...this.#sessions.keys()].map((sid) => this.getSessionInfo(sid));
  }

  async attachToTarget(targetId, { enablePage = true, timeoutMs } = {}) {
    const { sessionId } = await this.send(
      "Target.attachToTarget",
      { targetId, flatten: true },
      { timeoutMs }
    );
    const info = await this.send("Target.getTargetInfo", { targetId }, { timeoutMs }).catch(
      () => ({ targetInfo: { targetId } })
    );
    this.#registerSession(sessionId, info.targetInfo || { targetId });
    let frameId = null;
    if (enablePage) {
      await this.send("Page.enable", {}, { sessionId, timeoutMs });
      frameId = await this.getMainFrameId(sessionId, { timeoutMs });
    }
    return { targetId, sessionId, frameId };
  }

  async createTab(url = "about:blank", { browserContextId, enablePage = true, timeoutMs } = {}) {
    const params = { url };
    if (browserContextId) params.browserContextId = browserContextId;
    const { targetId } = await this.send("Target.createTarget", params, { timeoutMs });
    return this.attachToTarget(targetId, { enablePage, timeoutMs });
  }

  async closeTab(targetId, { timeoutMs = 5000 } = {}) {
    return this.send("Target.closeTarget", { targetId }, { timeoutMs });
  }

  async createIsolatedContext(opts = {}) {
    const res = await this.send("Target.createBrowserContext", { disposeOnDetach: true, ...opts });
    return res.browserContextId;
  }

  async disposeIsolatedContext(browserContextId) {
    return this.send("Target.disposeBrowserContext", { browserContextId });
  }

  async evalIsolated(sessionId, frameId, fn, args = [], opts = {}) {
    const resolvedSessionId = sessionId || (frameId ? this.getSessionForFrame(frameId) : null);
    if (!resolvedSessionId) {
      throw new CdpError("evalIsolated requires a valid sessionId or indexed frameId", {
        code: "CDP_INVALID_SESSION",
      });
    }
    const targetFrameId = frameId || (await this.getMainFrameId(resolvedSessionId, opts));
    const worldName = opts.worldName || "qv_isolated";
    const rec = this.#sessions.get(resolvedSessionId);
    // frameNavigated/frameDetached evict by frame id. A composite string key
    // left the old document's context cached across same-tab navigations.
    let worlds = rec?.isolatedWorlds.get(targetFrameId);
    if (!worlds) {
      worlds = new Map();
      rec?.isolatedWorlds.set(targetFrameId, worlds);
    }
    let executionContextId = !opts.freshWorld && worlds.get(worldName);

    if (!executionContextId) {
      const world = await this.send(
        "Page.createIsolatedWorld",
        { frameId: targetFrameId, worldName, grantUniveralAccess: true },
        { sessionId: resolvedSessionId, timeoutMs: opts.timeoutMs }
      );
      executionContextId = world.executionContextId;
      if (rec && rec.isolatedWorlds.get(targetFrameId) !== worlds) {
        throw new CdpError("Frame changed while creating isolated world", {
          code: "CDP_FRAME_NAVIGATED", sessionId: resolvedSessionId,
        });
      }
      worlds.set(worldName, executionContextId);
    }

    const res = await this.send(
      "Runtime.callFunctionOn",
      {
        executionContextId,
        functionDeclaration: buildFunctionDeclaration(fn),
        arguments: toCallArguments(args),
        returnByValue: opts.returnByValue ?? true,
        awaitPromise: opts.awaitPromise ?? true,
        silent: opts.silent ?? false,
      },
      { sessionId: resolvedSessionId, timeoutMs: opts.timeoutMs }
    );

    if (res.exceptionDetails) {
      const inspected = await this.inspectExceptionDetails(resolvedSessionId, res.exceptionDetails, {
        maxDepth: 8,
      });
      throw new CdpError(inspected.description || inspected.text || "Isolated evaluation exception", {
        code: "CDP_EVAL_EXCEPTION",
        sessionId: resolvedSessionId,
        data: inspected,
      });
    }
    return opts.returnByValue === false ? res : res.result?.value;
  }

  async evalMainWorld(sessionId, frameId, fn, args = [], opts = {}) {
    const resolvedSessionId = sessionId || (frameId ? this.getSessionForFrame(frameId) : null);
    if (!resolvedSessionId) {
      throw new CdpError("evalMainWorld requires a valid sessionId or indexed frameId", {
        code: "CDP_INVALID_SESSION",
      });
    }
    const targetFrameId = frameId || (await this.getMainFrameId(resolvedSessionId, opts));
    const objectGroup = `qv_mw_${randomUUID().replace(/-/g, "")}`;
    const timeoutMs = opts.timeoutMs;

    try {
      const { executionContextId: isoCtxId } = await this.send(
        "Page.createIsolatedWorld",
        { frameId: targetFrameId, worldName: opts.worldName || "qv_mw_bridge", grantUniveralAccess: true },
        { sessionId: resolvedSessionId, timeoutMs }
      );

      const docEval = await this.send(
        "Runtime.evaluate",
        { expression: "document", contextId: isoCtxId, objectGroup, returnByValue: false },
        { sessionId: resolvedSessionId, timeoutMs }
      );
      const isoDocObjectId = docEval.result?.objectId;
      if (!isoDocObjectId) {
        throw new CdpError("Failed to obtain isolated document objectId", {
          code: "CDP_MAIN_WORLD_BRIDGE_FAILED",
          sessionId: resolvedSessionId,
        });
      }

      const desc = await this.send(
        "DOM.describeNode",
        { objectId: isoDocObjectId },
        { sessionId: resolvedSessionId, timeoutMs }
      );
      const backendNodeId = desc.node?.backendNodeId;
      if (!backendNodeId) {
        throw new CdpError("DOM.describeNode did not return backendNodeId", {
          code: "CDP_MAIN_WORLD_BRIDGE_FAILED",
          sessionId: resolvedSessionId,
        });
      }

      const resolved = await this.send(
        "DOM.resolveNode",
        { backendNodeId, objectGroup },
        { sessionId: resolvedSessionId, timeoutMs }
      );
      const mainDocObjectId = resolved.object?.objectId;
      const parsedId = parseRemoteObjectId(mainDocObjectId);
      if (!parsedId) {
        throw new CdpError(`DOM.resolveNode returned unparseable objectId: ${String(mainDocObjectId)}`, {
          code: "CDP_INVALID_OBJECT_ID",
          sessionId: resolvedSessionId,
        });
      }

      const res = await this.send(
        "Runtime.callFunctionOn",
        {
          executionContextId: parsedId.executionContextId,
          functionDeclaration: buildFunctionDeclaration(fn),
          arguments: toCallArguments(args),
          returnByValue: opts.returnByValue ?? true,
          awaitPromise: opts.awaitPromise ?? true,
          silent: opts.silent ?? false,
        },
        { sessionId: resolvedSessionId, timeoutMs }
      );

      if (res.exceptionDetails) {
        const inspected = await this.inspectExceptionDetails(resolvedSessionId, res.exceptionDetails, {
          maxDepth: 8,
        });
        throw new CdpError(inspected.description || inspected.text || "Main-world evaluation exception", {
          code: "CDP_EVAL_EXCEPTION",
          sessionId: resolvedSessionId,
          data: inspected,
        });
      }
      return opts.returnByValue === false ? res : res.result?.value;
    } finally {
      await this.send(
        "Runtime.releaseObjectGroup",
        { objectGroup },
        { sessionId: resolvedSessionId, timeoutMs: 3000 }
      ).catch(() => {});
    }
  }

  async inspectRemoteObject(
    sessionId,
    objectId,
    { maxDepth = MAX_INSPECT_DEPTH, maxNodes = MAX_INSPECT_NODES, timeoutMs = 4000 } = {}
  ) {
    const cappedDepth = Math.max(1, Math.min(Number(maxDepth), MAX_INSPECT_DEPTH));
    const cappedNodes = Math.max(1, Math.min(Number(maxNodes), MAX_INSPECT_NODES));
    const visitedIds = new Set();
    const toRelease = [];
    let nodeCount = 0;

    const walk = async (oid, depth) => {
      if (nodeCount >= cappedNodes) return "[MaxNodesExceeded]";
      if (depth >= cappedDepth) return `[MaxDepth:${cappedDepth}]`;
      if (visitedIds.has(oid)) return "[CircularObjectId]";
      visitedIds.add(oid);
      nodeCount += 1;

      const propsRes = await this.send(
        "Runtime.getProperties",
        { objectId: oid, ownProperties: true, generatePreview: false },
        { sessionId, timeoutMs }
      ).catch((err) => ({ __error: err.message }));

      if (propsRes.__error) return { __error: propsRes.__error };
      const out = {};
      for (const prop of (propsRes.result || []).slice(0, 32)) {
        if (!prop.value) continue;
        if ("value" in prop.value) {
          out[prop.name] = prop.value.value;
        } else if (prop.value.objectId) {
          toRelease.push(prop.value.objectId);
          out[prop.name] =
            depth + 1 >= cappedDepth
              ? `[MaxDepth:${cappedDepth}]`
              : await walk(prop.value.objectId, depth + 1);
        } else {
          out[prop.name] = prop.value.description ?? prop.value.unserializableValue ?? prop.value.type;
        }
      }
      return out;
    };

    try {
      return await walk(objectId, 0);
    } finally {
      for (const id of toRelease) {
        await this.send("Runtime.releaseObject", { objectId: id }, { sessionId, timeoutMs: 1500 }).catch(
          () => {}
        );
      }
    }
  }

  async inspectExceptionDetails(sessionId, exceptionDetails, opts = {}) {
    const base = {
      text: exceptionDetails?.text || "Uncaught exception",
      lineNumber: exceptionDetails?.lineNumber,
      columnNumber: exceptionDetails?.columnNumber,
      description: exceptionDetails?.exception?.description || null,
      className: exceptionDetails?.exception?.className || null,
    };
    const oid = exceptionDetails?.exception?.objectId;
    if (oid && sessionId) {
      base.properties = await this.inspectRemoteObject(sessionId, oid, opts);
    }
    return base;
  }

  safeInspectError(input, opts = {}) {
    return safeInspectError(input, opts);
  }

  async safeCaptureScreenshot(sessionId, opts = {}) {
    const {
      format = "png",
      quality,
      clip,
      fromSurface = true,
      bringToFront = false,
      timeoutMs = 8000,
    } = opts;

    let targetId = this.#sessions.get(sessionId)?.targetId || null;
    if (!targetId) {
      const info = await this.send("Target.getTargetInfo", {}, { sessionId, timeoutMs: 3000 }).catch(
        () => null
      );
      targetId = info?.targetInfo?.targetId || null;
    }

    if (targetId) {
      const winInfo = await this.send(
        "Browser.getWindowForTarget",
        { targetId },
        { timeoutMs: 3000 }
      ).catch(() => null);

      if (winInfo?.bounds?.windowState === "minimized") {
        if (!bringToFront) {
          throw new CdpError(
            "Target browser window is minimized; refusing screenshot to avoid 180s compositor hang (pass bringToFront: true to restore)",
            { code: "WINDOW_MINIMIZED", sessionId, data: winInfo }
          );
        }
        await this.send(
          "Browser.setWindowBounds",
          { windowId: winInfo.windowId, bounds: { windowState: "normal" } },
          { timeoutMs: 3000 }
        );
        await this.send("Page.bringToFront", {}, { sessionId, timeoutMs: 3000 });
        await sleep(150);
      } else if (bringToFront) {
        await this.send("Page.bringToFront", {}, { sessionId, timeoutMs: 3000 }).catch(() => {});
      }
    }

    const params = { format, fromSurface };
    if (typeof quality === "number") params.quality = quality;
    if (clip) params.clip = clip;

    return this.send("Page.captureScreenshot", params, { sessionId, timeoutMs });
  }

  async insertText(sessionId, text, { timeoutMs } = {}) {
    return this.send("Input.insertText", { text: String(text) }, { sessionId, timeoutMs });
  }

  async typeAscii(sessionId, text, { delayMs = 0, jitterMs = 0, timeoutMs } = {}) {
    for (const ch of String(text)) {
      const desc = describeAsciiKey(ch);
      await this.send(
        "Input.dispatchKeyEvent",
        {
          type: "rawKeyDown",
          key: desc.key,
          code: desc.code,
          windowsVirtualKeyCode: desc.vk,
          nativeVirtualKeyCode: desc.vk,
          modifiers: desc.modifiers,
        },
        { sessionId, timeoutMs }
      );
      if (desc.text) {
        await this.send(
          "Input.dispatchKeyEvent",
          {
            type: "char",
            text: desc.text,
            unmodifiedText: desc.text,
            key: desc.key,
            code: desc.code,
            windowsVirtualKeyCode: desc.vk,
            nativeVirtualKeyCode: desc.vk,
            modifiers: desc.modifiers,
          },
          { sessionId, timeoutMs }
        );
      }
      await this.send(
        "Input.dispatchKeyEvent",
        {
          type: "keyUp",
          key: desc.key,
          code: desc.code,
          windowsVirtualKeyCode: desc.vk,
          nativeVirtualKeyCode: desc.vk,
          modifiers: desc.modifiers,
        },
        { sessionId, timeoutMs }
      );
      if (delayMs > 0 || jitterMs > 0) {
        const wait = delayMs + (jitterMs > 0 ? Math.floor(Math.random() * jitterMs) : 0);
        if (wait > 0) await sleep(wait);
      }
    }
  }

  async clickCss(sessionId, x, y, { button = "left", clickCount = 1, timeoutMs } = {}) {
    await this.send(
      "Input.dispatchMouseEvent",
      { type: "mouseMoved", x, y, button: "none", buttons: 0 },
      { sessionId, timeoutMs }
    );
    await this.send(
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x, y, button, buttons: 1, clickCount },
      { sessionId, timeoutMs }
    );
    await this.send(
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x, y, button, buttons: 0, clickCount },
      { sessionId, timeoutMs }
    );
  }

  waitForEvent(method, predicate = null, timeoutMs = this.defaultTimeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off(method, onEv);
        reject(
          new CdpError(`Timed out waiting for event ${method} after ${timeoutMs}ms`, {
            code: "CDP_EVENT_TIMEOUT",
            method,
          })
        );
      }, timeoutMs);
      timer.unref?.();

      const onEv = (params, sessionId) => {
        if (!predicate || predicate(params, sessionId)) {
          clearTimeout(timer);
          this.off(method, onEv);
          resolve({ params, sessionId });
        }
      };
      this.on(method, onEv);
    });
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearHeartbeat();
    this.#rejectAllPending(new CdpError("CDP client closed", { code: "CDP_CLIENT_CLOSED" }));
    try {
      if (this.#ws.readyState === WebSocket.OPEN || this.#ws.readyState === WebSocket.CONNECTING) {
        this.#ws.close();
      }
    } catch {}
  }
}

export async function createCleanCdpClient({
  cdpUrl = undefined,
  wsUrl = undefined,
  connectTimeoutMs = 5000,
  defaultTimeoutMs = 15000,
  heartbeatMs = 20000,
  waitForDebuggerOnStart = false,
  autoAttach = undefined,
  allowedPorts = undefined,
} = {}) {
  let resolvedWsUrl = wsUrl;
  let safeCdpUrl = null;

  if (!resolvedWsUrl) {
    safeCdpUrl = validateCdpUrl(cdpUrl || "http://127.0.0.1:9333", allowedPorts);
    const res = await fetch(`${safeCdpUrl}/json/version`, {
      signal: AbortSignal.timeout(connectTimeoutMs),
    });
    if (!res.ok) {
      throw new CdpError(`CDP /json/version returned HTTP ${res.status}`, {
        code: "CDP_DISCOVERY_FAILED",
      });
    }
    const ver = await res.json();
    resolvedWsUrl = ver.webSocketDebuggerUrl;
  }

  const safeWsUrl = validateCdpWsUrl(resolvedWsUrl, allowedPorts);

  const ws = await new Promise((resolve, reject) => {
    const socket = new WebSocket(safeWsUrl);
    const timer = setTimeout(() => {
      try {
        socket.close();
      } catch {}
      reject(
        new CdpError(`CDP WebSocket connect timed out after ${connectTimeoutMs}ms`, {
          code: "CDP_CONNECT_TIMEOUT",
        })
      );
    }, connectTimeoutMs);
    timer.unref?.();

    const onOpen = () => {
      clearTimeout(timer);
      socket.removeEventListener("error", onError);
      resolve(socket);
    };
    const onError = (ev) => {
      clearTimeout(timer);
      socket.removeEventListener("open", onOpen);
      reject(
        new CdpError(`CDP WebSocket connection failed: ${ev?.message || "error"}`, {
          code: "CDP_CONNECT_FAILED",
        })
      );
    };
    socket.addEventListener("open", onOpen, { once: true });
    socket.addEventListener("error", onError, { once: true });
  });

  const client = new CleanCdpClient({
    ws,
    wsUrl: safeWsUrl,
    cdpUrl: safeCdpUrl,
    defaultTimeoutMs,
    heartbeatMs,
    waitForDebuggerOnStart,
  });

  if (autoAttach === true || (autoAttach === undefined && waitForDebuggerOnStart === true)) {
    await client.enableAutoAttach({ waitForDebuggerOnStart: Boolean(waitForDebuggerOnStart) });
  }

  return client;
}
