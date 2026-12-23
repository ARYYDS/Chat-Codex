import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { CDP_URL, SANDBOX_ROOT, validateCdpUrl } from "./cdp.mjs";
import { createCleanCdpClient, safeInspectError } from "./clean-cdp.mjs";
import { syncCookiesL0ToL1 } from "./cookie-sync.mjs";
import {
  attachNetworkCapture,
  redactHeaders,
  redactSensitiveText,
  redactUrl,
} from "./network-capture.mjs";

const PROTOCOL_VERSION = "2024-11-05";
const ALLOWED_NAV_SCHEMES = new Set(["http:", "https:"]);
const BLOCKED_SCHEMES_RE =
  /^(?:chrome|devtools|file|blob|data|javascript|view-source|chrome-extension|gopher|ftp|about):/i;

function logErr(msg, extra) {
  const line = extra ? `[mcp-clean-capture] ${msg} ${JSON.stringify(extra)}` : `[mcp-clean-capture] ${msg}`;
  process.stderr.write(`${line}\n`);
}

/**
 * Strict navigation URI allowlist (RT-05).
 * Permits ONLY about:blank, http://, and https://; blocks chrome://, devtools://,
 * file://, blob:, data:, javascript:, view-source:, and nested schemes pre-navigate.
 */
export function validateNavigationUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new Error("BLOCKED_URL: navigation URL must be a non-empty string");
  }
  const trimmed = rawUrl.trim();
  if (trimmed === "about:blank") {
    return { url: "about:blank", origin: "null", scheme: "about:" };
  }
  if (/[\r\n\x00]/.test(trimmed)) {
    throw new Error("BLOCKED_URL: control characters are not permitted in URL");
  }
  if (BLOCKED_SCHEMES_RE.test(trimmed) && !/^https?:\/\//i.test(trimmed)) {
    throw new Error(`BLOCKED_SCHEME: disallowed URI scheme in "${trimmed.slice(0, 64)}"`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`BLOCKED_URL: malformed URL "${trimmed.slice(0, 64)}"`);
  }
  if (!ALLOWED_NAV_SCHEMES.has(parsed.protocol)) {
    throw new Error(`BLOCKED_SCHEME: scheme "${parsed.protocol}" is not in allowlist (http:, https:, about:blank)`);
  }
  return {
    url: parsed.toString(),
    origin: parsed.origin,
    scheme: parsed.protocol,
  };
}

/**
 * Spotlighting untrusted provenance wrapper with fail-closed redaction & tag-breakout defense.
 */
