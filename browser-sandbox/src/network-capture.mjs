import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const DEFAULT_MAX_TOTAL_BUFFER = 64 * 1024 * 1024;
const DEFAULT_MAX_RESOURCE_BUFFER = 10 * 1024 * 1024;
const DEFAULT_MAX_POST_DATA = 65536;
const DEFAULT_RING_CAPACITY = 3000;
const DEFAULT_CAS_THRESHOLD = 32 * 1024;
const DEFAULT_CAS_MAX_BODY = 10 * 1024 * 1024;

const SENSITIVE_HEADER_KEYS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-access-token",
  "x-csrf-token",
  "x-xsrf-token",
  "x-session-token",
  "x-session-id",
  "x-secret",
  "private-token",
  "x-amz-security-token",
  "x-goog-api-key",
]);

const SENSITIVE_HEADER_SUBSTRINGS = [
  "token",
  "secret",
  "auth",
  "cookie",
  "api-key",
  "apikey",
  "session",
  "password",
  "credential",
];

const SENSITIVE_PARAM_KEYS = new Set([
  "code",
  "token",
  "access_token",
  "id_token",
  "refresh_token",
  "api_key",
  "apikey",
  "key",
  "secret",
  "password",
  "passwd",
  "pwd",
  "auth",
  "authorization",
  "session",
  "session_id",
  "sid",
  "jwt",
  "signature",
  "sig",
  "client_secret",
  "x-amz-signature",
  "x-amz-credential",
  "x-amz-security-token",
]);

const REDACTION_PATTERNS = [
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "[REDACTED:PEM_KEY]",
  ],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi, "$1 [REDACTED:AUTH_TOKEN]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED:JWT]"],
  [/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g, "[REDACTED:API_KEY]"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED:GH_TOKEN]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED:AWS_KEY]"],
  [
    /("(?:password|passwd|secret|token|access_token|id_token|refresh_token|api_key|apiKey|authorization|cookie|private_key|client_secret|session_id)"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/gi,
    "$1[REDACTED:SECRET]$3",
  ],
  [
    /(\b(?:password|passwd|secret|token|access_token|id_token|refresh_token|api_key|apikey|client_secret|authorization|code)=)([^&\s#;"']+)/gi,
    "$1[REDACTED]",
  ],
  [/^((?:set-)?cookie\s*:\s*)(.+)$/gim, "$1[REDACTED:COOKIE]"],
];

/**
 * Fail-closed synchronous text redactor.
 * Strips PEM keys, JWTs, Bearer/Basic tokens, sk-/ghp_/AKIA keys, secret JSON fields,
 * query/form secrets, and Cookie header lines.
 */
export function redactSensitiveText(input) {
  if (input === null || input === undefined) return "";
  try {
    let text = typeof input === "string" ? input : String(input);
    for (const [regex, replacement] of REDACTION_PATTERNS) {
      text = text.replace(regex, replacement);
    }
    return text;
  } catch {
    return "[REDACTED:FAIL_CLOSED]";
  }
}

export function redactUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return "";
  try {
    const u = new URL(rawUrl);
    if (u.username || u.password) {
      u.username = u.username ? "REDACTED" : "";
      u.password = u.password ? "REDACTED" : "";
    }
    for (const key of [...u.searchParams.keys()]) {
      if (SENSITIVE_PARAM_KEYS.has(key.toLowerCase())) {
        u.searchParams.set(key, "[REDACTED]");
      }
    }
    if (u.hash && u.hash.length > 1) {
      u.hash = `#${redactSensitiveText(u.hash.slice(1))}`;
    }
    return redactSensitiveText(u.toString());
  } catch {
    return redactSensitiveText(rawUrl);
  }
}

function isSensitiveHeaderName(name) {
  const lower = String(name || "").toLowerCase();
  if (SENSITIVE_HEADER_KEYS.has(lower)) return true;
  for (const sub of SENSITIVE_HEADER_SUBSTRINGS) {
    if (lower.includes(sub)) return true;
  }
  return false;
}

/**
 * Fail-closed synchronous HTTP header redactor.
 */
export function redactHeaders(headers) {
  if (!headers || typeof headers !== "object") return {};
  try {
    const out = {};
    for (const [k, v] of Object.entries(headers)) {
      if (isSensitiveHeaderName(k)) {
        out[k] = "[REDACTED:HEADER]";
      } else {
        const lower = k.toLowerCase();
        if (lower === "referer" || lower === "location") {
          out[k] = redactUrl(String(v ?? ""));
        } else {
          out[k] = redactSensitiveText(String(v ?? ""));
        }
      }
    }
    return out;
  } catch {
    return { _error: "[REDACTED:FAIL_CLOSED]" };
  }
}

function isBinaryMediaMime(mimeType) {
  const m = String(mimeType || "").toLowerCase();
  return (
    m.startsWith("video/") ||
    m.startsWith("audio/") ||
    m.startsWith("image/") ||
    m.startsWith("font/") ||
    m === "application/octet-stream"
  );
}

class BoundedZstdNdjsonSink {
  constructor(filePath) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.filePath = filePath;
    this.zstd = zlib.createZstdCompress();
    this.out = fs.createWriteStream(filePath);
    this.zstd.pipe(this.out);
    this.linesWritten = 0;
    this.closed = false;
    this.backpressureWaits = 0;
    this.finishPromise = new Promise((resolve, reject) => {
      this.out.once("finish", resolve);
      this.out.once("error", reject);
      this.zstd.once("error", reject);
    });
  }

  async writeRecord(obj) {
    if (this.closed) return;
    const line = `${JSON.stringify(obj)}\n`;
    const ok = this.zstd.write(line, "utf8");
    this.linesWritten += 1;
    if (!ok) {
      this.backpressureWaits += 1;
      await new Promise((resolve) => this.zstd.once("drain", resolve));
    }
  }

  async close() {
    if (this.closed) return this.finishPromise;
    this.closed = true;
    this.zstd.end();
    await this.finishPromise;
  }
}

