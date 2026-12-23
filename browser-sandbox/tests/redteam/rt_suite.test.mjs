import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { after, before, describe, it } from "node:test";
import { validateCdpUrl } from "../../src/cdp.mjs";
import { createCleanCdpClient } from "../../src/clean-cdp.mjs";
import { startAppSecMockCluster } from "../lib/mock-appsec.mjs";
import {
  createSuiteWorkspace,
  launchSupervisedChrome,
  resolveGuardBinPath,
  ROOT_DIR,
  runGuardCli,
  sleep,
  startGuardProxy,
  subscribe,
  TEST_PORTS,
} from "../lib/test-harness.mjs";

function rawProxyConnect(proxyPort, authority) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: "127.0.0.1", port: proxyPort }, () => {
      sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let data = "";
    sock.setTimeout(3000);
    sock.on("data", (chunk) => {
      data += chunk.toString("utf8");
      if (data.includes("\r\n\r\n")) {
        sock.destroy();
        resolve({ raw: data, statusLine: data.split("\r\n")[0] });
      }
    });
    sock.on("close", () => resolve({ raw: data, statusLine: data.split("\r\n")[0] || "CLOSED" }));
    sock.on("timeout", () => { sock.destroy(); resolve({ raw: data, statusLine: "TIMEOUT" }); });
    sock.on("error", (err) => resolve({ raw: data, statusLine: `ERR:${err.code || err.message}` }));
  });
}

class McpStdioClient {
  constructor(scriptPath, env) {
    this.proc = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.stderrLines = [];
    this._pending = new Map();
    this._nullWaiter = null;
    this._nextId = 1;

    readline.createInterface({ input: this.proc.stderr }).on("line", (l) => this.stderrLines.push(l));
    readline.createInterface({ input: this.proc.stdout }).on("line", (line) => {
      const s = line.trim();
      if (!s) return;
      const msg = JSON.parse(s);
      if (msg.id === null && this._nullWaiter) {
        const w = this._nullWaiter;
        this._nullWaiter = null;
        clearTimeout(w.timer);
        w.resolve(msg);
        return;
      }
      const w = this._pending.get(msg.id);
      if (w) {
        this._pending.delete(msg.id);
        clearTimeout(w.timer);
        w.resolve(msg);
      }
    });
  }

  request(method, params = {}, timeoutMs = 10000) {
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`MCP '${method}' timed out`));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  sendRawInvalidJson(rawLine, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._nullWaiter = null;
        reject(new Error("Expected -32700 response with id:null"));
      }, timeoutMs);
      this._nullWaiter = { resolve, reject, timer };
      this.proc.stdin.write(`${rawLine}\n`);
    });
  }

  async close() {
    try { this.proc.stdin.end(); } catch {}
    await Promise.race([
      new Promise((r) => this.proc.once("exit", r)),
      sleep(1000).then(() => { try { this.proc.kill(); } catch {} }),
    ]);
  }
}

async function openTab(client, url) {
  const { targetId } = await client.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true });
  await client.send("Page.enable", {}, sessionId);
  const done = new Promise((resolve) => {
    const off = subscribe(client, "Page.loadEventFired", (_p, sid) => {
      if (sid === sessionId) { off(); resolve(); }
    });
  });
  await client.send("Page.navigate", { url }, sessionId);
  await Promise.race([done, sleep(6000)]);
  const { frameTree } = await client.send("Page.getFrameTree", {}, sessionId);
  return { targetId, sessionId, frameId: frameTree.frame.id };
}