export function spotlightUntrustedData(text, { origin = "unknown", channel = "dom" } = {}) {
  const safeOrigin = String(origin || "unknown").replace(/["<>]/g, "");
  const safeChannel = String(channel || "dom").replace(/[^A-Za-z0-9_.-]/g, "");
  const redacted = redactSensitiveText(text ?? "");
  const neutralized = redacted.replace(/<\/?untrusted_web_data\b[^>]*>/gi, "[STRIPPED_TAG]");
  return `<untrusted_web_data origin="${safeOrigin}" channel="${safeChannel}">\n${neutralized}\n</untrusted_web_data>`;
}

/**
 * Sanitizes raw HTML/text payloads by removing comments, hidden CSS blocks,
 * SVG metadata (<title>/<desc>/<metadata>), and ARIA injection attributes (RT-01/RT-02).
 */
export function sanitizeDomContent(rawText) {
  if (typeof rawText !== "string") return "";
  let s = rawText;
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  s = s.replace(/<(title|desc|metadata)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  s = s.replace(
    /<([a-z0-9-]+)\b[^>]*style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?\b|font-size\s*:\s*0(?:px|em|rem|%)?\b|left\s*:\s*-\d{3,}px)[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi,
    " "
  );
  s = s.replace(/\saria-(?:label|description|roledescription)\s*=\s*(?:"[^"]*"|'[^']*')/gi, "");
  s = s.replace(/<[^>]+>/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  return redactSensitiveText(s);
}

/**
 * Executed inside an isolated world (Mode 1 zero-Runtime.enable) to extract ONLY
 * genuinely visible text while dropping hidden CSS/DOM, off-screen nodes, white-on-white
 * text, SVG metadata (<title>/<desc>/<metadata>), HTML comments, and ARIA labels.
 */
export function extractVisibleTextFn() {
  const SKIP_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "TITLE", "DESC", "METADATA",
  ]);

  function isHiddenElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (SKIP_TAGS.has(el.tagName.toUpperCase())) return true;
    if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") return true;
    const cs = window.getComputedStyle(el);
    if (!cs) return false;
    if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") {
      return true;
    }
    const opacity = parseFloat(cs.opacity);
    if (Number.isFinite(opacity) && opacity <= 0.02) return true;
    const fontSize = parseFloat(cs.fontSize);
    if (Number.isFinite(fontSize) && fontSize < 1) return true;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0.5 && rect.height <= 0.5) return true;
    if (rect.right < 0 || rect.bottom < 0 || rect.left < -1000 || rect.top < -1000) return true;
    if (
      cs.color &&
      cs.backgroundColor &&
      cs.backgroundColor !== "rgba(0, 0, 0, 0)" &&
      cs.backgroundColor !== "transparent" &&
      cs.color === cs.backgroundColor
    ) {
      return true;
    }
    return false;
  }

  const chunks = [];
  const root = document.body || document.documentElement;
  if (!root) return { title: document.title || "", origin: location.origin, text: "", strippedCount: 0 };

  let strippedCount = 0;
  function walk(node) {
    if (node.nodeType === 8) {
      strippedCount += 1;
      return;
    }
    if (node.nodeType === 1) {
      if (isHiddenElement(node)) {
        strippedCount += 1;
        return;
      }
      if (node.hasAttribute("aria-label") || node.hasAttribute("aria-description")) {
        strippedCount += 1;
      }
      for (const child of node.childNodes) {
        walk(child);
      }
      return;
    }
    if (node.nodeType === 3) {
      const t = (node.nodeValue || "").replace(/\s+/g, " ").trim();
      if (t) chunks.push(t);
    }
  }

  walk(root);
  return {
    title: document.title || "",
    origin: location.origin || "null",
    url: location.href || "",
    text: chunks.join(" ").slice(0, 32768),
    strippedCount,
  };
}

function resolveSafeSpillPath(captureRoot, requestedName) {
  const safeRoot = path.resolve(captureRoot);
  fs.mkdirSync(safeRoot, { recursive: true });
  const realRoot = fs.realpathSync(safeRoot);
  const name = requestedName
    ? String(requestedName).replace(/[^A-Za-z0-9._-]/g, "_")
    : `body_${randomUUID().slice(0, 12)}.txt`;
  if (!name || name === "." || name === ".." || name.includes(":") || name.includes("..")) {
    throw new Error("Invalid spill filename");
  }
  const candidate = path.resolve(realRoot, name);
  const normRoot = realRoot.toLowerCase().endsWith(path.sep)
    ? realRoot.toLowerCase()
    : `${realRoot.toLowerCase()}${path.sep}`;
  if (!candidate.toLowerCase().startsWith(normRoot)) {
    throw new Error("Spill path escaped capture root");
  }
  if (fs.existsSync(candidate) && fs.lstatSync(candidate).isSymbolicLink()) {
    throw new Error("Refusing to write through symlink spill target");
  }
  return candidate;
}

