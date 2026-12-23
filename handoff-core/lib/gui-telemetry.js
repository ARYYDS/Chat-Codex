'use strict';

/**
 * Chat-Codex Studio 轻量级遥测与内存监控引擎
 * 1. 单飞递归 setTimeout 调度，彻底消除 1Hz setInterval + tasklist 进程风暴
 * 2. 优先直接通过 CDP SystemInfo.getProcessInfo() (<5ms, 0 subprocess) 获取进程拓扑与 CPU 时间
 * 3. 仅在检测到活跃 Chrome 实例且内存表缓存过期 (5s TTL) 时按需查询一次 OS WorkingSet
 */

const { execFile } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { loadConfig } = require('./runtime-config');

const WebSocket = globalThis.WebSocket;
const telemetryEmitter = new EventEmitter();

const ephemeralStats = {
  tabsClosed: 0,
  savedMemoryMB: 0,
  lastGcTime: null,
};

const MAX_WAVEFORM_POINTS = 60;
const memoryWaveformHistory = [];

let cachedTelemetry = null;
let lastCacheTime = 0;
const CACHE_TTL_MS = 1000;
let isRefreshing = false;

let cachedMemTable = null;
let lastMemTableTime = 0;
const MEM_TABLE_TTL_MS = 5000;

let pollingTimer = null;
let pollingActive = false;

function fetchProcessMemoryTable(force = false) {
  const now = Date.now();
  if (!force && cachedMemTable && (now - lastMemTableTime < MEM_TABLE_TTL_MS)) {
    return Promise.resolve(cachedMemTable);
  }

  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      const pidMap = new Map();
      const nameMap = new Map();
      pidMap.set(process.pid, Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10);
      nameMap.set('node', pidMap.get(process.pid));
      cachedMemTable = { pidMap, nameMap };
      lastMemTableTime = Date.now();
      return resolve(cachedMemTable);
    }

    execFile('tasklist', ['/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 3000 }, (err, stdout) => {
      const pidMap = new Map();
      const nameMap = new Map();

      if (!err && stdout) {
        const lines = stdout.split(/\r?\n/);
        for (const line of lines) {
          if (!line.trim()) continue;
          const parts = line.split('","').map((s) => s.replace(/^"|"$/g, ''));
          if (parts.length >= 5) {
            const rawName = parts[0].toLowerCase().replace(/\.exe$/, '');
            const pid = parseInt(parts[1], 10);
            const memDigits = parts[4].replace(/[^0-9]/g, '');
            const memKb = parseInt(memDigits, 10) || 0;
            const memMb = Math.round((memKb / 1024) * 10) / 10;

            if (!isNaN(pid)) pidMap.set(pid, memMb);
            const currentTotal = nameMap.get(rawName) || 0;
            nameMap.set(rawName, Math.round((currentTotal + memMb) * 10) / 10);
          }
        }
      }

      cachedMemTable = { pidMap, nameMap };
      lastMemTableTime = Date.now();
      resolve(cachedMemTable);
    });
  });
}

async function getProcessMemory(pidOrName) {
  if (pidOrName === 'node' || pidOrName === process.pid) {
    return Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
  }

  const { pidMap, nameMap } = await fetchProcessMemoryTable();
  if (typeof pidOrName === 'number' || /^\d+$/.test(String(pidOrName))) {
    return pidMap.get(parseInt(String(pidOrName), 10)) || 0;
  }
  const key = String(pidOrName).toLowerCase().replace(/\.exe$/, '');
  return nameMap.get(key) || 0;
}

async function probeCdpVersion(port, timeoutMs = 250) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { port, alive: false };
    const data = await res.json();
    return {
      port,
      alive: true,
      browser: data.Browser || 'Chrome',
      wsUrl: data.webSocketDebuggerUrl || null,
      userAgent: data['User-Agent'] || '',
    };
  } catch {
    return { port, alive: false };
  }
}

async function probeCdpTabs(port, timeoutMs = 250) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return [];
    const tabs = await res.json();
    return Array.isArray(tabs) ? tabs : [];
  } catch {
    return [];
  }
}

