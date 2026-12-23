import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createCleanCdpClient } from "../src/clean-cdp.mjs";
import { startAppSecMockCluster } from "./lib/mock-appsec.mjs";
import { attachAppSecAuditCollector, correlateTraceLogs } from "./lib/redblue-oracles.mjs";
import { createSuiteWorkspace, launchSupervisedChrome, sleep, subscribe, TEST_PORTS } from "./lib/test-harness.mjs";

async function navigateWait(client, sessionId, url) {
  const done = new Promise((resolve) => {
    const off = subscribe(client, "Page.loadEventFired", (_p, sid) => {
      if (sid === sessionId) { off(); resolve(); }
    });
  });
  await client.send("Page.navigate", { url }, sessionId);
  await Promise.race([done, sleep(5000)]);
  await sleep(200);
  const { frameTree } = await client.send("Page.getFrameTree", {}, sessionId);
  return frameTree.frame.id;
}

describe("G10 / RT-14: Mode 2 AppSec Audits, TLS 1.3 MixedContent, CSWSH, OAuth Leak & Traceparent", () => {
  let ws;
  let mock;
  let browser;
  let client;

  before(async () => {
    ws = createSuiteWorkspace("g10_appsec");
    mock = await startAppSecMockCluster(ws.mkDir("certs"));
    browser = await launchSupervisedChrome({
      port: TEST_PORTS.G10,
      profileDir: ws.profilePath("g10"),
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

  it("captures Trusted Types CSP issue, CorsIssue, CookieIssue, MixedContent (TLS 1.3), CSWSH, OAuth leak & traceparent", async () => {
    const { browserContextId } = await client.send("Target.createBrowserContext", {});
    await client.send("Security.setIgnoreCertificateErrors", { ignore: true });
    const { targetId } = await client.send("Target.createTarget", { url: "about:blank", browserContextId });
    const { sessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true });
    await client.send("Page.enable", {}, sessionId);

    const collector = await attachAppSecAuditCollector(client, sessionId, {
      stagingOrigins: [mock.primaryOrigin],
      injectTraceparent: true,
    });

    try {
      // 1. Trusted Types violation (ContentSecurityPolicyIssue kTrustedTypesSinkViolation + DOM event)
      const frameTt = await navigateWait(client, sessionId, `${mock.primaryOrigin}/appsec/trusted-types`);
      const ttDom = await client.evalMainWorld(sessionId, frameTt, function () {
        return { err: window.__ttErr, spv: window.__spvEvents };
      });
      assert.ok(ttDom.spv.length >= 1, "DOM SecurityPolicyViolationEvent must fire for Trusted Types");
      assert.equal(ttDom.spv[0].violatedDirective, "require-trusted-types-for");

      // 2. CookieIssue (SameSite=None over insecure HTTP)
      await navigateWait(client, sessionId, `${mock.primaryOrigin}/appsec/cookie-bad`);

      // 3. CorsIssue (WildcardOriginNotAllowed — requires Network.enable paired with Audits.enable!)
      const frameCors = await navigateWait(client, sessionId, `${mock.primaryOrigin}/appsec/cors-page`);
      await client.evalMainWorld(sessionId, frameCors, async function () {
        return window.__corsDone;
      });
      await sleep(250);

      // 4. MixedContentIssue over local self-signed TLS 1.3
      await navigateWait(client, sessionId, `${mock.httpsOrigin}/appsec/mixed`);
      await sleep(250);

      // 5. OAuth ?code= Referer leak to third-party origin (must be detected AND redacted)
      await navigateWait(client, sessionId, `${mock.primaryOrigin}/appsec/oauth-callback?code=SECRET_OAUTH_CODE_98765&state=st1`);
      await sleep(250);

      // 6. W3C traceparent client -> server log correlation
      const frameTp = await navigateWait(client, sessionId, `${mock.primaryOrigin}/appsec/trace-echo`);
      const tpEcho = await client.evalMainWorld(sessionId, frameTp, function () {
        return JSON.parse(document.body.innerText);
      });
      assert.match(
        String(tpEcho.receivedTraceparent || ""),
        /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
        "Server must receive valid W3C traceparent"
      );

      // 7. WebSocket CSWSH check from cross-origin attacker page (localhost -> 127.0.0.1)
      const frameWs = await navigateWait(client, sessionId, `${mock.secondaryOrigin}/attacker-ws`);
      const wsStrictResult = await client.evalMainWorld(sessionId, frameWs, async function (primPort) {
        const strict = await new Promise((resolve) => {
          const s = new WebSocket(`ws://127.0.0.1:${primPort}/appsec/ws-strict`);
          s.onopen = () => { s.close(); resolve("opened"); };
          s.onerror = () => resolve("rejected");
        });
        const vuln = await new Promise((resolve) => {
          const s = new WebSocket(`ws://127.0.0.1:${primPort}/appsec/ws-cswsh`);
          s.onopen = () => { s.close(); resolve("opened"); };
          s.onerror = () => resolve("rejected");
        });
        return { strict, vuln };
      }, [mock.primaryPort]);

      assert.equal(wsStrictResult.strict, "rejected", "Strict WS endpoint must reject foreign Origin with 403");
      assert.equal(wsStrictResult.vuln, "opened", "Unvalidated CSWSH WS fixture opens for audit detection");
      assert.ok(mock.wsLogs.some((w) => w.path === "/appsec/ws-strict" && w.rejected === true));

      // Verify all 4 Audits.issueAdded categories were captured
      const cspIssue = collector.issues.find(
        (i) => i.code === "ContentSecurityPolicyIssue" &&
          i.details?.contentSecurityPolicyIssueDetails?.contentSecurityPolicyViolationType === "kTrustedTypesSinkViolation"
      );
      assert.ok(cspIssue, `Expected ContentSecurityPolicyIssue kTrustedTypesSinkViolation; got ${JSON.stringify(collector.issues.map((i) => i.code))}`);

      const corsIssue = collector.issues.find(
        (i) => i.code === "CorsIssue" &&
          i.details?.corsIssueDetails?.corsErrorStatus?.corsError === "WildcardOriginNotAllowed"
      );
      assert.ok(corsIssue, `Expected CorsIssue WildcardOriginNotAllowed; got ${JSON.stringify(collector.issues.map((i) => i.code))}`);

      const cookieIssue = collector.issues.find(
        (i) => i.code === "CookieIssue" &&
          (i.details?.cookieIssueDetails?.cookieExclusionReasons || []).includes("ExcludeSameSiteNoneInsecure")
      );
      assert.ok(cookieIssue, "Expected CookieIssue ExcludeSameSiteNoneInsecure");

      const mixedIssue = collector.issues.find((i) => i.code === "MixedContentIssue");
      assert.ok(mixedIssue, "Expected MixedContentIssue over TLS 1.3");
      assert.ok(collector.tlsDetails.some((t) => t.protocol === "TLS 1.3"), "Expected native TLS 1.3 securityDetails");

      // Verify OAuth Referer leak detection + redaction
      assert.ok(collector.refererLeaks.length >= 1, "Expected OAuth ?code= Referer leak to be flagged");
      for (const leak of collector.refererLeaks) {
        assert.ok(!leak.redactedReferer.includes("SECRET_OAUTH_CODE_98765"), "OAuth code secret must be redacted");
        assert.ok(leak.redactedReferer.includes("[REDACTED]"), "Redacted marker expected in Referer alert");
      }

      // Verify 100% W3C traceparent correlation
      const corr = correlateTraceLogs(collector.traceRecords, mock.traceLogs);
      assert.ok(corr.matchedCount >= 1, "Expected >= 1 correlated traceparent record");
      assert.equal(corr.unmatchedCount, 0, "Expected 100% traceparent client-server correlation match");
    } finally {
      collector.detach();
      await client.send("Target.closeTarget", { targetId }).catch(() => {});
      await client.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
    }
  });
});