export const TOOL_DEFINITIONS = [
  {
    name: "sandbox_navigate",
    description: "Navigate isolated stock Chrome to an allowlisted http/https/about:blank URL with downloads denied and Spotlighting-framed visible DOM extraction.",
    inputSchema: {
      type: "object",
      required: ["url"],
      properties: {
        url: { type: "string" },
        cdpUrl: { type: "string" },
        extractText: { type: "boolean", default: true },
        waitMs: { type: "number", default: 400 },
        timeoutMs: { type: "number", default: 15000 },
      },
    },
  },
  {
    name: "list_network_requests",
    description: "List summary-first redacted network requests captured in the active sandbox session.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", default: 50 },
        offset: { type: "number", default: 0 },
        urlFilter: { type: "string" },
        statusFilter: { type: "number" },
        resourceType: { type: "string" },
      },
    },
  },
  {
    name: "get_network_request",
    description: "Inspect a redacted network request by requestId, spilling large bodies to a jailed file under captures/.",
    inputSchema: {
      type: "object",
      required: ["requestId"],
      properties: {
        requestId: { type: "string" },
        includeBody: { type: "boolean", default: true },
        maxInlineBytes: { type: "number", default: 16384 },
        spillFileName: { type: "string" },
      },
    },
  },
  {
    name: "sync_cookies",
    description: "Sanitized L0 -> L1 Browser-target cookie sync (never echoes raw cookie values).",
    inputSchema: {
      type: "object",
      required: ["sourceCdpUrl", "targetCdpUrl"],
      properties: {
        sourceCdpUrl: { type: "string" },
        targetCdpUrl: { type: "string" },
        domainFilter: { type: "string" },
      },
    },
  },
  {
    name: "run_perf_trace",
    description: "Run Chrome Tracing (ReturnAsStream + gzip), optional rule-based network throttling, and optional JS/CSS coverage passes.",
    inputSchema: {
      type: "object",
      properties: {
        cdpUrl: { type: "string" },
        url: { type: "string" },
        categories: { type: "array", items: { type: "string" } },
        throttleRule: { type: "object" },
        includeCoverage: { type: "boolean", default: false },
        settleMs: { type: "number", default: 500 },
      },
    },
  },
  {
    name: "run_appsec_audit",
    description: "Mode 2 staging AppSec collector pairing Network.enable + Audits.enable + Security.enable + Log.enable.",
    inputSchema: {
      type: "object",
      required: ["url"],
      properties: {
        cdpUrl: { type: "string" },
        url: { type: "string" },
        settleMs: { type: "number", default: 800 },
        ignoreCertErrors: { type: "boolean", default: false },
      },
    },
  },
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Subscribe before navigate so fast local loads cannot race the listener.
// A CDP timeout, download or net error is not a completed navigation.
export async function navigateChecked(client, sessionId, url, timeoutMs = 15000) {
  const [load, navigation] = await Promise.all([
    client.waitForEvent("Page.loadEventFired", (_p, sid) => sid === sessionId, timeoutMs),
    client.send("Page.navigate", { url }, { sessionId, timeoutMs }).then((result) => {
      if (result.errorText || result.isDownload) throw new Error("NAVIGATION_FAILED");
      return result;
    }),
  ]);
  if (!load || !navigation.frameId) throw new Error("NAVIGATION_INCOMPLETE");
  return navigation;
}

