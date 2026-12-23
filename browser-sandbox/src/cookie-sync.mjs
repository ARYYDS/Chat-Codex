import { performance } from "node:perf_hooks";
import { validateCdpUrl } from "./cdp.mjs";
import { createCleanCdpClient } from "./clean-cdp.mjs";

const ALLOWED_SAME_SITE = new Set(["Strict", "Lax", "None"]);
const ALLOWED_PRIORITY = new Set(["Low", "Medium", "High"]);
const ALLOWED_SOURCE_SCHEME = new Set(["Unset", "NonSecure", "Secure"]);

function normalizeTopLevelSite(rawSite) {
  const s = String(rawSite || "").trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) return s;
  return `https://${s.replace(/^\/+/, "")}`;
}

function cleanHostFromCookie(cookie) {
  if (typeof cookie.domain === "string" && cookie.domain.trim()) {
    return cookie.domain.trim().replace(/^\.+/, "");
  }
  if (typeof cookie.url === "string" && cookie.url.trim()) {
    try {
      return new URL(cookie.url).hostname;
    } catch {}
  }
  return "";
}

/**
 * Sanitizes a Chrome 159 Storage.getCookies entry for safe Browser-target Storage.setCookies.
 * - Strips read-only/invalid fields (size, session, partitionKeyOpaque).
 * - __Host-*: sets url="https://<host>/", omits domain, forces path="/" & secure=true.
 * - __Secure-*: forces secure=true and strips NonSecure sourceScheme.
 * - Omits expires on session cookies (session===true or expires===-1 or <=0).
 * - Normalizes CHIPS partitionKey to object form { topLevelSite, hasCrossSiteAncestor }.
 */
export function sanitizeCookie(cookie) {
  if (!cookie || typeof cookie !== "object") return null;
  if (typeof cookie.name !== "string" || cookie.name.length === 0) return null;

  const name = cookie.name;
  const value = cookie.value === undefined || cookie.value === null ? "" : String(cookie.value);
  const out = { name, value };

  const isHostPrefix = name.startsWith("__Host-");
  const isSecurePrefix = name.startsWith("__Secure-");

  if (isHostPrefix) {
    const host = cleanHostFromCookie(cookie);
    if (!host) return null;
    out.url = `https://${host}/`;
    out.path = "/";
    out.secure = true;
  } else {
    if (typeof cookie.url === "string" && cookie.url.trim()) {
      out.url = cookie.url.trim();
    }
    if (typeof cookie.domain === "string" && cookie.domain.trim()) {
      out.domain = cookie.domain.trim();
    }
    if (typeof cookie.path === "string" && cookie.path.trim()) {
      out.path = cookie.path.trim();
    } else {
      out.path = "/";
    }
    out.secure = isSecurePrefix ? true : Boolean(cookie.secure);
  }

  if (typeof cookie.httpOnly === "boolean") {
    out.httpOnly = cookie.httpOnly;
  }

  if (typeof cookie.sameSite === "string" && ALLOWED_SAME_SITE.has(cookie.sameSite)) {
    out.sameSite = cookie.sameSite;
    if (cookie.sameSite === "None") {
      out.secure = true;
    }
  }

  // Omit expires for session cookies (-1 / session: true / non-positive).
  if (
    cookie.session !== true &&
    typeof cookie.expires === "number" &&
    Number.isFinite(cookie.expires) &&
    cookie.expires > 0
  ) {
    out.expires = cookie.expires;
  }

  if (typeof cookie.priority === "string" && ALLOWED_PRIORITY.has(cookie.priority)) {
    out.priority = cookie.priority;
  }

  if (typeof cookie.sameParty === "boolean") {
    out.sameParty = cookie.sameParty;
  }

  if (typeof cookie.sourceScheme === "string" && ALLOWED_SOURCE_SCHEME.has(cookie.sourceScheme)) {
    if (!(out.secure && cookie.sourceScheme === "NonSecure")) {
      out.sourceScheme = cookie.sourceScheme;
    }
  }

  if (
    typeof cookie.sourcePort === "number" &&
    Number.isInteger(cookie.sourcePort) &&
    cookie.sourcePort > 0 &&
    cookie.sourcePort <= 65535
  ) {
    out.sourcePort = cookie.sourcePort;
  }

  // Normalize CHIPS partitionKey into Chrome 159 CBOR object form.
  if (typeof cookie.partitionKey === "string" && cookie.partitionKey.trim()) {
    const site = normalizeTopLevelSite(cookie.partitionKey);
    if (site) {
      out.partitionKey = { topLevelSite: site, hasCrossSiteAncestor: false };
    }
  } else if (cookie.partitionKey && typeof cookie.partitionKey === "object") {
    const site = normalizeTopLevelSite(cookie.partitionKey.topLevelSite);
    if (site) {
      out.partitionKey = {
        topLevelSite: site,
        hasCrossSiteAncestor: Boolean(cookie.partitionKey.hasCrossSiteAncestor),
      };
    }
  }

  return out;
}

