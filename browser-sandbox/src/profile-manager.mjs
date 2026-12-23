import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { SANDBOX_ROOT, getCdpVersion, validateCdpUrl } from "./cdp.mjs";
import { createCleanCdpClient } from "./clean-cdp.mjs";

export const DEFAULT_PORT_MIN = 9333;
export const DEFAULT_PORT_MAX = 9399;

const BACKOFF_MS = [50, 100, 200, 500, 1000, 2000, 4000];

export function resolveGuardBin() {
  if (process.env.SANDBOX_GUARD_BIN && process.env.SANDBOX_GUARD_BIN.trim()) {
    return path.resolve(process.env.SANDBOX_GUARD_BIN.trim());
  }
  return path.join(
    SANDBOX_ROOT,
    "rust",
    "sandbox-guard",
    "target",
    "release",
    "sandbox-guard.exe"
  );
}

export function resolveChromeExe() {
  const candidates = [
    process.env.CHROME_EXE,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error("Official Google Chrome executable not found; set CHROME_EXE env var");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPortFree(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => {
      srv.close(() => resolve(true));
    });
    srv.listen(port, host);
  });
}

function acquireFileLock(lockPath, { timeoutMs = 5000, staleMs = 15000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), "utf8");
      return {
        release() {
          try {
            fs.closeSync(fd);
          } catch {}
          try {
            fs.unlinkSync(lockPath);
          } catch {}
        },
      };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring registry lock ${lockPath}`);
      }
      const waitUntil = Date.now() + 25;
      while (Date.now() < waitUntil) {
        // short synchronous backoff for registry lockfile
      }
    }
  }
}

function execGuardCli(guardBin, args, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      guardBin,
      args,
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const trimmed = (stdout || "").trim();
        let parsed = null;
        if (trimmed) {
          const lastLine = trimmed.split(/\r?\n/).filter(Boolean).pop();
          try {
            parsed = JSON.parse(lastLine);
          } catch {}
        }
        if (err) {
          const e = new Error(
            parsed?.error || parsed?.message || stderr?.trim() || err.message
          );
          e.code = parsed?.error || err.code || "GUARD_CLI_ERROR";
          e.exitCode = err.code;
          e.stdout = trimmed;
          e.stderr = stderr?.trim() || "";
          e.details = parsed;
          reject(e);
          return;
        }
        resolve(parsed ?? { ok: true, stdout: trimmed });
      }
    );
  });
}

/**
 * Long-lived JSON-Lines stdio RPC session to `sandbox-guard.exe supervise`.
 */
class GuardSuperviseSession extends EventEmitter {
  constructor(guardBin) {
    super();
    this.guardBin = guardBin;
    this.child = spawn(guardBin, ["supervise"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.closed = false;
    this.exitCode = null;
    this.stderrLines = [];
    this.waiters = [];

    const rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (msg.event === "mem_soft_limit") {
        this.emit("memSoftLimit", msg);
        return;
      }
      if (this.waiters.length > 0) {
        const waiter = this.waiters.shift();
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
      } else {
        this.emit("event", msg);
      }
    });

    const errRl = readline.createInterface({ input: this.child.stderr, crlfDelay: Infinity });
    errRl.on("line", (line) => {
      if (this.stderrLines.length < 100) this.stderrLines.push(line);
      this.emit("stderr", line);
    });

    this.child.once("exit", (code, signal) => {
      this.closed = true;
      this.exitCode = code;
      const err = new Error(
        `sandbox-guard supervise exited prematurely (code=${code}, signal=${signal}): ${this.stderrLines.slice(-3).join(" | ")}`
      );
      err.code = "GUARD_EXITED";
      while (this.waiters.length > 0) {
        const w = this.waiters.shift();
        clearTimeout(w.timer);
        w.reject(err);
      }
      this.emit("exit", { code, signal });
    });

    this.child.once("error", (err) => {
      this.closed = true;
      while (this.waiters.length > 0) {
        const w = this.waiters.shift();
        clearTimeout(w.timer);
        w.reject(err);
      }
    });
  }

  sendOp(payload, { timeoutMs = 15000 } = {}) {
    if (this.closed || !this.child.stdin.writable) {
      return Promise.reject(new Error("sandbox-guard supervise stdin is closed"));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`sandbox-guard op "${payload.op}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this.waiters.push({ resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8");
    });
  }

  close() {
    if (this.closed) return;
    try {
      this.child.stdin.end();
    } catch {}
    setTimeout(() => {
      if (!this.closed) {
        try {
          this.child.kill();
        } catch {}
      }
    }, 1500).unref?.();
  }
}

