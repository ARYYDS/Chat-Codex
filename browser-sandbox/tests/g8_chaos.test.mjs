import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createCleanCdpClient } from "../src/clean-cdp.mjs";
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
  await Promise.race([done, sleep(5000)]);
  const { frameTree } = await client.send("Page.getFrameTree", {}, sessionId);
  return { targetId, sessionId, frameId: frameTree.frame.id };
}

describe("G8: Chaos, Frozen Renderer, Error.cause Cycle, frameId Map, Input & Screenshot Guard", () => {
  let ws;
  let mock;
  let browser;
  let client;

  before(async () => {
    ws = createSuiteWorkspace("g8_chaos");
    mock = await startNetworkMockServer();
    browser = await launchSupervisedChrome({
      port: TEST_PORTS.G8,
      profileDir: ws.profilePath("g8"),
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

  it("isolates frozen while(true){} tab timeout (~1.2s) while sibling tabs stay < 50 ms & recovers via closeTarget", async () => {
    const tabA = await openTab(client, `${mock.origin}/frozen`);
    const tabB = await openTab(client, `${mock.secondaryOrigin}/sibling`);
    const tabC = await openTab(client, `${mock.origin}/sibling`);

    try {
      // Lock Tab A's main thread synchronously with a short command timeout
      await assert.rejects(
        () => client.send("Runtime.evaluate", { expression: "while (true) {}" }, { sessionId: tabA.sessionId, timeoutMs: 1200 }),
        /timeout|timed out/i
      );

      // Second command on frozen Tab A must time out cleanly (~1.2s) without deadlocking client
      const tFrozen0 = performance.now();
      await assert.rejects(
        () => client.send("Runtime.evaluate", { expression: "1 + 1", returnByValue: true }, { sessionId: tabA.sessionId, timeoutMs: 1200 }),
        /timeout|timed out/i
      );
      const frozenElapsed = performance.now() - tFrozen0;
      assert.ok(frozenElapsed >= 1000 && frozenElapsed < 3500, `Frozen timeout elapsed ${frozenElapsed.toFixed(1)} ms`);

      // Cross-site sibling Tab B stays < 50 ms responsive
      const tB0 = performance.now();
      const valB = await client.evalMainWorld(tabB.sessionId, tabB.frameId, function () { return 2 + 2; });
      const msB = performance.now() - tB0;
      assert.equal(valB, 4);
      assert.ok(msB < 50, `Cross-site sibling Tab B stalled: ${msB.toFixed(1)} ms`);

      // Independent same-origin sibling Tab C stays < 50 ms responsive
      const tC0 = performance.now();
      const valC = await client.evalMainWorld(tabC.sessionId, tabC.frameId, function () { return 3 + 3; });
      const msC = performance.now() - tC0;
      assert.equal(valC, 6);
      assert.ok(msC < 50, `Same-origin sibling Tab C stalled: ${msC.toFixed(1)} ms`);

      // Recover by closing frozen Tab A from browser target
      const closeRes = await client.send("Target.closeTarget", { targetId: tabA.targetId });
      assert.equal(closeRes.success, true, "Target.closeTarget must kill frozen tab cleanly");

      const valC2 = await client.evalMainWorld(tabC.sessionId, tabC.frameId, function () { return 4 + 4; });
      assert.equal(valC2, 8);
      const ver = await client.send("Browser.getVersion", {});
      assert.ok(ver.product, "Browser.getVersion must remain healthy");
    } finally {
      await client.send("Target.closeTarget", { targetId: tabA.targetId }).catch(() => {});
      await client.send("Target.closeTarget", { targetId: tabB.targetId }).catch(() => {});
      await client.send("Target.closeTarget", { targetId: tabC.targetId }).catch(() => {});
    }
  });

  it("caps self-referencing e.cause = e RemoteObject inspection at depth <= 8 (no queue poison #3337)", async () => {
    const tab = await openTab(client, `${mock.origin}/blank`);
    try {
      const created = await client.send("Runtime.evaluate", {
        expression: "(() => { const e = new Error('cyclic-err'); e.cause = e; return e; })()",
        returnByValue: false,
      }, tab.sessionId);
      const objectId = created.result?.objectId;
      assert.ok(objectId, "Expected RemoteObject objectId for cyclic Error");

      const inspected = await client.inspectRemoteObject(tab.sessionId, objectId, { maxDepth: 8 });
      assert.ok(inspected && typeof inspected === "object", "inspectRemoteObject must return bounded object");
      const jsonStr = JSON.stringify(inspected);
      assert.ok(jsonStr.includes("[MaxDepth:8]") || jsonStr.includes("[CircularObjectId]"), `Expected depth/cycle sentinel in ${jsonStr}`);

      // Also verify local JS safeInspectError handles cyclic Error.cause cleanly
      const localErr = new Error("local-cycle");
      localErr.cause = localErr;
      const localSummary = client.safeInspectError(localErr, { maxDepth: 8 });
      assert.ok(localSummary && localSummary.message === "local-cycle");

      // Verify session is not poisoned after cyclic inspection
      const ok = await client.evalMainWorld(tab.sessionId, tab.frameId, function () { return "HEALTHY_AFTER_CYCLE"; });
      assert.equal(ok, "HEALTHY_AFTER_CYCLE");
    } finally {
      await client.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
    }
  });

  it("maintains frameId-keyed session stability across navigations (#43842)", async () => {
    const tab = await openTab(client, `${mock.origin}/blank`);
    try {
      const { frameTree: tree1 } = await client.send("Page.getFrameTree", {}, tab.sessionId);
      const mainFrameId = tree1.frame.id;
      if (typeof client.getSessionForFrame === "function") {
        assert.equal(client.getSessionForFrame(mainFrameId), tab.sessionId);
      }
      // Navigate to secondary cross-origin page and verify frameId lookup still resolves cleanly
      const done = new Promise((r) => {
        const off = subscribe(client, "Page.loadEventFired", (_p, sid) => { if (sid === tab.sessionId) { off(); r(); } });
      });
      await client.send("Page.navigate", { url: `${mock.secondaryOrigin}/sibling` }, tab.sessionId);
      await Promise.race([done, sleep(5000)]);
      const { frameTree: tree2 } = await client.send("Page.getFrameTree", {}, tab.sessionId);
      const val = await client.evalMainWorld(tab.sessionId, tree2.frame.id, function () { return location.hostname; });
      assert.equal(val, "localhost");
    } finally {
      await client.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
    }
  });

  it("verifies Input.insertText vs Input.dispatchKeyEvent exact DOM event traces", async () => {
    const tab = await openTab(client, `${mock.origin}/input-test`);
    try {
      await client.insertText(tab.sessionId, "Hello 世界");
      const ev1 = await client.evalMainWorld(tab.sessionId, tab.frameId, function () {
        const out = window.__events.slice();
        window.__events.length = 0;
        return { events: out, value: document.getElementById("inp").value };
      });
      assert.equal(ev1.value, "Hello 世界");
      assert.deepEqual(ev1.events.map((e) => e.type), ["beforeinput", "input"]);
      assert.equal(ev1.events.every((e) => e.isTrusted === true), true);

      await client.typeAscii(tab.sessionId, "A");
      const ev2 = await client.evalMainWorld(tab.sessionId, tab.frameId, function () {
        return { events: window.__events.slice(), value: document.getElementById("inp").value };
      });
      assert.equal(ev2.value, "Hello 世界A");
      const types2 = ev2.events.map((e) => e.type);
      assert.ok(types2.includes("keydown") && types2.includes("beforeinput") && types2.includes("input") && types2.includes("keyup"),
        `Expected full key sequence, got ${JSON.stringify(types2)}`);
      assert.equal(ev2.events.every((e) => e.isTrusted === true), true);
    } finally {
      await client.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
    }
  });

  it("safeCaptureScreenshot guards minimized window instead of hanging 180s (#3598)", async () => {
    const tab = await openTab(client, `${mock.origin}/blank`);
    let winId = null;
    try {
      const winInfo = await client.send("Browser.getWindowForTarget", { targetId: tab.targetId });
      winId = winInfo.windowId;
      await client.send("Browser.setWindowBounds", { windowId: winId, bounds: { windowState: "minimized" } });
      await sleep(200);

      // 1. Default bringToFront:false must fail fast with WINDOW_MINIMIZED (zero 180s hang)
      const t0 = performance.now();
      await assert.rejects(
        () => client.safeCaptureScreenshot(tab.sessionId, { timeoutMs: 4000, bringToFront: false }),
        (err) => err.code === "WINDOW_MINIMIZED" || /minimized/i.test(String(err.message))
      );
      const failFastMs = performance.now() - t0;
      assert.ok(failFastMs < 3000, `Minimized fail-fast took too long: ${failFastMs.toFixed(1)} ms`);

      // 2. bringToFront:true restores window & captures valid PNG cleanly
      const t1 = performance.now();
      const shot = await client.safeCaptureScreenshot(tab.sessionId, { timeoutMs: 5000, bringToFront: true });
      const restoreMs = performance.now() - t1;
      assert.ok(restoreMs < 6000, `Restored screenshot took too long: ${restoreMs.toFixed(1)} ms`);
      assert.ok(shot && typeof shot.data === "string" && shot.data.length > 100, "Expected valid base64 PNG data");
    } finally {
      if (winId !== null) {
        await client.send("Browser.setWindowBounds", { windowId: winId, bounds: { windowState: "normal" } }).catch(() => {});
      }
      await client.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
    }
  });
});
