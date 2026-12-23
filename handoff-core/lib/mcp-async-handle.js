'use strict';

/**
 * MCP 异步任务句柄模式管理器 (Async Task Handle Manager)
 * 使用 128-bit crypto.randomUUID() + 严格路径沙箱 (realpath + trailing sep + symlink 拒绝) + 24h TTL 自动回收
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const TASK_ID_RE = /^(?:task_)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

function isValidTaskId(taskId) {
  return typeof taskId === 'string' && TASK_ID_RE.test(taskId);
}

function hasPathTraversalChars(taskId) {
  return typeof taskId !== 'string' || !taskId || /[/\\:\0]|\.\./.test(taskId);
}

function assertValidTaskId(taskId) {
  if (!isValidTaskId(taskId)) {
    throw new Error(`Invalid taskId format: expected UUID task identifier, got '${String(taskId).slice(0, 64)}'`);
  }
  return taskId;
}

function normalizeForPrefixCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

class AsyncTaskHandleManager {
  constructor(options = {}) {
    this.tasks = new Map();
    this.taskChildren = new Map();
    this.defaultAutonomousTimeoutMs = options.defaultAutonomousTimeoutMs || 300000;
    this.taskTtlMs = options.taskTtlMs || DEFAULT_TTL_MS;
    this._lastPruneAt = 0;
    this.storageDir = options.storageDir || null;
    if (!this.storageDir) {
      try {
        const { loadConfig } = require('./runtime-config');
        this.storageDir = path.join(loadConfig().runtimeRoot, '.runtime', 'tasks');
      } catch {
        this.storageDir = null;
      }
    }
    if (this.storageDir) {
      try { fs.mkdirSync(this.storageDir, { recursive: true }); } catch {}
    }
  }

  _resolveSafeTaskPath(taskId) {
    assertValidTaskId(taskId);
    if (!this.storageDir) return null;
    fs.mkdirSync(this.storageDir, { recursive: true });
    const realRoot = fs.realpathSync(this.storageDir);
    const candidate = path.resolve(realRoot, `${taskId}.json`);
    const rootCmp = normalizeForPrefixCompare(realRoot);
    const candCmp = normalizeForPrefixCompare(candidate);
    if (!candCmp.startsWith(rootCmp + path.sep)) {
      throw new Error(`Path traversal rejected for taskId '${taskId}'`);
    }
    if (fs.existsSync(candidate)) {
      const stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to access symlinked task file for '${taskId}'`);
      }
      const realCand = fs.realpathSync(candidate);
      if (!normalizeForPrefixCompare(realCand).startsWith(rootCmp + path.sep)) {
        throw new Error(`Realpath containment check failed for taskId '${taskId}'`);
      }
    }
    return candidate;
  }

  pruneExpiredTasks(now = Date.now()) {
    const cutoff = now - this.taskTtlMs;
    for (const [id, rec] of this.tasks.entries()) {
      const stamp = rec.completedAt || rec.abortedAt || rec.createdAt || 0;
      if (stamp > 0 && stamp < cutoff) {
        this.tasks.delete(id);
        this.taskChildren.delete(id);
      }
    }
    if (!this.storageDir || !fs.existsSync(this.storageDir)) return 0;
    let pruned = 0;
    try {
      const realRoot = fs.realpathSync(this.storageDir);
      const rootCmp = normalizeForPrefixCompare(realRoot);
      for (const entry of fs.readdirSync(realRoot)) {
        if (!entry.endsWith('.json')) continue;
        const full = path.resolve(realRoot, entry);
        if (!normalizeForPrefixCompare(full).startsWith(rootCmp + path.sep)) continue;
        try {
          const st = fs.lstatSync(full);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          if (st.mtimeMs < cutoff) {
            fs.unlinkSync(full);
            pruned++;
          }
        } catch {}
      }
    } catch {}
    this._lastPruneAt = now;
    return pruned;
  }

  _persist(task) {
    if (!this.storageDir) return;
    const file = this._resolveSafeTaskPath(task.id);
    if (!file) return;
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(task, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  }

  _loadFromDisk(taskId) {
    if (!this.storageDir) return null;
    if (hasPathTraversalChars(taskId)) {
      throw new Error(`Invalid taskId: path traversal rejected ('${String(taskId).slice(0, 64)}')`);
    }
    if (!isValidTaskId(taskId)) {
      return null;
    }
    const file = this._resolveSafeTaskPath(taskId);
    if (!file || !fs.existsSync(file)) return null;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      this.tasks.set(taskId, data);
      return data;
    } catch {
      return null;
    }
  }

  createTask(prompt, context = {}) {
    const now = Date.now();
    if (now - this._lastPruneAt > 60000) {
      this.pruneExpiredTasks(now);
    }
    const taskId = `task_${crypto.randomUUID()}`;
    const initialStatus = context.status || (context.surface === 'work' ? 'ACCEPTED' : 'AWAITING_HUMAN_INPUT');
    const guiPort = parseInt(process.env.GUI_PORT || process.env.PORT, 10) || 8765;
    const taskRecord = {
      id: taskId,
      prompt,
      context,
      status: initialStatus,
      createdAt: now,
      updatedAt: now,
      humanFeedback: null,
      resultMarkdown: null,
      metadata: null,
      childPid: null,
    };
    this.tasks.set(taskId, taskRecord);
    try { this._persist(taskRecord); } catch {}

    return {
      status: initialStatus,
      taskId,
      guiUrl: `http://127.0.0.1:${guiPort}/arbitration/${taskId}`,
      message: initialStatus === 'ACCEPTED'
        ? 'Task accepted and scheduled. Use check_task or fetch_result to retrieve progress/results.'
        : 'Execution suspended for human review. Agent should poll check_task_status without blocking stdio.',
    };
  }

  registerTaskChild(taskId, childPid) {
    assertValidTaskId(taskId);
    if (Number.isInteger(childPid) && childPid > 0) {
      this.taskChildren.set(taskId, childPid);
      const task = this.getTask(taskId);
      if (task) {
        task.childPid = childPid;
        task.updatedAt = Date.now();
        this.tasks.set(taskId, task);
        try { this._persist(task); } catch {}
      }
    }
  }

  getTask(taskId) {
    if (hasPathTraversalChars(taskId)) {
      throw new Error(`Invalid taskId: path traversal rejected ('${String(taskId).slice(0, 64)}')`);
    }
    if (!isValidTaskId(taskId)) {
      return null;
    }
    const disk = this._loadFromDisk(taskId);
    if (disk) {
      this.tasks.set(taskId, disk);
      return disk;
    }
    return this.tasks.get(taskId) || null;
  }

  completeTask(taskId, result = {}) {
    assertValidTaskId(taskId);
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);
    task.status = 'COMPLETED';
    task.resultMarkdown = result.resultMarkdown || result.text || '';
    task.metadata = result.metadata || {};
    task.completedAt = Date.now();
    task.updatedAt = task.completedAt;
    this.taskChildren.delete(taskId);
    this.tasks.set(taskId, task);
    this._persist(task);
    return { success: true, taskId, status: 'COMPLETED' };
  }

  failTask(taskId, errorMessage) {
    assertValidTaskId(taskId);
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);
    task.status = 'FAILED';
    task.error = String(errorMessage || 'Unknown error');
    task.failedAt = Date.now();
    task.updatedAt = task.failedAt;
    this.taskChildren.delete(taskId);
    this.tasks.set(taskId, task);
    this._persist(task);
    return { success: true, taskId, status: 'FAILED', error: task.error };
  }

  abortTask(taskId, reason = 'Aborted by caller') {
    assertValidTaskId(taskId);
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);
    const childPid = this.taskChildren.get(taskId) || task.childPid || null;
    let killedChild = false;
    if (childPid) {
      try {
        const { killProcessTree } = require('./process-tree-guard');
        killedChild = killProcessTree(childPid);
      } catch {}
      this.taskChildren.delete(taskId);
    }
    task.status = 'ABORTED';
    task.abortReason = reason;
    task.abortedAt = Date.now();
    task.updatedAt = task.abortedAt;
    task.childPid = null;
    this.tasks.set(taskId, task);
    this._persist(task);
    return { success: true, taskId, status: 'ABORTED', killedChild, pid: childPid };
  }

  submitHumanFeedback(taskId, feedback) {
    assertValidTaskId(taskId);
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);
    task.status = 'HUMAN_FEEDBACK_AVAILABLE';
    task.humanFeedback = feedback;
    task.resolvedAt = Date.now();
    task.updatedAt = task.resolvedAt;
    this.tasks.set(taskId, task);
    this._persist(task);
    return { success: true, taskId };
  }

  checkTaskStatus(taskId) {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);

    const now = Date.now();
    if (task.status === 'AWAITING_HUMAN_INPUT' && (now - task.createdAt) > this.defaultAutonomousTimeoutMs) {
      task.status = 'AUTONOMOUS_FALLBACK';
      task.humanFeedback = {
        notes: 'Autonomous fallback: Human review exceeded timeout. Proceeding with safe read-only analysis.',
      };
      task.updatedAt = now;
      this.tasks.set(taskId, task);
      this._persist(task);
    }

    return {
      taskId: task.id,
      status: task.status,
      humanFeedback: task.humanFeedback,
      resultMarkdown: task.resultMarkdown,
      metadata: task.metadata,
      createdAt: task.createdAt,
      completedAt: task.completedAt || null,
      abortedAt: task.abortedAt || null,
    };
  }
}

module.exports = {
  AsyncTaskHandleManager,
  TASK_ID_RE,
  isValidTaskId,
  assertValidTaskId,
};