async function fallbackCleanupDir(dirPath) {
  let lastErr = null;
  for (let i = 0; i <= BACKOFF_MS.length; i++) {
    try {
      await fs.promises.rm(dirPath, { recursive: true, force: true });
      return { ok: true, attempts: i + 1, fallback: true };
    } catch (err) {
      lastErr = err;
      const code = err?.code;
      if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOTEMPTY" && code !== "EACCES") {
        throw err;
      }
      if (i < BACKOFF_MS.length) {
        await sleep(BACKOFF_MS[i]);
      }
    }
  }
  throw lastErr;
}

export class ProfileManager extends EventEmitter {
  #active = new Map();
  #proxies = new Set();
  #watchdogs = new Map();

  constructor({
    rootDir = SANDBOX_ROOT,
    registryPath = null,
    profilesDir = null,
    portMin = DEFAULT_PORT_MIN,
    portMax = DEFAULT_PORT_MAX,
    guardBin = resolveGuardBin(),
    chromeExe = null,
  } = {}) {
    super();
    this.rootDir = path.resolve(rootDir);
    this.profilesDir = path.resolve(profilesDir || path.join(this.rootDir, "profiles"));
    this.registryPath = path.resolve(registryPath || path.join(this.rootDir, "profiles.json"));
    this.portMin = portMin;
    this.portMax = portMax;
    this.guardBin = guardBin;
    this.chromeExe = chromeExe;
  }

