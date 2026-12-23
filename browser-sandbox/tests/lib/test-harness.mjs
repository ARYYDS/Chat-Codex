import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export const ROOT_DIR = path.resolve(here, "..", "..");
export const TEST_TMP_ROOT = process.env.SANDBOX_TEST_TMP || path.join(os.tmpdir(), "browser_sandbox_test");

export const TEST_PORTS = Object.freeze({
  G1: 9351,
  G2: 9352,
  G4: 9353,
  G5_L0: 9354,
  G5_L1: 9355,
  G6_A: 9356,
  G6_B: 9357,
  G7_PERF: 9358,
  G7_NETLOG: 9359,
  G8: 9360,
  G9_A: 9361,
  G9_B: 9362,
  G9_C: 9363,
  G10: 9364,
  RT_PROXY: 9365,
  RT_EXTRA: 9366,
});

export function resolveChromeExe() {
  const candidates = [
    process.env.CHROME_EXE,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("Stock Chrome executable not found (set CHROME_EXE)");
}

export function resolveGuardBinPath() {
  const candidates = [
    process.env.SANDBOX_GUARD_BIN,
    path.join(ROOT_DIR, "rust", "sandbox-guard", "target", "release", "sandbox-guard.exe"),
    path.join(ROOT_DIR, "rust", "sandbox-guard", "target", "debug", "sandbox-guard.exe"),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return path.join(ROOT_DIR, "rust", "sandbox-guard", "target", "release", "sandbox-guard.exe");
}

export function resolveOpenSslPath() {
  const candidates = [
    process.env.OPENSSL_BIN,
    "C:\\Program Files\\Git\\ucrt64\\bin\\openssl.exe",
    "C:\\Program Files\\Git\\usr\\bin\\openssl.exe",
    "C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe",
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return "openssl";
}

export function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function subscribe(emitter, event, handler) {
  emitter.on(event, handler);
  return () => emitter.off(event, handler);
}

export async function rmDirWithRetry(dirPath, { maxMs = 6000 } = {}) {
  const delays = [50, 100, 200, 400, 800, 1200, 1500];
  const started = Date.now();
  let lastErr = null;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      if (!fs.existsSync(dirPath)) return { ok: true, attempts: attempt + 1 };
      fs.rmSync(dirPath, { recursive: true, force: true });
      return { ok: true, attempts: attempt + 1 };
    } catch (err) {
      lastErr = err;
      if (Date.now() - started >= maxMs) break;
      await sleep(delays[Math.min(attempt, delays.length - 1)]);
    }
  }
  return { ok: false, error: lastErr };
}

export function tryPruneEmptyTestTmpRoot() {
  try {
    if (fs.existsSync(TEST_TMP_ROOT)) {
      const entries = fs.readdirSync(TEST_TMP_ROOT);
      if (entries.length === 0) fs.rmdirSync(TEST_TMP_ROOT);
    }
  } catch {
    // Another parallel test suite may still own sibling folders.
  }
}

export function createSuiteWorkspace(suiteName) {
  fs.mkdirSync(TEST_TMP_ROOT, { recursive: true });
  const suffix = `${suiteName}_${process.pid}_${crypto.randomBytes(3).toString("hex")}`;
  const root = path.join(TEST_TMP_ROOT, suffix);
  fs.mkdirSync(root, { recursive: true });
  return {
    root,
    mkDir(rel) {
      const dir = path.join(root, rel);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    },
    profilePath(label) {
      const dir = path.join(root, `profile_${label}`);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    },
    async cleanup() {
      const res = await rmDirWithRetry(root, { maxMs: 8000 });
      tryPruneEmptyTestTmpRoot();
      return res;
    },
  };
}

export function createSelfSignedCert(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const keyPath = path.join(outDir, "localhost.key");
  const certPath = path.join(outDir, "localhost.crt");
  const openssl = resolveOpenSslPath();
  const args = [
    "req", "-x509", "-newkey", "ec",
    "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-days", "2",
    "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
    "-keyout", keyPath,
    "-out", certPath,
  ];
  const res = spawnSync(openssl, args, { encoding: "utf8", windowsHide: true });
  if (res.status !== 0) {
    throw new Error(`OpenSSL cert generation failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return {
    keyPath,
    certPath,
    key: fs.readFileSync(keyPath, "utf8"),
    cert: fs.readFileSync(certPath, "utf8"),
  };
}

export function runGuardCli(args, { timeoutMs = 15000, guardBin = resolveGuardBinPath() } = {}) {
  const res = spawnSync(guardBin, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
  });
  let json = null;
  const trimmed = (res.stdout || "").trim();
  if (trimmed) {
    const lines = trimmed.split(/\r?\n/).filter(Boolean);
    try {
      json = JSON.parse(lines[lines.length - 1]);
    } catch {
      json = null;
    }
  }
  return {
    status: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    json,
    error: res.error || null,
  };
}

export class GuardSupervisor {
  constructor(guardBin = resolveGuardBinPath()) {
    this.guardBin = guardBin;
    this.proc = spawn(guardBin, ["supervise"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.stderrLines = [];
    this.events = [];
    this._waiters = [];
    this._closed = false;

    const rlOut = readline.createInterface({ input: this.proc.stdout });
    rlOut.on("line", (line) => {
      const s = line.trim();
      if (!s) return;
      let msg;
      try {
        msg = JSON.parse(s);
      } catch {
        msg = { raw: s };
      }
      if (msg.event === "mem_soft_limit") {
        this.events.push(msg);
        return;
      }
      if (this._waiters.length > 0) {
        const w = this._waiters.shift();
        clearTimeout(w.timer);
        w.resolve(msg);
      } else {
        this.events.push(msg);
      }
    });

    const rlErr = readline.createInterface({ input: this.proc.stderr });
    rlErr.on("line", (line) => this.stderrLines.push(line));

    this.proc.on("exit", (code, sig) => {
      this._closed = true;
      while (this._waiters.length > 0) {
        const w = this._waiters.shift();
        clearTimeout(w.timer);
        w.reject(new Error(`sandbox-guard exited early (code=${code}, sig=${sig}): ${this.stderrLines.join(" | ")}`));
      }
    });
  }

  sendOp(payload, timeoutMs = 15000) {
    if (this._closed) return Promise.reject(new Error("sandbox-guard already closed"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this._waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this._waiters.splice(idx, 1);
        reject(new Error(`sandbox-guard op '${payload.op}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this._waiters.push({ resolve, reject, timer });
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  async closeProcess() {
    if (this._closed) return;
    try {
      this.proc.stdin.end();
    } catch {}
    await Promise.race([
      new Promise((r) => this.proc.once("exit", r)),
      sleep(1500).then(() => {
        try { this.proc.kill(); } catch {}
      }),
    ]);
  }
}

export async function startGuardProxy({
  listen = "127.0.0.1:0",
  allowFile = null,
  authToken = null,
  guardBin = resolveGuardBinPath(),
  timeoutMs = 10000,
} = {}) {
  const args = ["proxy", "--listen", listen];
  if (allowFile) args.push("--allow-file", allowFile);
  if (authToken) args.push("--auth-token", authToken);

  const proc = spawn(guardBin, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const stderrLines = [];
  const rlErr = readline.createInterface({ input: proc.stderr });
  rlErr.on("line", (l) => stderrLines.push(l));

  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`sandbox-guard proxy failed to start within ${timeoutMs}ms: ${stderrLines.join(" | ")}`));
    }, timeoutMs);
    const rlOut = readline.createInterface({ input: proc.stdout });
    rlOut.on("line", (line) => {
      const s = line.trim();
      if (!s) return;
      try {
        const msg = JSON.parse(s);
        if (msg.event === "proxy_ready" && msg.listen) {
          clearTimeout(timer);
          resolve(msg);
        }
      } catch {}
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`sandbox-guard proxy exited (${code}): ${stderrLines.join(" | ")}`));
    });
  });

  const [host, portStr] = ready.listen.split(":");
  return {
    listen: ready.listen,
    host,
    port: Number(portStr),
    proc,
    stderrLines,
    async stop() {
      if (proc.exitCode === null) {
        try { proc.kill(); } catch {}
        await Promise.race([new Promise((r) => proc.once("exit", r)), sleep(1500)]);
      }
    },
  };
}