function decodeCdpBody(body, base64Encoded) {
  if (typeof body !== "string" || body.length === 0) return Buffer.alloc(0);
  return base64Encoded ? Buffer.from(body, "base64") : Buffer.from(body, "utf8");
}

function makeKey(sessionId, requestId) {
  return `${sessionId || "browser"}::${requestId}`;
}

export function attachNetworkCapture(cdpClient, options = {}) {
  const {
    maxTotalBufferSize = DEFAULT_MAX_TOTAL_BUFFER,
    maxResourceBufferSize = DEFAULT_MAX_RESOURCE_BUFFER,
    maxPostDataSize = DEFAULT_MAX_POST_DATA,
    ringCapacity = DEFAULT_RING_CAPACITY,
    captureDir = null,
    ndjsonPath = null,
    casThresholdBytes = DEFAULT_CAS_THRESHOLD,
    casMaxBodyBytes = DEFAULT_CAS_MAX_BODY,
    streamFilter = null,
    autoAttach = true,
    redactBodies = true,
    mode = "clean",
  } = options;

  const emitter = new EventEmitter();
  const active = new Map();
  const wsMap = new Map();
  const enabledSessions = new Set();
  const pendingFinalizers = new Set();
  const ring = [];
  let totalCaptured = 0;
  let droppedEvents = 0;
  let casFilesWritten = 0;

  const resolvedNdjsonPath =
    ndjsonPath || (captureDir ? path.join(captureDir, "capture.ndjson.zst") : null);
  const casDir = captureDir ? path.join(captureDir, "cas") : null;
  const sink = resolvedNdjsonPath ? new BoundedZstdNdjsonSink(resolvedNdjsonPath) : null;

  let writeChain = Promise.resolve();
  let queuedWrites = 0;
  const MAX_QUEUED_WRITES = 4096;

  function enqueuePersist(summary) {
    if (!sink || sink.closed) return;
    if (queuedWrites >= MAX_QUEUED_WRITES) {
      droppedEvents += 1;
      return;
    }
    queuedWrites += 1;
    writeChain = writeChain
      .then(() => sink.writeRecord(summary))
      .catch(() => {
        droppedEvents += 1;
      })
      .finally(() => {
        queuedWrites -= 1;
      });
  }

  function storeBody(rawBuffer, mimeType = "") {
    if (!rawBuffer || rawBuffer.length === 0) return null;
    if (rawBuffer.length > casMaxBodyBytes || isBinaryMediaMime(mimeType)) {
      return {
        skipped: true,
        reason: rawBuffer.length > casMaxBodyBytes ? "exceeds_max_body" : "binary_media",
        byteLength: rawBuffer.length,
        mimeType,
      };
    }
    const text = rawBuffer.toString("utf8");
    const safeText = redactBodies ? redactSensitiveText(text) : text;
    const safeBuf = Buffer.from(safeText, "utf8");
    const sha256 = createHash("sha256").update(safeBuf).digest("hex");

    if (casDir && safeBuf.length > casThresholdBytes) {
      fs.mkdirSync(casDir, { recursive: true });
      const casPath = path.join(casDir, `${sha256}.txt`);
      if (!fs.existsSync(casPath)) {
        fs.writeFileSync(casPath, safeBuf);
        casFilesWritten += 1;
      }
      return {
        spilled: true,
        casPath,
        sha256,
        byteLength: safeBuf.length,
        preview: safeText.slice(0, 512),
      };
    }
    return {
      spilled: false,
      sha256,
      byteLength: safeBuf.length,
      text: safeText,
    };
  }

  function pushToRing(entry) {
    totalCaptured += 1;
    if (ring.length >= ringCapacity) {
      ring.shift();
    }
    ring.push(entry);
    enqueuePersist(entry);
    emitter.emit("record", entry);
  }

  function getOrCreateRecord(sessionId, requestId) {
    const key = makeKey(sessionId, requestId);
    let rec = active.get(key);
    if (!rec) {
      const targetInfo = sessionId ? cdpClient?.getSessionInfo?.(sessionId)?.targetInfo : null;
      rec = {
        key,
        sessionId: sessionId || null,
        requestId,
        targetType: targetInfo?.type || "page",
        hops: [],
        currentHop: null,
        pendingExtraReq: [],
        pendingExtraResp: [],
        earlyHints: [],
        streamedBuffers: [],
        streamedText: null,
        streamedBytes: 0,
        streamingActive: false,
        streamFallbackUsed: false,
        streamPromise: null,
        decodedBodyBytes: 0,
        finalEncodedDataLength: null,
        finalEncodedBodyLength: null,
        totalChainWireBytes: 0,
        headerWireEstimate: null,
        bodyRef: null,
        finished: false,
        failed: false,
        failureText: null,
        startedAt: Date.now(),
      };
      active.set(key, rec);
    }
    return rec;
  }

  function attachQueuedExtras(rec) {
    if (!rec.currentHop) return;
    while (rec.pendingExtraReq.length > 0 && !rec.currentHop.requestExtraHeaders) {
      rec.currentHop.requestExtraHeaders = rec.pendingExtraReq.shift();
    }
    while (rec.pendingExtraResp.length > 0 && !rec.currentHop.responseExtraHeaders) {
      rec.currentHop.responseExtraHeaders = rec.pendingExtraResp.shift();
    }
  }

  function shouldStreamResponse(url, response) {
    const headers = response?.headers || {};
    const ctKey = Object.keys(headers).find((k) => k.toLowerCase() === "content-type");
    const ct = String(ctKey ? headers[ctKey] : response?.mimeType || "").toLowerCase();
    if (ct.includes("text/event-stream")) return true;
    if (typeof streamFilter === "function") {
      try {
        return Boolean(streamFilter(url, response));
      } catch {
        return false;
      }
    }
    return false;
  }

  function buildSummary(rec) {
    const allHops = [...rec.hops];
    if (rec.currentHop) allHops.push(rec.currentHop);
    const finalHop = allHops[allHops.length - 1] || null;
    const response = finalHop?.response || null;
    return {
      key: rec.key,
      sessionId: rec.sessionId,
      requestId: rec.requestId,
      targetType: rec.targetType,
      url: finalHop?.url || "",
      method: finalHop?.method || "",
      resourceType: finalHop?.resourceType || "Other",
      status: response?.status ?? null,
      mimeType: response?.mimeType ?? null,
      protocol: response?.protocol ?? null,
      fromDiskCache: Boolean(response?.fromDiskCache),
      fromServiceWorker: Boolean(response?.fromServiceWorker),
      serviceWorkerResponseSource: response?.serviceWorkerResponseSource ?? null,
      hopCount: allHops.length,
      hops: allHops,
      earlyHints: rec.earlyHints,
      totalChainWireBytes: rec.totalChainWireBytes,
      encodedDataLength: rec.finalEncodedDataLength,
      encodedBodyLength: rec.finalEncodedBodyLength,
      headerWireEstimate: rec.headerWireEstimate,
      decodedBodyBytes: rec.decodedBodyBytes,
      streamedBytes: rec.streamedBytes,
      streamedText: rec.streamedText,
      streamFallbackUsed: rec.streamFallbackUsed,
      bodyRef: rec.bodyRef,
      finished: rec.finished,
      failed: rec.failed,
      failureText: rec.failureText,
      startedAt: rec.startedAt,
      finishedAt: Date.now(),
    };
  }

  function onRequestWillBeSent(params, sessionId) {
    const rec = getOrCreateRecord(sessionId, params.requestId);
    if (params.redirectResponse && rec.currentHop) {
      const rr = params.redirectResponse;
      rec.currentHop.response = {
        status: rr.status,
        statusText: rr.statusText,
        headers: redactHeaders(rr.headers),
        mimeType: rr.mimeType,
        protocol: rr.protocol,
        fromDiskCache: Boolean(rr.fromDiskCache),
        fromServiceWorker: Boolean(rr.fromServiceWorker),
        encodedDataLength:
          typeof rr.encodedDataLength === "number" && rr.encodedDataLength >= 0
            ? rr.encodedDataLength
            : 0,
      };
      rec.hops.push(rec.currentHop);
      rec.currentHop = null;
    }

    const req = params.request || {};
    rec.currentHop = {
      url: redactUrl(req.url || ""),
      method: req.method || "GET",
      headers: redactHeaders(req.headers),
      hasPostData: Boolean(req.hasPostData),
      postData:
        typeof req.postData === "string"
          ? redactSensitiveText(req.postData.slice(0, maxPostDataSize))
          : null,
      resourceType: params.type || "Other",
      timestamp: params.timestamp,
      wallTime: params.wallTime,
      requestExtraHeaders: null,
      responseExtraHeaders: null,
      response: null,
    };
    attachQueuedExtras(rec);
  }

  function onRequestExtraInfo(params, sessionId) {
    const rec = getOrCreateRecord(sessionId, params.requestId);
    const safeHeaders = redactHeaders(params.headers);
    rec.pendingExtraReq.push(safeHeaders);
    attachQueuedExtras(rec);
  }

  function onResponseExtraInfo(params, sessionId) {
    const rec = getOrCreateRecord(sessionId, params.requestId);
    const safeHeaders = redactHeaders(params.headers);
    rec.pendingExtraResp.push({
      headers: safeHeaders,
      statusCode: params.statusCode,
      headersTextLength:
        typeof params.headersText === "string" ? Buffer.byteLength(params.headersText, "utf8") : null,
    });
    attachQueuedExtras(rec);
  }

  function onResponseEarlyHints(params, sessionId) {
    const rec = getOrCreateRecord(sessionId, params.requestId);
    rec.earlyHints.push({
      headers: redactHeaders(params.headers),
      at: Date.now(),
    });
  }

  function onResponseReceived(params, sessionId) {
    const rec = getOrCreateRecord(sessionId, params.requestId);
    if (!rec.currentHop) {
      rec.currentHop = {
        url: redactUrl(params.response?.url || ""),
        method: "GET",
        headers: {},
        hasPostData: false,
        postData: null,
        resourceType: params.type || "Other",
        requestExtraHeaders: null,
        responseExtraHeaders: null,
        response: null,
      };
    }
    const resp = params.response || {};
    rec.currentHop.resourceType = params.type || rec.currentHop.resourceType;
    rec.currentHop.response = {
      status: resp.status,
      statusText: resp.statusText,
      headers: redactHeaders(resp.headers),
      mimeType: resp.mimeType,
      protocol: resp.protocol,
      remoteIPAddress: resp.remoteIPAddress || null,
      remotePort: resp.remotePort ?? null,
      fromDiskCache: Boolean(resp.fromDiskCache),
      fromServiceWorker: Boolean(resp.fromServiceWorker),
      serviceWorkerResponseSource: resp.serviceWorkerResponseSource ?? null,
      encodedDataLength:
        typeof resp.encodedDataLength === "number" && resp.encodedDataLength >= 0
          ? resp.encodedDataLength
          : 0,
      securityDetails: resp.securityDetails
        ? {
            protocol: resp.securityDetails.protocol,
            keyExchange: resp.securityDetails.keyExchange,
            keyExchangeGroup: resp.securityDetails.keyExchangeGroup,
            cipher: resp.securityDetails.cipher,
            subjectName: resp.securityDetails.subjectName,
            encryptedClientHello: Boolean(resp.securityDetails.encryptedClientHello),
          }
        : null,
    };
    attachQueuedExtras(rec);

    if (shouldStreamResponse(resp.url || rec.currentHop.url, resp)) {
      rec.streamingActive = true;
      rec.streamPromise = cdpClient
        .send("Network.streamResourceContent", { requestId: params.requestId }, { sessionId, timeoutMs: 5000 })
        .then((res) => {
          if (res?.bufferedData) {
            const buf = Buffer.from(res.bufferedData, "base64");
            rec.streamedBuffers.unshift(buf);
            rec.streamedBytes += buf.length;
          }
        })
        .catch(async (err) => {
          // Live Chrome 159 race catch: fast small/zstd loopback responses hit -32602
          // ("already finished loading") -> mandatory fallback to Network.getResponseBody.
          rec.streamingActive = false;
          if (err?.cdpCode === -32602 || /already finished|not found/i.test(err?.message || "")) {
            rec.streamFallbackUsed = true;
            const bodyRes = await cdpClient
              .send("Network.getResponseBody", { requestId: params.requestId }, { sessionId, timeoutMs: 5000 })
              .catch(() => null);
            if (bodyRes && typeof bodyRes.body === "string") {
              const rawBuf = decodeCdpBody(bodyRes.body, bodyRes.base64Encoded);
              rec.streamedBuffers = [rawBuf];
              rec.streamedBytes = rawBuf.length;
              emitter.emit("streamFallback", {
                requestId: params.requestId,
                sessionId,
                byteLength: rawBuf.length,
              });
            }
          }
        });
    }
  }

  function onDataReceived(params, sessionId) {
    const rec = getOrCreateRecord(sessionId, params.requestId);
    if (typeof params.dataLength === "number" && params.dataLength > 0) {
      rec.decodedBodyBytes += params.dataLength;
    }
    if (typeof params.data === "string" && params.data.length > 0) {
      const chunkBuf = Buffer.from(params.data, "base64");
      rec.streamedBuffers.push(chunkBuf);
      rec.streamedBytes += chunkBuf.length;
      const chunkText = redactBodies
        ? redactSensitiveText(chunkBuf.toString("utf8"))
        : chunkBuf.toString("utf8");
      emitter.emit("streamChunk", {
        requestId: params.requestId,
        sessionId,
        chunk: chunkText,
        byteLength: chunkBuf.length,
      });
    }
  }

  function onLoadingFinished(params, sessionId) {
    const rec = getOrCreateRecord(sessionId, params.requestId);
    const encData =
      typeof params.encodedDataLength === "number" && params.encodedDataLength >= 0
        ? params.encodedDataLength
        : null;
    const encBody =
      typeof params.encodedBodyLength === "number" && params.encodedBodyLength >= 0
        ? params.encodedBodyLength
        : null;

    rec.finalEncodedDataLength = encData;
    rec.finalEncodedBodyLength = encBody;

    const redirectWireSum = rec.hops.reduce((sum, hop) => {
      const n = hop.response?.encodedDataLength;
      return sum + (typeof n === "number" && n > 0 ? n : 0);
    }, 0);
    rec.totalChainWireBytes = redirectWireSum + (encData ?? 0);

    const resp = rec.currentHop?.response;
    const fromSW = Boolean(resp?.fromServiceWorker);
    const fromCache = Boolean(resp?.fromDiskCache);
    // Eliminates Chrome 159 SW CacheStorage -556 bug (encodedDataLength=0, encodedBodyLength=556).
    if (
      !fromSW &&
      !fromCache &&
      encData !== null &&
      encBody !== null &&
      encData >= encBody &&
      encBody > 0
    ) {
      rec.headerWireEstimate = encData - encBody;
    } else {
      rec.headerWireEstimate = null;
    }

    rec.finished = true;
    const commitRecord = () => {
      if (rec.streamedBuffers.length > 0) {
        const combined = Buffer.concat(rec.streamedBuffers);
        rec.bodyRef = storeBody(combined, resp?.mimeType || "");
        rec.streamedText = rec.bodyRef?.text ?? rec.bodyRef?.preview ?? "";
      }
      const summary = buildSummary(rec);
      active.delete(rec.key);
      pushToRing(summary);
    };

    if (rec.streamPromise) {
      const finalizePromise = rec.streamPromise
        .then(async () => {
          // Chrome 159 under configureDurableMessages can return bufferedData="" from
          // streamResourceContent for chunks received before the RPC, leaving streamedBytes
          // shorter than decodedBodyBytes. Recover the complete lossless body via getResponseBody.
          const needsRecovery =
            (rec.decodedBodyBytes > 0 && rec.streamedBytes < rec.decodedBodyBytes) ||
            (rec.streamingActive && rec.streamedBuffers.length === 0);
          if (needsRecovery && cdpClient && !cdpClient.closed) {
            const bodyRes = await cdpClient
              .send("Network.getResponseBody", { requestId: params.requestId }, { sessionId, timeoutMs: 5000 })
              .catch(() => null);
            if (bodyRes && typeof bodyRes.body === "string") {
              const rawBuf = decodeCdpBody(bodyRes.body, bodyRes.base64Encoded);
              if (rawBuf.length >= rec.streamedBytes) {
                rec.streamedBuffers = [rawBuf];
                rec.streamedBytes = rawBuf.length;
                rec.streamFallbackUsed = true;
                emitter.emit("streamFallback", {
                  requestId: params.requestId,
                  sessionId,
                  byteLength: rawBuf.length,
                });
              }
            }
          }
        })
        .catch(() => {})
        .finally(() => {
          commitRecord();
          pendingFinalizers.delete(finalizePromise);
        });
      pendingFinalizers.add(finalizePromise);
    } else {
      commitRecord();
    }
  }

  function onLoadingFailed(params, sessionId) {
    const rec = getOrCreateRecord(sessionId, params.requestId);
    rec.failed = true;
    rec.failureText = params.errorText || "Loading failed";
    rec.finished = true;
    const summary = buildSummary(rec);
    active.delete(rec.key);
    pushToRing(summary);
  }

  function onWsCreated(params, sessionId) {
    const key = makeKey(sessionId, params.requestId);
    wsMap.set(key, {
      key,
      sessionId: sessionId || null,
      requestId: params.requestId,
      url: redactUrl(params.url || ""),
      requestHeaders: null,
      responseHeaders: null,
      status: null,
      frames: [],
      wireBytesUnavailable: true,
      closed: false,
    });
  }

  function onWsHandshakeReq(params, sessionId) {
    const ws = wsMap.get(makeKey(sessionId, params.requestId));
    if (ws) ws.requestHeaders = redactHeaders(params.request?.headers);
  }

  function onWsHandshakeResp(params, sessionId) {
    const ws = wsMap.get(makeKey(sessionId, params.requestId));
    if (ws) {
      ws.status = params.response?.status ?? null;
      ws.responseHeaders = redactHeaders(params.response?.headers);
    }
  }

  function pushWsFrame(direction, params, sessionId) {
    const ws = wsMap.get(makeKey(sessionId, params.requestId));
    if (!ws) return;
    const rawPayload = params.response?.payloadData ?? "";
    const safePayload = redactBodies ? redactSensitiveText(rawPayload) : rawPayload;
    if (ws.frames.length < 500) {
      ws.frames.push({
        direction,
        opcode: params.response?.opcode ?? 1,
        mask: Boolean(params.response?.mask),
        payloadLength: Buffer.byteLength(rawPayload, "utf8"),
        payloadData: safePayload.slice(0, 4096),
        timestamp: params.timestamp,
      });
    }
  }

  function onWsClosed(params, sessionId) {
    const ws = wsMap.get(makeKey(sessionId, params.requestId));
    if (ws) ws.closed = true;
  }

  const listeners = [
    ["Network.requestWillBeSent", onRequestWillBeSent],
    ["Network.requestWillBeSentExtraInfo", onRequestExtraInfo],
    ["Network.responseReceivedExtraInfo", onResponseExtraInfo],
    ["Network.responseReceivedEarlyHints", onResponseEarlyHints],
    ["Network.responseReceived", onResponseReceived],
    ["Network.dataReceived", onDataReceived],
    ["Network.loadingFinished", onLoadingFinished],
    ["Network.loadingFailed", onLoadingFailed],
    ["Network.webSocketCreated", onWsCreated],
    ["Network.webSocketWillSendHandshakeRequest", onWsHandshakeReq],
    ["Network.webSocketHandshakeResponseReceived", onWsHandshakeResp],
    ["Network.webSocketFrameSent", (p, sid) => pushWsFrame("sent", p, sid)],
    ["Network.webSocketFrameReceived", (p, sid) => pushWsFrame("received", p, sid)],
    ["Network.webSocketClosed", onWsClosed],
  ];

  if (cdpClient) {
    for (const [ev, fn] of listeners) {
      cdpClient.on(ev, fn);
    }
  }

  async function enableOnSession(sessionId) {
    if (!cdpClient || !sessionId || enabledSessions.has(sessionId)) return;
    enabledSessions.add(sessionId);
    await cdpClient.send(
      "Network.enable",
      { maxTotalBufferSize, maxResourceBufferSize, maxPostDataSize },
      { sessionId, timeoutMs: 5000 }
    );
    // Never pass empty {} to configureDurableMessages (silently disables durable buffering).
    await cdpClient
      .send(
        "Network.configureDurableMessages",
        { maxTotalBufferSize, maxResourceBufferSize },
        { sessionId, timeoutMs: 5000 }
      )
      .catch(() => {});
  }

  let removeAutoAttachHook = null;
  if (cdpClient && autoAttach && typeof cdpClient.addAutoAttachHook === "function") {
    removeAutoAttachHook = cdpClient.addAutoAttachHook(async ({ sessionId, targetInfo }) => {
      const t = targetInfo?.type || "";
      if (t === "page" || t === "iframe" || t === "worker" || t === "service_worker" || t === "shared_worker") {
        await enableOnSession(sessionId).catch(() => {});
      }
    });
  }

  const fetchCleanups = [];

  async function enableTargetedFetch(
    sessionId,
    { patterns = [{ urlPattern: "*" }], handler, watchdogMs = 3000, fetchMode = mode } = {}
  ) {
    if (!cdpClient) throw new Error("cdpClient is required for enableTargetedFetch");
    await cdpClient.send("Fetch.enable", { patterns }, { sessionId, timeoutMs: 5000 });

    const onPaused = async (params, evSessionId) => {
      if (evSessionId !== sessionId) return;
      let settled = false;
      const continueSafe = async (overrides = {}) => {
        if (settled) return;
        settled = true;
        await cdpClient
          .send("Fetch.continueRequest", { requestId: params.requestId, ...overrides }, { sessionId, timeoutMs: 2500 })
          .catch(() => {});
      };

      const watchdog = setTimeout(() => {
        void continueSafe();
      }, watchdogMs);
      watchdog.unref?.();

      const helpers = {
        continueRequest: continueSafe,
        failRequest: async (errorReason = "BlockedByClient") => {
          if (settled) return;
          settled = true;
          await cdpClient
            .send("Fetch.failRequest", { requestId: params.requestId, errorReason }, { sessionId, timeoutMs: 2500 })
            .catch(() => {});
        },
        fulfillRequest: async (responseParams) => {
          // Mode 1 invariant: NEVER fulfill top-level HTML (causes nextHopProtocol === "" leak).
          if (fetchMode === "clean" && params.resourceType === "Document") {
            throw new Error("MODE1_FORBIDS_HTML_FULFILL: Fetch.fulfillRequest on top-level Document is forbidden in Mode 1");
          }
          if (settled) return;
          settled = true;
          await cdpClient
            .send("Fetch.fulfillRequest", { requestId: params.requestId, ...responseParams }, { sessionId, timeoutMs: 2500 })
            .catch(() => {});
        },
      };

      try {
        if (typeof handler === "function") {
          await handler(params, helpers);
        }
      } catch (err) {
        emitter.emit("fetchHandlerError", { requestId: params.requestId, error: err });
      } finally {
        clearTimeout(watchdog);
        if (!settled) {
          await continueSafe();
        }
      }
    };

    cdpClient.on("Fetch.requestPaused", onPaused);
    const disable = async () => {
      cdpClient.off("Fetch.requestPaused", onPaused);
      await cdpClient.send("Fetch.disable", {}, { sessionId, timeoutMs: 3000 }).catch(() => {});
    };
    fetchCleanups.push(disable);
    return { disable };
  }

  function listRequests({ limit = 100, offset = 0, urlFilter, statusFilter, resourceType } = {}) {
    let items = ring;
    if (urlFilter) {
      const re = urlFilter instanceof RegExp ? urlFilter : null;
      items = items.filter((r) => (re ? re.test(r.url) : r.url.includes(String(urlFilter))));
    }
    if (statusFilter !== undefined && statusFilter !== null) {
      items = items.filter((r) => r.status === Number(statusFilter));
    }
    if (resourceType) {
      items = items.filter((r) => r.resourceType === resourceType);
    }
    return items.slice(offset, offset + limit);
  }

  function getRequest(requestIdOrKey) {
    for (let i = ring.length - 1; i >= 0; i--) {
      if (ring[i].key === requestIdOrKey || ring[i].requestId === requestIdOrKey) {
        return ring[i];
      }
    }
    for (const rec of active.values()) {
      if (rec.key === requestIdOrKey || rec.requestId === requestIdOrKey) {
        return buildSummary(rec);
      }
    }
    return null;
  }

  async function fetchResponseBody(sessionId, requestId) {
    const res = await cdpClient.send("Network.getResponseBody", { requestId }, { sessionId, timeoutMs: 8000 });
    const rawBuf = decodeCdpBody(res.body || "", Boolean(res.base64Encoded));
    const rec = getRequest(makeKey(sessionId, requestId)) || getRequest(requestId);
    const stored = storeBody(rawBuf, rec?.mimeType || "");
    return {
      base64Encoded: Boolean(res.base64Encoded),
      rawByteLength: rawBuf.length,
      sha256Raw: createHash("sha256").update(rawBuf).digest("hex"),
      stored,
      body: redactBodies ? redactSensitiveText(rawBuf.toString("utf8")) : rawBuf.toString("utf8"),
    };
  }

  async function fetchRequestPostData(sessionId, requestId) {
    const res = await cdpClient.send("Network.getRequestPostData", { requestId }, { sessionId, timeoutMs: 8000 });
    const raw = res.postData || "";
    return {
      rawByteLength: Buffer.byteLength(raw, "utf8"),
      sha256Raw: createHash("sha256").update(raw, "utf8").digest("hex"),
      postData: redactBodies ? redactSensitiveText(raw) : raw,
    };
  }

  function exportHar() {
    const entries = ring.map((r) => {
      const finalHop = r.hops?.[r.hops.length - 1] || {};
      const resp = finalHop.response || {};
      return {
        startedDateTime: new Date(r.startedAt || Date.now()).toISOString(),
        time: Math.max(0, (r.finishedAt || Date.now()) - (r.startedAt || Date.now())),
        request: {
          method: r.method || "GET",
          url: r.url || "",
          httpVersion: r.protocol || "HTTP/1.1",
          headers: Object.entries(finalHop.headers || {}).map(([name, value]) => ({ name, value: String(value) })),
          queryString: [],
          headersSize: -1,
          bodySize: finalHop.postData ? Buffer.byteLength(finalHop.postData, "utf8") : 0,
        },
        response: {
          status: r.status ?? 0,
          statusText: resp.statusText || "",
          httpVersion: r.protocol || "HTTP/1.1",
          headers: Object.entries(resp.headers || {}).map(([name, value]) => ({ name, value: String(value) })),
          content: {
            size: r.decodedBodyBytes || 0,
            mimeType: r.mimeType || "application/octet-stream",
            text: r.bodyRef?.text ?? "",
          },
          redirectURL: "",
          headersSize: r.headerWireEstimate ?? -1,
          bodySize: r.encodedBodyLength ?? -1,
          _transferSize: r.totalChainWireBytes ?? 0,
        },
        cache: {},
        timings: { send: 0, wait: 0, receive: 0 },
      };
    });
    return {
      log: {
        version: "1.2",
        creator: { name: "browser-sandbox-network-capture", version: "1.0.0" },
        entries,
      },
    };
  }

  async function ingestRecord(record) {
    const safeRec = {
      ...record,
      url: redactUrl(record.url || ""),
      headers: record.headers ? redactHeaders(record.headers) : undefined,
      body: typeof record.body === "string" ? redactSensitiveText(record.body) : undefined,
    };
    totalCaptured += 1;
    if (ring.length >= ringCapacity) ring.shift();
    ring.push(safeRec);
    if (sink && !sink.closed) {
      await sink.writeRecord(safeRec);
    }
    return safeRec;
  }

  async function flush() {
    if (pendingFinalizers.size > 0) {
      await Promise.allSettled([...pendingFinalizers]);
    }
    await writeChain;
  }

  async function close() {
    if (removeAutoAttachHook) removeAutoAttachHook();
    if (cdpClient) {
      for (const [ev, fn] of listeners) {
        cdpClient.off(ev, fn);
      }
    }
    for (const disable of fetchCleanups) {
      await disable().catch(() => {});
    }
    if (pendingFinalizers.size > 0) {
      await Promise.allSettled([...pendingFinalizers]);
    }
    await writeChain;
    if (sink) await sink.close();
  }

  return {
    events: emitter,
    enableOnSession,
    enableTargetedFetch,
    listRequests,
    getRequest,
    listWebSockets: () => [...wsMap.values()],
    fetchResponseBody,
    fetchRequestPostData,
    exportHar,
    ingestRecord,
    flush,
    close,
    getStats: () => ({
      totalCaptured,
      ringSize: ring.length,
      activeInFlight: active.size,
      droppedEvents,
      casFilesWritten,
      wsCount: wsMap.size,
      ndjsonPath: resolvedNdjsonPath,
      backpressureWaits: sink?.backpressureWaits ?? 0,
      linesWritten: sink?.linesWritten ?? 0,
    }),
  };
}
