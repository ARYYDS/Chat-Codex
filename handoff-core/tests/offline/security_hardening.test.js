'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '../../..');
const coreRoot = path.resolve(__dirname, '../..');
const webchatRoot = path.join(repoRoot, 'WebChat-Assistant');
const pluginRoot = path.join(repoRoot, 'codex-chatgpt-pro-plugin');

const { startGuiServer } = require('../../gui/server');
const { stopTelemetryPolling } = require('../../lib/gui-telemetry');
const { runWithHardTimeout, parseSafeCommandString } = require('../../lib/process-tree-guard');
const { AsyncTaskHandleManager, TASK_ID_RE } = require('../../lib/mcp-async-handle');
const { sanitizeCookieForCdp, injectCookiesWithSender } = require('../../lib/cdp-cookie-manager');
const { loadConfig, resetConfigCache } = require('../../lib/runtime-config');
const { parseJsonc, installClientConfig, getKnownClientTargets } = require('../../lib/jsonc-config-dispatcher');
const { redactSecretsSync } = require('../../lib/secret-redactor');
const { executeTool } = require('../../mcp/tools');
const { handleRequest } = require('../../mcp/server');
const { extractConversationId, setModelAndEffort, CdpClient, FlatSessionClient } = require('../../lib/surface_manager');

function rawHttpRequest({ port, method = 'GET', reqPath = '/api/status', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('CC-P0-0: codex-chatgpt-pro-plugin pins chrome-devtools-mcp >= 1.17.0 with hardened flags', () => {
  for (const base of [pluginRoot, path.join(pluginRoot, 'plugins', 'codex-chatgpt-pro-plugin')]) {
    const pkg = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(base, 'package-lock.json'), 'utf8'));
    assert.equal(pkg.devDependencies['chrome-devtools-mcp'], '^1.17.0');
    assert.equal(lock.packages['node_modules/chrome-devtools-mcp'].version, '1.17.0');
    assert.doesNotMatch(pkg.scripts['mcp:chrome'], /--experimental-page-id-routing/);
    assert.match(pkg.scripts['mcp:chrome'], /--redactNetworkHeaders/);
    assert.match(pkg.scripts['mcp:chrome'], /--no-performance-crux/);
    assert.match(pkg.scripts['mcp:chrome'], /--no-usage-statistics/);
    assert.match(pkg.scripts['mcp:chrome'], /--idleTimeout=30m/);
  }
  const codexToml = fs.readFileSync(path.join(pluginRoot, '.codex', 'config.toml'), 'utf8');
  assert.doesNotMatch(codexToml, /--experimental-page-id-routing/);
  assert.match(codexToml, /--redactNetworkHeaders/);
});

test('CC-P0-1: handoff-core GUI enforces loopback, Bearer 401, Host/Origin 403, 4MiB cap, no raw PID kill, SSRF guard', async () => {
  await assert.rejects(() => startGuiServer({ port: 0, host: '0.0.0.0' }), /non-loopback/);
  const inst = await startGuiServer({ port: 0 });
  const { port, authToken } = inst;

  try {
    assert.equal(inst.host, '127.0.0.1');

    // Missing/wrong Bearer token -> 401 & zero wildcard CORS
    const noAuth = await rawHttpRequest({ port, reqPath: '/api/status', headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.headers['access-control-allow-origin'], undefined);

    const badAuth = await rawHttpRequest({
      port,
      reqPath: '/api/status',
      headers: { Host: `127.0.0.1:${port}`, Authorization: 'Bearer wrong-token' },
    });
    assert.equal(badAuth.status, 401);

    // Forged Host -> 403 (never crashes)
    const badHost = await rawHttpRequest({
      port,
      reqPath: '/api/status',
      headers: { Host: `evil.attacker:${port}`, Authorization: `Bearer ${authToken}` },
    });
    assert.equal(badHost.status, 403);

    // Foreign Origin -> 403
    const badOrigin = await rawHttpRequest({
      port,
      reqPath: '/api/status',
      headers: { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example', Authorization: `Bearer ${authToken}` },
    });
    assert.equal(badOrigin.status, 403);

    // Raw body.pid kill strictly rejected -> 400
    const pidKill = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: '/api/workers/stop',
      headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ port: 9222, pid: process.pid }),
    });
    assert.equal(pidKill.status, 400);

    // SSRF cdpHost strictly blocked -> 403
    const ssrfDispatch = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/dispatch',
      headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cdpHost: 'http://169.254.169.254:80' }),
    });
    assert.equal(ssrfDispatch.status, 403);

    // Setup install without X-Confirm-Install -> 403
    const setupNoConfirm = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: '/api/setup/install',
      headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'vscode', dryRun: true }),
    });
    assert.equal(setupNoConfirm.status, 403);

    // >4 MiB HTTP payload rejected -> 413
    const hugeBody = JSON.stringify({ prompt: 'A'.repeat(4 * 1024 * 1024 + 512) });
    const tooLarge = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/1/arbitrate',
      headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
      body: hugeBody,
    });
    assert.equal(tooLarge.status, 413);

    // Static path traversal blocked -> 403
    const traversal = await rawHttpRequest({
      port,
      reqPath: '/..%2fserver.js',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(traversal.status, 403);
  } finally {
    await inst.close();
    stopTelemetryPolling();
  }
});