export async function waitForCdpReady(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  const cdpUrl = `http://127.0.0.1:${port}`;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const version = await res.json();
        if (version.webSocketDebuggerUrl) {
          return { cdpUrl, wsUrl: version.webSocketDebuggerUrl, version };
        }
      }
    } catch (err) {
      lastErr = err;
    }
    await sleep(120);
  }
  throw new Error(`CDP on 127.0.0.1:${port} not ready after ${timeoutMs}ms: ${lastErr?.message || "timeout"}`);
}

export async function sendBrowserClose(wsUrl, timeoutMs = 2500) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    try {
      const ws = new WebSocket(wsUrl);
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
      });
      ws.addEventListener("message", () => {
        clearTimeout(timer);
        try { ws.close(); } catch {}
        finish(true);
      });
      ws.addEventListener("close", () => {
        clearTimeout(timer);
        finish(true);
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        finish(false);
      });
    } catch {
      clearTimeout(timer);
      finish(false);
    }
  });
}

export async function launchSupervisedChrome({
  port,
  profileDir,
  mode = "clean",
  startUrl = "about:blank",
  activeLimit = 128,
  softMemMb = 4096,
  hardMemMb = 8192,
  extraArgs = [],
  readyTimeoutMs = 15000,
  guardBin = resolveGuardBinPath(),
} = {}) {
  const guard = new GuardSupervisor(guardBin);
  const chromeExe = resolveChromeExe();
  try {
    const spawnRes = await guard.sendOp({
      op: "spawn",
      chromeExe,
      profileDir,
      port,
      mode,
      startUrl,
      activeLimit,
      softMemMb,
      hardMemMb,
      extraArgs,
    });
    if (spawnRes.error) {
      await guard.closeProcess();
      const err = new Error(`Guard spawn failed: ${JSON.stringify(spawnRes)}`);
      err.guardResponse = spawnRes;
      throw err;
    }
    const cdp = await waitForCdpReady(port, readyTimeoutMs);
    let stopped = false;
    return {
      port,
      profileDir,
      cdpUrl: cdp.cdpUrl,
      wsUrl: cdp.wsUrl,
      version: cdp.version,
      spawnResult: spawnRes,
      guard,
      async stats() {
        return guard.sendOp({ op: "stats" });
      },
      async close({ graceful = true, gracefulWaitMs = 2000 } = {}) {
        if (stopped) return null;
        stopped = true;
        try {
          if (graceful) {
            await sendBrowserClose(cdp.wsUrl, Math.min(gracefulWaitMs, 2500));
          }
          const stopRes = await guard.sendOp({ op: "stop", gracefulWaitMs: graceful ? gracefulWaitMs : 0 }, 10000);
          return stopRes;
        } finally {
          await guard.closeProcess();
        }
      },
    };
  } catch (err) {
    await guard.closeProcess();
    throw err;
  }
}

export function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}
