import {
  CDP_URL,
  connectBrowser,
  getCdpVersion,
  listCdpTargets,
  listPages,
} from "./cdp.mjs";

let ver;
try {
  ver = await getCdpVersion(CDP_URL);
} catch (err) {
  console.log(
    JSON.stringify(
      {
        cdp: false,
        url: CDP_URL,
        error: err instanceof Error ? err.message : String(err),
      },
      null,
      2
    )
  );
  process.exit(1);
}

const targets = await listCdpTargets(CDP_URL).catch(() => []);
let pages = [];

let browser;
try {
  browser = await connectBrowser(CDP_URL);
  pages = await Promise.all(
    listPages(browser).map(async (p) => ({
      url: p.url(),
      title: await p.title().catch(() => ""),
    }))
  );
} catch (err) {
  pages = [{ error: err instanceof Error ? err.message : String(err) }];
} finally {
  if (browser) {
    await browser.close().catch(() => {});
  }
}

console.log(
  JSON.stringify(
    {
      cdp: true,
      url: CDP_URL,
      browser: ver.Browser,
      protocolVersion: ver["Protocol-Version"],
      userAgent: ver["User-Agent"],
      ws: ver.webSocketDebuggerUrl,
      pages,
      targets: targets.map((t) => ({
        id: t.id,
        type: t.type,
        title: t.title,
        url: t.url,
      })),
    },
    null,
    2
  )
);
