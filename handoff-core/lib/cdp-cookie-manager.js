'use strict';

/**
 * CDP Browser Target 纯内存凭据导出与动态回填管理器
 * 严格使用 Browser Target `Storage.getCookies` / `Storage.setCookies` + Chrome 159 §2.5 Cookie Sanitizer
 * 严禁忽略 msg.error 伪造 success: true；支持 -32602 逐条隔离降级
 */

const WebSocket = globalThis.WebSocket || require('ws');

function sanitizeCookieForCdp(rawCookie) {
  if (!rawCookie || typeof rawCookie !== 'object' || !rawCookie.name) {
    return null;
  }

  const out = {};
  out.name = String(rawCookie.name);
  out.value = rawCookie.value !== undefined && rawCookie.value !== null ? String(rawCookie.value) : '';

  const rawDomain = typeof rawCookie.domain === 'string' ? rawCookie.domain.trim() : '';
  const cleanHost = rawDomain.replace(/^\.+/, '');
  const isHostPrefix = out.name.startsWith('__Host-');
  const isSecurePrefix = out.name.startsWith('__Secure-');

  if (isHostPrefix) {
    if (!cleanHost && !rawCookie.url) return null;
    out.url = rawCookie.url && String(rawCookie.url).startsWith('https://')
      ? String(rawCookie.url)
      : `https://${cleanHost}/`;
    out.path = '/';
    out.secure = true;
    // Omit domain for __Host-* per RFC 6265bis & Chrome 159 Storage.setCookies
  } else {
    if (rawDomain) {
      out.domain = rawDomain;
    } else if (rawCookie.url) {
      out.url = String(rawCookie.url);
    } else {
      return null;
    }
    if (typeof rawCookie.path === 'string' && rawCookie.path) {
      out.path = rawCookie.path;
    }
    out.secure = isSecurePrefix ? true : Boolean(rawCookie.secure);
  }

  if (typeof rawCookie.httpOnly === 'boolean') {
    out.httpOnly = rawCookie.httpOnly;
  }

  if (rawCookie.sameSite === 'Strict' || rawCookie.sameSite === 'Lax' || rawCookie.sameSite === 'None') {
    out.sameSite = rawCookie.sameSite;
    if (out.sameSite === 'None') {
      out.secure = true;
    }
  }

  // Omit expires on session cookies or invalid/sentinel -1 values
  if (!rawCookie.session && typeof rawCookie.expires === 'number' && Number.isFinite(rawCookie.expires) && rawCookie.expires > 0) {
    out.expires = rawCookie.expires;
  }

  // Normalize CHIPS partitionKey (string -> object form)
  if (typeof rawCookie.partitionKey === 'string') {
    const trimmed = rawCookie.partitionKey.trim();
    if (trimmed) {
      out.partitionKey = {
        topLevelSite: trimmed,
        hasCrossSiteAncestor: false,
      };
    }
  } else if (rawCookie.partitionKey && typeof rawCookie.partitionKey === 'object') {
    const topLevelSite = typeof rawCookie.partitionKey.topLevelSite === 'string'
      ? rawCookie.partitionKey.topLevelSite.trim()
      : '';
    if (topLevelSite) {
      out.partitionKey = {
        topLevelSite,
        hasCrossSiteAncestor: Boolean(rawCookie.partitionKey.hasCrossSiteAncestor),
      };
    }
  }

  // Never propagate NonSecure sourceScheme on __Host-/__Secure-/secure cookies
  if (typeof rawCookie.sourceScheme === 'string' && rawCookie.sourceScheme !== 'Unset') {
    if (!(out.secure && rawCookie.sourceScheme === 'NonSecure')) {
      out.sourceScheme = rawCookie.sourceScheme;
    }
  }

  // Explicitly stripped read-only CDP fields: size, session, partitionKeyOpaque
  return out;
}

function sanitizeCookiesForCdp(cookies) {
  if (!Array.isArray(cookies)) return [];
  const result = [];
  for (const c of cookies) {
    const sanitized = sanitizeCookieForCdp(c);
    if (sanitized) result.push(sanitized);
  }
  return result;
}