function fetchCdpProcessTopology(wsUrl, timeoutMs = 350) {
  return new Promise((resolve) => {
    if (!wsUrl || typeof WebSocket === 'undefined') return resolve(null);
    let timer = null;
    let ws = null;
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { if (ws) ws.close(); } catch {}
      resolve(val);
    };

    try {
      ws = new WebSocket(wsUrl);
      timer = setTimeout(() => done(null), timeoutMs);

      ws.onopen = () => {
        try {
          ws.send(JSON.stringify({ id: 99, method: 'SystemInfo.getProcessInfo' }));
        } catch {
          done(null);
        }
      };

      ws.onmessage = (e) => {
        try {
          const msg = JSON.parse(e.data);
          if (msg.id === 99) {
            done(msg.result?.processInfo || null);
          }
        } catch {
          done(null);
        }
      };

      ws.onerror = () => done(null);
      ws.onclose = () => done(null);
    } catch {
      done(null);
    }
  });
}

async function refreshClusterTelemetryInternal() {
  const startTime = performance.now();
  let workerPorts = [9222, 9223];
  let masterPort = 9225;
  try {
    const cfg = loadConfig();
    if (Array.isArray(cfg.workerPorts) && cfg.workerPorts.length >= 1) {
      workerPorts = cfg.workerPorts;
    }
    if (Number.isInteger(cfg.masterPort)) {
      masterPort = cfg.masterPort;
    }
  } catch {}

  const [cdpWorkers, cdpMaster] = await Promise.all([
    Promise.all(workerPorts.map((p) => probeCdpVersion(p, 250))),
    probeCdpVersion(masterPort, 250),
  ]);

  const anyAlive = cdpMaster.alive || cdpWorkers.some((w) => w.alive);

  const [workerProcs, masterProcs, workerTabsList, memTable] = await Promise.all([
    Promise.all(cdpWorkers.map((w) => (w.alive ? fetchCdpProcessTopology(w.wsUrl, 350) : Promise.resolve(null)))),
    cdpMaster.alive ? fetchCdpProcessTopology(cdpMaster.wsUrl, 350) : Promise.resolve(null),
    Promise.all(cdpWorkers.map((w) => (w.alive ? probeCdpTabs(w.port, 250) : Promise.resolve([])))),
    anyAlive ? fetchProcessMemoryTable(false) : Promise.resolve({ pidMap: new Map(), nameMap: new Map() }),
  ]);

  function summarizeProcs(procs) {
    if (!procs || !Array.isArray(procs)) {
      return { mainPid: null, totalMb: 0, pids: [], processCount: 0, cpuTimeSec: 0 };
    }
    let sumMb = 0;
    let totalCpu = 0;
    const pids = [];
    let mainPid = null;

    for (const p of procs) {
      if (p && p.id) {
        pids.push(p.id);
        if (p.type === 'browser' || !mainPid) mainPid = p.id;
        sumMb += memTable.pidMap.get(p.id) || 0;
        if (typeof p.cpuTime === 'number' && Number.isFinite(p.cpuTime)) totalCpu += p.cpuTime;
      }
    }
    return {
      mainPid,
      totalMb: Math.round(sumMb * 10) / 10,
      pids,
      processCount: pids.length,
      cpuTimeSec: Math.round(totalCpu * 100) / 100,
    };
  }

  const workers = cdpWorkers.map((cdp, i) => {
    const info = summarizeProcs(workerProcs[i]);
    const tabs = workerTabsList[i] || [];
    return {
      port: cdp.port,
      alive: cdp.alive,
      pid: info.mainPid,
      memoryMB: info.totalMb,
      pids: info.pids,
      processCount: info.processCount,
      cpuTimeSec: info.cpuTimeSec,
      tabsCount: tabs.length,
      activeTabs: tabs.filter((t) => t.type === 'page' && t.url && !t.url.startsWith('chrome://')).length,
      status: cdp.alive ? (tabs.length > 0 ? 'active' : 'idle') : 'offline',
      browser: cdp.browser || null,
    };
  });

  const masterInfo = summarizeProcs(masterProcs);
  const master = {
    port: masterPort,
    alive: cdpMaster.alive,
    pid: masterInfo.mainPid,
    memoryMB: masterInfo.totalMb,
    processCount: masterInfo.processCount,
    cpuTimeSec: masterInfo.cpuTimeSec,
    status: cdpMaster.alive ? 'active' : 'offline',
    browser: cdpMaster.browser || null,
  };

  const nodeMem = process.memoryUsage();
  const node = {
    pid: process.pid,
    memoryMB: Math.round((nodeMem.rss / (1024 * 1024)) * 10) / 10,
    heapUsedMB: Math.round((nodeMem.heapUsed / (1024 * 1024)) * 10) / 10,
    heapTotalMB: Math.round((nodeMem.heapTotal / (1024 * 1024)) * 10) / 10,
  };

  const workersMemSum = workers.reduce((acc, w) => acc + w.memoryMB, 0);
  const totalClusterMemoryMB = Math.round((workersMemSum + master.memoryMB + node.memoryMB) * 10) / 10;

  const timestamp = Date.now();
  const wavePoint = {
    timestamp,
    worker9222MB: (workers.find((w) => w.port === 9222) || workers[0] || { memoryMB: 0 }).memoryMB,
    worker9223MB: (workers.find((w) => w.port === 9223) || workers[1] || { memoryMB: 0 }).memoryMB,
    masterMB: master.memoryMB,
    nodeMB: node.memoryMB,
    totalMB: totalClusterMemoryMB,
    savedMB: ephemeralStats.savedMemoryMB,
  };

  memoryWaveformHistory.push(wavePoint);
  if (memoryWaveformHistory.length > MAX_WAVEFORM_POINTS) {
    memoryWaveformHistory.shift();
  }

  const queryDurationMs = Math.round((performance.now() - startTime) * 10) / 10;

  const result = {
    workers,
    master,
    node,
    totalClusterMemoryMB,
    ephemeral: {
      tabsClosed: ephemeralStats.tabsClosed,
      savedMemoryMB: ephemeralStats.savedMemoryMB,
      lastGcTime: ephemeralStats.lastGcTime,
    },
    waveform: [...memoryWaveformHistory],
    timestamp,
    queryDurationMs,
  };

  cachedTelemetry = result;
  lastCacheTime = timestamp;

  telemetryEmitter.emit('telemetry', result);
  return result;
}