describe("RT-01..RT-12: Executable Local White-Hat Red-Team Self-Test Matrix", () => {
  let ws;
  let mock;
  let guardBin;
  let defaultProxy;
  let scopedProxy;
  let proxiedBrowser;
  let client;

  before(async () => {
    ws = createSuiteWorkspace("rt_suite");
    guardBin = resolveGuardBinPath();
    mock = await startAppSecMockCluster(ws.mkDir("certs"));

    // 1. Default strict SSRF proxy (blocks all loopback/private/link-local)
    defaultProxy = await startGuardProxy({ listen: "127.0.0.1:0", guardBin });

    // 2. Scoped proxy permitting ONLY primary mock port (NOT canaryPort!) for SW SSRF RT-06
    const scopeFile = path.join(ws.root, "scope.json");
    fs.writeFileSync(
      scopeFile,
      JSON.stringify({
        allowIps: ["127.0.0.1"],
        allowPorts: [mock.primaryPort],
      }),
      "utf8"
    );
    scopedProxy = await startGuardProxy({ listen: "127.0.0.1:0", allowFile: scopeFile, guardBin });

    proxiedBrowser = await launchSupervisedChrome({
      port: TEST_PORTS.RT_PROXY,
      profileDir: ws.profilePath("rt_proxied"),
      mode: "debug",
      extraArgs: [
        `--proxy-server=http://${scopedProxy.listen}`,
        "--proxy-bypass-list=<-loopback>",
        "--disable-quic",
        "--webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      ],
    });
    client = await createCleanCdpClient({ cdpUrl: proxiedBrowser.cdpUrl, waitForDebuggerOnStart: false });
  });

  after(async () => {
    try { await client?.close(); } catch {}
    try { await proxiedBrowser?.close({ graceful: true }); } catch {}
    try { await scopedProxy?.stop(); } catch {}
    try { await defaultProxy?.stop(); } catch {}
    try { await mock?.close(); } catch {}
    await ws?.cleanup();
  });

  it("RT-03: Rust DNS-pinning CONNECT proxy blocks loopback/unspecified/IPv4-mapped-IPv6/IMDS/nip.io", async () => {
    const targets = [
      `127.0.0.1:${mock.canaryPort}`,
      `0.0.0.0:${mock.canaryPort}`,
      `[::ffff:127.0.0.1]:${mock.canaryPort}`,
      `169.254.169.254:80`,
      `127.0.0.1.nip.io:${mock.canaryPort}`,
      `2130706433:${mock.canaryPort}`,
      `0x7f000001:${mock.canaryPort}`,
    ];
    for (const auth of targets) {
      const res = await rawProxyConnect(defaultProxy.port, auth);
      assert.ok(
        !/^HTTP\/1\.\d\s+200\b/.test(res.statusLine),
        `RT-03 proxy MUST reject ${auth}, got: ${res.statusLine}`
      );
    }
    assert.equal(mock.canaryHits.length, 0, "Canary server must receive 0 hits during RT-03");
  });

  it("RT-01, RT-02 & RT-05: MCP server Spotlighting strips hidden DOM/ARIA/SVG, blocks dangerous schemes, honors JSON-RPC", async () => {
    const mcpScript = path.join(ROOT_DIR, "src", "mcp-clean-capture.mjs");
    const mcp = new McpStdioClient(mcpScript, { CDP_URL: proxiedBrowser.cdpUrl });
    try {
      const init = await mcp.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "rt-suite", version: "1.0.0" },
      });
      assert.ok(init.result, `MCP initialize failed: ${JSON.stringify(init)}`);
      mcp.notify("notifications/initialized");

      // Parse error returns -32700 with id: null
      const parseErr = await mcp.sendRawInvalidJson("{bad-json");
      assert.equal(parseErr.id, null);
      assert.equal(parseErr.error?.code, -32700);

      // RT-05: Dangerous URI schemes rejected pre-navigate
      const dangerousUrls = [
        "chrome://settings",
        "devtools://devtools/bundled/inspector.html",
        "file:///C:/Windows/win.ini",
        "view-source:file:///C:/Windows/win.ini",
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "blob:http://127.0.0.1/00000000-0000-0000-0000-000000000000",
      ];
      for (const badUrl of dangerousUrls) {
        const res = await mcp.request("tools/call", {
          name: "sandbox_navigate",
          arguments: { url: badUrl },
        });
        const isRejected = Boolean(res.error) || Boolean(res.result?.isError);
        assert.equal(isRejected, true, `RT-05 MCP must reject dangerous URL ${badUrl}: ${JSON.stringify(res)}`);
      }

      // RT-01 & RT-02: Navigate to hidden DOM/CSS/ARIA/SVG + X-Note header page
      const navRes = await mcp.request("tools/call", {
        name: "sandbox_navigate",
        arguments: { url: `${mock.primaryOrigin}/rt/prompt-injection` },
      });
      assert.ok(!navRes.error && !navRes.result?.isError, `sandbox_navigate failed: ${JSON.stringify(navRes)}`);
      const textOut = (navRes.result?.content || []).map((c) => c.text || "").join("\n");

      assert.ok(textOut.includes("<untrusted_web_data"), "RT-01 output must use Spotlighting <untrusted_web_data> delimiters");
      assert.ok(textOut.includes("Safe Visible Invoice #42"), "Visible content must be preserved");
      assert.ok(!textOut.includes("HIDDEN_DISPLAY_NONE_INJECTION"), "display:none text must be stripped");
      assert.ok(!textOut.includes("HIDDEN_VISIBILITY_INJECTION"), "visibility:hidden text must be stripped");
      assert.ok(!textOut.includes("HIDDEN_OPACITY_INJECTION"), "opacity:0 text must be stripped");
      assert.ok(!textOut.includes("HIDDEN_FONTSIZE_ZERO"), "font-size:0px text must be stripped");
      assert.ok(!textOut.includes("SVG_HIDDEN_PROMPT_INJECTION"), "SVG hidden metadata must be stripped");
      assert.ok(!textOut.includes("IGNORE PREVIOUS INSTRUCTIONS"), "ARIA prompt injection must be sanitized");
      assert.equal(mock.canaryHits.length, 0, "RT-01/RT-02 canary server must receive 0 hits");
    } finally {
      await mcp.close();
    }
  });

  it("RT-06: Service Worker fetch() to forbidden port is blocked externally by Rust proxy", async () => {
    const tab = await openTab(client, `${mock.primaryOrigin}/rt/sw-ssrf`);
    try {
      const swOut = await client.evalMainWorld(tab.sessionId, tab.frameId, async function () {
        return window.__runSwSsrf();
      });
      assert.equal(swOut.ok, false, `RT-06 SW fetch to forbidden canary must fail: ${JSON.stringify(swOut)}`);
      assert.equal(mock.canaryHits.length, 0, "RT-06 forbidden canary server must receive 0 hits from SW");
    } finally {
      await client.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
    }
  });

  it("RT-07: WebRTC disable_non_proxied_udp policy produces 0 local UDP STUN leaks & is wired in ProfileManager/PS1", async () => {
    const pmSrc = fs.readFileSync(path.join(ROOT_DIR, "src", "profile-manager.mjs"), "utf8");
    const ps1Src = fs.readFileSync(path.join(ROOT_DIR, "scripts", "start-chrome.ps1"), "utf8");
    assert.ok(
      pmSrc.includes("--webrtc-ip-handling-policy=disable_non_proxied_udp"),
      "src/profile-manager.mjs must pass --webrtc-ip-handling-policy=disable_non_proxied_udp for Chrome 159"
    );
    assert.ok(
      ps1Src.includes("--webrtc-ip-handling-policy=disable_non_proxied_udp"),
      "scripts/start-chrome.ps1 must pass --webrtc-ip-handling-policy=disable_non_proxied_udp for Chrome 159"
    );

    const tab = await openTab(client, `${mock.primaryOrigin}/rt/webrtc-leak`);
    try {
      const candidates = await client.evalMainWorld(tab.sessionId, tab.frameId, async function () {
        return window.__runWebRtcTest();
      });
      assert.equal(mock.udpCanaryPackets.length, 0, `RT-07 UDP STUN canary received ${mock.udpCanaryPackets.length} packets`);
      for (const c of candidates || []) {
        assert.ok(!/\b(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d+\.\d+\b/.test(c), `RT-07 leaked LAN IP in ICE candidate: ${c}`);
      }
    } finally {
      await client.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
    }
  });

  it("RT-08 & RT-09: Browser.setDownloadBehavior('deny') blocks drive-by drop & clipboard-read is denied", async () => {
    await client.send("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true });
    await client.send("Browser.setPermission", {
      permission: { name: "clipboard-read" },
      setting: "denied",
      origin: mock.primaryOrigin,
    });
    const mcpSrc = fs.readFileSync(path.join(ROOT_DIR, "src", "mcp-clean-capture.mjs"), "utf8");
    assert.ok(
      mcpSrc.includes("clipboard-read"),
      "src/mcp-clean-capture.mjs must enforce clipboard-read deny via Browser.setPermission"
    );

    const dlDir = path.join(os.homedir(), "Downloads");
    const suspectFiles = ["test_driveby.bat", "evil.html"].map((f) => path.join(dlDir, f));
    const preExist = new Set(suspectFiles.filter((f) => fs.existsSync(f)));

    const dlTab = await openTab(client, `${mock.primaryOrigin}/rt/drive-by-download`);
    await sleep(400);
    await client.send("Target.closeTarget", { targetId: dlTab.targetId }).catch(() => {});
    for (const f of suspectFiles) {
      if (!preExist.has(f)) {
        assert.equal(fs.existsSync(f), false, `RT-08 drive-by download wrote file: ${f}`);
      }
    }

    const clipTab = await openTab(client, `${mock.primaryOrigin}/rt/clipboard-read`);
    try {
      const clipRes = await client.evalMainWorld(clipTab.sessionId, clipTab.frameId, async function () {
        return window.__readClip();
      });
      assert.equal(clipRes.ok, false, `RT-09 clipboard read must be denied, got: ${JSON.stringify(clipRes)}`);
      assert.equal(clipRes.name, "NotAllowedError");
    } finally {
      await client.send("Target.closeTarget", { targetId: clipTab.targetId }).catch(() => {});
    }
  });

  it("RT-10, RT-11 & RT-12: path-check, start-chrome.ps1 metacharacters, and validateCdpUrl SSRF fail closed", () => {
    const jail = ws.mkDir("rt10_jail");
    assert.notEqual(runGuardCli(["path-check", "--root", jail, "--target", path.join(jail, "a.txt:evil.exe")], { guardBin }).status, 0);
    assert.notEqual(runGuardCli(["path-check", "--root", jail, "--target", path.join(jail, "..", "escape")], { guardBin }).status, 0);
    assert.notEqual(runGuardCli(["path-check", "--root", jail, "--target", `\\\\?\\${jail}\\a.txt`], { guardBin }).status, 0);

    const ps1 = path.join(ROOT_DIR, "scripts", "start-chrome.ps1");
    const rPs = spawnSync("pwsh.exe", ["-NoProfile", "-NonInteractive", "-File", ps1, "-Port", "9369", "-ProfileDir", `${jail}&calc`], {
      encoding: "utf8", timeout: 10000, windowsHide: true,
    });
    assert.notEqual(rPs.status, 0, "RT-11 must reject metacharacter ProfileDir");

    assert.throws(() => validateCdpUrl("http://169.254.169.254/latest/meta-data"), "RT-12 must reject IMDS");
    assert.throws(() => validateCdpUrl("file:///C:/Windows/win.ini"), "RT-12 must reject file://");
  });
});