export function createMcpServer({
  defaultCdpUrl = CDP_URL,
  captureRoot = path.join(SANDBOX_ROOT, "captures"),
} = {}) {
  let cdpClient = null;
  let activeCdpUrl = null;
  let activeTab = null;
  let capture = null;

  async function ensureSession(requestedCdpUrl) {
    const targetUrl = validateCdpUrl(requestedCdpUrl || defaultCdpUrl);
    if (cdpClient && !cdpClient.closed && activeCdpUrl === targetUrl && activeTab) {
      return { client: cdpClient, tab: activeTab, capture };
    }
    await teardownSession();
    cdpClient = await createCleanCdpClient({ cdpUrl: targetUrl, heartbeatMs: 20000 });
    activeCdpUrl = targetUrl;
    await cdpClient.send("Browser.setDownloadBehavior", {
      behavior: "deny",
      eventsEnabled: true,
    });
    await cdpClient
      .send("Browser.setPermission", {
        permission: { name: "clipboard-read" },
        setting: "denied",
      })
      .catch(() => {});
    capture = attachNetworkCapture(cdpClient, { captureDir: captureRoot, mode: "clean" });
    activeTab = await cdpClient.createTab("about:blank");
    await capture.enableOnSession(activeTab.sessionId);
    return { client: cdpClient, tab: activeTab, capture };
  }

  async function teardownSession() {
    if (capture) {
      await capture.close().catch(() => {});
      capture = null;
    }
    if (cdpClient) {
      if (activeTab?.targetId) {
        await cdpClient.closeTab(activeTab.targetId).catch(() => {});
      }
      await cdpClient.close().catch(() => {});
      cdpClient = null;
    }
    activeTab = null;
    activeCdpUrl = null;
  }

  async function handleToolCall(name, args = {}) {
    if (name === "sandbox_navigate") {
      const checked = validateNavigationUrl(args.url);
      const { client, tab } = await ensureSession(args.cdpUrl);
      await client.send("Browser.setDownloadBehavior", {
        behavior: "deny",
        eventsEnabled: true,
      });
      await client
        .send("Browser.setPermission", {
          permission: { name: "clipboard-read" },
          setting: "denied",
          ...(checked.origin && checked.origin !== "null" ? { origin: checked.origin } : {}),
        })
        .catch(() => {});
      const timeoutMs = Number(args.timeoutMs || 15000);
      await navigateChecked(client, tab.sessionId, checked.url, timeoutMs);
      const waitMs = Math.min(Math.max(0, Number(args.waitMs ?? 300)), 10000);
      if (waitMs > 0) await sleep(waitMs);

      const frameId = await client.getMainFrameId(tab.sessionId, { timeoutMs }).catch(() => tab.frameId);
      tab.frameId = frameId;

      let extracted = null;
      if (args.extractText !== false) {
        extracted = await client.evalIsolated(tab.sessionId, frameId, extractVisibleTextFn, [], {
          timeoutMs,
        });
      }
      const wrapped = extracted
        ? spotlightUntrustedData(
            JSON.stringify({
              title: redactSensitiveText(extracted.title || ""),
              url: redactUrl(extracted.url || checked.url),
              visibleText: extracted.text || "",
              strippedHiddenNodes: extracted.strippedCount ?? 0,
            }),
            { origin: extracted.origin || checked.origin, channel: "dom" }
          )
        : spotlightUntrustedData(JSON.stringify({ navigatedTo: redactUrl(checked.url) }), {
            origin: checked.origin,
            channel: "navigation",
          });

      return {
        content: [{ type: "text", text: wrapped }],
        metadata: {
          url: redactUrl(checked.url),
          origin: checked.origin,
          downloadsDenied: true,
        },
      };
    }

    if (name === "list_network_requests") {
      if (!capture) {
        return { content: [{ type: "text", text: JSON.stringify({ total: 0, requests: [] }) }] };
      }
      const items = capture.listRequests({
        limit: Math.min(Number(args.limit || 50), 200),
        offset: Math.max(0, Number(args.offset || 0)),
        urlFilter: args.urlFilter,
        statusFilter: args.statusFilter,
        resourceType: args.resourceType,
      });
      const compact = items.map((r) => ({
        requestId: r.requestId,
        method: r.method,
        url: r.url,
        status: r.status,
        resourceType: r.resourceType,
        protocol: r.protocol,
        hopCount: r.hopCount,
        totalChainWireBytes: r.totalChainWireBytes,
        encodedBodyLength: r.encodedBodyLength,
        headerWireEstimate: r.headerWireEstimate,
        fromServiceWorker: r.fromServiceWorker,
        fromDiskCache: r.fromDiskCache,
      }));
      return {
        content: [
          {
            type: "text",
            text: spotlightUntrustedData(JSON.stringify({ stats: capture.getStats(), requests: compact }), {
              origin: "sandbox-network",
              channel: "network_summary",
            }),
          },
        ],
      };
    }

    if (name === "get_network_request") {
      if (!capture) {
        throw new Error("No active network capture session; call sandbox_navigate first");
      }
      const rec = capture.getRequest(args.requestId);
      if (!rec) {
        throw new Error(`Network request not found: ${args.requestId}`);
      }
      const maxInline = Math.min(Math.max(512, Number(args.maxInlineBytes || 16384)), 65536);
      let bodyPayload = rec.bodyRef || null;
      if (args.includeBody !== false && !bodyPayload && rec.sessionId && cdpClient && !cdpClient.closed) {
        const fetched = await capture.fetchResponseBody(rec.sessionId, rec.requestId).catch(() => null);
        if (fetched) {
          if (Buffer.byteLength(fetched.body, "utf8") > maxInline || args.spillFileName) {
            const spillPath = resolveSafeSpillPath(captureRoot, args.spillFileName);
            fs.writeFileSync(spillPath, fetched.body, "utf8");
            bodyPayload = {
              spilled: true,
              spillPath,
              byteLength: Buffer.byteLength(fetched.body, "utf8"),
              preview: fetched.body.slice(0, 1024),
            };
          } else {
            bodyPayload = { spilled: false, text: fetched.body };
          }
        }
      }
      return {
        content: [
          {
            type: "text",
            text: spotlightUntrustedData(JSON.stringify({ ...rec, body: bodyPayload }), {
              origin: "sandbox-network",
              channel: "network_detail",
            }),
          },
        ],
      };
    }

    if (name === "sync_cookies") {
      const result = await syncCookiesL0ToL1({
        sourceCdpUrl: args.sourceCdpUrl,
        targetCdpUrl: args.targetCdpUrl,
        domainFilter: args.domainFilter || null,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
      };
    }

    if (name === "run_perf_trace") {
      const targetCdp = validateCdpUrl(args.cdpUrl || defaultCdpUrl);
      const checkedNav = args.url ? validateNavigationUrl(args.url) : null;
      const client = await createCleanCdpClient({ cdpUrl: targetCdp, heartbeatMs: 0 });
      let tab = null;
      try {
        await client.send("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true });
        tab = await client.createTab("about:blank");
        await client.send("Network.enable", { maxTotalBufferSize: 16 * 1024 * 1024, maxResourceBufferSize: 4 * 1024 * 1024, maxPostDataSize: 65536 }, { sessionId: tab.sessionId });
        await client.send("Performance.enable", {}, { sessionId: tab.sessionId });

        let appliedRuleIds = [];
        if (args.throttleRule && typeof args.throttleRule === "object") {
          const ruleRes = await client.send(
            "Network.emulateNetworkConditionsByRule",
            { offline: false, matchedNetworkConditions: [args.throttleRule] },
            { sessionId: tab.sessionId }
          );
          appliedRuleIds = ruleRes.ruleIds || [];
        }

        const categories = Array.isArray(args.categories) && args.categories.length > 0
          ? args.categories
          : ["devtools.timeline", "v8.execute", "loading"];
        await client.send("Tracing.start", {
          transferMode: "ReturnAsStream",
          streamFormat: "json",
          streamCompression: "gzip",
          traceConfig: { includedCategories: categories },
        });

        const traceDone = client.waitForEvent("Tracing.tracingComplete", null, 20000);
        if (checkedNav) {
          await navigateChecked(client, tab.sessionId, checkedNav.url);
        }
        await sleep(Math.min(Math.max(100, Number(args.settleMs ?? 400)), 10000));

        await client.send("Tracing.end", {});
        const { params: traceEv } = await traceDone;
        const gzipChunks = [];
        if (traceEv.stream) {
          while (true) {
            const chunk = await client.send("IO.read", { handle: traceEv.stream, size: 1024 * 1024 });
            if (chunk.data) {
              gzipChunks.push(chunk.base64Encoded ? Buffer.from(chunk.data, "base64") : Buffer.from(chunk.data, "utf8"));
            }
            if (chunk.eof) break;
          }
          await client.send("IO.close", { handle: traceEv.stream }).catch(() => {});
        }
        const gzBuf = Buffer.concat(gzipChunks);
        const jsonBuf = gzBuf.length > 0 ? zlib.gunzipSync(gzBuf) : Buffer.from("{}");
        const traceJson = JSON.parse(jsonBuf.toString("utf8"));
        const metricsRes = await client.send("Performance.getMetrics", {}, { sessionId: tab.sessionId });

        let coverage = null;
        if (args.includeCoverage) {
          await client.send("Profiler.enable", {}, { sessionId: tab.sessionId });
          await client.send("Profiler.startPreciseCoverage", { callCount: true, detailed: true }, { sessionId: tab.sessionId });
          await client.send("DOM.enable", {}, { sessionId: tab.sessionId });
          await client.send("CSS.enable", {}, { sessionId: tab.sessionId });
          await client.send("CSS.startRuleUsageTracking", {}, { sessionId: tab.sessionId });
          if (checkedNav) {
            await client.send("Page.reload", {}, { sessionId: tab.sessionId });
            await sleep(400);
          }
          const jsCov = await client.send("Profiler.takePreciseCoverage", {}, { sessionId: tab.sessionId });
          const cssCov = await client.send("CSS.stopRuleUsageTracking", {}, { sessionId: tab.sessionId });
          await client.send("Profiler.stopPreciseCoverage", {}, { sessionId: tab.sessionId }).catch(() => {});
          coverage = {
            jsScripts: (jsCov.result || []).length,
            cssRules: (cssCov.ruleUsage || []).length,
          };
        }

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                dataLossOccurred: Boolean(traceEv.dataLossOccurred),
                compressedBytes: gzBuf.length,
                uncompressedBytes: jsonBuf.length,
                traceEventCount: Array.isArray(traceJson.traceEvents) ? traceJson.traceEvents.length : 0,
                appliedRuleIds,
                metricsCount: (metricsRes.metrics || []).length,
                coverage,
              }),
            },
          ],
        };
      } finally {
        if (tab?.targetId) await client.closeTab(tab.targetId).catch(() => {});
        await client.close().catch(() => {});
      }
    }

    if (name === "run_appsec_audit") {
      const checked = validateNavigationUrl(args.url);
      const targetCdp = validateCdpUrl(args.cdpUrl || defaultCdpUrl);
      const client = await createCleanCdpClient({ cdpUrl: targetCdp, heartbeatMs: 0 });
      let browserContextId = null;
      let tab = null;
      try {
        browserContextId = await client.createIsolatedContext();
        await client.send("Browser.setDownloadBehavior", {
          behavior: "deny",
          browserContextId,
          eventsEnabled: true,
        });
        tab = await client.createTab("about:blank", { browserContextId });
        const sid = tab.sessionId;

        if (args.ignoreCertErrors) {
          await client.send("Security.setIgnoreCertificateErrors", { ignore: true }, { sessionId: sid });
        }

        // CRITICAL LIVE RULE: MUST pair Network.enable + Audits.enable + Security.enable + Log.enable
        // or Chrome 159 silently suppresses CorsIssue!
        await client.send(
          "Network.enable",
          { maxTotalBufferSize: 16 * 1024 * 1024, maxResourceBufferSize: 4 * 1024 * 1024, maxPostDataSize: 65536 },
          { sessionId: sid }
        );
        await client.send("Audits.enable", {}, { sessionId: sid });
        await client.send("Security.enable", {}, { sessionId: sid });
        await client.send("Log.enable", {}, { sessionId: sid });

        const issues = [];
        const securityStates = [];
        const logEntries = [];
        const refererLeaks = [];

        const onIssue = (p, s) => {
          if (s === sid && p.issue) {
            issues.push({
              code: p.issue.code,
              details: JSON.parse(redactSensitiveText(JSON.stringify(p.issue.details || {}))),
            });
          }
        };
        const onSec = (p, s) => {
          if (s === sid) securityStates.push(p.visibleSecurityState || p);
        };
        const onLog = (p, s) => {
          if (s === sid && p.entry) {
            logEntries.push({
              source: p.entry.source,
              level: p.entry.level,
              text: redactSensitiveText(p.entry.text || ""),
            });
          }
        };
        const onReq = (p, s) => {
          if (s !== sid) return;
          const headers = p.request?.headers || {};
          const refKey = Object.keys(headers).find((k) => k.toLowerCase() === "referer");
          if (refKey) {
            const rawRef = String(headers[refKey] || "");
            if (/[?&#](?:code|access_token|id_token|token)=/i.test(rawRef)) {
              refererLeaks.push({
                targetUrl: redactUrl(p.request?.url || ""),
                redactedReferer: redactUrl(rawRef),
                headers: redactHeaders(headers),
              });
            }
          }
        };

        client.on("Audits.issueAdded", onIssue);
        client.on("Security.visibleSecurityStateChanged", onSec);
        client.on("Log.entryAdded", onLog);
        client.on("Network.requestWillBeSent", onReq);

        await navigateChecked(client, sid, checked.url);
        await sleep(Math.min(Math.max(200, Number(args.settleMs ?? 800)), 10000));

        client.off("Audits.issueAdded", onIssue);
        client.off("Security.visibleSecurityStateChanged", onSec);
        client.off("Log.entryAdded", onLog);
        client.off("Network.requestWillBeSent", onReq);

        const report = {
          url: redactUrl(checked.url),
          pairedDomains: ["Network", "Audits", "Security", "Log"],
          issueCount: issues.length,
          issues,
          securityStates,
          logEntries,
          refererLeaks,
        };
        return {
          content: [
            {
              type: "text",
              text: spotlightUntrustedData(JSON.stringify(report), {
                origin: checked.origin,
                channel: "appsec_audit",
              }),
            },
          ],
        };
      } finally {
        if (tab?.targetId) await client.closeTab(tab.targetId).catch(() => {});
        if (browserContextId) await client.disposeIsolatedContext(browserContextId).catch(() => {});
        await client.close().catch(() => {});
      }
    }

    throw new Error(`Unknown MCP tool: ${name}`);
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      return {
        jsonrpc: "2.0",
        id: msg && "id" in msg ? msg.id : null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }

    // JSON-RPC 2.0 notifications omit `id` -> MUST NOT send any response.
    if (!("id" in msg) || msg.id === undefined) {
      return null;
    }

    const { id, method, params = {} } = msg;
    try {
      if (method === "initialize") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: "browser-sandbox-clean-capture", version: "1.0.0" },
          },
        };
      }
      if (method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
      }
      if (method === "tools/list") {
        return { jsonrpc: "2.0", id, result: { tools: TOOL_DEFINITIONS } };
      }
      if (method === "tools/call") {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        try {
          const result = await handleToolCall(toolName, toolArgs);
          return { jsonrpc: "2.0", id, result };
        } catch (toolErr) {
          const msgText = toolErr instanceof Error ? toolErr.message : String(toolErr);
          if (/^BLOCKED_(?:SCHEME|URL):/.test(msgText)) {
            return {
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [{ type: "text", text: msgText }],
              },
            };
          }
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32603,
              message: redactSensitiveText(msgText),
              data: safeInspectError(toolErr),
            },
          };
        }
      }
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${String(method)}` },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: redactSensitiveText(err instanceof Error ? err.message : String(err)),
        },
      };
    }
  }

  async function handleRawLine(line) {
    const trimmed = String(line || "").trim();
    if (!trimmed) return null;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      };
    }
    return handleMessage(parsed);
  }

  function startStdio() {
    // Hard invariant: redirect console.* to stderr so stdout carries pure JSON-RPC frames only.
    console.log = (...a) => process.stderr.write(`${a.join(" ")}\n`);
    console.info = (...a) => process.stderr.write(`${a.join(" ")}\n`);
    console.warn = (...a) => process.stderr.write(`${a.join(" ")}\n`);

    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", async (line) => {
      const resp = await handleRawLine(line);
      if (resp !== null) {
        process.stdout.write(`${JSON.stringify(resp)}\n`);
      }
    });
    rl.on("close", () => {
      void teardownSession();
    });
    logErr("stdio MCP server started", { protocolVersion: PROTOCOL_VERSION });
  }

  return {
    handleToolCall,
    handleMessage,
    handleRawLine,
    startStdio,
    close: teardownSession,
  };
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const server = createMcpServer();
  server.startStdio();
}