async function getClusterTelemetry(options = {}) {
  const now = Date.now();
  if (!options.force && cachedTelemetry && (now - lastCacheTime < CACHE_TTL_MS)) {
    return cachedTelemetry;
  }
  if (isRefreshing && cachedTelemetry) {
    return cachedTelemetry;
  }
  isRefreshing = true;
  try {
    return await refreshClusterTelemetryInternal();
  } finally {
    isRefreshing = false;
  }
}

function recordEphemeralRelease(closedCount = 1, estimatedMbPerTab = 180) {
  if (closedCount <= 0) return ephemeralStats;
  ephemeralStats.tabsClosed += closedCount;
  ephemeralStats.savedMemoryMB += Math.round(closedCount * estimatedMbPerTab);
  ephemeralStats.lastGcTime = Date.now();
  telemetryEmitter.emit('ephemeral', ephemeralStats);
  return ephemeralStats;
}

// Single-flight recursive setTimeout scheduler (no overlapping setInterval storms)
function startTelemetryPolling(intervalMs = 1000) {
  if (pollingActive) return;
  pollingActive = true;

  async function tick() {
    if (!pollingActive) return;
    try {
      await getClusterTelemetry({ force: true });
    } catch {}
    finally {
      if (pollingActive) {
        pollingTimer = setTimeout(tick, intervalMs);
        if (pollingTimer.unref) pollingTimer.unref();
      }
    }
  }

  tick();
}

function stopTelemetryPolling() {
  pollingActive = false;
  if (pollingTimer) {
    clearTimeout(pollingTimer);
    pollingTimer = null;
  }
}

function isTelemetryPolling() {
  return pollingActive;
}

module.exports = {
  getProcessMemory,
  getClusterTelemetry,
  fetchCdpProcessTopology,
  recordEphemeralRelease,
  startTelemetryPolling,
  stopTelemetryPolling,
  isTelemetryPolling,
  telemetryEmitter,
};