async function getBrowserWsUrl(port, timeoutMs = 2000) {
  if (!Number.isInteger(Number(port)) || Number(port) < 1024 || Number(port) > 65535) {
    throw new Error(`Invalid loopback CDP port: ${port}`);
  }
  const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching /json/version from port ${port}`);
  const data = await res.json();
  if (!data.webSocketDebuggerUrl) throw new Error(`webSocketDebuggerUrl not found on port ${port}`);
  return data.webSocketDebuggerUrl;
}

function sendCdpCommandOnWs(wsUrl, method, params, timeoutMs = 3000) {
  const ws = new WebSocket(wsUrl);
  const cmdId = 101;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      if (err) reject(err);
      else resolve(val);
    };

    const timer = setTimeout(() => {
      finish(new Error(`Timeout (${timeoutMs}ms) executing ${method} on ${wsUrl}`));
    }, timeoutMs);

    ws.onopen = () => {
      try {
        ws.send(JSON.stringify({ id: cmdId, method, params: params || {} }));
      } catch (err) {
        finish(err);
      }
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.id === cmdId) {
          if (msg.error) {
            const err = new Error(`CDP ${method} failed (${msg.error.code}): ${msg.error.message}`);
            err.cdpCode = msg.error.code;
            err.cdpData = msg.error.data;
            return finish(err);
          }
          return finish(null, msg.result || {});
        }
      } catch (e) {
        finish(e);
      }
    };

    ws.onerror = (err) => {
      finish(err instanceof Error ? err : new Error(`WebSocket error executing ${method}`));
    };

    ws.onclose = () => {
      if (!settled) {
        finish(new Error(`WebSocket closed before ${method} response`));
      }
    };
  });
}

async function dumpCookiesFromBrowserTarget(port, timeoutMs = 3000) {
  const wsUrl = await getBrowserWsUrl(port, timeoutMs);
  const res = await sendCdpCommandOnWs(wsUrl, 'Storage.getCookies', {}, timeoutMs);
  return res.cookies || [];
}

async function injectCookiesWithSender(sendFn, cookies, options = {}) {
  const sanitized = options.skipSanitize ? cookies : sanitizeCookiesForCdp(cookies);
  if (!Array.isArray(sanitized) || sanitized.length === 0) {
    return { success: true, count: 0, injected: 0, failed: [] };
  }

  try {
    await sendFn('Storage.setCookies', { cookies: sanitized });
    return { success: true, count: sanitized.length, injected: sanitized.length, failed: [] };
  } catch (batchErr) {
    // Only degrade to per-cookie quarantine on -32602 Invalid params (or explicitly requested)
    if (batchErr.cdpCode !== -32602 && !/Invalid|(-32602)/i.test(batchErr.message || '')) {
      throw batchErr;
    }
    let injected = 0;
    const failed = [];
    for (const cookie of sanitized) {
      try {
        await sendFn('Storage.setCookies', { cookies: [cookie] });
        injected++;
      } catch (singleErr) {
        failed.push({
          name: cookie.name,
          domain: cookie.domain || cookie.url || '',
          code: singleErr.cdpCode || null,
          message: singleErr.message,
        });
      }
    }
    return {
      success: failed.length === 0,
      partialSuccess: injected > 0 && failed.length > 0,
      count: injected,
      injected,
      failed,
      batchError: batchErr.message,
    };
  }
}

async function injectCookiesToWorker(targetPort, cookies, timeoutMs = 3000) {
  if (!Array.isArray(cookies) || cookies.length === 0) {
    return { success: true, count: 0, injected: 0, failed: [] };
  }
  const wsUrl = await getBrowserWsUrl(targetPort, timeoutMs);
  return injectCookiesWithSender(
    (method, params) => sendCdpCommandOnWs(wsUrl, method, params, timeoutMs),
    cookies
  );
}

async function syncMasterCookiesToWorkers(masterPort = 9225, workerPorts = [9222, 9223], timeoutMs = 3000) {
  const startTime = Date.now();
  const cookies = await dumpCookiesFromBrowserTarget(masterPort, timeoutMs);
  const injectedWorkers = [];

  for (const port of workerPorts) {
    try {
      const res = await injectCookiesToWorker(port, cookies, timeoutMs);
      injectedWorkers.push({
        port,
        success: res.success,
        partialSuccess: Boolean(res.partialSuccess),
        count: res.count,
        failed: res.failed || [],
        error: res.batchError || undefined,
      });
    } catch (err) {
      injectedWorkers.push({ port, success: false, count: 0, failed: [], error: err.message });
    }
  }

  const allSucceeded = injectedWorkers.length > 0 && injectedWorkers.every((w) => w.success);
  return {
    success: allSucceeded,
    durationMs: Date.now() - startTime,
    cookieCount: cookies.length,
    injectedWorkers,
  };
}

module.exports = {
  sanitizeCookieForCdp,
  sanitizeCookiesForCdp,
  injectCookiesWithSender,
  getBrowserWsUrl,
  dumpCookiesFromBrowserTarget,
  injectCookiesToWorker,
  syncMasterCookiesToWorkers,
};
