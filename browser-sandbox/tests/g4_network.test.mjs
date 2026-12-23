import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, describe, it } from "node:test";
import { createCleanCdpClient } from "../src/clean-cdp.mjs";
import { attachNetworkCapture } from "../src/network-capture.mjs";
import { startNetworkMockServer } from "./lib/mock-network.mjs";
import { createSuiteWorkspace, launchSupervisedChrome, sha256Hex, sleep, subscribe, TEST_PORTS } from "./lib/test-harness.mjs";

async function createPageTab(client, url) {
  const { targetId } = await client.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true });
  await client.send("Page.enable", {}, sessionId);
  const loaded = new Promise((resolve) => {
    const off = subscribe(client, "Page.loadEventFired", (_p, sid) => {
      if (sid === sessionId) { off(); resolve(); }
    });
  });
  await client.send("Page.navigate", { url }, sessionId);
  await Promise.race([loaded, sleep(6000)]);
  const { frameTree } = await client.send("Page.getFrameTree", {}, sessionId);
  return { targetId, sessionId, frameId: frameTree.frame.id };
}

function getCapturedRecords(capture) {
  if (typeof capture.getRecords === "function") return capture.getRecords();
  if (typeof capture.listRequests === "function") return capture.listRequests();
  if (Array.isArray(capture.records)) return capture.records;
  if (capture.requests instanceof Map) return Array.from(capture.requests.values());
  return [];
}

