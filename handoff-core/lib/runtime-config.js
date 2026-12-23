'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LEGACY_CONFIG_PATH = 'C:/GPT-Chat-codex-handoff/runtime.local.json';
const cachedConfigs = new Map();

function option(name, args = process.argv.slice(2)) {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`Missing value for ${name}`);
  return args[i + 1];
}

function projectId(value) {
  if (typeof value !== 'string' || !value.trim() || /[\\/:*?"<>|]/.test(value) || /^\.+$/.test(value) || /[ .]$/.test(value) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) {
    throw new Error('Invalid archive project ID');
  }
  return value;
}

function buildDefaultConfig() {
  const codeRoot = path.resolve(__dirname, '..');
  const runtimeRoot = path.join(os.tmpdir(), 'chat-codex-handoff');
  const chromeCandidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].filter(Boolean);
  const chromePath = chromeCandidates.find((p) => {
    try { return fs.existsSync(p); } catch { return false; }
  }) || chromeCandidates[0];

  return {
    codeRoot,
    runtimeRoot,
    historyRoot: path.join(runtimeRoot, 'PassSearchHistory'),
    runsRoot: path.join(runtimeRoot, 'runs'),
    workersRoot: path.join(runtimeRoot, 'workers'),
    masterProfile: path.join(runtimeRoot, 'master-seed-profile'),
    projectPath: codeRoot,
    chromePath,
    archiveProjectId: 'chat-codex-handoff',
    cdpPorts: [9222, 9223],
    workerPorts: [9222, 9223],
    masterPort: 9225,
    _configSource: 'in-memory-defaults',
  };
}

function validateAndNormalizeConfig(rawConfig) {
  const defaults = buildDefaultConfig();
  const config = { ...defaults, ...rawConfig };
  for (const key of ['codeRoot', 'runtimeRoot', 'historyRoot', 'runsRoot', 'workersRoot', 'masterProfile', 'projectPath', 'chromePath']) {
    if (!path.isAbsolute(config[key] || '')) throw new Error(`Config ${key} must be an absolute path`);
    config[key] = path.normalize(config[key]);
  }
  projectId(config.archiveProjectId);
  if (!Array.isArray(config.cdpPorts) || !config.cdpPorts.length || config.cdpPorts.some(p => !Number.isInteger(p) || p < 1024 || p > 65535)) {
    throw new Error('Invalid CDP ports');
  }
  if (!Array.isArray(config.workerPorts) || !config.workerPorts.length) {
    config.workerPorts = config.cdpPorts.filter(p => p !== (config.masterPort || 9225));
    if (!config.workerPorts.length) config.workerPorts = [...config.cdpPorts];
  } else if (config.workerPorts.some(p => !Number.isInteger(p) || p < 1024 || p > 65535)) {
    throw new Error('Invalid worker ports');
  }
  if (!Number.isInteger(config.masterPort) || config.masterPort < 1024 || config.masterPort > 65535) {
    config.masterPort = 9225;
  }
  return config;
}

function resolveCandidateConfigPath(explicitPath) {
  if (explicitPath) return { path: explicitPath, required: true };
  if (process.env.HANDOFF_CONFIG && fs.existsSync(process.env.HANDOFF_CONFIG)) {
    return { path: process.env.HANDOFF_CONFIG, required: true };
  }
  const localCandidates = [
    path.resolve(__dirname, '..', 'runtime.local.json'),
    path.resolve(__dirname, '..', '..', 'runtime.local.json'),
    LEGACY_CONFIG_PATH,
  ];
  for (const candidate of localCandidates) {
    try {
      if (fs.existsSync(candidate)) return { path: candidate, required: true };
    } catch {}
  }
  return { path: null, required: false };
}

function loadConfig(configPath) {
  const cacheKey = `${configPath || ''}|${process.env.HANDOFF_CONFIG || ''}`;
  const candidate = resolveCandidateConfigPath(configPath);
  let mtimeKey = 'mem';
  if (candidate.path) {
    try {
      mtimeKey = `${candidate.path}:${fs.statSync(candidate.path).mtimeMs}`;
    } catch {
      mtimeKey = `${candidate.path}:missing`;
    }
  }
  const fullKey = `${cacheKey}|${mtimeKey}`;
  if (cachedConfigs.has(fullKey)) {
    return { ...cachedConfigs.get(fullKey) };
  }

  let config;
  if (!candidate.path) {
    config = validateAndNormalizeConfig(buildDefaultConfig());
  } else {
    const raw = JSON.parse(fs.readFileSync(candidate.path, 'utf8').replace(/^\uFEFF/, ''));
    raw._configSource = candidate.path;
    config = validateAndNormalizeConfig(raw);
  }
  cachedConfigs.set(fullKey, config);
  return { ...config };
}

function resetConfigCache() {
  cachedConfigs.clear();
}

function resolveProjectInfo(projectArg, idArg, config = loadConfig()) {
  const explicitPath = projectArg || option('--project') || option('-p') || process.env.HANDOFF_PROJECT_PATH;
  const full = path.resolve(explicitPath || config.projectPath);
  const aliases = [config.codeRoot, config.projectPath, config.runtimeRoot, ...(config.projectAliases || [])].map(p => path.resolve(p).toLowerCase());
  const identifier = idArg || option('--project-id') || process.env.HANDOFF_PROJECT_ID || ((!explicitPath || aliases.includes(full.toLowerCase())) ? config.archiveProjectId : path.basename(full));
  return { projectIdentifier: projectId(identifier), projectFullPath: full };
}

function runOutput(name, config = loadConfig()) {
  fs.mkdirSync(config.runsRoot, { recursive: true });
  return path.join(config.runsRoot, name);
}

function inputResult(name, config = loadConfig()) {
  return option('--input') || path.join(config.runsRoot, name);
}

module.exports = {
  loadConfig,
  resetConfigCache,
  buildDefaultConfig,
  resolveProjectInfo,
  projectId,
  option,
  runOutput,
  inputResult,
};
