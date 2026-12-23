import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { hostname, homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { repoRoot } from "./runtime-config.mjs";

const DEFAULT_LOCK_TIMEOUT_MS = 600_000;
const DEFAULT_STALE_LOCK_TTL_MS = 900_000;
const HEARTBEAT_INTERVAL_MS = 2_000;

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

export function chatGptProHome() {
  return resolve(process.env.CHATGPT_PRO_HOME || join(homedir(), ".chatgpt-pro-codex"));
}

export function browserProfileLockPaths(root = chatGptProHome()) {
  const locksRoot = resolve(root, "locks");
  const lockDir = resolve(locksRoot, "browser-profile.lock");
  return {
    root,
    locksRoot,
    lockFile: resolve(locksRoot, "browser-profile.lockfile"),
    lockDir,
    ownerPath: resolve(lockDir, "owner.json"),
    heartbeatPath: resolve(lockDir, "heartbeat.json"),
  };
}

function nowIso() {
  return new Date().toISOString();
}

function readJson(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function atomicWriteJson(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmpPath, filePath);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function buildStatusFromPayload(lockPath, owner, heartbeat, staleLockTtlMs) {
  const lastHeartbeatAt = heartbeat?.lastHeartbeatAt || owner?.startedAt || null;
  const lastHeartbeatMs = lastHeartbeatAt ? Date.parse(lastHeartbeatAt) : NaN;
  const ageMs = Number.isFinite(lastHeartbeatMs) ? Date.now() - lastHeartbeatMs : null;
  const ownerAlive = pidAlive(owner?.pid);
  return {
    scope: "browser-profile",
    path: lockPath,
    busy: true,
    owner: owner || null,
    heartbeat: heartbeat || null,
    ownerAlive,
    stale: ageMs == null || ageMs > staleLockTtlMs,
    ageMs,
  };
}

export function readBrowserProfileLockStatus({
  root = chatGptProHome(),
  staleLockTtlMs = DEFAULT_STALE_LOCK_TTL_MS,
} = {}) {
  const paths = browserProfileLockPaths(root);

  if (existsSync(paths.lockFile)) {
    const payload = readJson(paths.lockFile);
    return buildStatusFromPayload(paths.lockFile, payload?.owner || null, payload?.heartbeat || null, staleLockTtlMs);
  }

  if (existsSync(paths.lockDir)) {
    const owner = readJson(paths.ownerPath);
    const heartbeat = readJson(paths.heartbeatPath);
    return buildStatusFromPayload(paths.lockDir, owner, heartbeat, staleLockTtlMs);
  }

  return {
    scope: "browser-profile",
    path: paths.lockFile,
    busy: false,
    owner: null,
    heartbeat: null,
    ownerAlive: null,
    stale: false,
    ageMs: null,
  };
}

function lockError(errorCode, message, details) {
  const error = new Error(message);
  error.errorCode = errorCode;
  error.details = details;
  return error;
}

function createOwner({ runId, alias, project }) {
  return {
    runId,
    pid: process.pid,
    ppid: process.ppid,
    hostname: hostname(),
    cwd: process.cwd(),
    repoRoot: project?.repoRoot || repoRoot,
    projectId: project?.projectId || null,
    alias: alias || null,
    startedAt: nowIso(),
  };
}

function publicLockStatus(status, extra = {}) {
  return {
    scope: "browser-profile",
    path: status.path,
    busy: status.busy,
    owner: status.owner || null,
    ownerAlive: status.ownerAlive,
    stale: status.stale,
    ageMs: status.ageMs,
    ...extra,
  };
}

function tryAtomicReclaimFile(lockFilePath, expectedRunId) {
  const current = readJson(lockFilePath);
  if (expectedRunId && current?.owner?.runId && current.owner.runId !== expectedRunId) {
    return false;
  }
  const graveyard = `${lockFilePath}.reclaim.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    renameSync(lockFilePath, graveyard);
    try {
      unlinkSync(graveyard);
    } catch {}
    return true;
  } catch {
    return false;
  }
}

function tryAtomicReclaimLegacyDir(lockDirPath) {
  const graveyard = `${lockDirPath}.reclaim.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    renameSync(lockDirPath, graveyard);
    try {
      rmSync(graveyard, { recursive: true, force: true });
    } catch {}
    return true;
  } catch {
    return false;
  }
}

export async function acquireBrowserProfileLock({
  runId,
  alias = "",
  project = null,
  root = chatGptProHome(),
  timeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  staleLockTtlMs = DEFAULT_STALE_LOCK_TTL_MS,
  noWait = false,
} = {}) {
  if (!runId) throw new Error("acquireBrowserProfileLock requires runId.");
  const paths = browserProfileLockPaths(root);
  mkdirSync(paths.locksRoot, { recursive: true, mode: 0o700 });

  const startedAtMs = Date.now();
  let staleLockDetected = false;
  let staleLockReclaimed = false;

  while (true) {
    // Handle legacy directory-based lock (for compatibility with pre-existing lockDirs)
    if (!existsSync(paths.lockFile) && existsSync(paths.lockDir)) {
      const legacyStatus = readBrowserProfileLockStatus({ root, staleLockTtlMs });
      if (legacyStatus.stale && (legacyStatus.ownerAlive === false || legacyStatus.ownerAlive === null)) {
        staleLockDetected = true;
        if (tryAtomicReclaimLegacyDir(paths.lockDir)) {
          staleLockReclaimed = true;
          continue;
        }
      } else {
        if (legacyStatus.stale) staleLockDetected = true;
        const waitedMs = Date.now() - startedAtMs;
        const lock = publicLockStatus(legacyStatus, {
          waitMs: waitedMs,
          staleLockDetected,
          staleLockReclaimed,
        });
        if (noWait) {
          throw lockError("lock.busy", "Browser profile lock is already held.", { lock, owner: legacyStatus.owner || null });
        }
        if (waitedMs >= timeoutMs) {
          throw lockError("lock.timeout", "Timed out waiting for the browser profile lock.", { lock, owner: legacyStatus.owner || null });
        }
        await sleep(50);
        continue;
      }
    }

    const owner = createOwner({ runId, alias, project });
    const heartbeat = { runId, pid: process.pid, lastHeartbeatAt: owner.startedAt };
    const payloadStr = `${JSON.stringify({ owner, heartbeat }, null, 2)}\n`;

    let fd = null;
    try {
      // Single atomic OS-level exclusive create (`wx` -> O_CREAT | O_EXCL) eliminating mkdir/owner TOCTOU
      fd = openSync(paths.lockFile, "wx", 0o600);
      writeSync(fd, payloadStr, 0, "utf8");
      closeSync(fd);
      fd = null;

      let released = false;
      const writeHeartbeat = () => {
        if (released) return;
        const current = readJson(paths.lockFile);
        if (current?.owner?.runId !== runId) return;
        const nextHeartbeat = { runId, pid: process.pid, lastHeartbeatAt: nowIso() };
        try {
          atomicWriteJson(paths.lockFile, { owner, heartbeat: nextHeartbeat });
        } catch {}
      };

      const timer = setInterval(writeHeartbeat, HEARTBEAT_INTERVAL_MS);
      timer.unref?.();

      const waitMs = Date.now() - startedAtMs;
      const release = async () => {
        if (released) return;
        released = true;
        clearInterval(timer);
        const current = readJson(paths.lockFile);
        if (!current || current?.owner?.runId === runId) {
          try {
            unlinkSync(paths.lockFile);
          } catch {}
        }
      };

      const receipt = () => ({
        scope: "browser-profile",
        path: paths.lockFile,
        owner,
        waitMs,
        staleLockDetected,
        staleLockReclaimed,
      });

      return { owner, path: paths.lockFile, release, receipt, heartbeat: writeHeartbeat };
    } catch (error) {
      if (fd !== null) {
        try { closeSync(fd); } catch {}
      }
      if (error?.code !== "EEXIST") throw error;

      const status = readBrowserProfileLockStatus({ root, staleLockTtlMs });
      if (status.stale) {
        staleLockDetected = true;
        if (status.ownerAlive === false || status.ownerAlive === null) {
          if (tryAtomicReclaimFile(paths.lockFile, status.owner?.runId)) {
            staleLockReclaimed = true;
            continue;
          }
        }
      }

      const waitedMs = Date.now() - startedAtMs;
      const lock = publicLockStatus(status, {
        waitMs: waitedMs,
        staleLockDetected,
        staleLockReclaimed,
      });

      if (noWait) {
        throw lockError("lock.busy", "Browser profile lock is already held.", { lock, owner: status.owner || null });
      }
      if (waitedMs >= timeoutMs) {
        throw lockError("lock.timeout", "Timed out waiting for the browser profile lock.", { lock, owner: status.owner || null });
      }

      await sleep(50);
    }
  }
}
