import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createCleanCdpClient } from "../src/clean-cdp.mjs";
import { startStealthServer } from "./lib/mock-network.mjs";
import { createSuiteWorkspace, launchSupervisedChrome, sleep, subscribe, TEST_PORTS } from "./lib/test-harness.mjs";

async function openTabAndNavigate(client, url, beforeNavigate) {
  const { targetId } = await client.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true });
  await client.send("Page.enable", {}, sessionId);
  if (beforeNavigate) {
    await beforeNavigate(sessionId);
  }
  const loadDone = new Promise((resolve) => {
    const off = subscribe(client, "Page.loadEventFired", (_p, sid) => {
      if (sid === sessionId) {
        off();
        resolve();
      }
    });
  });
  await client.send("Page.navigate", { url }, sessionId);
  await Promise.race([loadDone, sleep(5000)]);
  await sleep(120);
  const { frameTree } = await client.send("Page.getFrameTree", {}, sessionId);
  const frameId = frameTree.frame.id;
  return { targetId, sessionId, frameId };
}

function assertZeroLeak(probe, label) {
  assert.equal(probe.errorPrepareStackTrace, false, `${label}: Error.prepareStackTrace leaked`);
  assert.equal(probe.errorNameReads, 1, `${label}: expected baseline errorNameReads === 1, got ${probe.errorNameReads}`);
  assert.equal(probe.webdriver, false, `${label}: navigator.webdriver must be false`);
  assert.deepEqual(probe.winArtifacts, [], `${label}: window artifacts found`);
  assert.deepEqual(probe.docArtifacts, [], `${label}: document artifacts found`);
  assert.ok(probe.nextHopProtocol && probe.nextHopProtocol.length > 0, `${label}: nextHopProtocol missing`);
}

