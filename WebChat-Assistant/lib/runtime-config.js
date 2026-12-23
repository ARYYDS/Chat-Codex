'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const LEGACY_RUNTIME_ROOT = 'C:\\GPT-Chat-codex-handoff';
const RUNTIME_ROOT = process.env.WEBCHAT_RUNTIME_ROOT || (fs.existsSync(LEGACY_RUNTIME_ROOT) ? LEGACY_RUNTIME_ROOT : path.join(os.tmpdir(), 'webchat-assistant'));
const CONFIG_FILE = process.env.WEBCHAT_CONFIG || process.env.HANDOFF_CONFIG || path.join(RUNTIME_ROOT, 'runtime.local.json');

function buildDefaultConfig(rootDir = RUNTIME_ROOT) {
    return {
        masterPort: 9225,
        workerPorts: [9222, 9223],
        masterSeedDir: path.join(rootDir, 'master-seed-profile'),
        historyRoot: path.join(rootDir, 'PassSearchHistory'),
        runsRoot: path.join(rootDir, 'runs'),
        tokenLedgerFile: path.join(rootDir, 'runs', 'token_ledger.json'),
        chromeExecutable: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        guiPort: parseInt(process.env.GUI_PORT || process.env.PORT, 10) || 8765
    };
}

const DEFAULT_CONFIG = buildDefaultConfig();

function ensureDirs(config = DEFAULT_CONFIG) {
    [path.dirname(config.runsRoot), config.masterSeedDir, config.historyRoot, config.runsRoot].forEach(dir => {
        if (dir && !fs.existsSync(dir)) {
            try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
        }
    });
}

function loadConfig() {
    const candidate = process.env.WEBCHAT_CONFIG || process.env.HANDOFF_CONFIG || CONFIG_FILE;
    if (candidate && fs.existsSync(candidate)) {
        try {
            const raw = fs.readFileSync(candidate, 'utf-8').replace(/^\uFEFF/, '');
            const merged = Object.assign({}, buildDefaultConfig(), JSON.parse(raw));
            ensureDirs(merged);
            return merged;
        } catch (_) {}
    }
    const defaults = buildDefaultConfig();
    ensureDirs(defaults);
    return defaults;
}

function getChromePath() {
    const config = loadConfig();
    if (fs.existsSync(config.chromeExecutable)) return config.chromeExecutable;
    const fallbacks = [
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')
    ];
    for (const fb of fallbacks) {
        if (fs.existsSync(fb)) return fb;
    }
    return config.chromeExecutable;
}

module.exports = {
    RUNTIME_ROOT,
    CONFIG_FILE,
    DEFAULT_CONFIG,
    loadConfig,
    ensureDirs,
    getChromePath
};
