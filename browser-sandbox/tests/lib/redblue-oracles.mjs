import crypto from "node:crypto";

const DEFAULT_IGNORE_KEYS = new Set([
  "timestamp",
  "request_id",
  "requestId",
  "trace_id",
  "traceId",
  "server_time",
  "serverTime",
  "nonce",
]);

/**
 * Canonicalize any JSON value into a sorted path -> primitive-type skeleton,
 * excluding ephemeral timing/tracing keys to prevent false diffs.
 */
export function canonicalizeJsonSchema(value, prefix = "$", ignoreKeys = DEFAULT_IGNORE_KEYS, out = {}) {
  if (value === null) {
    out[prefix] = "null";
    return out;
  }
  if (Array.isArray(value)) {
    out[prefix] = "array";
    if (value.length > 0) {
      canonicalizeJsonSchema(value[0], `${prefix}[]`, ignoreKeys, out);
    }
    return out;
  }
  if (typeof value === "object") {
    out[prefix] = "object";
    for (const key of Object.keys(value).sort()) {
      if (ignoreKeys.has(key)) continue;
      canonicalizeJsonSchema(value[key], `${prefix}.${key}`, ignoreKeys, out);
    }
    return out;
  }
  out[prefix] = typeof value;
  return out;
}

function collectLeafValues(obj, prefix = "$", ignoreKeys = DEFAULT_IGNORE_KEYS, out = {}) {
  if (obj === null || typeof obj !== "object") {
    out[prefix] = obj;
    return out;
  }
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => collectLeafValues(v, `${prefix}[${i}]`, ignoreKeys, out));
    return out;
  }
  for (const k of Object.keys(obj).sort()) {
    if (ignoreKeys.has(k)) continue;
    collectLeafValues(obj[k], `${prefix}.${k}`, ignoreKeys, out);
  }
  return out;
}

function hashValue(val) {
  return crypto.createHash("sha256").update(String(val)).digest("hex").slice(0, 16);
}

/**
 * Differential IDOR / BOLA / BOPLA oracle comparing Owner (Profile A) response
 * against Peer (Profile B) or Unauthenticated (Profile C) replay.
 */
export function evaluateDifferentialIdor({
  ownerStatus,
  ownerBody,
  replayStatus,
  replayBody,
  sensitiveKeys = ["email", "ssn_hash", "balance", "internal_note", "owner", "secret"],
}) {
  if (replayStatus === 401 || replayStatus === 403 || replayStatus === 404) {
    return {
      verdict: "PASS",
      reason: `Authorization rejected with HTTP ${replayStatus}`,
      isomorphic: false,
      intersectionRatio: 0,
      ownerHashMatches: [],
    };
  }
  if (replayStatus < 200 || replayStatus >= 300 || typeof replayBody !== "object" || replayBody === null) {
    return {
      verdict: "PASS",
      reason: `Non-2xx or non-JSON replay response (${replayStatus})`,
      isomorphic: false,
      intersectionRatio: 0,
      ownerHashMatches: [],
    };
  }

  const ownerSchema = canonicalizeJsonSchema(ownerBody);
  const replaySchema = canonicalizeJsonSchema(replayBody);
  const ownerKeys = Object.keys(ownerSchema);
  const replayKeys = Object.keys(replaySchema);

  const isomorphic =
    ownerKeys.length === replayKeys.length &&
    ownerKeys.every((k) => replaySchema[k] === ownerSchema[k]);

  const ownerSensitive = ownerKeys.filter((k) => sensitiveKeys.some((s) => k.endsWith(`.${s}`)));
  const overlapSensitive = ownerSensitive.filter((k) => k in replaySchema);
  const intersectionRatio =
    ownerSensitive.length > 0 ? overlapSensitive.length / ownerSensitive.length : 0;

  const ownerLeaves = collectLeafValues(ownerBody);
  const replayLeaves = collectLeafValues(replayBody);
  const ownerHashMatches = [];
  for (const k of overlapSensitive) {
    if (ownerLeaves[k] !== undefined && hashValue(ownerLeaves[k]) === hashValue(replayLeaves[k])) {
      ownerHashMatches.push({ key: k, valueHashPrefix: hashValue(ownerLeaves[k]) });
    }
  }

  if (ownerStatus >= 200 && ownerStatus < 300 && isomorphic && ownerHashMatches.length > 0) {
    return {
      verdict: "HIGH",
      category: "BOLA/IDOR",
      reason: `Isomorphic 2xx response leaking ${ownerHashMatches.length} owner-identical sensitive fields`,
      isomorphic,
      intersectionRatio,
      ownerHashMatches,
    };
  }
  if (intersectionRatio > 0) {
    return {
      verdict: "MEDIUM",
      category: "BOPLA",
      reason: `Partial sensitive field leak (ratio=${intersectionRatio.toFixed(2)})`,
      isomorphic,
      intersectionRatio,
      ownerHashMatches,
    };
  }
  return {
    verdict: "PASS",
    reason: "Distinct schema with 0 sensitive-key overlap",
    isomorphic,
    intersectionRatio,
    ownerHashMatches,
  };
}