describe("G1: Mode 1 Zero-Leak Stealth (Stock Chrome 159)", () => {
  let ws;
  let server;
  let browser;
  let client;

  before(async () => {
    ws = createSuiteWorkspace("g1_stealth");
    server = await startStealthServer();
    browser = await launchSupervisedChrome({
      port: TEST_PORTS.G1,
      profileDir: ws.profilePath("g1"),
      mode: "clean",
    });
    client = await createCleanCdpClient({ cdpUrl: browser.cdpUrl, waitForDebuggerOnStart: false });
  });

  after(async () => {
    try { await client?.close(); } catch {}
    try { await browser?.close({ graceful: true }); } catch {}
    try { await server?.close(); } catch {}
    await ws?.cleanup();
  });

  it("executes Mode 1 main-world code without Runtime.enable and leaves 0 leaks", async () => {
    const tab = await openTabAndNavigate(client, `${server.origin}/stealth`);
    try {
      const res = await client.evalMainWorld(
        tab.sessionId,
        tab.frameId,
        function (argEcho) {
          const stack = new Error("mw-stack").stack || "";
          return {
            marker: window.__MAIN_WORLD_MARKER__,
            argEcho,
            atLoad: window.__AT_LOAD_PROBE__,
            afterExec: window.__runStealthProbe(),
            hasSourceUrlLeak: /sourceURL|pptr:|utilityscript|__puppeteer/i.test(stack),
          };
        },
        ["arg-check-159"]
      );
      assert.equal(res.marker, "MW_OK_mode1_deep");
      assert.equal(res.argEcho, "arg-check-159");
      assert.equal(res.hasSourceUrlLeak, false);
      assertZeroLeak(res.atLoad, "atLoad");
      assertZeroLeak(res.afterExec, "afterExec");
    } finally {
      await client.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
    }
  });

  it("keeps all 7 passive CDP domains + Fetch.continueRequest 100% stealth-neutral", async () => {
    const cases = [
      {
        name: "Network.enable",
        setup: (sid) => client.send("Network.enable", { maxPostDataSize: 65536 }, sid),
      },
      {
        name: "Audits.enable",
        setup: (sid) => client.send("Audits.enable", {}, sid),
      },
      {
        name: "Security.enable",
        setup: (sid) => client.send("Security.enable", {}, sid),
      },
      {
        name: "Log.enable",
        setup: (sid) => client.send("Log.enable", {}, sid),
      },
      {
        name: "PerformanceTimeline.enable",
        setup: (sid) => client.send("PerformanceTimeline.enable", { eventTypes: ["largest-contentful-paint", "layout-shift"] }, sid),
      },
      {
        name: "Tracing.start",
        setup: async () => {
          await client.send("Tracing.start", { transferMode: "ReturnAsStream", streamCompression: "gzip" });
        },
        teardown: async () => {
          await client.send("Tracing.end").catch(() => {});
          await sleep(150);
        },
      },
      {
        name: "Fetch.continueRequest",
        setup: async (sid) => {
          client._g1OffFetch = subscribe(client, "Fetch.requestPaused", async (p, evSid) => {
            if (evSid !== sid) return;
            await client.send("Fetch.continueRequest", { requestId: p.requestId }, sid).catch(() => {});
          });
          await client.send("Fetch.enable", { patterns: [{ urlPattern: `${server.origin}/*` }] }, sid);
        },
        teardown: async (sid) => {
          client._g1OffFetch?.();
          await client.send("Fetch.disable", {}, sid).catch(() => {});
        },
      },
    ];

    for (const c of cases) {
      const tab = await openTabAndNavigate(client, `${server.origin}/stealth`, c.setup);
      try {
        const probe = await client.evalMainWorld(tab.sessionId, tab.frameId, function () {
          return { atLoad: window.__AT_LOAD_PROBE__, afterExec: window.__runStealthProbe() };
        });
        assertZeroLeak(probe.atLoad, `${c.name}/atLoad`);
        assertZeroLeak(probe.afterExec, `${c.name}/afterExec`);
      } finally {
        await c.teardown?.(tab.sessionId);
        await client.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
      }
    }
  });

  it("negative control: Fetch.fulfillRequest on HTML collapses nextHopProtocol to empty string", async () => {
    let offFetch;
    const html = `<!doctype html><html><body><script>
      window.__nhp = performance.getEntriesByType('navigation')[0]?.nextHopProtocol ?? 'MISSING';
    </script></body></html>`;
    const tab = await openTabAndNavigate(client, `${server.origin}/stealth`, async (sid) => {
      offFetch = subscribe(client, "Fetch.requestPaused", async (p, evSid) => {
        if (evSid !== sid) return;
        if (p.request.url.endsWith("/stealth")) {
          await client.send("Fetch.fulfillRequest", {
            requestId: p.requestId,
            responseCode: 200,
            responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
            body: Buffer.from(html, "utf8").toString("base64"),
          }, sid).catch(() => {});
        } else {
          await client.send("Fetch.continueRequest", { requestId: p.requestId }, sid).catch(() => {});
        }
      });
      await client.send("Fetch.enable", { patterns: [{ urlPattern: `${server.origin}/*` }] }, sid);
    });
    try {
      const nhp = await client.evalMainWorld(tab.sessionId, tab.frameId, function () {
        return window.__nhp;
      });
      assert.equal(nhp, "", "Fetch.fulfillRequest on HTML must erase nextHopProtocol to ''");
    } finally {
      offFetch?.();
      await client.send("Fetch.disable", {}, tab.sessionId).catch(() => {});
      await client.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
    }
  });

  it("positive control: Runtime.enable trips Error.prepareStackTrace === true & errorNameReads === 2", async () => {
    const tab = await openTabAndNavigate(client, `${server.origin}/stealth`, async (sid) => {
      await client.send("Runtime.enable", {}, sid);
    });
    try {
      const evalRes = await client.send("Runtime.evaluate", {
        expression: "window.__AT_LOAD_PROBE__",
        returnByValue: true,
      }, tab.sessionId);
      const probe = evalRes.result?.value;
      assert.ok(probe, "Runtime.evaluate should return __AT_LOAD_PROBE__");
      assert.equal(probe.errorPrepareStackTrace, true, "Runtime.enable control must trip Error.prepareStackTrace");
      assert.equal(probe.errorNameReads, 2, "Runtime.enable control must produce 2 error.name reads");
    } finally {
      await client.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
    }
  });
});
