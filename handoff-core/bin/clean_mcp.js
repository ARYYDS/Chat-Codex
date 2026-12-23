'use strict';
const { execFileSync } = require('node:child_process');

try {
  const output = execFileSync(
    'pwsh.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*handoff.js*mcp*' } | Select-Object -Property ProcessId, CommandLine | ConvertTo-Json -Compress",
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 8000 }
  );
  const procs = JSON.parse(output.trim() || '[]');
  const arr = Array.isArray(procs) ? procs : [procs];
  for (const p of arr) {
    if (p && Number.isInteger(p.ProcessId) && p.ProcessId > 0) {
      console.log(`Killing MCP process PID ${p.ProcessId}: ${p.CommandLine}`);
      try {
        process.kill(p.ProcessId, 'SIGTERM');
      } catch {
        execFileSync('taskkill', ['/PID', String(p.ProcessId), '/F'], { stdio: 'ignore', windowsHide: true });
      }
    }
  }
  console.log('Done.');
} catch (err) {
  console.log('No MCP processes or error:', err.message);
}