export function sanitizeCookies(cookies) {
  if (!Array.isArray(cookies)) return [];
  const out = [];
  for (const c of cookies) {
    const clean = sanitizeCookie(c);
    if (clean) out.push(clean);
  }
  return out;
}

function matchesDomainFilter(cookie, domainFilter) {
  if (!domainFilter) return true;
  const host = cleanHostFromCookie(cookie).toLowerCase();
  if (typeof domainFilter === "function") return Boolean(domainFilter(cookie, host));
  if (domainFilter instanceof RegExp) return domainFilter.test(host);
  if (Array.isArray(domainFilter)) {
    return domainFilter.some((f) => matchesDomainFilter(cookie, f));
  }
  const needle = String(domainFilter).trim().toLowerCase().replace(/^\.+/, "");
  return host === needle || host.endsWith(`.${needle}`);
}

/**
 * Browser-target L0 -> L1 sanitized cookie sync using Storage.getCookies / Storage.setCookies.
 * Checks CDP error explicitly and degrades to per-cookie quarantine fallback on atomic rejection.
 */
export async function syncCookiesL0ToL1({
  sourceCdpUrl,
  targetCdpUrl,
  domainFilter = null,
  sourceBrowserContextId = undefined,
  targetBrowserContextId = undefined,
  browserContextId = undefined,
  timeoutMs = 10000,
  allowedPorts = undefined,
} = {}) {
  const tStart = performance.now();
  const safeSource = validateCdpUrl(sourceCdpUrl, allowedPorts);
  const safeTarget = validateCdpUrl(targetCdpUrl, allowedPorts);
  const targetCtx = targetBrowserContextId ?? browserContextId;

  let srcClient;
  let dstClient;
  try {
    [srcClient, dstClient] = await Promise.all([
      createCleanCdpClient({ cdpUrl: safeSource, heartbeatMs: 0, connectTimeoutMs: timeoutMs, defaultTimeoutMs: timeoutMs, allowedPorts }),
      createCleanCdpClient({ cdpUrl: safeTarget, heartbeatMs: 0, connectTimeoutMs: timeoutMs, defaultTimeoutMs: timeoutMs, allowedPorts }),
    ]);

    const tDump0 = performance.now();
    const dumpParams = sourceBrowserContextId ? { browserContextId: sourceBrowserContextId } : {};
    const { cookies: rawCookies = [] } = await srcClient.send("Storage.getCookies", dumpParams, { timeoutMs });
    const dumpMs = performance.now() - tDump0;

    const filtered = rawCookies.filter((c) => matchesDomainFilter(c, domainFilter));

    const tSan0 = performance.now();
    const sanitized = sanitizeCookies(filtered);
    const sanitizeMs = performance.now() - tSan0;

    const quarantined = [];
    let writtenCount = 0;
    let batchFallbackUsed = false;

    const tSet0 = performance.now();
    if (sanitized.length > 0) {
      const setParams = { cookies: sanitized };
      if (targetCtx) setParams.browserContextId = targetCtx;
      try {
        await dstClient.send("Storage.setCookies", setParams, { timeoutMs });
        writtenCount = sanitized.length;
      } catch (batchErr) {
        batchFallbackUsed = true;
        for (const c of sanitized) {
          const singleParams = { cookies: [c] };
          if (targetCtx) singleParams.browserContextId = targetCtx;
          try {
            await dstClient.send("Storage.setCookies", singleParams, { timeoutMs });
            writtenCount += 1;
          } catch (singleErr) {
            quarantined.push({
              name: c.name,
              domain: c.domain || c.url || "",
              code: singleErr?.cdpCode ?? singleErr?.code ?? "COOKIE_SET_FAILED",
              error: singleErr?.message || String(singleErr),
            });
          }
        }
        if (writtenCount === 0 && quarantined.length === 0) {
          quarantined.push({
            name: "*",
            domain: "",
            code: batchErr?.cdpCode ?? batchErr?.code ?? "BATCH_FAILED",
            error: batchErr?.message || String(batchErr),
          });
        }
      }
    }
    const setMs = performance.now() - tSet0;
    const elapsedMs = performance.now() - tStart;

    return {
      ok: quarantined.length === 0,
      sourceCount: rawCookies.length,
      filteredCount: filtered.length,
      sanitizedCount: sanitized.length,
      writtenCount,
      batchFallbackUsed,
      quarantined,
      elapsedMs: Number(elapsedMs.toFixed(2)),
      timings: {
        dumpMs: Number(dumpMs.toFixed(2)),
        sanitizeMs: Number(sanitizeMs.toFixed(2)),
        setMs: Number(setMs.toFixed(2)),
      },
    };
  } finally {
    await Promise.all([srcClient?.close?.(), dstClient?.close?.()]);
  }
}
