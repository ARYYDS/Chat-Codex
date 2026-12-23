import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import zlib from "node:zlib";
import { createCleanCdpClient } from "../src/clean-cdp.mjs";
import { attachNetworkCapture } from "../src/network-capture.mjs";
import { startNetworkMockServer } from "./lib/mock-network.mjs";
import { createSuiteWorkspace, launchSupervisedChrome, sleep, subscribe, TEST_PORTS } from "./lib/test-harness.mjs";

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

describe("G7: Perf Tracing, Rule Throttling, JS/CSS Coverage, NDJSON NetLog & 10k-Hop Backpressure", () => {
  let ws;
  let mock;
  let browser;
  let client;

  before(async () => {
    ws = createSuiteWorkspace("g7_perf_netlog");
    mock = await startNetworkMockServer();
    browser = await launchSupervisedChrome({
      port: TEST_PORTS.G7_PERF,
      profileDir: ws.profilePath("perf"),
      mode: "debug",
    });
    client = await createCleanCdpClient({ cdpUrl: browser.cdpUrl, waitForDebuggerOnStart: false });
  });

  after(async () => {
    try { await client?.close(); } catch {}
    try { await browser?.close({ graceful: true }); } catch {}
    try { await mock?.close(); } catch {}
    await ws?.cleanup();
  });

  it("captures gzip Tracing.start stream with dataLossOccurred === false and valid JSON", async () => {
    const completePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Tracing.tracingComplete timeout")), 10000);
      const off = subscribe(client, "Tracing.tracingComplete", (params) => {
        clearTimeout(timer);
        off();
        resolve(params);
      });
    });

    await client.send("Tracing.start", {
      transferMode: "ReturnAsStream",
      streamCompression: "gzip",
      traceConfig: { includedCategories: ["devtools.timeline", "v8.execute", "loading"] },
    });

    const tab = await openTab(client, `${mock.origin}/coverage`);
    await sleep(150);
    await client.send("Tracing.end", {});
    const done = await completePromise;
    await client.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});

    assert.equal(done.dataLossOccurred, false, "Tracing must have dataLossOccurred === false");
    assert.ok(done.stream, "Tracing must return IO stream handle");

    const chunks = [];
    while (true) {
      const part = await client.send("IO.read", { handle: done.stream, size: 262144 });
      if (part.data) {
        chunks.push(part.base64Encoded ? Buffer.from(part.data, "base64") : Buffer.from(part.data, "utf8"));
      }
      if (part.eof) break;
    }
    await client.send("IO.close", { handle: done.stream }).catch(() => {});

    const jsonStr = zlib.gunzipSync(Buffer.concat(chunks)).toString("utf8");
    const parsed = JSON.parse(jsonStr);
    assert.ok(Array.isArray(parsed.traceEvents) && parsed.traceEvents.length > 0, "Trace must contain traceEvents");
  });

  it("applies Network.emulateNetworkConditionsByRule within ±15% of theoretical RTT", async () => {
    const tab = await openTab(client, `${mock.origin}/blank`);
    try {
      await client.send("Network.enable", {}, tab.sessionId);

      // Warm up loopback fetch
      const baselineMs = await client.evalMainWorld(tab.sessionId, tab.frameId, async function (base) {
        const t0 = performance.now();
        await (await fetch(`${base}/throttled`, { cache: "no-store" })).arrayBuffer();
        return performance.now() - t0;
      }, [mock.origin]);
      assert.ok(baselineMs < 200, `Unthrottled baseline too slow: ${baselineMs.toFixed(1)} ms`);

      // Apply 250ms latency + 32768 B/s -> 24576 B theoretical = 250 + 750 = 1000 ms
      const ruleRes = await client.send("Network.emulateNetworkConditionsByRule", {
        offline: false,
        matchedNetworkConditions: [
          {
            urlPattern: `${mock.origin}/throttled*`,
            latency: 250,
            downloadThroughput: 32768,
            uploadThroughput: 32768,
          },
        ],
      }, tab.sessionId);
      assert.ok(Array.isArray(ruleRes.ruleIds) && ruleRes.ruleIds.length === 1);

      const throttledMs = await client.evalMainWorld(tab.sessionId, tab.frameId, async function (base) {
        const t0 = performance.now();
        await (await fetch(`${base}/throttled`, { cache: "no-store" })).arrayBuffer();
        return performance.now() - t0;
      }, [mock.origin]);

      await client.send("Network.emulateNetworkConditionsByRule", {
        offline: false,
        matchedNetworkConditions: [],
      }, tab.sessionId);

      assert.ok(
        throttledMs >= 850 && throttledMs <= 1150,
        `Throttled 24 KiB fetch took ${throttledMs.toFixed(1)} ms (expected 1000 ms ±15%: 850..1150 ms)`
      );
    } finally {
      await client.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
    }
  });

  it("collects separate JS (Profiler) and CSS rule usage coverage accurately", async () => {
    // 1. JS Coverage pass
    const jsTab = await openTab(client, `${mock.origin}/blank`);
    try {
      await client.send("Profiler.enable", {}, jsTab.sessionId);
      await client.send("Profiler.startPreciseCoverage", { callCount: true, detailed: true }, jsTab.sessionId);
      const loaded = new Promise((r) => {
        const off = subscribe(client, "Page.loadEventFired", (_p, sid) => { if (sid === jsTab.sessionId) { off(); r(); } });
      });
      await client.send("Page.navigate", { url: `${mock.origin}/coverage` }, jsTab.sessionId);
      await Promise.race([loaded, sleep(5000)]);
      const { result } = await client.send("Profiler.takePreciseCoverage", {}, jsTab.sessionId);
      await client.send("Profiler.stopPreciseCoverage", {}, jsTab.sessionId);

      const covScript = result.find((s) => (s.url || "").includes("/coverage.js"));
      assert.ok(covScript, "JS coverage must include /coverage.js");
      const usedFn = covScript.functions.find((f) => f.functionName === "usedWork");
      const unusedFn = covScript.functions.find((f) => f.functionName === "unusedDeadBranch");
      assert.ok(usedFn && usedFn.ranges.some((r) => r.count >= 1), "usedWork must report count >= 1");
      assert.ok(unusedFn && unusedFn.ranges.every((r) => r.count === 0), "unusedDeadBranch must report count === 0");
    } finally {
      await client.send("Target.closeTarget", { targetId: jsTab.targetId }).catch(() => {});
    }

    // 2. CSS Coverage pass
    const cssTab = await openTab(client, `${mock.origin}/blank`);
    try {
      await client.send("DOM.enable", {}, cssTab.sessionId);
      await client.send("CSS.enable", {}, cssTab.sessionId);
      await client.send("CSS.startRuleUsageTracking", {}, cssTab.sessionId);
      const loaded = new Promise((r) => {
        const off = subscribe(client, "Page.loadEventFired", (_p, sid) => { if (sid === cssTab.sessionId) { off(); r(); } });
      });
      await client.send("Page.navigate", { url: `${mock.origin}/coverage` }, cssTab.sessionId);
      await Promise.race([loaded, sleep(5000)]);
      const { coverage } = await client.send("CSS.takeCoverageDelta", {}, cssTab.sessionId);
      await client.send("CSS.stopRuleUsageTracking", {}, cssTab.sessionId);
      assert.ok(coverage.some((r) => r.used === true), "CSS coverage must report used rules");
    } finally {
      await client.send("Target.closeTarget", { targetId: cssTab.targetId }).catch(() => {});
    }
  });

  it("produces 100% valid NDJSON lines with --net-log-file-format=ndjson", async () => {
    const netLogPath = path.join(ws.root, "forensic_netlog.ndjson");
    const nlBrowser = await launchSupervisedChrome({
      port: TEST_PORTS.G7_NETLOG,
      profileDir: ws.profilePath("netlog"),
      mode: "forensic",
      extraArgs: [
        `--log-net-log=${netLogPath}`,
        "--net-log-capture-mode=Default",
        "--net-log-max-size-mb=5",
        "--net-log-duration=3",
        "--net-log-file-format=ndjson",
      ],
    });
    let nlClient;
    try {
      nlClient = await createCleanCdpClient({ cdpUrl: nlBrowser.cdpUrl, waitForDebuggerOnStart: false });
      const tab = await openTab(nlClient, `${mock.origin}/blank`);
      await sleep(300);
      await nlClient.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
    } finally {
      try { await nlClient?.close(); } catch {}
      try { await nlBrowser.close({ graceful: true }); } catch {}
    }

    assert.ok(fs.existsSync(netLogPath), `NetLog file missing: ${netLogPath}`);
    const lines = fs.readFileSync(netLogPath, "utf8").split(/\r?\n/).filter((l) => l.trim().length > 0);
    assert.ok(lines.length > 10, `Expected > 10 NDJSON lines, got ${lines.length}`);
    let hasConstants = false;
    let hasEvent = false;
    for (let i = 0; i < lines.length; i++) {
      const obj = JSON.parse(lines[i]);
      if (obj.type === "constants") hasConstants = true;
      if (obj.type === "event") hasEvent = true;
    }
    assert.equal(hasConstants, true, "NDJSON NetLog must contain constants record");
    assert.equal(hasEvent, true, "NDJSON NetLog must contain event records");
  });

  it("handles 10,000-hop synthetic Zstd NDJSON pipeline with < 150 MB RSS delta & backpressure", async () => {
    const capDir = ws.mkDir("hops_10k");
    const cap = attachNetworkCapture(null, { captureDir: capDir, autoAttach: false });
    const rssBefore = process.memoryUsage().rss;

    const payloadPad = "x".repeat(256);
    for (let i = 0; i < 10_000; i++) {
      await cap.ingestRecord({
        hop: i,
        requestId: `req-${i}`,
        url: `http://127.0.0.1/item/${i}?token=sk-test1234567890abcdef`,
        encodedDataLength: 512 + (i % 128),
        encodedBodyLength: 320,
        body: payloadPad,
      });
    }
    await cap.flush();
    const stats = cap.getStats();
    await cap.close();

    const rssAfter = process.memoryUsage().rss;
    const rssDeltaMb = (rssAfter - rssBefore) / (1024 * 1024);
    assert.ok(rssDeltaMb < 150, `10k-hop Zstd pipeline RSS delta too high: ${rssDeltaMb.toFixed(1)} MB`);
    assert.equal(stats.totalCaptured, 10_000);
    assert.ok(stats.ringSize <= 3000, `Ring buffer must stay bounded <= 3000, got ${stats.ringSize}`);

    const decompressed = zlib.zstdDecompressSync(fs.readFileSync(stats.ndjsonPath)).toString("utf8");
    const outLines = decompressed.trim().split("\n");
    assert.equal(outLines.length, 10_000, "All 10,000 synthetic hops must survive Zstd roundtrip");
    assert.ok(!decompressed.includes("sk-test1234567890abcdef"), "Query secret must be redacted in Zstd NDJSON");
  });
});
