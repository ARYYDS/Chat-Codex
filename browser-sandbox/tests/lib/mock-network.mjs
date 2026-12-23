import crypto from "node:crypto";
import http from "node:http";
import zlib from "node:zlib";
import { sha256Hex, sleep } from "./test-harness.mjs";

function listenServer(server, host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.off("error", reject);
      const addr = server.address();
      resolve({ host, port: addr.port, origin: `http://${host}:${addr.port}` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    try {
      server.closeAllConnections?.();
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

function buildStealthHtml() {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Stealth Probe</title>
<style>body{font-family:sans-serif}h1{font-size:32px;margin:20px}</style></head><body>
<h1>Chrome 159 Mode 1 Stealth Calibration</h1>
<div id="box" style="width:200px;height:120px;background:#369">LCP Box</div>
<script>
window.__MAIN_WORLD_MARKER__ = "MW_OK_mode1_deep";
window.__runStealthProbe = function() {
  let prepareTripped = false;
  const origPrepare = Error.prepareStackTrace;
  try {
    Error.prepareStackTrace = function() { prepareTripped = true; return ""; };
    const err1 = new Error("probe-prepare");
    console.debug(err1);
  } finally {
    Error.prepareStackTrace = origPrepare;
  }
  let errorNameReads = 0;
  const err2 = new Error("probe-name");
  Object.defineProperty(err2, "name", {
    configurable: true,
    get() { errorNameReads += 1; return "ProbeErr"; }
  });
  console.debug(err2);
  const winArtifacts = Object.getOwnPropertyNames(window).filter((k) =>
    /^(\\$cdc_|cdc_|__playwright|__pw_manual|__puppeteer|__webdriver|__selenium|__fxdriver|_Selenium_IDE_Recorder|domAutomation)/.test(k)
  );
  const docArtifacts = Object.getOwnPropertyNames(document).filter((k) =>
    /^(\\$cdc_|cdc_|__webdriver|__selenium|__driver_evaluate)/.test(k)
  );
  const nav = performance.getEntriesByType("navigation")[0];
  return {
    errorPrepareStackTrace: prepareTripped,
    errorNameReads,
    webdriver: navigator.webdriver,
    winArtifacts,
    docArtifacts,
    nextHopProtocol: nav ? nav.nextHopProtocol : "",
  };
};
window.__AT_LOAD_PROBE__ = window.__runStealthProbe();
</script></body></html>`;
}

export async function startStealthServer() {
  const html = buildStealthHtml();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/stealth" || url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html);
      return;
    }
    if (url.pathname === "/ping") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  const info = await listenServer(server, "127.0.0.1");
  return { ...info, server, close: () => closeServer(server) };
}

function attachWsHandler(server, wsWireStats) {
  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname !== "/ws" && url.pathname !== "/ws-deflate") {
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash("sha1")
      .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    const wantDeflate =
      url.pathname === "/ws-deflate" &&
      String(req.headers["sec-websocket-extensions"] || "").includes("permessage-deflate");

    const hdrs = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
    ];
    if (wantDeflate) {
      hdrs.push("Sec-WebSocket-Extensions: permessage-deflate; server_no_context_takeover; client_no_context_takeover");
      wsWireStats.deflateNegotiated = true;
    }
    hdrs.push("", "");
    socket.write(hdrs.join("\r\n"));

    let buf = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        const rsv1 = Boolean(b0 & 0x40);
        const opcode = b0 & 0x0f;
        const masked = Boolean(b1 & 0x80);
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;
        const mask = masked ? buf.subarray(offset, offset + 4) : null;
        offset += maskLen;
        const rawPayload = Buffer.from(buf.subarray(offset, offset + len));
        buf = buf.subarray(offset + len);
        if (mask) {
          for (let i = 0; i < rawPayload.length; i++) rawPayload[i] ^= mask[i % 4];
        }
        if (opcode === 8) {
          socket.end(Buffer.from([0x88, 0x00]));
          return;
        }
        if (opcode === 1) {
          wsWireStats.wireClientBytes += rawPayload.length;
          const text = rsv1 && wantDeflate
            ? zlib
                .inflateRawSync(Buffer.concat([rawPayload, Buffer.from([0x00, 0x00, 0xff, 0xff])]), {
                  finishFlush: zlib.constants.Z_SYNC_FLUSH,
                })
                .toString("utf8")
            : rawPayload.toString("utf8");
          const replyStr = `echo:${text}`;
          let outPayload = Buffer.from(replyStr, "utf8");
          let firstByte = 0x81;
          if (wantDeflate) {
            const deflated = zlib.deflateRawSync(outPayload, {
              flush: zlib.constants.Z_SYNC_FLUSH,
              finishFlush: zlib.constants.Z_SYNC_FLUSH,
            });
            outPayload = deflated.subarray(0, Math.max(0, deflated.length - 4));
            firstByte = 0xc1;
          }
          wsWireStats.wireServerBytes += outPayload.length;
          const hdr =
            outPayload.length < 126
              ? Buffer.from([firstByte, outPayload.length])
              : Buffer.from([firstByte, 126, (outPayload.length >> 8) & 0xff, outPayload.length & 0xff]);
          socket.write(Buffer.concat([hdr, outPayload]));
        }
      }
    });
  });
}

export async function startNetworkMockServer() {
  const gzipPlain = Buffer.from("GZIP_LINE_0123456789_CHROME159_\n".repeat(2048), "utf8");
  const gzipBody = zlib.gzipSync(gzipPlain);
  const zstdPlain = Buffer.from("ZSTD_LINE_9876543210_CHROME159_\n".repeat(2047) + "END\n", "utf8");
  const zstdBody = zlib.zstdCompressSync(zstdPlain);
  const zstdChunk1Plain = Buffer.from("ZSTD_STREAM_CHUNK_1_".repeat(1350) + "\n", "utf8");
  const zstdChunk2Plain = Buffer.from("ZSTD_STREAM_CHUNK_2_".repeat(1350) + "\n", "utf8");
  const zstdSlowFullPlain = Buffer.concat([zstdChunk1Plain, zstdChunk2Plain]);
  const zstdSlowFrame1 = zlib.zstdCompressSync(zstdChunk1Plain);
  const zstdSlowFrame2 = zlib.zstdCompressSync(zstdChunk2Plain);
  const rangeFull = Buffer.alloc(65536);
  for (let i = 0; i < rangeFull.length; i++) rangeFull[i] = i & 0xff;
  const swCachedPayload = JSON.stringify({ ok: true, from: "cache-storage", pad: "X".repeat(500) });
  const throttledPayload = Buffer.alloc(24576, 0x41);

  const metrics = {
    tcpBytes: {},
    swCachedServerHits: 0,
    lastPost: null,
    wsWireStats: { wireClientBytes: 0, wireServerBytes: 0, deflateNegotiated: false },
    cookieEchoHeaders: [],
  };

  const secondary = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/iframe-page") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body><div id="out">loading</div><script>
        fetch('/iframe-data').then(r=>r.text()).then(t=>{ document.getElementById('out').textContent = t; });
      </script></body></html>`);
      return;
    }
    if (url.pathname === "/iframe-data") {
      res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
      res.end("IFRAME_OOPIF_PAYLOAD_OK_159");
      return;
    }
    if (url.pathname === "/sibling") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><body><h1>Cross-Site Sibling</h1></body></html>");
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  const secInfo = await listenServer(secondary, "127.0.0.1");
  const secLocalhostOrigin = `http://localhost:${secInfo.port}`;

  const primary = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const p = url.pathname;
    const trackTcp = (key) => {
      const startBytes = req.socket.bytesWritten;
      res.once("finish", () => {
        metrics.tcpBytes[key] = req.socket.bytesWritten - startBytes;
      });
    };

    if (p === "/" || p === "/blank") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><body><h1>Network Mock</h1></body></html>");
      return;
    }
    if (p === "/redirect") {
      trackTcp("/redirect");
      res.writeHead(302, {
        Location: "/gzip",
        "Content-Length": "0",
        Connection: "close",
        "Cache-Control": "no-store",
      });
      res.end();
      return;
    }
    if (p === "/gzip") {
      trackTcp("/gzip");
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Encoding": "gzip",
        "Content-Length": String(gzipBody.length),
        "Cache-Control": "no-store",
        Connection: "close",
      });
      res.end(gzipBody);
      return;
    }
    if (p === "/zstd") {
      trackTcp("/zstd");
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Encoding": "zstd",
        "Content-Length": String(zstdBody.length),
        "Cache-Control": "no-store",
        Connection: "close",
      });
      res.end(zstdBody);
      return;
    }
    if (p === "/zstd-slow") {
      trackTcp("/zstd-slow");
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Encoding": "zstd",
        "Cache-Control": "no-store",
        Connection: "close",
      });
      res.write(zstdSlowFrame1);
      await sleep(180);
      res.write(zstdSlowFrame2);
      res.end();
      return;
    }
    if (p === "/range-file") {
      trackTcp("/range-file");
      const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || "");
      if (m) {
        const start = Number(m[1]);
        const end = Number(m[2]);
        const slice = rangeFull.subarray(start, end + 1);
        res.writeHead(206, {
          "Content-Type": "application/octet-stream",
          "Content-Range": `bytes ${start}-${end}/${rangeFull.length}`,
          "Content-Length": String(slice.length),
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
          Connection: "close",
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, { "Content-Length": String(rangeFull.length), Connection: "close" });
      res.end(rangeFull);
      return;
    }
    if (p === "/sse") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
      });
      for (let i = 1; i <= 5; i++) {
        res.write(`data: {"seq":${i}}\n\n`);
        await sleep(75);
      }
      res.end();
      return;
    }
    if (p === "/post-echo" && req.method === "POST") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks);
      metrics.lastPost = { len: body.length, sha256: sha256Hex(body) };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(metrics.lastPost));
      return;
    }
    if (p === "/sw-page") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body><script>
        window.__registerSw = async () => {
          await navigator.serviceWorker.register('/sw.js');
          await navigator.serviceWorker.ready;
          if (!navigator.serviceWorker.controller) {
            await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
          }
          return true;
        };
      </script></body></html>`);
      return;
    }
    if (p === "/sw.js") {
      res.writeHead(200, { "Content-Type": "application/javascript", "Cache-Control": "no-store" });
      res.end(`
        const CACHE = 'g4-sw-v1';
        self.addEventListener('install', (e) => {
          e.waitUntil(caches.open(CACHE).then((c) => c.put('/sw-cached.json',
            new Response(${JSON.stringify(swCachedPayload)}, { headers: { 'Content-Type': 'application/json', 'X-From-SW': 'yes' } })
          )).then(() => self.skipWaiting()));
        });
        self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
        self.addEventListener('fetch', (e) => {
          if (new URL(e.request.url).pathname === '/sw-cached.json') e.respondWith(caches.match('/sw-cached.json'));
        });
      `);
      return;
    }
    if (p === "/sw-cached.json") {
      metrics.swCachedServerHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(swCachedPayload);
      return;
    }
    if (p === "/worker-page") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body>
        <iframe src="${secLocalhostOrigin}/iframe-page"></iframe>
        <script>
          window.__workerResult = new Promise((resolve) => {
            const w = new Worker('/worker.js');
            w.onmessage = (ev) => resolve(ev.data);
          });
        </script></body></html>`);
      return;
    }
    if (p === "/worker.js") {
      res.writeHead(200, { "Content-Type": "application/javascript" });
      res.end(`fetch('/worker-data').then(r=>r.text()).then(t=>postMessage(t));`);
      return;
    }
    if (p === "/worker-data") {
      res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
      res.end("WORKER_PAYLOAD_OK_159");
      return;
    }
    if (p === "/throttled") {
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" });
      res.end(throttledPayload);
      return;
    }
    if (p === "/coverage") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><link rel="stylesheet" href="/coverage.css"></head>
        <body><h1 class="used-title">Cov</h1><script src="/coverage.js"></script></body></html>`);
      return;
    }
    if (p === "/coverage.css") {
      res.writeHead(200, { "Content-Type": "text/css" });
      res.end(`.used-title { color: #123; font-size: 24px; }\n.unused-box { color: #999; display: none; }\n`);
      return;
    }
    if (p === "/coverage.js") {
      res.writeHead(200, { "Content-Type": "application/javascript" });
      res.end(`function usedWork(x){ return x * 2 + 1; }\nfunction unusedDeadBranch(){ return "never".repeat(50); }\nwindow.__covVal = usedWork(21);\n`);
      return;
    }
    if (p === "/frozen" || p === "/sibling") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body><h1>${p}</h1></body></html>`);
      return;
    }
    if (p === "/input-test") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body><input id="inp" type="text" style="width:300px;height:40px" />
        <script>
          window.__events = [];
          const el = document.getElementById('inp');
          for (const t of ['keydown','beforeinput','input','keyup']) {
            el.addEventListener(t, (e) => window.__events.push({
              type: e.type, isTrusted: e.isTrusted, inputType: e.inputType || null,
              key: e.key || null, code: e.code || null, data: e.data || null
            }));
          }
          el.focus();
        </script></body></html>`);
      return;
    }
    if (p === "/cookie-set") {
      const exp = new Date(Date.now() + 86400_000).toUTCString();
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Set-Cookie": [
          "reg_cookie=val_reg_159; Path=/",
          "ho_cookie=val_httponly_159; Path=/; HttpOnly",
          "lax_cookie=val_lax_159; Path=/; SameSite=Lax",
          "sess_cookie=val_session_159; Path=/",
          `pers_cookie=val_persistent_159; Path=/; Expires=${exp}`,
        ],
      });
      res.end("<!doctype html><html><body>Cookies Set</body></html>");
      return;
    }
    if (p === "/cookie-echo") {
      const hdr = req.headers.cookie || "";
      metrics.cookieEchoHeaders.push(hdr);
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ cookie: hdr }));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  attachWsHandler(primary, metrics.wsWireStats);
  const primInfo = await listenServer(primary, "127.0.0.1");
  return {
    ...primInfo,
    secondaryOrigin: secLocalhostOrigin,
    secondaryPort: secInfo.port,
    fixtures: {
      gzipPlain, gzipBody, zstdPlain, zstdBody,
      zstdSlowFullPlain, zstdSlowBodyLen: zstdSlowFrame1.length + zstdSlowFrame2.length,
      rangeFull, swCachedPayload,
    },
    metrics,
    async close() {
      await Promise.all([closeServer(primary), closeServer(secondary)]);
    },
  };
}
