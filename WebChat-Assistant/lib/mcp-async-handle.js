'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { loadConfig } = require('./runtime-config');

const TASK_ID_RE = /^(?:task_)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

function isValidTaskId(taskId) {
    return typeof taskId === 'string' && TASK_ID_RE.test(taskId);
}

function assertValidTaskId(taskId) {
    if (!isValidTaskId(taskId)) {
        throw new Error(`Invalid taskId format: '${String(taskId).slice(0, 64)}'`);
    }
    return taskId;
}

function getTasksFilePath() {
    const runsRoot = loadConfig().runsRoot;
    fs.mkdirSync(runsRoot, { recursive: true });
    const realRoot = fs.realpathSync(runsRoot);
    const target = path.resolve(realRoot, 'mcp_tasks.json');
    const rootCmp = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
    const targCmp = process.platform === 'win32' ? target.toLowerCase() : target;
    if (!targCmp.startsWith(rootCmp + path.sep)) {
        throw new Error('Task store path escaped runsRoot');
    }
    if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) {
        throw new Error('Refusing to follow symlinked mcp_tasks.json');
    }
    return target;
}

function pruneStore(store, ttlMs = DEFAULT_TTL_MS) {
    const cutoff = Date.now() - ttlMs;
    const next = {};
    for (const [id, task] of Object.entries(store || {})) {
        if (!isValidTaskId(id)) continue;
        const ts = Date.parse(task.updatedAt || task.createdAt || '') || 0;
        if (ts === 0 || ts >= cutoff) {
            next[id] = task;
        }
    }
    return next;
}

function loadTasksStore() {
    const p = getTasksFilePath();
    if (!fs.existsSync(p)) return {};
    try {
        return pruneStore(JSON.parse(fs.readFileSync(p, 'utf-8')));
    } catch (_) {
        return {};
    }
}

function saveTasksStore(store) {
    const p = getTasksFilePath();
    const dir = path.dirname(p);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${p}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(pruneStore(store), null, 2), 'utf-8');
    fs.renameSync(tmp, p);
}

function generateTaskId() {
    return `task_${crypto.randomUUID()}`;
}

function createTask({ title, prompt, surface = 'chat', effort = 'high', clientTimeoutSec = 60, status = 'ACCEPTED' }) {
    const taskId = generateTaskId();
    const store = loadTasksStore();
    const nowIso = new Date().toISOString();
    const task = {
        taskId,
        resultType: 'task',
        status,
        title: title || (prompt ? prompt.slice(0, 50) : 'Untitled Task'),
        prompt,
        surface,
        effort,
        createdAt: nowIso,
        updatedAt: nowIso,
        estimatedWaitSec: surface === 'work' ? 120 : 45,
        clientTimeoutSec,
        progress: {
            stage: status,
            chars: 0,
            elapsedSec: 0
        },
        result: null
    };
    store[taskId] = task;
    saveTasksStore(store);
    return task;
}

function updateTask(taskId, patch = {}) {
    assertValidTaskId(taskId);
    const store = loadTasksStore();
    if (!store[taskId]) return null;
    const current = store[taskId];
    const nextProgress = {
        ...(current.progress || { stage: current.status, chars: 0, elapsedSec: 0 }),
        ...(patch.progress && typeof patch.progress === 'object' ? patch.progress : {})
    };
    const cleanedPatch = { ...patch };
    delete cleanedPatch.progress;
    // Support legacy dot-notation safely by deep-merging into progress instead of creating literal keys
    for (const key of Object.keys(cleanedPatch)) {
        if (key.startsWith('progress.')) {
            const subKey = key.slice('progress.'.length);
            if (subKey) nextProgress[subKey] = cleanedPatch[key];
            delete cleanedPatch[key];
        }
    }
    store[taskId] = {
        ...current,
        ...cleanedPatch,
        progress: nextProgress,
        updatedAt: new Date().toISOString()
    };
    saveTasksStore(store);
    return store[taskId];
}

function completeTask(taskId, resultData) {
    return updateTask(taskId, {
        status: 'COMPLETED',
        progress: { stage: 'COMPLETED' },
        completedAt: new Date().toISOString(),
        result: resultData
    });
}

function failTask(taskId, errorMsg) {
    return updateTask(taskId, {
        status: 'FAILED',
        progress: { stage: 'FAILED' },
        error: errorMsg,
        failedAt: new Date().toISOString()
    });
}

function abortTask(taskId, reason = 'Aborted by caller') {
    return updateTask(taskId, {
        status: 'ABORTED',
        progress: { stage: 'ABORTED' },
        abortReason: reason,
        abortedAt: new Date().toISOString()
    });
}

function getTask(taskId) {
    if (typeof taskId !== 'string' || /[/\\:\0]|\.\./.test(taskId)) {
        throw new Error(`Invalid taskId: path traversal rejected ('${String(taskId).slice(0, 64)}')`);
    }
    if (!isValidTaskId(taskId)) return null;
    const store = loadTasksStore();
    return store[taskId] || null;
}

function listTasks() {
    const store = loadTasksStore();
    return Object.values(store).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

module.exports = {
    createTask,
    updateTask,
    completeTask,
    failTask,
    abortTask,
    getTask,
    listTasks,
    isValidTaskId,
    assertValidTaskId,
    TASK_ID_RE
};