/**
 * Generate a W3C Trace Context `traceparent` header for authorized staging
 * client<->server correlation (never used on Mode 1 calibration targets).
 */
export function generateTraceparent() {
  const traceId = crypto.randomBytes(16).toString("hex");
  const spanId = crypto.randomBytes(8).toString("hex");
  return {
    traceId,
    spanId,
    traceparent: `00-${traceId}-${spanId}-01`,
  };
}

export function correlateTraceLogs(clientRecords, serverLogs) {
  const byTraceId = new Map();
  for (const log of serverLogs) {
    if (!log.traceparent) continue;
    const parts = String(log.traceparent).split("-");
    if (parts.length >= 2) {
      byTraceId.set(parts[1], log);
    }
  }
  const matched = [];
  const unmatched = [];
  for (const rec of clientRecords) {
    const srv = byTraceId.get(rec.traceId);
    if (srv) {
      matched.push({ requestId: rec.requestId, traceId: rec.traceId, serverLog: srv });
    } else {
      unmatched.push(rec);
    }
  }
  return {
    total: clientRecords.length,
    matchedCount: matched.length,
    unmatchedCount: unmatched.length,
    matched,
    unmatched,
  };
}

const SECRET_QUERY_RE = /([?&](?:code|access_token|id_token|token|api_key|apikey|secret)=)([^&#\s]+)/gi;

export function redactUrlSecrets(rawUrl) {
  return String(rawUrl || "").replace(SECRET_QUERY_RE, "$1[REDACTED]");
}

/**
 * Mode 2 AppSec Audit Collector pairing Network.enable + Audits.enable +
 * Security.enable + Log.enable on an authorized staging session.
 */
export async function attachAppSecAuditCollector(cdpClient, sessionId, {
  stagingOrigins = [],
  injectTraceparent = false,
} = {}) {
  const issues = [];
  const securityStates = [];
  const tlsDetails = [];
  const logEntries = [];
  const wsHandshakes = [];
  const refererLeaks = [];
  const traceRecords = [];
  const pendingFetchTrace = new Map();

  const onIssue = (params, sid) => {
    if (sid !== sessionId) return;
    issues.push(params.issue);
  };
  cdpClient.on("Audits.issueAdded", onIssue);

  const onSec = (params, sid) => {
    if (sid !== sessionId) return;
    securityStates.push(params.visibleSecurityState);
  };
  cdpClient.on("Security.visibleSecurityStateChanged", onSec);

  const onLog = (params, sid) => {
    if (sid !== sessionId) return;
    logEntries.push(params.entry);
  };
  cdpClient.on("Log.entryAdded", onLog);

  const onResp = (params, sid) => {
    if (sid !== sessionId) return;
    if (params.response?.securityDetails) {
      tlsDetails.push({
        url: redactUrlSecrets(params.response.url),
        protocol: params.response.securityDetails.protocol,
        keyExchangeGroup: params.response.securityDetails.keyExchangeGroup,
        cipher: params.response.securityDetails.cipher,
      });
    }
  };
  cdpClient.on("Network.responseReceived", onResp);

  const onReq = (params, sid) => {
    if (sid !== sessionId) return;
    const reqUrl = params.request?.url || "";
    const headers = params.request?.headers || {};
    const ref = headers.Referer || headers.referer || "";
    if (ref && SECRET_QUERY_RE.test(ref)) {
      SECRET_QUERY_RE.lastIndex = 0;
      const reqOrigin = safeOrigin(reqUrl);
      const refOrigin = safeOrigin(ref);
      if (reqOrigin && refOrigin && reqOrigin !== refOrigin) {
        refererLeaks.push({
          requestId: params.requestId,
          targetUrl: redactUrlSecrets(reqUrl),
          redactedReferer: redactUrlSecrets(ref),
          containsRawSecret: false,
        });
      }
    }
  };
  cdpClient.on("Network.requestWillBeSent", onReq);

  const onWs = (params, sid) => {
    if (sid !== sessionId) return;
    const h = params.request?.headers || {};
    wsHandshakes.push({
      requestId: params.requestId,
      origin: h.Origin || h.origin || "",
      hasCookie: Boolean(h.Cookie || h.cookie),
    });
  };
  cdpClient.on("Network.webSocketWillSendHandshakeRequest", onWs);

  let onFetch = null;
  if (injectTraceparent && stagingOrigins.length > 0) {
    onFetch = async (params, sid) => {
      if (sid !== sessionId) return;
      try {
        const url = params.request?.url || "";
        const origin = safeOrigin(url);
        if (stagingOrigins.includes(origin)) {
          const tp = generateTraceparent();
          pendingFetchTrace.set(url, tp);
          traceRecords.push({
            requestId: params.networkId || params.requestId,
            url: redactUrlSecrets(url),
            traceId: tp.traceId,
            traceparent: tp.traceparent,
          });
          const hdrs = Object.entries(params.request?.headers || {})
            .filter(([k]) => k.toLowerCase() !== "traceparent")
            .map(([name, value]) => ({ name, value: String(value) }));
          hdrs.push({ name: "traceparent", value: tp.traceparent });
          await cdpClient.send("Fetch.continueRequest", {
            requestId: params.requestId,
            headers: hdrs,
          }, sessionId);
        } else {
          await cdpClient.send("Fetch.continueRequest", { requestId: params.requestId }, sessionId);
        }
      } catch {
        try {
          await cdpClient.send("Fetch.continueRequest", { requestId: params.requestId }, sessionId);
        } catch {}
      }
    };
    cdpClient.on("Fetch.requestPaused", onFetch);
  }

  // CRITICAL LIVE MANDATE: Always pair Network.enable with Audits.enable (else CorsIssue vanishes!)
  await cdpClient.send("Network.enable", { maxPostDataSize: 65536 }, sessionId);
  await cdpClient.send("Audits.enable", {}, sessionId);
  await cdpClient.send("Security.enable", {}, sessionId);
  await cdpClient.send("Log.enable", {}, sessionId);
  if (injectTraceparent && stagingOrigins.length > 0) {
    await cdpClient.send("Fetch.enable", {
      patterns: stagingOrigins.map((o) => ({ urlPattern: `${o}/*`, requestStage: "Request" })),
    }, sessionId);
  }

  return {
    issues,
    securityStates,
    tlsDetails,
    logEntries,
    wsHandshakes,
    refererLeaks,
    traceRecords,
    detach() {
      cdpClient.off("Audits.issueAdded", onIssue);
      cdpClient.off("Security.visibleSecurityStateChanged", onSec);
      cdpClient.off("Log.entryAdded", onLog);
      cdpClient.off("Network.responseReceived", onResp);
      cdpClient.off("Network.requestWillBeSent", onReq);
      cdpClient.off("Network.webSocketWillSendHandshakeRequest", onWs);
      if (onFetch) cdpClient.off("Fetch.requestPaused", onFetch);
    },
  };
}

function safeOrigin(u) {
  try {
    return new URL(u).origin;
  } catch {
    return "";
  }
}
