'use strict';

/**
 * 客户端配置 JSONC 状态机解析与异构语法分流器
 * 1. 零依赖字符状态机解析 JSONC（严格保留字符串内 URL `https://`、`/*` 与逗号）并剥离 UTF-8 BOM
 * 2. 解析失败严禁重置为空 `{}` 覆盖用户配置；落盘前强制生成 `.bak` 并使用临时文件原子 rename
 * 3. 区分 VS Code `settings.json` (`mcp.servers`) 与 Cursor / Claude / Antigravity (`mcpServers`)
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

function stripJsonc(rawText) {
  if (typeof rawText !== 'string') {
    throw new SyntaxError('JSONC input must be a string');
  }
  const text = rawText.replace(/^\uFEFF/, '');

  // Pass 1: strip // and /* */ comments strictly outside double-quoted strings
  let withoutComments = '';
  let inString = false;
  let escape = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (inLineComment) {
      if (ch === '\n' || ch === '\r') {
        inLineComment = false;
        withoutComments += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      } else if (ch === '\n') {
        withoutComments += '\n';
      }
      continue;
    }

    if (inString) {
      withoutComments += ch;
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      withoutComments += ch;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }

    withoutComments += ch;
  }

  if (inBlockComment) {
    throw new SyntaxError('Unterminated block comment in JSONC');
  }

  // Pass 2: strip trailing commas strictly outside double-quoted strings
  let output = '';
  inString = false;
  escape = false;
  for (let i = 0; i < withoutComments.length; i++) {
    const ch = withoutComments[i];
    if (inString) {
      output += ch;
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      output += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < withoutComments.length && /\s/.test(withoutComments[j])) j++;
      if (withoutComments[j] === '}' || withoutComments[j] === ']') {
        continue;
      }
    }
    output += ch;
  }

  return output;
}

function parseJsonc(text) {
  if (typeof text !== 'string') return {};
  const cleaned = stripJsonc(text);
  if (!cleaned.trim()) return {};
  return JSON.parse(cleaned);
}

function atomicWriteJsonWithBackup(targetPath, data) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  let backupPath = null;
  if (fs.existsSync(targetPath)) {
    backupPath = `${targetPath}.bak`;
    fs.copyFileSync(targetPath, backupPath);
  }
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, targetPath);
  return backupPath;
}

function generateClientConfig(clientType, handoffCliPath, runtimeConfigPath) {
  const nodeBinary = process.execPath;
  const scriptPath = path.resolve(handoffCliPath);
  const resolvedRuntimePath = runtimeConfigPath || process.env.HANDOFF_CONFIG || path.join(os.tmpdir(), 'chat-codex-handoff', 'runtime.local.json');

  const entry = {
    command: nodeBinary,
    args: ['--dns-result-order=ipv4first', scriptPath, 'mcp'],
    env: {
      NODE_OPTIONS: '--dns-result-order=ipv4first',
      HANDOFF_CONFIG: resolvedRuntimePath,
    },
  };

  if (clientType === 'vscode') {
    return {
      mcp: {
        servers: {
          'chat-codex': entry,
        },
      },
    };
  }

  if (clientType === 'vscode-native') {
    return {
      servers: {
        'chat-codex': entry,
      },
    };
  }

  return {
    mcpServers: {
      'chat-codex': entry,
    },
  };
}

