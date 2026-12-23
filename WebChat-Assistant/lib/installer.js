'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

function stripJsonc(rawText) {
    if (typeof rawText !== 'string') throw new SyntaxError('JSONC input must be a string');
    const text = rawText.replace(/^\uFEFF/, '');
    let noComments = '';
    let inString = false;
    let escape = false;
    let inLineComment = false;
    let inBlockComment = false;

    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        const next = text[i + 1];
        if (inLineComment) {
            if (ch === '\n' || ch === '\r') { inLineComment = false; noComments += ch; }
            continue;
        }
        if (inBlockComment) {
            if (ch === '*' && next === '/') { inBlockComment = false; i++; }
            else if (ch === '\n') noComments += '\n';
            continue;
        }
        if (inString) {
            noComments += ch;
            if (escape) escape = false;
            else if (ch === '\\') escape = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') { inString = true; noComments += ch; continue; }
        if (ch === '/' && next === '/') { inLineComment = true; i++; continue; }
        if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
        noComments += ch;
    }
    if (inBlockComment) throw new SyntaxError('Unterminated block comment in JSONC');

    let out = '';
    inString = false;
    escape = false;
    for (let i = 0; i < noComments.length; i++) {
        const ch = noComments[i];
        if (inString) {
            out += ch;
            if (escape) escape = false;
            else if (ch === '\\') escape = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') { inString = true; out += ch; continue; }
        if (ch === ',') {
            let j = i + 1;
            while (j < noComments.length && /\s/.test(noComments[j])) j++;
            if (noComments[j] === '}' || noComments[j] === ']') continue;
        }
        out += ch;
    }
    return out;
}

function parseJsonc(text) {
    if (typeof text !== 'string') return {};
    const cleaned = stripJsonc(text);
    if (!cleaned.trim()) return {};
    return JSON.parse(cleaned);
}

function getMcpEntry(mcpServerScript) {
    const scriptPath = mcpServerScript || path.resolve(__dirname, '..', 'mcp', 'index.js');
    return {
        command: process.execPath,
        args: [scriptPath],
        env: {
            NODE_ENV: 'production'
        }
    };
}

function detectConfigTargets() {
    const userProfile = process.env.USERPROFILE || os.homedir();
    const appData = process.env.APPDATA || path.join(userProfile, 'AppData', 'Roaming');

    return [
        {
            id: 'claude',
            name: 'Claude Desktop',
            configPath: path.join(appData, 'Claude', 'claude_desktop_config.json'),
            key: 'mcpServers'
        },
        {
            id: 'cursor',
            name: 'Cursor',
            configPath: path.join(userProfile, '.cursor', 'mcp.json'),
            key: 'mcpServers'
        },
        {
            id: 'vscode',
            name: 'VS Code Native MCP',
            configPath: path.join(appData, 'Code', 'User', 'settings.json'),
            key: 'mcp.servers'
        },
        {
            id: 'vscode-roo',
            name: 'VS Code Roo-Code / Cline',
            configPath: path.join(appData, 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'settings', 'cline_mcp_settings.json'),
            key: 'mcpServers'
        },
        {
            id: 'antigravity',
            name: 'Antigravity MCP Settings',
            configPath: path.join(userProfile, '.gemini', 'antigravity', 'mcp_config.json'),
            key: 'mcpServers'
        }
    ];
}

function installMcpConfig(options = {}) {
    const dryRun = !!options.dryRun;
    const serverName = options.serverName || 'webchat-assistant';
    const entry = getMcpEntry(options.mcpScript);
    const targets = options.targets || detectConfigTargets();
    const results = [];

    for (const target of targets) {
        const dir = path.dirname(target.configPath);
        const exists = fs.existsSync(target.configPath);
        let currentJson = {};

        if (exists) {
            try {
                const raw = fs.readFileSync(target.configPath, 'utf-8');
                const parsed = parseJsonc(raw);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    throw new Error('Config root must be a JSON object');
                }
                currentJson = parsed;
            } catch (parseErr) {
                // Never reset `{}` on parse error; protect existing user config
                results.push({
                    name: target.name,
                    path: target.configPath,
                    installed: false,
                    error: `Parse failed (refused to overwrite): ${parseErr.message}`
                });
                continue;
            }
        }

        if (target.key === 'mcp.servers') {
            currentJson.mcp = (currentJson.mcp && typeof currentJson.mcp === 'object') ? currentJson.mcp : {};
            currentJson.mcp.servers = (currentJson.mcp.servers && typeof currentJson.mcp.servers === 'object') ? currentJson.mcp.servers : {};
            currentJson.mcp.servers[serverName] = entry;
        } else {
            currentJson[target.key] = (currentJson[target.key] && typeof currentJson[target.key] === 'object') ? currentJson[target.key] : {};
            currentJson[target.key][serverName] = entry;
        }

        if (!dryRun) {
            try {
                if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
                let backupPath = null;
                if (exists) {
                    backupPath = `${target.configPath}.bak`;
                    fs.copyFileSync(target.configPath, backupPath);
                }
                const tmpPath = `${target.configPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
                fs.writeFileSync(tmpPath, JSON.stringify(currentJson, null, 2) + '\n', 'utf-8');
                fs.renameSync(tmpPath, target.configPath);
                results.push({ name: target.name, path: target.configPath, backupPath, installed: true });
            } catch (err) {
                results.push({ name: target.name, path: target.configPath, installed: false, error: err.message });
            }
        } else {
            results.push({ name: target.name, path: target.configPath, installed: false, dryRun: true, exists });
        }
    }

    return results;
}

module.exports = {
    stripJsonc,
    parseJsonc,
    getMcpEntry,
    detectConfigTargets,
    installMcpConfig
};
