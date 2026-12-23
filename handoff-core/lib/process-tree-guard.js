'use strict';

/**
 * Windows 进程树硬杀与看门狗守卫 (Process Tree Guard)
 * 严禁 shell: true — 仅允许经白名单校验的可执行程序通过直接 argv 数组启动 (shell: false, windowsHide: true)
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ALLOWED_TEST_EXECUTABLES = new Set(['npm', 'node', 'pytest', 'cargo', 'go']);

function killProcessTree(pid) {
  if (!pid || !Number.isInteger(Number(pid)) || Number(pid) <= 0) return false;
  const numericPid = Number(pid);
  if (process.platform === 'win32') {
    try {
      const res = spawnSync('taskkill', ['/pid', String(numericPid), '/T', '/F'], {
        encoding: 'utf8',
        windowsHide: true,
        shell: false,
      });
      return res.status === 0;
    } catch {
      return false;
    }
  } else {
    try {
      process.kill(-numericPid, 'SIGKILL');
      return true;
    } catch {
      try {
        process.kill(numericPid, 'SIGKILL');
        return true;
      } catch {
        return false;
      }
    }
  }
}

function resolveSafeExecutable(cmd, args = [], allowedExecutables = ALLOWED_TEST_EXECUTABLES) {
  if (typeof cmd !== 'string' || !cmd.trim()) {
    throw new Error('SECURITY_VIOLATION: Executable name must be a non-empty string');
  }
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string' || a.includes('\0'))) {
    throw new Error('SECURITY_VIOLATION: Command arguments must be clean strings without null bytes');
  }

  const trimmed = cmd.trim();
  if (trimmed === process.execPath) {
    if (allowedExecutables && !allowedExecutables.has('node')) {
      throw new Error('SECURITY_VIOLATION: node executable is not in allowlist');
    }
    return { executable: process.execPath, argv: [...args] };
  }

  if (/[\s&|<>^%;`$\n\r\0"']/.test(trimmed)) {
    throw new Error(`SECURITY_VIOLATION: Forbidden shell metacharacters in executable '${trimmed}'`);
  }
  const normalizedName = path.basename(trimmed).toLowerCase().replace(/\.(exe|cmd|bat)$/i, '');
  if (allowedExecutables && !allowedExecutables.has(normalizedName)) {
    throw new Error(
      `SECURITY_VIOLATION: Executable '${trimmed}' is not in allowlist [${Array.from(allowedExecutables).join(', ')}]`
    );
  }

  // On Windows, invoke npm via Node + npm-cli.js so shell: false never touches cmd.exe
  if (normalizedName === 'npm' && process.platform === 'win32') {
    const npmCliPath = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (fs.existsSync(npmCliPath)) {
      return { executable: process.execPath, argv: [npmCliPath, ...args] };
    }
  }
  if (normalizedName === 'node') {
    return { executable: process.execPath, argv: [...args] };
  }
  return { executable: normalizedName, argv: [...args] };
}

function parseSafeCommandString(commandStr, allowedExecutables = ALLOWED_TEST_EXECUTABLES) {
  if (typeof commandStr !== 'string' || !commandStr.trim()) {
    throw new Error('SECURITY_VIOLATION: testCommand must be a non-empty string');
  }
  // Reject shell chaining/redirection/expansion metacharacters outright
  if (/[&|;<>`$\n\r\0]|%[A-Za-z0-9_]+%/.test(commandStr)) {
    throw new Error('SECURITY_VIOLATION: Shell metacharacters (&, |, ;, <, >, $, `, %VAR%) are forbidden in testCommand');
  }
  const tokens = commandStr.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    throw new Error('SECURITY_VIOLATION: Empty testCommand');
  }
  return resolveSafeExecutable(tokens[0], tokens.slice(1), allowedExecutables);
}

function runWithHardTimeout(cmd, args, options = {}, timeoutMs = 30000) {
  if (options && options.shell) {
    return Promise.reject(new Error('SECURITY_VIOLATION: shell: true is strictly forbidden in runWithHardTimeout'));
  }

  let resolved;
  try {
    const allowlist = options && options.allowAnyExecutable ? null : (options && options.allowedExecutables) || ALLOWED_TEST_EXECUTABLES;
    resolved = resolveSafeExecutable(cmd, Array.isArray(args) ? args : [], allowlist);
  } catch (err) {
    return Promise.reject(err);
  }

  return new Promise((resolve, reject) => {
    const safeOptions = {
      ...options,
      shell: false,
      detached: false,
      windowsHide: true,
    };
    delete safeOptions.allowAnyExecutable;
    delete safeOptions.allowedExecutables;

    const child = spawn(resolved.executable, resolved.argv, safeOptions);
    let killed = false;
    let stdout = '';
    let stderr = '';

    if (child.stdout) child.stdout.on('data', (d) => { stdout += d.toString(); });
    if (child.stderr) child.stderr.on('data', (d) => { stderr += d.toString(); });

    const timer = setTimeout(() => {
      killed = true;
      killProcessTree(child.pid);
      reject(new Error(`GATE_TIMEOUT: Command '${cmd}' exceeded hard timeout of ${timeoutMs}ms (Process tree killed).`));
    }, timeoutMs);

    child.on('close', (code) => {
      clearTimeout(timer);
      if (!killed) {
        resolve({ code, stdout, stderr });
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

module.exports = {
  ALLOWED_TEST_EXECUTABLES,
  killProcessTree,
  resolveSafeExecutable,
  parseSafeCommandString,
  runWithHardTimeout,
};