function getKnownClientTargets() {
  const userProfile = process.env.USERPROFILE || os.homedir();
  const appData = process.env.APPDATA || path.join(userProfile, 'AppData', 'Roaming');

  return [
    {
      id: 'claude',
      name: 'Claude Desktop',
      type: 'mcpServers',
      configPath: path.join(appData, 'Claude', 'claude_desktop_config.json'),
      dirPath: path.join(appData, 'Claude'),
    },
    {
      id: 'cursor',
      name: 'Cursor (Global MCP)',
      type: 'mcpServers',
      configPath: path.join(userProfile, '.cursor', 'mcp.json'),
      dirPath: path.join(userProfile, '.cursor'),
    },
    {
      id: 'cursor-cline',
      name: 'Cursor Cline Extension',
      type: 'mcpServers',
      configPath: path.join(appData, 'Cursor', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'),
      dirPath: path.join(appData, 'Cursor', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings'),
    },
    {
      id: 'vscode-roo',
      name: 'VS Code Roo Code Extension',
      type: 'mcpServers',
      configPath: path.join(appData, 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'settings', 'cline_mcp_settings.json'),
      dirPath: path.join(appData, 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'settings'),
    },
    {
      id: 'vscode-cline',
      name: 'VS Code Cline Extension',
      type: 'mcpServers',
      configPath: path.join(appData, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'),
      dirPath: path.join(appData, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings'),
    },
    {
      id: 'antigravity',
      name: 'Google Antigravity MCP',
      type: 'mcpServers',
      configPath: path.join(userProfile, '.gemini', 'antigravity', 'mcp_config.json'),
      dirPath: path.join(userProfile, '.gemini', 'antigravity'),
    },
    {
      id: 'vscode',
      name: 'VS Code Native MCP',
      type: 'vscode-settings-mcp',
      configPath: path.join(appData, 'Code', 'User', 'settings.json'),
      dirPath: path.join(appData, 'Code', 'User'),
    },
  ];
}

function detectClientConfigs() {
  const targets = getKnownClientTargets();
  return targets.map(t => {
    const dirExists = fs.existsSync(t.dirPath);
    const fileExists = fs.existsSync(t.configPath);
    let installed = false;
    if (fileExists) {
      try {
        const raw = fs.readFileSync(t.configPath, 'utf8');
        const parsed = parseJsonc(raw);
        if (t.type === 'vscode-settings-mcp') {
          installed = Boolean(parsed?.mcp?.servers?.['chat-codex'] || parsed?.servers?.['chat-codex']);
        } else {
          installed = Boolean(parsed?.mcpServers?.['chat-codex']);
        }
      } catch {}
    }
    return {
      ...t,
      dirExists,
      fileExists,
      installed,
    };
  });
}

function installClientConfig(targetId, handoffCliPath, runtimeConfigPath, options = {}) {
  const targets = getKnownClientTargets();
  const target = targets.find(t => t.id === targetId);
  if (!target) throw new Error(`Unknown client target: ${targetId}`);

  const configPath = options.overrideConfigPath || target.configPath;
  const generated = generateClientConfig(target.id, handoffCliPath, runtimeConfigPath);
  if (options.dryRun) {
    return { target: target.name, path: configPath, dryRun: true, generated };
  }

  let existing = {};
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8');
    // Never silently reset `{}` on parse failure — abort cleanly to protect user settings
    const parsed = parseJsonc(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Refusing to overwrite non-object config file: ${configPath}`);
    }
    existing = parsed;
  }

  if (target.type === 'vscode-settings-mcp') {
    existing.mcp = (existing.mcp && typeof existing.mcp === 'object') ? existing.mcp : {};
    existing.mcp.servers = (existing.mcp.servers && typeof existing.mcp.servers === 'object') ? existing.mcp.servers : {};
    existing.mcp.servers['chat-codex'] = generated.mcp.servers['chat-codex'];
  } else {
    existing.mcpServers = (existing.mcpServers && typeof existing.mcpServers === 'object') ? existing.mcpServers : {};
    existing.mcpServers['chat-codex'] = generated.mcpServers['chat-codex'];
  }

  const backupPath = atomicWriteJsonWithBackup(configPath, existing);
  return { target: target.name, path: configPath, backupPath, installed: true };
}

module.exports = {
  stripJsonc,
  parseJsonc,
  atomicWriteJsonWithBackup,
  generateClientConfig,
  getKnownClientTargets,
  detectClientConfigs,
  installClientConfig,
};
