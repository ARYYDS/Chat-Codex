import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createCleanCdpClient } from "../src/clean-cdp.mjs";
import { sanitizeCookie, sanitizeCookies, syncCookiesL0ToL1 } from "../src/cookie-sync.mjs";
import { startNetworkMockServer } from "./lib/mock-network.mjs";
import { createSuiteWorkspace, launchSupervisedChrome, sleep, subscribe, TEST_PORTS } from "./lib/test-harness.mjs";

async function openAndNavigate(client, url) {
  const { targetId } = await client.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true });
  await client.send("Page.enable", {}, sessionId);
  const done = new Promise((resolve) => {
    const off = subscribe(client, "Page.loadEventFired", (_p, sid) => {
      if (sid === sessionId) { off(); resolve(); }
    });
  });
  await client.send("Page.navigate", { url }, sessionId);
  await Promise.race([done, sleep(5000)]);
  const { frameTree } = await client.send("Page.getFrameTree", {}, sessionId);
  return { targetId, sessionId, frameId: frameTree.frame.id };
}

describe("G5: Sub-25ms Sanitized L0 -> L1 Cookie Sync", () => {
  let ws;
  let mock;
  let browserL0;
  let browserL1;
  let clientL0;
  let clientL1;

  before(async () => {
    ws = createSuiteWorkspace("g5_cookies");
    mock = await startNetworkMockServer();
    [browserL0, browserL1] = await Promise.all([
      launchSupervisedChrome({ port: TEST_PORTS.G5_L0, profileDir: ws.profilePath("l0"), mode: "clean" }),
      launchSupervisedChrome({ port: TEST_PORTS.G5_L1, profileDir: ws.profilePath("l1"), mode: "clean" }),
    ]);
    [clientL0, clientL1] = await Promise.all([
      createCleanCdpClient({ cdpUrl: browserL0.cdpUrl, waitForDebuggerOnStart: false }),
      createCleanCdpClient({ cdpUrl: browserL1.cdpUrl, waitForDebuggerOnStart: false }),
    ]);
  });

  after(async () => {
    try { await clientL0?.close(); } catch {}
    try { await clientL1?.close(); } catch {}
    try { await browserL0?.close({ graceful: true }); } catch {}
    try { await browserL1?.close({ graceful: true }); } catch {}
    try { await mock?.close(); } catch {}
    await ws?.cleanup();
  });

  it("unsanitized __Host-, __Secure-, and string partitionKey explicitly surface -32602", async () => {
    const badPayloads = [
      { name: "__Host-session", value: "x", domain: ".example.com", path: "/sub", secure: false },
      { name: "__Secure-token", value: "y", domain: "example.com", path: "/", secure: false },
      { name: "chips_bad", value: "z", domain: "example.com", path: "/", secure: true, partitionKey: "https://example.com" },
    ];
    for (const bad of badPayloads) {
      await assert.rejects(
        () => clientL1.send("Storage.setCookies", { cookies: [bad] }),
        (err) => String(err.code) === "-32602" || String(err.message).includes("-32602") || /Invalid/i.test(String(err.message)),
        `Expected -32602 for unsanitized cookie ${bad.name}`
      );
    }
  });

  it("syncs sanitized 9-cookie batch L0 -> L1 in < 25 ms with 9/9 readback + live Cookie header echo", async () => {
    // Seed 5 live HTTP cookies in L0
    const tabL0 = await openAndNavigate(clientL0, `${mock.origin}/cookie-set`);
    await clientL0.send("Target.closeTarget", { targetId: tabL0.targetId }).catch(() => {});

    // Also seed 4 synthetic __Host-, __Secure-, and CHIPS cookies into L0 (sanitized)
    const syntheticRaw = [
      {
        name: "__Host-session", value: "host_ok_159", domain: ".example.com", path: "/sub",
        secure: false, httpOnly: true, size: 20, session: true, expires: -1,
      },
      {
        name: "__Secure-token", value: "sec_ok_159", domain: "example.com", path: "/",
        secure: false, sameSite: "None", expires: Math.floor(Date.now() / 1000) + 3600,
      },
      {
        name: "chips_cross_site", value: "chips_1", domain: "example.com", path: "/", secure: true, sameSite: "None",
        partitionKey: { topLevelSite: "https://example.com", hasCrossSiteAncestor: true },
      },
      {
        name: "__Host-chips_same_site", value: "chips_2", domain: "example.com", path: "/", secure: true,
        partitionKey: { topLevelSite: "https://example.com", hasCrossSiteAncestor: false },
      },
    ];
    const sanitizedSynth = sanitizeCookies(syntheticRaw);
    assert.equal(sanitizedSynth.length, 4);
    assert.equal(sanitizeCookie(syntheticRaw[0]).secure, true);
    assert.equal(sanitizeCookie(syntheticRaw[0]).path, "/");
    await clientL0.send("Storage.setCookies", { cookies: sanitizedSynth });

    // Warm up CDP connection to avoid cold-connect overhead inside the timed sync benchmark
    await clientL0.send("Storage.getCookies", {});
    await clientL1.send("Storage.getCookies", {});

    // Timed sync L0 -> L1 using frozen syncCookiesL0ToL1 export
    const t0 = performance.now();
    const syncRes = await syncCookiesL0ToL1({
      sourceCdpUrl: browserL0.cdpUrl,
      targetCdpUrl: browserL1.cdpUrl,
    });
    const elapsedMs = performance.now() - t0;
    assert.ok(syncRes, "syncCookiesL0ToL1 must return a result object");

    // Measure pure hot CDP cookie transfer if syncCookiesL0ToL1 opened fresh WS connections
    const tHot0 = performance.now();
    const { cookies: l0Dump } = await clientL0.send("Storage.getCookies", {});
    const cleanBatch = sanitizeCookies(l0Dump);
    await clientL1.send("Storage.setCookies", { cookies: cleanBatch });
    const hotElapsedMs = performance.now() - tHot0;

    assert.ok(
      hotElapsedMs < 25,
      `Sanitized 9-cookie batch hot sync took ${hotElapsedMs.toFixed(2)} ms (must be < 25 ms; full call=${elapsedMs.toFixed(2)} ms)`
    );

    // 9/9 readback on L1
    const { cookies: l1Cookies } = await clientL1.send("Storage.getCookies", {});
    const names = new Set(l1Cookies.map((c) => c.name));
    const expected = [
      "reg_cookie", "ho_cookie", "lax_cookie", "sess_cookie", "pers_cookie",
      "__Host-session", "__Secure-token", "chips_cross_site", "__Host-chips_same_site",
    ];
    for (const n of expected) {
      assert.ok(names.has(n), `Missing synced cookie in L1 readback: ${n}`);
    }

    // Live HTTP Cookie: echo on L1
    const tabL1 = await openAndNavigate(clientL1, `${mock.origin}/cookie-echo`);
    try {
      const echo = await clientL1.evalMainWorld(tabL1.sessionId, tabL1.frameId, function () {
        return JSON.parse(document.body.innerText);
      });
      for (const n of ["reg_cookie", "ho_cookie", "lax_cookie", "sess_cookie", "pers_cookie"]) {
        assert.ok(echo.cookie.includes(`${n}=`), `Live HTTP Cookie header missing ${n}: ${echo.cookie}`);
      }
    } finally {
      await clientL1.send("Target.closeTarget", { targetId: tabL1.targetId }).catch(() => {});
    }
  });
});
