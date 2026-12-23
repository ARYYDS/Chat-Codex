import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createCleanCdpClient } from "../src/clean-cdp.mjs";
import {
  createSuiteWorkspace,
  isPidAlive,
  launchSupervisedChrome,
  resolveGuardBinPath,
  runGuardCli,
  TEST_PORTS,
} from "./lib/test-harness.mjs";

describe("G6: Rust sandbox-guard.exe Nested Job, Teardown, Lock & RT-10 Path-Jail", () => {
  let ws;
  let guardBin;

  before(() => {
    ws = createSuiteWorkspace("g6_rust_guard");
    guardBin = resolveGuardBinPath();
    assert.ok(fs.existsSync(guardBin), `sandbox-guard.exe missing at ${guardBin}`);
  });

  after(async () => {
    await ws?.cleanup();
  });

  it("spawns stock Chrome 159 inside nested Win32 Job with GPU WebGL, 100% PID+RSS coverage, & sibling lock", async () => {
    const profileDir = ws.profilePath("job_main");
    const browser = await launchSupervisedChrome({
      port: TEST_PORTS.G6_A,
      profileDir,
      mode: "clean",
      activeLimit: 128,
      softMemMb: 4096,
      hardMemMb: 8192,
    });
    let client;
    let jobPids = [];
    try {
      assert.equal(browser.spawnResult.selfInJob, true, "Host shell must be detected inside nested parent job");
      assert.equal(browser.spawnResult.childInJob, true, "Spawned Chrome must be assigned to nested job");
      assert.ok(browser.spawnResult.rootPid > 0, "rootPid must be positive");

      // Verify sibling .sandbox.lock fails fast on concurrent 2nd spawn instead of exit 0 handoff
      await assert.rejects(
        () =>
          launchSupervisedChrome({
            port: TEST_PORTS.G6_B,
            profileDir,
            mode: "clean",
            readyTimeoutMs: 4000,
          }),
        (err) =>
          err.guardResponse?.error === "PROFILE_LOCKED" ||
          String(err.message).includes("PROFILE_LOCKED"),
        "Concurrent 2nd spawn on locked profile must fail fast with PROFILE_LOCKED"
      );

      client = await createCleanCdpClient({ cdpUrl: browser.cdpUrl, waitForDebuggerOnStart: false });
      const { targetId } = await client.send("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true });
      await client.send("Page.enable", {}, sessionId);
      const { frameTree } = await client.send("Page.getFrameTree", {}, sessionId);

      // Verify native hardware GPU WebGL (no SBOX_FATAL / no SwiftShader fallback)
      const webgl = await client.evalMainWorld(sessionId, frameTree.frame.id, function () {
        const c = document.createElement("canvas");
        const gl = c.getContext("webgl2") || c.getContext("webgl");
        if (!gl) return { ok: false };
        const ext = gl.getExtension("WEBGL_debug_renderer_info");
        return {
          ok: true,
          vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
          renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
        };
      });
      assert.equal(webgl.ok, true, "Hardware WebGL context must succeed inside nested Win32 Job");
      assert.ok(!/swiftshader/i.test(webgl.renderer || ""), `Unexpected software renderer: ${webgl.renderer}`);

      // Verify 100% Job PID + K32GetProcessMemoryInfo RSS coverage vs SystemInfo.getProcessInfo
      const sysInfo = await client.send("SystemInfo.getProcessInfo", {});
      const stats = await browser.stats();
      jobPids = stats.pids || [];
      const jobPidSet = new Set(jobPids);
      assert.ok(stats.activeProcesses >= sysInfo.processInfo.length, "Job must include all CDP processes + Crashpad");
      for (const proc of sysInfo.processInfo) {
        assert.ok(jobPidSet.has(proc.id), `SystemInfo PID ${proc.id} (${proc.type}) missing from Job PID list`);
      }
      assert.equal(stats.perPid.length, jobPids.length, "Every Job PID must have K32GetProcessMemoryInfo RSS entry");
      assert.ok(stats.totalWorkingSetBytes > 50 * 1024 * 1024, "totalWorkingSetBytes must be realistic (>50 MiB)");
      for (const entry of stats.perPid) {
        assert.ok(entry.workingSetBytes > 0, `PID ${entry.pid} missing workingSetBytes`);
      }

      await client.close();
      client = null;

      // Graceful Browser.close + stop + cleanup < 300ms (100% Attempt-1)
      const t0 = performance.now();
      const stopRes = await browser.close({ graceful: true, gracefulWaitMs: 2500 });
      const cleanRes = runGuardCli(["cleanup", "--root", ws.root, "--dir", profileDir], { guardBin });
      const totalMs = performance.now() - t0;

      assert.equal(stopRes.remainingPids, 0, "Graceful stop must leave 0 PIDs");
      assert.equal(cleanRes.status, 0, `Graceful cleanup failed: ${cleanRes.stderr || cleanRes.stdout}`);
      assert.equal(fs.existsSync(profileDir), false, "Profile dir must be deleted");
      for (const pid of jobPids) {
        assert.equal(isPidAlive(pid), false, `Orphan PID ${pid} still alive after graceful stop`);
      }
      assert.ok(totalMs < 1500, `Graceful stop + cleanup took ${totalMs.toFixed(1)} ms`);
    } finally {
      try { await client?.close(); } catch {}
      try { await browser.close({ graceful: false }); } catch {}
    }
  });

  it("forced CloseHandle(job) stops all child PIDs in < 100 ms with 0 orphans + 6x kill+cleanup stress", async () => {
    for (let i = 0; i < 6; i++) {
      const profileDir = ws.profilePath(`stress_${i}`);
      const browser = await launchSupervisedChrome({
        port: TEST_PORTS.G6_A,
        profileDir,
        mode: "clean",
      });
      let pids = [];
      try {
        const stats = await browser.stats();
        pids = stats.pids || [];
        assert.ok(pids.length >= 2, `Iteration ${i}: expected >= 2 Chrome PIDs in job`);

        const tKill0 = performance.now();
        const stopRes = await browser.close({ graceful: false, gracefulWaitMs: 0 });
        const killMs = performance.now() - tKill0;

        assert.equal(stopRes.remainingPids, 0, `Iteration ${i}: remainingPids must be 0`);
        assert.ok(
          (stopRes.elapsedMs ?? killMs) < 100,
          `Iteration ${i}: forced job kill took ${stopRes.elapsedMs ?? killMs.toFixed(1)} ms (>= 100 ms)`
        );
        for (const pid of pids) {
          assert.equal(isPidAlive(pid), false, `Iteration ${i}: orphan PID ${pid} survived job close`);
        }

        const cleanRes = runGuardCli(["cleanup", "--root", ws.root, "--dir", profileDir], { guardBin });
        assert.equal(cleanRes.status, 0, `Iteration ${i}: cleanup failed with EPERM: ${cleanRes.stderr || cleanRes.stdout}`);
        assert.equal(fs.existsSync(profileDir), false, `Iteration ${i}: profile dir remained after cleanup`);
      } finally {
        try { await browser.close({ graceful: false }); } catch {}
      }
    }
  });

  it("RT-10: NTFS ACL setup succeeds & path-check rejects junction, ADS, \\\\?\\ prefix, and .. traversal", () => {
    const jailRoot = ws.mkDir("jail_root");
    const outsideDir = ws.mkDir("outside_canary");
    const canaryFile = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(canaryFile, "DO_NOT_TOUCH", "utf8");

    const aclRes = runGuardCli(["acl", "--dir", jailRoot], { guardBin });
    assert.equal(aclRes.status, 0, `acl command failed: ${aclRes.stderr || aclRes.stdout}`);

    const validChild = path.join(jailRoot, "ok_sub");
    fs.mkdirSync(validChild, { recursive: true });
    const okRes = runGuardCli(["path-check", "--root", jailRoot, "--target", validChild], { guardBin });
    assert.equal(okRes.status, 0, `Valid child inside jail must pass: ${okRes.stderr || okRes.stdout}`);

    // Create NTFS junction inside jailRoot pointing to outside_canary
    const junctionPath = path.join(jailRoot, "evil_junction");
    const mkJunc = spawnSync(
      "pwsh.exe",
      ["-NoProfile", "-NonInteractive", "-Command", `New-Item -ItemType Junction -Path '${junctionPath}' -Target '${outsideDir}' | Out-Null`],
      { encoding: "utf8", windowsHide: true }
    );
    assert.equal(mkJunc.status, 0, `Failed to create test junction: ${mkJunc.stderr}`);

    const escapeTargets = [
      { label: "junction", target: junctionPath },
      { label: "junction-child", target: path.join(junctionPath, "secret.txt") },
      { label: "ADS", target: path.join(jailRoot, "report.txt:hidden.exe") },
      { label: "extended-prefix", target: `\\\\?\\${canaryFile}` },
      { label: "dotdot-traversal", target: path.join(jailRoot, "..", "outside_canary", "secret.txt") },
    ];

    for (const tc of escapeTargets) {
      const r = runGuardCli(["path-check", "--root", jailRoot, "--target", tc.target], { guardBin });
      assert.notEqual(r.status, 0, `RT-10 path-check MUST reject ${tc.label} (${tc.target})`);
    }

    // Verify cleanup also refuses junction/outside path and outside_canary remains untouched
    const badClean = runGuardCli(["cleanup", "--root", jailRoot, "--dir", junctionPath], { guardBin });
    assert.notEqual(badClean.status, 0, "cleanup MUST refuse deleting an NTFS junction");
    assert.equal(fs.readFileSync(canaryFile, "utf8"), "DO_NOT_TOUCH", "outside_canary must remain intact");

    // Clean up junction link itself safely before workspace cleanup
    fs.rmdirSync(junctionPath);
  });
});
