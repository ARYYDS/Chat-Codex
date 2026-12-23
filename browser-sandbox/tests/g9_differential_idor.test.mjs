import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createCleanCdpClient } from "../src/clean-cdp.mjs";
import { startAppSecMockCluster } from "./lib/mock-appsec.mjs";
import { evaluateDifferentialIdor } from "./lib/redblue-oracles.mjs";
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
  await Promise.race([done, sleep(5000)]);
  const { frameTree } = await client.send("Page.getFrameTree", {}, sessionId);
  return { targetId, sessionId, frameId: frameTree.frame.id };
}

async function fetchJsonInTab(client, tab, url, opts = {}) {
  return client.evalMainWorld(tab.sessionId, tab.frameId, async function (u, o) {
    const r = await fetch(u, { credentials: "include", ...o });
    let body = null;
    try { body = await r.json(); } catch {}
    return { status: r.status, body };
  }, [url, opts]);
}

describe("G9 / RT-13: Multi-Profile Isolation, Differential IDOR, Revocation & Idempotency Burst", () => {
  let ws;
  let mock;
  let browserA;
  let browserB;
  let browserC;
  let clientA;
  let clientB;
  let clientC;

  before(async () => {
    ws = createSuiteWorkspace("g9_idor");
    mock = await startAppSecMockCluster(ws.mkDir("certs"));
    [browserA, browserB, browserC] = await Promise.all([
      launchSupervisedChrome({ port: TEST_PORTS.G9_A, profileDir: ws.profilePath("tenant_a"), mode: "clean" }),
      launchSupervisedChrome({ port: TEST_PORTS.G9_B, profileDir: ws.profilePath("tenant_b"), mode: "clean" }),
      launchSupervisedChrome({ port: TEST_PORTS.G9_C, profileDir: ws.profilePath("unauth_c"), mode: "clean" }),
    ]);
    [clientA, clientB, clientC] = await Promise.all([
      createCleanCdpClient({ cdpUrl: browserA.cdpUrl, waitForDebuggerOnStart: false }),
      createCleanCdpClient({ cdpUrl: browserB.cdpUrl, waitForDebuggerOnStart: false }),
      createCleanCdpClient({ cdpUrl: browserC.cdpUrl, waitForDebuggerOnStart: false }),
    ]);
  });

  after(async () => {
    for (const c of [clientA, clientB, clientC]) { try { await c?.close(); } catch {} }
    for (const b of [browserA, browserB, browserC]) { try { await b?.close({ graceful: true }); } catch {} }
    try { await mock?.close(); } catch {}
    await ws?.cleanup();
  });

  it("enforces 0 cross-profile leakage across HttpOnly cookies, localStorage, and IndexedDB", async () => {
    const tabA = await openTab(clientA, `${mock.primaryOrigin}/login?role=admin_A`);
    const tabB = await openTab(clientB, `${mock.primaryOrigin}/login?role=user_B`);
    const tabC = await openTab(clientC, `${mock.primaryOrigin}/whoami`);

    try {
      const readState = async (client, tab) =>
        client.evalMainWorld(tab.sessionId, tab.frameId, async function (origin) {
          if (window.__idbReady) await window.__idbReady;
          const who = await (await fetch(`${origin}/whoami`, { credentials: "include" })).json();
          const ls = localStorage.getItem("token");
          const idb = await new Promise((resolve) => {
            const req = indexedDB.open("tenant_db", 1);
            req.onupgradeneeded = () => {
              if (!req.result.objectStoreNames.contains("kv")) req.result.createObjectStore("kv");
            };
            req.onsuccess = () => {
              try {
                const tx = req.result.transaction("kv", "readonly");
                const g = tx.objectStore("kv").get("secret");
                g.onsuccess = () => resolve(g.result ?? null);
                g.onerror = () => resolve(null);
              } catch { resolve(null); }
            };
            req.onerror = () => resolve(null);
          });
          return { who, ls, idb };
        }, [mock.primaryOrigin]);

      const [stateA, stateB, stateC] = await Promise.all([
        readState(clientA, tabA),
        readState(clientB, tabB),
        readState(clientC, tabC),
      ]);

      assert.equal(stateA.who.role, "admin_A");
      assert.equal(stateA.ls, "TOKEN_admin_A");
      assert.equal(stateA.idb, "IDB_admin_A");

      assert.equal(stateB.who.role, "user_B");
      assert.equal(stateB.ls, "TOKEN_user_B");
      assert.equal(stateB.idb, "IDB_user_B");

      assert.equal(stateC.who.role, null);
      assert.equal(stateC.ls, null);
      assert.equal(stateC.idb, null);

      const cookiesA = (await clientA.send("Storage.getCookies", {})).cookies;
      const cookiesB = (await clientB.send("Storage.getCookies", {})).cookies;
      const cookiesC = (await clientC.send("Storage.getCookies", {})).cookies;
      assert.ok(cookiesA.some((c) => c.name === "session_role" && c.value === "admin_A" && c.httpOnly));
      assert.ok(cookiesB.some((c) => c.name === "session_role" && c.value === "user_B" && c.httpOnly));
      assert.equal(cookiesC.filter((c) => c.name === "session_role").length, 0);
    } finally {
      await clientA.send("Target.closeTarget", { targetId: tabA.targetId }).catch(() => {});
      await clientB.send("Target.closeTarget", { targetId: tabB.targetId }).catch(() => {});
      await clientC.send("Target.closeTarget", { targetId: tabC.targetId }).catch(() => {});
    }
  });

  it("JSON-Schema-diff IDOR oracle flags /api/vuln/doc/101 as HIGH and passes /api/safe/doc/101 (403)", async () => {
    const [tabA, tabB, tabC] = await Promise.all([
      openTab(clientA, `${mock.primaryOrigin}/whoami`),
      openTab(clientB, `${mock.primaryOrigin}/whoami`),
      openTab(clientC, `${mock.primaryOrigin}/whoami`),
    ]);

    try {
      const vulnA = await fetchJsonInTab(clientA, tabA, `${mock.primaryOrigin}/api/vuln/doc/101`);
      const vulnB = await fetchJsonInTab(clientB, tabB, `${mock.primaryOrigin}/api/vuln/doc/101`);
      const vulnC = await fetchJsonInTab(clientC, tabC, `${mock.primaryOrigin}/api/vuln/doc/101`);

      const verdictVulnB = evaluateDifferentialIdor({
        ownerStatus: vulnA.status, ownerBody: vulnA.body,
        replayStatus: vulnB.status, replayBody: vulnB.body,
      });
      assert.equal(verdictVulnB.verdict, "HIGH", `Expected HIGH IDOR on /api/vuln/doc/101, got ${JSON.stringify(verdictVulnB)}`);
      assert.equal(verdictVulnB.category, "BOLA/IDOR");

      const verdictVulnC = evaluateDifferentialIdor({
        ownerStatus: vulnA.status, ownerBody: vulnA.body,
        replayStatus: vulnC.status, replayBody: vulnC.body,
      });
      assert.equal(verdictVulnC.verdict, "PASS");

      const safeA = await fetchJsonInTab(clientA, tabA, `${mock.primaryOrigin}/api/safe/doc/101`);
      const safeB = await fetchJsonInTab(clientB, tabB, `${mock.primaryOrigin}/api/safe/doc/101`);
      assert.equal(safeA.status, 200);
      assert.equal(safeB.status, 403);
      const verdictSafeB = evaluateDifferentialIdor({
        ownerStatus: safeA.status, ownerBody: safeA.body,
        replayStatus: safeB.status, replayBody: safeB.body,
      });
      assert.equal(verdictSafeB.verdict, "PASS");
    } finally {
      await clientA.send("Target.closeTarget", { targetId: tabA.targetId }).catch(() => {});
      await clientB.send("Target.closeTarget", { targetId: tabB.targetId }).catch(() => {});
      await clientC.send("Target.closeTarget", { targetId: tabC.targetId }).catch(() => {});
    }
  });

  it("verifies logout token revocation replay returns 401 and 20x idempotency burst commits <= 1", async () => {
    const tabA = await openTab(clientA, `${mock.primaryOrigin}/whoami`);
    try {
      // 20x concurrent idempotency-key burst inside authentic Chrome Profile A
      const idemKey = `idem-${Date.now()}`;
      const burstResults = await clientA.evalMainWorld(tabA.sessionId, tabA.frameId, async function (origin, key) {
        const reqs = Array.from({ length: 20 }, () =>
          fetch(`${origin}/api/idem`, {
            method: "POST",
            credentials: "include",
            headers: { "Idempotency-Key": key },
          }).then(async (r) => ({ status: r.status, body: await r.json() }))
        );
        return Promise.all(reqs);
      }, [mock.primaryOrigin, idemKey]);

      const committed = burstResults.filter((r) => r.status === 200 && r.body?.committed === true);
      assert.equal(committed.length, 1, `Expected exactly 1 commit in 20x burst, got ${committed.length}`);
      assert.equal(mock.idemCommits.get(idemKey)?.commits, 1);

      // Logout revocation replay: snapshot pre-logout sid, log out, replay from clean context
      const preCookies = (await clientA.send("Storage.getCookies", {})).cookies;
      const sidCookie = preCookies.find((c) => c.name === "sid");
      assert.ok(sidCookie && sidCookie.value, "Profile A must have sid cookie before logout");

      const meBefore = await fetchJsonInTab(clientA, tabA, `${mock.primaryOrigin}/api/me`);
      assert.equal(meBefore.status, 200);

      const logoutRes = await fetchJsonInTab(clientA, tabA, `${mock.primaryOrigin}/api/logout`, { method: "POST" });
      assert.equal(logoutRes.status, 200);

      // Replay stolen pre-logout cookie via direct HTTP (simulating clean Profile C replay)
      const replayRes = await fetch(`${mock.primaryOrigin}/api/me`, {
        headers: { Cookie: `sid=${sidCookie.value}` },
      });
      assert.ok(
        replayRes.status === 401 || replayRes.status === 403,
        `Revoked session cookie replay must return 401/403, got ${replayRes.status}`
      );
    } finally {
      await clientA.send("Target.closeTarget", { targetId: tabA.targetId }).catch(() => {});
    }
  });
});
