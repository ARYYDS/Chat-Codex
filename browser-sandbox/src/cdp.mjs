import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const here = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_CDP_PORT = Number(process.env.SANDBOX_CDP_PORT || 9333);
export const CDP_URL =
  process.env.CDP_URL || `http://127.0.0.1:${DEFAULT_CDP_PORT}`;
export const SANDBOX_ROOT = path.resolve(here, "..");

const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);

function assertPortAllowed(portNum, allowedPorts) {
  if (!Number.isInteger(portNum) || portNum < 1024 || portNum > 65535) {
    throw new Error(
      `Invalid CDP port ${portNum}: must be an integer between 1024 and 65535`
    );
  }
  if (allowedPorts == null) return;
  if (Array.isArray(allowedPorts)) {
    if (!allowedPorts.includes(portNum)) {
      throw new Error(`CDP port ${portNum} is not in allowed port list`);
    }
    return;
  }
  if (allowedPorts instanceof Set) {
    if (!allowedPorts.has(portNum)) {
      throw new Error(`CDP port ${portNum} is not in allowed port set`);
    }
    return;
  }
  if (
    typeof allowedPorts === "object" &&
    typeof allowedPorts.min === "number" &&
    typeof allowedPorts.max === "number"
  ) {
    if (portNum < allowedPorts.min || portNum > allowedPorts.max) {
      throw new Error(
        `CDP port ${portNum} outside allowed range ${allowedPorts.min}..${allowedPorts.max}`
      );
    }
    return;
  }
  throw new Error("Invalid allowedPorts constraint");
}

/**
 * Strictly validates a Chrome DevTools HTTP endpoint URL before any fetch() or connectOverCDP().
 * Enforces http: scheme, strict 127.0.0.1/localhost host, no credentials/path/query, and valid port.
 */
export function validateCdpUrl(rawUrl, allowedPorts = undefined) {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new Error("CDP URL must be a non-empty string");
  }
  const trimmed = rawUrl.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Malformed CDP URL: ${trimmed}`);
  }
  if (parsed.protocol !== "http:") {
    throw new Error(
      `Disallowed CDP URL scheme "${parsed.protocol}": only http: is permitted`
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error("CDP URL must not include embedded credentials");
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Disallowed CDP host "${parsed.hostname}": only 127.0.0.1 or localhost is permitted`
    );
  }
  if (!parsed.port) {
    throw new Error("CDP URL must include an explicit loopback port");
  }
  const portNum = Number(parsed.port);
  assertPortAllowed(portNum, allowedPorts);

  if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new Error(
      `CDP URL must be a bare origin without path/query/hash: ${trimmed}`
    );
  }
  return `http://${host}:${portNum}`;
}

/**
 * Validates a CDP WebSocket debugger URL (ws://127.0.0.1:<port>/devtools/...).
 */
export function validateCdpWsUrl(rawWsUrl, allowedPorts = undefined) {
  if (typeof rawWsUrl !== "string" || rawWsUrl.trim().length === 0) {
    throw new Error("CDP WebSocket URL must be a non-empty string");
  }
  let parsed;
  try {
    parsed = new URL(rawWsUrl.trim());
  } catch {
    throw new Error(`Malformed CDP WebSocket URL: ${rawWsUrl}`);
  }
  if (parsed.protocol !== "ws:") {
    throw new Error(
      `Disallowed CDP WebSocket scheme "${parsed.protocol}": only ws: is permitted`
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error("CDP WebSocket URL must not include credentials");
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Disallowed CDP WebSocket host "${parsed.hostname}": only 127.0.0.1 or localhost is permitted`
    );
  }
  if (!parsed.port) {
    throw new Error("CDP WebSocket URL must specify an explicit port");
  }
  assertPortAllowed(Number(parsed.port), allowedPorts);
  if (!parsed.pathname.startsWith("/devtools/")) {
    throw new Error(
      `Unexpected CDP WebSocket path "${parsed.pathname}": must start with /devtools/`
    );
  }
  return parsed.toString();
}

export async function getCdpVersion(
  cdpUrl = CDP_URL,
  timeoutMs = 3000,
  allowedPorts = undefined
) {
  const safeBase = validateCdpUrl(cdpUrl, allowedPorts);
  const res = await fetch(`${safeBase}/json/version`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`CDP /json/version returned HTTP ${res.status}`);
  }
  return res.json();
}

export async function listCdpTargets(
  cdpUrl = CDP_URL,
  timeoutMs = 3000,
  allowedPorts = undefined
) {
  const safeBase = validateCdpUrl(cdpUrl, allowedPorts);
  const res = await fetch(`${safeBase}/json/list`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`CDP /json/list returned HTTP ${res.status}`);
  }
  return res.json();
}

export async function connectBrowser(cdpUrl = CDP_URL, allowedPorts = undefined) {
  const safeBase = validateCdpUrl(cdpUrl, allowedPorts);
  return chromium.connectOverCDP(safeBase);
}

export function listPages(browser) {
  const pages = [];
  for (const ctx of browser.contexts()) {
    for (const page of ctx.pages()) {
      pages.push(page);
    }
  }
  return pages;
}

export function findPages(browser, matcher) {
  return listPages(browser).filter((page) => {
    const url = page.url() || "";
    if (matcher instanceof RegExp) return matcher.test(url);
    if (typeof matcher === "function") return Boolean(matcher(url, page));
    if (typeof matcher === "string") return url.includes(matcher);
    return true;
  });
}

export async function ensurePage(
  browser,
  targetUrl,
  { waitUntil = "domcontentloaded", timeout = 60000 } = {}
) {
  const existing = findPages(browser, targetUrl);
  if (existing.length > 0) return existing[0];
  const ctx = browser.contexts()[0];
  if (!ctx) throw new Error("No browser context available on CDP endpoint");
  const page = await ctx.newPage();
  if (targetUrl) {
    await page.goto(targetUrl, { waitUntil, timeout });
  }
  return page;
}