test('CC-P0-1: WebChat-Assistant GUI enforces loopback, Bearer 401, Host/Origin 403', async () => {
  const { startGuiServer: startWebChatGui } = require(path.join(webchatRoot, 'gui', 'server.js'));
  await assert.rejects(() => startWebChatGui({ port: 0, host: '0.0.0.0', noOpen: true }), /non-loopback/);
  const srv = await startWebChatGui({ port: 0, noOpen: true });
  const port = srv.boundPort;
  try {
    assert.equal(srv.host, '127.0.0.1');
    const unauth = await rawHttpRequest({ port, reqPath: '/api/tasks', headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers['access-control-allow-origin'], undefined);

    const badOrigin = await rawHttpRequest({
      port,
      reqPath: '/api/tasks',
      headers: { Host: `127.0.0.1:${port}`, Origin: 'https://attacker.tld', Authorization: `Bearer ${srv.authToken}` },
    });
    assert.equal(badOrigin.status, 403);

    const authed = await rawHttpRequest({
      port,
      reqPath: '/api/tasks',
      headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${srv.authToken}` },
    });
    assert.equal(authed.status, 200);
  } finally {
    await srv.shutdown();
  }
});

test('CC-P0-2: process-tree-guard forbids shell:true, rejects metacharacters, enforces allowlist & root containment', async () => {
  await assert.rejects(() => runWithHardTimeout('node', ['-v'], { shell: true }), /SECURITY_VIOLATION/);
  assert.throws(() => parseSafeCommandString('node -e "1" & calc'), /SECURITY_VIOLATION/);
  assert.throws(() => parseSafeCommandString('cmd /c whoami'), /SECURITY_VIOLATION/);
  assert.throws(() => parseSafeCommandString('node %TEMP%'), /SECURITY_VIOLATION/);

  const safeNode = parseSafeCommandString('node --version');
  const res = await runWithHardTimeout(safeNode.executable, safeNode.argv, { allowAnyExecutable: true }, 5000);
  assert.equal(res.code, 0);
  assert.match(res.stdout, /^v\d+\./);

  await assert.rejects(
    () => executeTool('chatgpt_adoption_verify', { resultMarkdown: '## Verdict\nok', projectRoot: 'C:\\Windows' }),
    /SECURITY_VIOLATION/
  );
});

test('CC-P0-3: mcp-async-handle enforces UUID taskIds, blocks traversal, prunes 24h TTL, persists abort, deep-merges progress', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-p0-3-'));
  try {
    const mgr = new AsyncTaskHandleManager({ storageDir: tmpDir });
    const created = mgr.createTask('test prompt', { surface: 'work' });
    assert.match(created.taskId, TASK_ID_RE);
    assert.doesNotMatch(created.guiUrl, /:3900/);

    assert.throws(() => mgr.getTask('../../etc/passwd'), /Invalid taskId|path traversal/i);
    assert.throws(() => mgr.getTask('..\\..\\secret'), /Invalid taskId|path traversal/i);
    assert.equal(mgr.getTask('task_non_existent_9999'), null);

    // Abort persists to disk
    const aborted = mgr.abortTask(created.taskId, 'cancelled by test');
    assert.equal(aborted.status, 'ABORTED');
    const reloaded = new AsyncTaskHandleManager({ storageDir: tmpDir }).getTask(created.taskId);
    assert.equal(reloaded.status, 'ABORTED');

    // 24h TTL pruning
    const taskFile = path.join(tmpDir, `${created.taskId}.json`);
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000);
    fs.utimesSync(taskFile, oldTime, oldTime);
    const pruned = mgr.pruneExpiredTasks();
    assert.equal(pruned, 1);
    assert.equal(fs.existsSync(taskFile), false);

    // WebChat-Assistant deep-merge progress (CC-P1-6)
    const webHandle = require(path.join(webchatRoot, 'lib', 'mcp-async-handle.js'));
    const wt = webHandle.createTask({ title: 'deep-merge', prompt: 'hi', surface: 'work' });
    assert.match(wt.taskId, webHandle.TASK_ID_RE);
    const updated = webHandle.updateTask(wt.taskId, { 'progress.stage': 'STREAMING', 'progress.chars': 420 });
    assert.equal(updated.progress.stage, 'STREAMING');
    assert.equal(updated.progress.chars, 420);
    assert.equal(Object.prototype.hasOwnProperty.call(updated, 'progress.stage'), false);
    assert.throws(() => webHandle.getTask('../../evil'), /path traversal/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CC-P0-4: Chrome 159 cookie sanitizer handles __Host-/__Secure-/CHIPS/-1 expires & -32602 per-cookie fallback', async () => {
  const hostCookie = sanitizeCookieForCdp({
    name: '__Host-next-auth.csrf-token',
    value: 'tok',
    domain: '.chatgpt.com',
    path: '/sub',
    secure: false,
    session: true,
    expires: -1,
    size: 42,
    partitionKeyOpaque: true,
    sourceScheme: 'NonSecure',
  });
  assert.equal(hostCookie.url, 'https://chatgpt.com/');
  assert.equal(hostCookie.domain, undefined);
  assert.equal(hostCookie.path, '/');
  assert.equal(hostCookie.secure, true);
  assert.equal(hostCookie.expires, undefined);
  assert.equal(hostCookie.size, undefined);
  assert.equal(hostCookie.session, undefined);
  assert.equal(hostCookie.partitionKeyOpaque, undefined);
  assert.equal(hostCookie.sourceScheme, undefined);

  const secureChips = sanitizeCookieForCdp({
    name: '__Secure-session',
    value: 'abc',
    domain: '.chatgpt.com',
    secure: false,
    expires: 1999999999,
    partitionKey: 'https://chatgpt.com',
  });
  assert.equal(secureChips.secure, true);
  assert.deepEqual(secureChips.partitionKey, { topLevelSite: 'https://chatgpt.com', hasCrossSiteAncestor: false });

  // -32602 batch error degrades to per-cookie quarantine and NEVER fakes success: true
  const mockSend = async (method, params) => {
    assert.equal(method, 'Storage.setCookies');
    if (params.cookies.length > 1 || params.cookies[0].name === 'bad_cookie') {
      const err = new Error('Invalid cookie');
      err.cdpCode = -32602;
      throw err;
    }
    return {};
  };
  const res = await injectCookiesWithSender(mockSend, [
    { name: 'good_cookie', value: '1', domain: '.chatgpt.com', secure: true },
    { name: 'bad_cookie', value: '2', domain: '.chatgpt.com', secure: true },
  ]);
  assert.equal(res.success, false);
  assert.equal(res.partialSuccess, true);
  assert.equal(res.injected, 1);
  assert.equal(res.failed.length, 1);
  assert.equal(res.failed[0].name, 'bad_cookie');
});

test('CC-P0-5 & CC-P0-6: lazy loadConfig, upload redaction + root jail, parameterized callFunctionOn, URL pathname /c/', async () => {
  resetConfigCache();
  const cfg = loadConfig();
  assert.ok(path.isAbsolute(cfg.runtimeRoot));
  assert.ok(Array.isArray(cfg.workerPorts) && cfg.workerPorts.length >= 1);

  // Secret redactor blocks JWT, sk-, AKIA, GitHub tokens, Bearer, Cookie, PEM
  const synSk = 'sk-' + 'proj-abcdefghijklmnopqrstuvwxyz12345';
  const synAws = 'AKIA' + 'IOSFODNN7EXAMPLE';
  const synGh = 'ghp' + '_1234567890abcdefghij1234567890abcd';
  const synJwt = ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'].join('.');
  const synPem = ['-----BEGIN ', 'PRIVATE KEY-----\nabc\n-----END ', 'PRIVATE KEY-----'].join('');
  const sample = [
    'Authorization: Bearer super_secret_token_999',
    'Cookie: __Secure-next-auth.session-token=rawcookieval; cf_clearance=cfval',
    `OPENAI_API_KEY=${synSk}`,
    `AWS=${synAws}`,
    `GH=${synGh}`,
    `JWT=${synJwt}`,
    synPem,
  ].join('\n');
  const redacted = redactSecretsSync(sample);
  assert.equal(redacted.hadSecrets, true);
  for (const leaked of ['super_secret_token_999', 'rawcookieval', synSk, synAws, synGh, synJwt, '-----BEGIN ' + 'PRIVATE KEY-----']) {
    assert.equal(redacted.text.includes(leaked), false, `Expected redaction of synthetic token`);
  }

  // Upload context rejects out-of-workspace root
  await assert.rejects(
    () => executeTool('chatgpt_upload_context', { projectRoot: 'C:\\Windows' }),
    /SECURITY_VIOLATION/
  );

  // URL /c/<id> parsing strips ?query and #hash
  assert.equal(extractConversationId('https://chatgpt.com/c/abc-123-def?model=gpt-6#section'), 'abc-123-def');
  assert.equal(extractConversationId('https://chatgpt.com/'), null);

  // setModelAndEffort passes malicious model name via Runtime.callFunctionOn arguments (zero eval interpolation)
  const sent = [];
  const evalStrings = [];
  const maliciousModel = "gpt'); globalThis.__INJECTED = true; ('";
  const mockClient = {
    eval(expr) {
      evalStrings.push(expr);
      if (expr.includes('isWorkMode')) return Promise.resolve({ location: 'home', mode: 'work', conversationId: null, details: {} });
      if (expr.includes('aria-haspopup')) return Promise.resolve({ opened: true, alreadyOpen: true });
      if (expr.includes('aria-valuemin')) return Promise.resolve({ min: 0, max: 5, current: 2 });
      if (expr.includes('resultInfo') || expr.includes('pillText')) return Promise.resolve({ gear: 2, maxGear: 5, pillText: 'GPT' });
      return Promise.resolve(true);
    },
    send(method, params) {
      sent.push({ method, params });
      if (method === 'Runtime.evaluate') return Promise.resolve({ result: { objectId: '1.1.1' } });
      return Promise.resolve({ result: { value: true } });
    },
  };
  await setModelAndEffort(mockClient, { surface: 'work', model: maliciousModel });
  assert.ok(evalStrings.every((s) => !s.includes('__INJECTED')), 'Model name must NEVER be interpolated into eval string');
  const callFn = sent.find((m) => m.method === 'Runtime.callFunctionOn');
  assert.ok(callFn, 'Must invoke Runtime.callFunctionOn');
  assert.equal(callFn.params.arguments[0].value, maliciousModel.toLowerCase());
});

test('CC-P1-1..P1-7: state-machine JSONC, MCP notifications, CDP cleanup, browser-lock race, hygiene', async () => {
  // CC-P1-1: JSONC preserves URLs & /* inside strings, strips BOM, creates .bak, refuses {} reset on syntax error
  const bomJsonc = '\uFEFF{\n  // comment\n  "url": "https://example.com/a/*keep*/b",\n  "tricky": "keep, }", /* block */\n  "trailing": [1, 2,],\n}';
  const parsed = parseJsonc(bomJsonc);
  assert.equal(parsed.url, 'https://example.com/a/*keep*/b');
  assert.equal(parsed.tricky, 'keep, }');
  assert.deepEqual(parsed.trailing, [1, 2]);

  const targets = getKnownClientTargets();
  const agyTarget = targets.find((t) => t.id === 'antigravity');
  assert.match(agyTarget.configPath, /\.gemini[\\/]+antigravity[\\/]+mcp_config\.json$/);

  const tmpCfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-p1-1-'));
  try {
    const vscodeSettings = path.join(tmpCfgDir, 'settings.json');
    fs.writeFileSync(vscodeSettings, '\uFEFF{\n  // user theme\n  "editor.fontSize": 14,\n}\n', 'utf8');
    const installRes = installClientConfig('vscode', path.join(coreRoot, 'bin', 'handoff.js'), undefined, {
      overrideConfigPath: vscodeSettings,
    });
    assert.equal(installRes.installed, true);
    assert.ok(fs.existsSync(`${vscodeSettings}.bak`));
    const updated = JSON.parse(fs.readFileSync(vscodeSettings, 'utf8'));
    assert.equal(updated['editor.fontSize'], 14);
    assert.ok(updated.mcp?.servers?.['chat-codex']);

    // Corrupt JSONC must throw and NEVER wipe file to {}
    const brokenFile = path.join(tmpCfgDir, 'broken.json');
    fs.writeFileSync(brokenFile, '{ "important": [1, 2, ', 'utf8');
    assert.throws(() => installClientConfig('cursor', path.join(coreRoot, 'bin', 'handoff.js'), undefined, {
      overrideConfigPath: brokenFile,
    }));
    assert.equal(fs.readFileSync(brokenFile, 'utf8'), '{ "important": [1, 2, ');
  } finally {
    fs.rmSync(tmpCfgDir, { recursive: true, force: true });
  }

  // CC-P1-2: JSON-RPC notifications ignored cleanly & -32700 has id: null
  const notifRes = await handleRequest({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} });
  assert.equal(notifRes, null);
  const rpcBadJson = spawnSync(process.execPath, [path.join(coreRoot, 'bin', 'handoff.js'), 'mcp'], {
    input: '{bad json\n{"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n{"jsonrpc":"2.0","id":9,"method":"ping"}\n',
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(rpcBadJson.status, 0);
  const lines = rpcBadJson.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].id, null);
  assert.equal(lines[0].error.code, -32700);
  assert.equal(lines[1].id, 9);

  // WebChat-Assistant MCP server: zero readline stdout echo, ignores notifications, id:null on -32700, -32603 on error
  const webRpc = spawnSync(process.execPath, [path.join(webchatRoot, 'mcp', 'index.js')], {
    input: '{bad json\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n{"jsonrpc":"2.0","id":7,"method":"ping"}\n{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"chatgpt_upload_context","arguments":{"directory":"C:\\\\Windows"}}}\n',
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(webRpc.status, 0, webRpc.stderr);
  const webLines = webRpc.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(webLines.length, 3);
  assert.equal(webLines[0].id, null);
  assert.equal(webLines[0].error.code, -32700);
  assert.equal(webLines[1].id, 7);
  assert.deepEqual(webLines[1].result, {});
  assert.equal(webLines[2].id, 8);
  assert.equal(webLines[2].error.code, -32603);

  // CC-P1-3: FlatSessionClient.close() closes owned browserClient
  let browserClosed = false;
  const fakeBrowser = {
    send: () => Promise.resolve({}),
    close: () => { browserClosed = true; },
  };
  const flat = new FlatSessionClient(fakeBrowser, 'sess-1', 'tgt-1', { ownsBrowserClient: true });
  await flat.close();
  assert.equal(browserClosed, true);

  // CC-P1-4: 10-way concurrent browser-lock race yields strictly 1 winner
  const lockMod = await import('file:///' + path.join(pluginRoot, 'src', 'browser-lock.mjs').replace(/\\/g, '/'));
  const lockRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-p1-4-'));
  try {
    const race = await Promise.allSettled(
      Array.from({ length: 10 }, (_, idx) =>
        lockMod.acquireBrowserProfileLock({ root: lockRoot, runId: `race-${idx}`, noWait: true })
      )
    );
    const winners = race.filter((r) => r.status === 'fulfilled');
    const losers = race.filter((r) => r.status === 'rejected');
    assert.equal(winners.length, 1, 'Exactly one caller must win atomic wx lock');
    assert.equal(losers.length, 9);
    await winners[0].value.release();
  } finally {
    fs.rmSync(lockRoot, { recursive: true, force: true });
  }

  // CC-P1-6 & CC-P1-7 hygiene assertions
  assert.doesNotMatch(fs.readFileSync(path.join(coreRoot, 'pipeline', 'auto_chat_pipeline.js'), 'utf8'), /el\.innerHTML\s*=/);
  assert.doesNotMatch(fs.readFileSync(path.join(coreRoot, 'lib', 'surface_manager.js'), 'utf8'), /el\.innerHTML\s*=/);
  assert.doesNotMatch(fs.readFileSync(path.join(coreRoot, 'bin', 'clean_mcp.js'), 'utf8'), /powershell\b/i);
  assert.doesNotMatch(fs.readFileSync(path.join(coreRoot, 'bin', 'clean_chrome_debug.js'), 'utf8'), /powershell\b/i);
  assert.doesNotMatch(fs.readFileSync(path.join(coreRoot, 'tools', 'launch_master_desktop.py'), 'utf8'), /'use strict'/);
  for (const tauriPath of [
    path.join(coreRoot, 'src-tauri', 'tauri.conf.json'),
    path.join(webchatRoot, 'src-tauri', 'tauri.conf.json'),
  ]) {
    const conf = JSON.parse(fs.readFileSync(tauriPath, 'utf8'));
    assert.equal(conf.app.withGlobalTauri, false);
    assert.ok(typeof conf.app.security.csp === 'string' && conf.app.security.csp.includes("default-src 'self'"));
  }
});