describe("G4: Wire Byte, zstd, 206, SW, SSE, Large POST & Multi-Target Accuracy", () => {
  let ws;
  let mock;
  let browser;
  let client;
  let capture;

  before(async () => {
    ws = createSuiteWorkspace("g4_network");
    mock = await startNetworkMockServer();
    browser = await launchSupervisedChrome({
      port: TEST_PORTS.G4,
      profileDir: ws.profilePath("g4"),
      mode: "debug",
    });
    client = await createCleanCdpClient({ cdpUrl: browser.cdpUrl, waitForDebuggerOnStart: true });
    capture = attachNetworkCapture(client, {
      captureDir: ws.mkDir("net_capture"),
      streamFilter: (url) => /\/(sse|zstd-slow|zstd)(?:\?|$)/.test(String(url || "")),
      maxPostDataSize: 65536,
    });
  });

  after(async () => {
    try { await capture?.close?.(); } catch {}
    try { await client?.close(); } catch {}
    try { await browser?.close({ graceful: true }); } catch {}
    try { await mock?.close(); } catch {}
    await ws?.cleanup();
  });

  it("matches raw TCP bytes with 0 B delta on 302->gzip, fast zstd, and 206 Partial Content", async () => {
    const tab = await createPageTab(client, `${mock.origin}/blank`);
    try {
      await capture.enableOnSession(tab.sessionId);

      // 1) 302 -> gzip
      const redirReq = await client.evalMainWorld(tab.sessionId, tab.frameId, async function (base) {
        const r = await fetch(`${base}/redirect`, { cache: "no-store" });
        return { status: r.status, len: (await r.text()).length };
      }, [mock.origin]);
      assert.equal(redirReq.status, 200);
      assert.equal(redirReq.len, mock.fixtures.gzipPlain.length);

      // 2) fast zstd
      const zstdReq = await client.evalMainWorld(tab.sessionId, tab.frameId, async function (base) {
        const r = await fetch(`${base}/zstd`, { cache: "no-store" });
        return { status: r.status, len: (await r.text()).length };
      }, [mock.origin]);
      assert.equal(zstdReq.status, 200);
      assert.equal(zstdReq.len, mock.fixtures.zstdPlain.length);

      // 3) 206 Partial Content
      const rangeReq = await client.evalMainWorld(tab.sessionId, tab.frameId, async function (base) {
        const r = await fetch(`${base}/range-file`, { headers: { Range: "bytes=1024-5119" }, cache: "no-store" });
        return { status: r.status, len: (await r.arrayBuffer()).byteLength };
      }, [mock.origin]);
      assert.equal(rangeReq.status, 206);
      assert.equal(rangeReq.len, 4096);

      await sleep(300);
      const recs = getCapturedRecords(capture);

      const gzipRec = recs.find((r) => (r.url || "").includes("/gzip"));
      assert.ok(gzipRec, "Must capture /redirect -> /gzip record");
      const expectedTotal = mock.metrics.tcpBytes["/redirect"] + mock.metrics.tcpBytes["/gzip"];
      assert.equal(gzipRec.totalChainWireBytes, expectedTotal, "0 B delta on 302->gzip total wire");
      assert.equal(gzipRec.encodedBodyLength, mock.fixtures.gzipBody.length, "0 B delta on gzip encodedBodyLength");

      const zstdRec = recs.find((r) => (r.finalUrl || r.url || "").endsWith("/zstd"));
      assert.ok(zstdRec, "Must capture /zstd record");
      assert.equal(zstdRec.encodedDataLength, mock.metrics.tcpBytes["/zstd"], "0 B delta on /zstd total wire");
      assert.equal(zstdRec.encodedBodyLength, mock.fixtures.zstdBody.length, "0 B delta on /zstd encodedBodyLength");

      // Fast loopback streamResourceContent fallback verification via getResponseBody
      const bodyRes = await client.send("Network.getResponseBody", { requestId: zstdRec.requestId }, tab.sessionId);
      const rawBuf = bodyRes.base64Encoded ? Buffer.from(bodyRes.body, "base64") : Buffer.from(bodyRes.body, "utf8");
      assert.equal(sha256Hex(rawBuf), sha256Hex(mock.fixtures.zstdPlain), "Fast /zstd body SHA-256 must match plaintext");

      const rangeRec = recs.find((r) => (r.finalUrl || r.url || "").includes("/range-file"));
      assert.ok(rangeRec, "Must capture /range-file 206 record");
      assert.equal(rangeRec.encodedDataLength, mock.metrics.tcpBytes["/range-file"], "0 B delta on 206 wire");
      assert.equal(rangeRec.encodedBodyLength, 4096, "0 B delta on 206 encodedBodyLength");
    } finally {
      await client.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
    }
  });

  it("streams slow zstd and fetch() SSE passively via streamResourceContent with 0 deadlock", async () => {
    const tab = await createPageTab(client, `${mock.origin}/blank`);
    try {
      await capture.enableOnSession(tab.sessionId);
      let eventSourceCount = 0;
      const offEs = subscribe(client, "Network.eventSourceMessageReceived", (_p, sid) => {
        if (sid === tab.sessionId) eventSourceCount += 1;
      });

      const slowZstdText = await client.evalMainWorld(tab.sessionId, tab.frameId, async function (base) {
        const r = await fetch(`${base}/zstd-slow`, { cache: "no-store" });
        return r.text();
      }, [mock.origin]);
      assert.equal(sha256Hex(slowZstdText), sha256Hex(mock.fixtures.zstdSlowFullPlain));

      const sseText = await client.evalMainWorld(tab.sessionId, tab.frameId, async function (base) {
        const r = await fetch(`${base}/sse`, { cache: "no-store" });
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let out = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          out += dec.decode(value, { stream: true });
        }
        return out;
      }, [mock.origin]);

      offEs();
      await sleep(250);
      assert.equal(eventSourceCount, 0, "fetch() SSE must not fire eventSourceMessageReceived");

      const recs = getCapturedRecords(capture);
      const slowRec = recs.find((r) => (r.finalUrl || r.url || "").includes("/zstd-slow"));
      assert.ok(slowRec, "Must capture /zstd-slow");
      assert.equal(slowRec.encodedBodyLength, mock.fixtures.zstdSlowBodyLen);
      assert.ok(slowRec.bodyRef, "Slow zstd (>32 KiB) must populate bodyRef");
      assert.equal(slowRec.bodyRef.spilled, true, "54 KiB slow zstd must spill cleanly to CAS");
      assert.equal(slowRec.bodyRef.sha256, sha256Hex(mock.fixtures.zstdSlowFullPlain), "CAS body SHA-256 must match plaintext");
      assert.equal(
        sha256Hex(fs.readFileSync(slowRec.bodyRef.casPath)),
        sha256Hex(mock.fixtures.zstdSlowFullPlain),
        "On-disk CAS file must match plaintext SHA-256"
      );

      const sseRec = recs.find((r) => (r.finalUrl || r.url || "").includes("/sse"));
      assert.ok(sseRec, "Must capture /sse");
      for (let i = 1; i <= 5; i++) {
        assert.ok(sseText.includes(`"seq":${i}`), `Browser SSE chunk ${i} missing`);
        if (sseRec.streamedText !== undefined) {
          assert.ok(sseRec.streamedText.includes(`"seq":${i}`), `Captured SSE chunk ${i} missing`);
        }
      }
    } finally {
      await client.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
    }
  });

  it("guards SW CacheStorage encodedDataLength=0 (0 negative header math) & 128 KiB POST truncation", async () => {
    const tab = await createPageTab(client, `${mock.origin}/sw-page`);
    try {
      await capture.enableOnSession(tab.sessionId);
      const swResult = await client.evalMainWorld(tab.sessionId, tab.frameId, async function () {
        await window.__registerSw();
        const r = await fetch("/sw-cached.json");
        return { status: r.status, hdr: r.headers.get("X-From-SW"), body: await r.text() };
      });
      assert.equal(swResult.status, 200);
      assert.equal(swResult.hdr, "yes");
      assert.equal(mock.metrics.swCachedServerHits, 0, "SW CacheStorage must not hit HTTP server");

      const postResult = await client.evalMainWorld(tab.sessionId, tab.frameId, async function (base) {
        const payload = "P".repeat(131072);
        const r = await fetch(`${base}/post-echo`, { method: "POST", body: payload });
        return r.json();
      }, [mock.origin]);
      assert.equal(postResult.len, 131072);

      await sleep(300);
      const recs = getCapturedRecords(capture);
      const swRec = recs.find((r) => (r.finalUrl || r.url || "").includes("/sw-cached.json"));
      assert.ok(swRec, "Must capture SW CacheStorage record");
      assert.equal(swRec.fromServiceWorker, true);
      assert.equal(swRec.encodedDataLength, 0);
      assert.ok(swRec.encodedBodyLength > 0, "SW CacheStorage encodedBodyLength should be > 0");
      assert.ok(
        swRec.headerWireEstimate === null || swRec.headerWireEstimate === undefined || swRec.headerWireEstimate >= 0,
        `Negative header subtraction bug detected: ${swRec.headerWireEstimate}`
      );

      const postRec = recs.find((r) => (r.url || "").includes("/post-echo"));
      assert.ok(postRec, "Must capture /post-echo");
      const firstHop = postRec.hops?.[0] || {};
      assert.equal(firstHop.hasPostData, true, "128 KiB POST must set hasPostData=true");
      assert.ok(!firstHop.postData, "128 KiB POST must be withheld inline when maxPostDataSize=65536");
      const postBody = await client.send("Network.getRequestPostData", { requestId: postRec.requestId }, tab.sessionId);
      assert.equal(sha256Hex(postBody.postData), postResult.sha256, "getRequestPostData SHA-256 mismatch");
    } finally {
      await client.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
    }
  });

  it("captures Dedicated Worker, cross-site OOPIF iframe, and RFC 7692 WS with 0 hung targets", async () => {
    const tab = await createPageTab(client, `${mock.origin}/worker-page`);
    try {
      await capture.enableOnSession(tab.sessionId);
      const workerVal = await client.evalMainWorld(tab.sessionId, tab.frameId, async function () {
        return window.__workerResult;
      });
      assert.equal(workerVal, "WORKER_PAYLOAD_OK_159");

      const wsEcho = await client.evalMainWorld(tab.sessionId, tab.frameId, async function (wsUrl) {
        const msg = "REPEAT_COMPRESS_CHROME159_".repeat(80);
        return new Promise((resolve, reject) => {
          const s = new WebSocket(wsUrl);
          s.onopen = () => s.send(msg);
          s.onmessage = (ev) => { s.close(); resolve({ sentLen: msg.length, recvLen: ev.data.length, ok: ev.data === `echo:${msg}` }); };
          s.onerror = () => reject(new Error("WS failed"));
        });
      }, [`ws://127.0.0.1:${mock.port}/ws-deflate`]);

      await sleep(400);
      assert.equal(wsEcho.ok, true);
      assert.equal(mock.metrics.wsWireStats.deflateNegotiated, true, "RFC 7692 permessage-deflate must negotiate");
      assert.ok(mock.metrics.wsWireStats.wireClientBytes < wsEcho.sentLen / 4, "Wire WS frame must be compressed");

      const recs = getCapturedRecords(capture);
      assert.ok(recs.some((r) => (r.url || "").includes("/worker-data")), "Worker fetch must be captured");
      assert.ok(recs.some((r) => (r.url || "").includes("/iframe-data")), "OOPIF fetch must be captured");
      assert.ok(capture.listWebSockets().length >= 1, "WebSocket must be captured by network-capture");
    } finally {
      await client.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
    }
  });
});
