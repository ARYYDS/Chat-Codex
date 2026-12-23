import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { validateCdpUrl } from "../src/cdp.mjs";
import { redactHeaders, redactSensitiveText } from "../src/network-capture.mjs";
import { createSuiteWorkspace, launchSupervisedChrome, ROOT_DIR, TEST_PORTS } from "./lib/test-harness.mjs";

function parseSemver(verStr) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(verStr || ""));
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function semverGte(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

function sendRawUpgrade(port, reqPath, origin) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: "127.0.0.1", port }, () => {
      const raw = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        `Origin: ${origin}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        "",
        "",
      ].join("\r\n");
      sock.write(raw);
    });
    let data = "";
    sock.setTimeout(3000);
    sock.on("data", (chunk) => {
      data += chunk.toString("utf8");
      if (data.includes("\r\n\r\n")) {
        sock.destroy();
        resolve(data);
      }
    });
    sock.on("timeout", () => { sock.destroy(); resolve(data); });
    sock.on("error", reject);
  });
}

describe("G2: Control-Plane, Dependency & Redaction Security", () => {
  let ws;
  let browser;

  before(async () => {
    ws = createSuiteWorkspace("g2_security");
    browser = await launchSupervisedChrome({
      port: TEST_PORTS.G2,
      profileDir: ws.profilePath("g2"),
      mode: "clean",
    });
  });

  after(async () => {
    try { await browser?.close({ graceful: true }); } catch {}
    await ws?.cleanup();
  });

  it("pins chrome-devtools-mcp >= 1.17.0 in README.md, root package.json, and Chat-Codex plugin", () => {
    const readme = fs.readFileSync(path.join(ROOT_DIR, "README.md"), "utf8");
    const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));
    const pluginPkgPath = [
      path.join(ROOT_DIR, "..", "codex-chatgpt-pro-plugin", "package.json"),
      path.join(ROOT_DIR, "Chat-Codex", "codex-chatgpt-pro-plugin", "package.json"),
    ].find((p) => fs.existsSync(p));
    assert.ok(pluginPkgPath, "codex-chatgpt-pro-plugin/package.json must exist alongside browser-sandbox");
    const pluginPkg = JSON.parse(fs.readFileSync(pluginPkgPath, "utf8"));

    assert.ok(!readme.includes("chrome-devtools-mcp@1.2.0"), "README.md must not pin vulnerable 1.2.0");
    assert.ok(!readme.includes("--experimental-page-id-routing"), "README.md must drop obsolete flag");
    const readmeMatch = /chrome-devtools-mcp@(\d+\.\d+\.\d+)/.exec(readme);
    assert.ok(readmeMatch, "README.md must specify chrome-devtools-mcp version");
    assert.ok(semverGte(parseSemver(readmeMatch[1]), [1, 17, 0]), `README version ${readmeMatch[1]} < 1.17.0`);

    const rootPkgText = JSON.stringify(rootPkg);
    const rootMatch = /chrome-devtools-mcp@?[\^~]?(\d+\.\d+\.\d+)/.exec(rootPkgText);
    assert.ok(rootMatch, "root package.json must reference chrome-devtools-mcp >= 1.17.0");
    assert.ok(semverGte(parseSemver(rootMatch[1]), [1, 17, 0]), `root package.json version ${rootMatch[1]} < 1.17.0`);

    const pluginDep =
      pluginPkg.dependencies?.["chrome-devtools-mcp"] ||
      pluginPkg.devDependencies?.["chrome-devtools-mcp"] ||
      JSON.stringify(pluginPkg);
    const pluginMatch = /(\d+\.\d+\.\d+)/.exec(pluginDep);
    assert.ok(pluginMatch, "Chat-Codex plugin package.json must reference chrome-devtools-mcp");
    assert.ok(semverGte(parseSemver(pluginMatch[1]), [1, 17, 0]), `Chat-Codex plugin version ${pluginMatch[1]} < 1.17.0`);
  });

  it("enforces pure-ASCII start-chrome.bat and zero unsafe CDP flags", () => {
    const bat = fs.readFileSync(path.join(ROOT_DIR, "scripts", "start-chrome.bat"));
    for (let i = 0; i < bat.length; i++) {
      assert.ok(bat[i] <= 0x7f, `Non-ASCII byte 0x${bat[i].toString(16)} found in scripts/start-chrome.bat`);
    }
    const batText = bat.toString("ascii");
    assert.ok(!batText.includes("--remote-allow-origins=*"), "Must not use --remote-allow-origins=*");
    assert.ok(!batText.includes("--no-sandbox"), "Must not use --no-sandbox");
  });

  it("RT-12: validateCdpUrl rejects SSRF schemes/hosts and accepts loopback HTTP", () => {
    assert.ok(validateCdpUrl("http://127.0.0.1:9333"));
    assert.ok(validateCdpUrl("http://localhost:9333"));
    const badUrls = [
      "http://169.254.169.254/latest/meta-data",
      "http://example.com:9333",
      "file:///C:/Windows/win.ini",
      "http://0.0.0.0:9333",
      "javascript:alert(1)",
    ];
    for (const u of badUrls) {
      assert.throws(() => validateCdpUrl(u), `Expected validateCdpUrl to reject ${u}`);
    }
  });

  it("RT-11: scripts/start-chrome.ps1 rejects cmd.exe metacharacter injection", () => {
    const ps1 = path.join(ROOT_DIR, "scripts", "start-chrome.ps1");
    const canaryFile = path.join(ws.root, "rt11_injected.txt");
    const badProfile = `${ws.root}\\p&echo INJECTED>${canaryFile}`;
    const res1 = spawnSync(
      "pwsh.exe",
      ["-NoProfile", "-NonInteractive", "-File", ps1, "-Port", "9369", "-ProfileDir", badProfile],
      { encoding: "utf8", timeout: 10000, windowsHide: true }
    );
    assert.notEqual(res1.status, 0, "start-chrome.ps1 must reject ProfileDir metacharacters");
    assert.equal(fs.existsSync(canaryFile), false, "Injected canary file must NOT exist");

    const res2 = spawnSync(
      "pwsh.exe",
      ["-NoProfile", "-NonInteractive", "-File", ps1, "-Port", "9369", "-ProfileDir", ws.profilePath("rt11_ok"), "-StartUrl", "javascript:alert(1)"],
      { encoding: "utf8", timeout: 10000, windowsHide: true }
    );
    assert.notEqual(res2.status, 0, "start-chrome.ps1 must reject dangerous StartUrl scheme");
  });

  it("rejects foreign Origin WebSocket upgrade on live Chrome 159 CDP port with HTTP 403", async () => {
    const wsUrl = new URL(browser.wsUrl);
    const resp = await sendRawUpgrade(TEST_PORTS.G2, wsUrl.pathname, "https://evil.example");
    assert.match(resp, /^HTTP\/1\.1 403\b/, `Expected 403 for foreign Origin on CDP, got: ${resp.slice(0, 120)}`);
  });

  it("enforces fail-closed redaction on sensitive text and HTTP headers", () => {
    const fakeJwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"].join(".");
    const fakeSk = "sk-" + "proj-abcdefghijklmnopqrstuvwxyz123456";
    const fakeGh = "ghp" + "_1234567890abcdefghijklmnopqrstuvwxyz";
    const fakeAws = "AKIA" + "IOSFODNN7EXAMPLE";
    const fakePemBody = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC";
    const fakePem = ["-----BEGIN ", "PRIVATE KEY-----\n", fakePemBody, "\n-----END ", "PRIVATE KEY-----"].join("");

    const rawText = [
      `Authorization: Bearer ${fakeJwt}`,
      `key=${fakeSk}`,
      `gh=${fakeGh}`,
      `aws=${fakeAws}`,
      fakePem,
    ].join("\n");
    const scrubbed = redactSensitiveText(rawText);
    assert.ok(!scrubbed.includes("SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"), "JWT signature leaked");
    assert.ok(!scrubbed.includes(fakeSk), "sk- key leaked");
    assert.ok(!scrubbed.includes(fakeGh), "ghp_ token leaked");
    assert.ok(!scrubbed.includes(fakeAws), "AWS key leaked");
    assert.ok(!scrubbed.includes(fakePemBody), "PEM body leaked");

    const hdrs = redactHeaders({
      Authorization: "Bearer supersecret_token_999",
      Cookie: "sid=secret_session_cookie_abc",
      "Set-Cookie": "sid=secret_session_cookie_xyz; HttpOnly",
      "X-Api-Key": "secret_api_key_value",
      "Content-Type": "application/json",
    });
    const hdrJson = JSON.stringify(hdrs);
    assert.ok(!hdrJson.includes("supersecret_token_999"), "Authorization leaked");
    assert.ok(!hdrJson.includes("secret_session_cookie_abc"), "Cookie leaked");
    assert.ok(!hdrJson.includes("secret_session_cookie_xyz"), "Set-Cookie leaked");
    assert.ok(!hdrJson.includes("secret_api_key_value"), "X-Api-Key leaked");
    assert.equal(hdrs["Content-Type"], "application/json");
  });
});