  #readRegistryUnsafe() {
    try {
      const raw = fs.readFileSync(this.registryPath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && parsed.profiles && typeof parsed.profiles === "object") {
        return parsed;
      }
    } catch {}
    return { version: 1, profiles: {} };
  }

  #withRegistry(mutator) {
    const lock = acquireFileLock(`${this.registryPath}.lock`);
    try {
      const data = this.#readRegistryUnsafe();
      const result = mutator(data);
      fs.mkdirSync(path.dirname(this.registryPath), { recursive: true });
      const tmp = `${this.registryPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
      fs.renameSync(tmp, this.registryPath);
      return result;
    } finally {
      lock.release();
    }
  }

  listProfiles() {
    const data = this.#readRegistryUnsafe();
    return Object.values(data.profiles);
  }

  async allocatePort(preferredPort = null) {
    const usedInReg = new Set(
      this.listProfiles()
        .filter((p) => p.status === "running" || p.status === "starting")
        .map((p) => p.port)
    );
    for (const h of this.#active.values()) {
      usedInReg.add(h.port);
    }

    if (preferredPort !== null && preferredPort !== undefined) {
      const p = Number(preferredPort);
      if (!Number.isInteger(p) || p < 1024 || p > 65535) {
        throw new Error(`Invalid port: ${preferredPort}`);
      }
      if (await isPortFree(p)) return p;
      throw new Error(`Requested CDP port ${p} is already in use`);
    }

    for (let port = this.portMin; port <= this.portMax; port++) {
      if (usedInReg.has(port)) continue;
      if (await isPortFree(port)) return port;
    }
    throw new Error(`No free CDP port available in range ${this.portMin}..${this.portMax}`);
  }

  assertGuardAvailable() {
    if (!this.guardBin || !fs.existsSync(this.guardBin)) {
      throw new Error(
        `sandbox-guard.exe not found at "${this.guardBin}". Run "npm run guard:build" or set SANDBOX_GUARD_BIN.`
      );
    }
  }

  async applyAcl(dirPath) {
    this.assertGuardAvailable();
    return execGuardCli(this.guardBin, ["acl", "--dir", path.resolve(dirPath)]);
  }

  async checkPath(rootDir, targetPath) {
    this.assertGuardAvailable();
    return execGuardCli(this.guardBin, [
      "path-check",
      "--root",
      path.resolve(rootDir),
      "--target",
      targetPath,
    ]);
  }

  async cleanupDir(rootDir, dirPath) {
    const resolvedDir = path.resolve(dirPath);
    const resolvedRoot = path.resolve(rootDir || path.dirname(resolvedDir));
    if (this.guardBin && fs.existsSync(this.guardBin)) {
      return execGuardCli(
        this.guardBin,
        ["cleanup", "--root", resolvedRoot, "--dir", resolvedDir],
        { timeoutMs: 20000 }
      );
    }
    return fallbackCleanupDir(resolvedDir);
  }

  async startProxy({
    listen = "127.0.0.1:0",
    allowFile = null,
    authToken = null,
    readyTimeoutMs = 8000,
  } = {}) {
    this.assertGuardAvailable();
    const args = ["proxy", "--listen", listen];
    if (allowFile) args.push("--allow-file", path.resolve(allowFile));
    if (authToken) args.push("--auth-token", authToken);

    const child = spawn(this.guardBin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stderrLogs = [];
    const errRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
    errRl.on("line", (line) => {
      if (stderrLogs.length < 200) stderrLogs.push(line);
      this.emit("proxyLog", line);
    });

    const readyInfo = await new Promise((resolve, reject) => {
      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {}
        reject(new Error(`sandbox-guard proxy timed out waiting for proxy_ready (${stderrLogs.join(" | ")})`));
      }, readyTimeoutMs);
      timer.unref?.();

      rl.on("line", (line) => {
        try {
          const msg = JSON.parse(line.trim());
          if (msg.event === "proxy_ready" && msg.listen) {
            clearTimeout(timer);
            resolve(msg);
          } else if (msg.error) {
            clearTimeout(timer);
            reject(new Error(msg.error));
          }
        } catch {}
      });

      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`sandbox-guard proxy exited early (code=${code}): ${stderrLogs.join(" | ")}`));
      });
    });

    const handle = {
      listen: readyInfo.listen,
      url: `http://${readyInfo.listen}`,
      pid: child.pid,
      child,
      stderrLogs,
      stop: async () => {
        this.#proxies.delete(handle);
        if (child.exitCode === null && !child.killed) {
          child.kill();
          await new Promise((resolve) => {
            const t = setTimeout(resolve, 1500);
            t.unref?.();
            child.once("exit", () => {
              clearTimeout(t);
              resolve();
            });
          });
        }
      },
    };
    this.#proxies.add(handle);
    return handle;
  }

  async spawnProfile({
    id = null,
    name = null,
    profileDir = null,
    port = null,
    mode = "clean",
    startUrl = "about:blank",
    activeLimit = 128,
    softMemMb = 4096,
    hardMemMb = 8192,
    extraArgs = [],
    proxyServer = null,
    ssrfLock = false,
    allowFile = null,
    authToken = null,
    netLogPath = null,
    waitForCdpMs = 15000,
    onMemSoftLimit = null,
  } = {}) {
    this.assertGuardAvailable();
    if (!["clean", "debug", "forensic"].includes(mode)) {
      throw new Error(`Invalid mode "${mode}": expected clean, debug, or forensic`);
    }

    const profileId = id || `prof_${randomUUID().slice(0, 8)}`;
    const profileName = name || profileId;
    const assignedPort = await this.allocatePort(port);
    const resolvedDir = path.resolve(profileDir || path.join(this.profilesDir, profileName));
    const chromeExe = this.chromeExe || resolveChromeExe();
    const cdpUrl = validateCdpUrl(`http://127.0.0.1:${assignedPort}`);

    let ownedProxy = null;
    let effectiveProxy = proxyServer;
    if (ssrfLock && !effectiveProxy) {
      ownedProxy = await this.startProxy({ listen: "127.0.0.1:0", allowFile, authToken });
      effectiveProxy = ownedProxy.url;
    }

    const mergedExtra = [...extraArgs];
    if (ssrfLock) {
      if (!mergedExtra.includes("--disable-quic")) mergedExtra.push("--disable-quic");
      if (!mergedExtra.some((a) => a.startsWith("--webrtc-ip-handling-policy="))) {
        mergedExtra.push("--webrtc-ip-handling-policy=disable_non_proxied_udp");
      }
      if (!mergedExtra.some((a) => a.startsWith("--force-webrtc-ip-handling-policy="))) {
        mergedExtra.push("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
      }
    }

    const supervisor = new GuardSuperviseSession(this.guardBin);
    supervisor.on("memSoftLimit", (ev) => {
      this.emit("memSoftLimit", { id: profileId, ...ev });
      if (typeof onMemSoftLimit === "function") {
        void Promise.resolve(onMemSoftLimit(ev)).catch(() => {});
      }
    });

    let spawnResp;
    try {
      const spawnPayload = {
        op: "spawn",
        chromeExe,
        profileDir: resolvedDir,
        port: assignedPort,
        mode,
        startUrl,
        activeLimit,
        softMemMb,
        hardMemMb,
        extraArgs: mergedExtra,
      };
      if (effectiveProxy) spawnPayload.proxyServer = effectiveProxy;
      if (netLogPath) spawnPayload.netLogPath = path.resolve(netLogPath);
      spawnResp = await supervisor.sendOp(spawnPayload);

      if (spawnResp?.error) {
        const err = new Error(spawnResp.message || spawnResp.error);
        err.code = spawnResp.error;
        err.details = spawnResp;
        throw err;
      }

      const deadline = Date.now() + waitForCdpMs;
      let version = null;
      while (Date.now() < deadline) {
        if (supervisor.closed) {
          throw new Error(`sandbox-guard exited before CDP became ready on :${assignedPort}`);
        }
        try {
          version = await getCdpVersion(cdpUrl, 1500);
          break;
        } catch {
          await sleep(150);
        }
      }
      if (!version) {
        throw new Error(`CDP endpoint ${cdpUrl} did not become ready within ${waitForCdpMs}ms`);
      }

      const now = new Date().toISOString();
      const record = {
        id: profileId,
        name: profileName,
        profileDir: resolvedDir,
        port: assignedPort,
        cdpUrl,
        mode,
        status: "running",
        rootPid: spawnResp.rootPid ?? null,
        selfInJob: Boolean(spawnResp.selfInJob),
        childInJob: Boolean(spawnResp.childInJob),
        proxyListen: ownedProxy?.listen ?? null,
        browser: version.Browser,
        createdAt: now,
        updatedAt: now,
      };

      this.#withRegistry((reg) => {
        reg.profiles[profileId] = record;
      });

      const handle = {
        ...record,
        version,
        supervisor,
        ownedProxy,
        stats: (opts) => this.getStats(profileId, opts),
        stop: (opts) => this.stopProfile(profileId, opts),
        startWatchdog: (opts) => this.startWatchdog(profileId, opts),
      };
      this.#active.set(profileId, handle);
      return handle;
    } catch (err) {
      supervisor.close();
      if (ownedProxy) await ownedProxy.stop().catch(() => {});
      throw err;
    }
  }

  async getStats(idOrHandle, { includeCdpProcessInfo = true, timeoutMs = 5000 } = {}) {
    const id = typeof idOrHandle === "string" ? idOrHandle : idOrHandle?.id;
    const handle = this.#active.get(id);
    if (!handle) {
      throw new Error(`Profile "${id}" is not actively managed by this ProfileManager`);
    }
    const jobStats = await handle.supervisor.sendOp({ op: "stats" }, { timeoutMs });
    let cdpProcesses = null;
    if (includeCdpProcessInfo) {
      let client;
      try {
        client = await createCleanCdpClient({
          cdpUrl: handle.cdpUrl,
          heartbeatMs: 0,
          connectTimeoutMs: 2500,
          defaultTimeoutMs: 2500,
        });
        const info = await client.send("SystemInfo.getProcessInfo", {}, { timeoutMs: 2500 });
        cdpProcesses = info.processInfo || [];
      } catch {
        cdpProcesses = null;
      } finally {
        await client?.close?.();
      }
    }
    return {
      id,
      port: handle.port,
      jobStats,
      cdpProcesses,
      sampledAt: Date.now(),
    };
  }

  startWatchdog(
    idOrHandle,
    { intervalMs = 30000, rssLimitBytes = 4 * 1024 * 1024 * 1024, onSample = null, onThreshold = null } = {}
  ) {
    const id = typeof idOrHandle === "string" ? idOrHandle : idOrHandle?.id;
    this.stopWatchdog(id);
    let stopped = false;
    let inFlight = false;
    let timer = null;

    const schedule = () => {
      if (stopped) return;
      timer = setTimeout(async () => {
        if (stopped || inFlight || !this.#active.has(id)) return;
        inFlight = true;
        try {
          const sample = await this.getStats(id, { includeCdpProcessInfo: true });
          if (typeof onSample === "function") onSample(sample);
          const totalWs = sample.jobStats?.totalWorkingSetBytes ?? 0;
          if (rssLimitBytes > 0 && totalWs > rssLimitBytes) {
            this.emit("rssThresholdExceeded", { id, totalWorkingSetBytes: totalWs, rssLimitBytes, sample });
            if (typeof onThreshold === "function") await onThreshold(sample);
          }
        } catch (err) {
          this.emit("watchdogError", { id, error: err });
        } finally {
          inFlight = false;
          schedule();
        }
      }, intervalMs);
      timer.unref?.();
    };

    schedule();
    const stop = () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      this.#watchdogs.delete(id);
    };
    this.#watchdogs.set(id, stop);
    return { stop };
  }

  stopWatchdog(id) {
    const fn = this.#watchdogs.get(id);
    if (fn) fn();
  }

  async stopProfile(
    idOrHandle,
    { gracefulWaitMs = 2000, gracefulBrowserClose = true, removeDir = false, cleanupRoot = null } = {}
  ) {
    const id = typeof idOrHandle === "string" ? idOrHandle : idOrHandle?.id;
    const handle = this.#active.get(id);
    if (!handle) {
      return { id, alreadyStopped: true };
    }
    this.stopWatchdog(id);

    // Step 1: Attempt graceful CDP Browser.close FIRST (~98.4ms, 0 EPERM on Attempt 1).
    let browserCloseSent = false;
    if (gracefulBrowserClose && handle.cdpUrl) {
      let client;
      try {
        client = await createCleanCdpClient({
          cdpUrl: handle.cdpUrl,
          heartbeatMs: 0,
          connectTimeoutMs: Math.min(1500, gracefulWaitMs || 1500),
          defaultTimeoutMs: Math.min(2000, gracefulWaitMs || 2000),
        });
        await client.send("Browser.close", {}, { timeoutMs: Math.min(2000, gracefulWaitMs || 2000) });
        browserCloseSent = true;
      } catch {
        // Proceed straight to Job Object fallback.
      } finally {
        await client?.close?.();
      }
    }

    // Step 2: Instruct sandbox-guard to wait up to gracefulWaitMs then TerminateJobObject + CloseHandle.
    let stopResp = null;
    try {
      stopResp = await handle.supervisor.sendOp(
        { op: "stop", gracefulWaitMs },
        { timeoutMs: gracefulWaitMs + 8000 }
      );
    } catch (err) {
      stopResp = { event: "stopped", forced: true, error: err.message };
    }

    // Step 3: Optionally clean up profile directory via supervisor or backoff cleaner.
    let cleanupResp = null;
    if (removeDir) {
      const root = path.resolve(cleanupRoot || path.dirname(handle.profileDir));
      try {
        cleanupResp = await handle.supervisor.sendOp(
          { op: "cleanup", dir: handle.profileDir, root },
          { timeoutMs: 20000 }
        );
      } catch {
        cleanupResp = await this.cleanupDir(root, handle.profileDir);
      }
      // Also remove sibling .sandbox.lock file after Job & lock handle close
      handle.supervisor.close();
      await sleep(50);
      await fs.promises.rm(`${handle.profileDir}.sandbox.lock`, { force: true }).catch(() => {});
    } else {
      handle.supervisor.close();
    }

    if (handle.ownedProxy) {
      await handle.ownedProxy.stop().catch(() => {});
    }

    this.#active.delete(id);
    this.#withRegistry((reg) => {
      if (reg.profiles[id]) {
        reg.profiles[id].status = "stopped";
        reg.profiles[id].updatedAt = new Date().toISOString();
      }
    });

    return {
      id,
      browserCloseSent,
      stop: stopResp,
      cleanup: cleanupResp,
    };
  }

  async stopAll(opts = {}) {
    const ids = [...this.#active.keys()];
    const results = [];
    for (const id of ids) {
      results.push(await this.stopProfile(id, opts).catch((e) => ({ id, error: e.message })));
    }
    for (const proxy of [...this.#proxies]) {
      await proxy.stop().catch(() => {});
    }
    return results;
  }
}
