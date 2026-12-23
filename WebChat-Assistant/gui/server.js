'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { loadConfig, getChromePath } = require('../lib/runtime-config');
const { checkMasterSessionStatus, syncMasterCookiesToWorkers } = require('../lib/cdp-cookie-manager');
const { listTasks, getTask } = require('../lib/mcp-async-handle');
const { handleToolCall } = require('../mcp/tools');
const { fetchJson } = require('../lib/cdp-client');

const MAX_BODY_BYTES = 4 * 1024 * 1024;

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml'
};

function timingSafeEqualStr(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function isAllowedHostHeader(hostHeader, boundPort) {
    if (typeof hostHeader !== 'string' || !hostHeader.trim()) return false;
    const normalized = hostHeader.trim().toLowerCase();
    if (/[\s/@\\]/.test(normalized)) return false;
    const allowed = new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`]);
    if (boundPort === 80) {
        allowed.add('127.0.0.1');
        allowed.add('localhost');
        allowed.add('[::1]');
    }
    return allowed.has(normalized);
}

function isAllowedOriginHeader(originHeader, boundPort) {
    if (typeof originHeader !== 'string' || !originHeader.trim()) return false;
    let parsed;
    try {
        parsed = new URL(originHeader.trim());
    } catch {
        return false;
    }
    if (parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') return false;
    return (parsed.port || '80') === String(boundPort);
}

function readBoundedJsonBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        let done = false;
        req.on('data', (chunk) => {
            if (done) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
            total += buf.length;
            if (total > MAX_BODY_BYTES) {
                done = true;
                const err = new Error(`Request body exceeded ${MAX_BODY_BYTES} bytes`);
                err.statusCode = 413;
                req.pause();
                reject(err);
                return;
            }
            chunks.push(buf);
        });
        req.on('end', () => {
            if (done) return;
            done = true;
            const text = Buffer.concat(chunks).toString('utf8');
            if (!text.trim()) return resolve({});
            try {
                resolve(JSON.parse(text));
            } catch (e) {
                const err = new Error(`Invalid JSON body: ${e.message}`);
                err.statusCode = 400;
                reject(err);
            }
        });
        req.on('error', (err) => {
            if (done) return;
            done = true;
            reject(err);
        });
    });
}

function startGuiServer(options = {}) {
    const port = options.port !== undefined
        ? options.port
        : (parseInt(process.env.GUI_PORT || process.env.PORT, 10) || 8765);
    const host = options.host || '127.0.0.1';
    if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost' && options.allowNonLoopback !== true) {
        return Promise.reject(new Error(`Refusing to bind non-loopback host '${host}'`));
    }

    const authToken = options.authToken || crypto.randomBytes(32).toString('base64url');
    const publicDir = path.resolve(__dirname, 'public');
    const sseClients = new Set();
    let boundPort = port;

    function setLocalCors(req, res) {
        const origin = req.headers.origin;
        if (origin && isAllowedOriginHeader(origin, boundPort)) {
            res.setHeader('Access-Control-Allow-Origin', origin);
            res.setHeader('Vary', 'Origin');
        }
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    }

    const server = http.createServer(async (req, res) => {
        if (!isAllowedHostHeader(req.headers.host, boundPort)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Forbidden: Invalid Host header' }));
        }
        if (req.headers.origin !== undefined && !isAllowedOriginHeader(req.headers.origin, boundPort)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Forbidden: Foreign Origin rejected' }));
        }

        let url;
        try {
            url = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
        } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Malformed URL' }));
        }
        const pathname = url.pathname;

        setLocalCors(req, res);

        if (req.method === 'OPTIONS') {
            res.writeHead(204);
            return res.end();
        }

        if (pathname.startsWith('/api/')) {
            let provided = null;
            const auth = req.headers.authorization;
            if (typeof auth === 'string') {
                const m = auth.match(/^Bearer\s+(.+)$/i);
                if (m) provided = m[1].trim();
            }
            if (!provided && pathname === '/api/events' && url.searchParams.has('token')) {
                provided = url.searchParams.get('token');
            }
            if (!timingSafeEqualStr(provided, authToken)) {
                res.setHeader('WWW-Authenticate', 'Bearer realm="webchat-gui"');
                res.writeHead(401, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: 'Unauthorized: Bearer token required' }));
            }
        }

        if (pathname === '/api/events') {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive'
            });
            res.write('event: connected\ndata: {"status":"connected"}\n\n');
            sseClients.add(res);
            req.on('close', () => { sseClients.delete(res); });
            return;
        }

        if (pathname === '/api/status' && req.method === 'GET') {
            const cfg = loadConfig();
            const master = await checkMasterSessionStatus(cfg.masterPort || 9225);
            const firstWorker = (Array.isArray(cfg.workerPorts) && cfg.workerPorts[0]) || 9222;
            let worker = { connected: false };
            try {
                const w = await fetchJson(`http://127.0.0.1:${firstWorker}/json/version`);
                worker = { connected: true, browser: w.Browser };
            } catch (_) {}

            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ master, worker, config: cfg }));
        }

        if (pathname === '/api/telemetry' && req.method === 'GET') {
            const tasks = listTasks();
            const active = tasks.filter(t => t.status === 'RUNNING' || t.status === 'ACCEPTED').length;
            const completed = tasks.filter(t => t.status === 'COMPLETED').length;
            let totalTokens = 0;
            tasks.forEach(t => {
                if (t.result?.tokens?.totalTokens) totalTokens += t.result.tokens.totalTokens;
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ activeTasks: active, completedTasks: completed, totalTokens }));
        }

        if (pathname === '/api/tasks' && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify(listTasks()));
        }

        if (pathname.startsWith('/api/tasks/') && pathname.endsWith('/stop') && req.method === 'POST') {
            const taskId = pathname.split('/')[3];
            try {
                const stopResult = await handleToolCall('chatgpt_surface_manage', { action: 'force_stop', taskId });
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(stopResult));
            } catch (err) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: err.message }));
            }
        }

        if (pathname.startsWith('/api/tasks/') && pathname.endsWith('/report') && req.method === 'GET') {
            const taskId = pathname.split('/')[3];
            const task = getTask(taskId);
            if (!task) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: 'Task not found' }));
            }
            let markdown = task.result?.response || '';
            if (task.result?.archivePath && fs.existsSync(task.result.archivePath)) {
                try { markdown = fs.readFileSync(task.result.archivePath, 'utf-8'); } catch (_) {}
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ taskId, title: task.title, archivePath: task.result?.archivePath || '', markdown }));
        }

        if (pathname === '/api/master/sync' && req.method === 'POST') {
            try {
                const cfg = loadConfig();
                const syncRes = await syncMasterCookiesToWorkers(cfg.masterPort || 9225, cfg.workerPorts || [9222, 9223]);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(syncRes));
            } catch (err) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: err.message }));
            }
        }

        if (pathname === '/api/tasks/dispatch' && req.method === 'POST') {
            try {
                const parsed = await readBoundedJsonBody(req);
                const dispatchRes = await handleToolCall('chatgpt_reason', {
                    action: 'dispatch',
                    prompt: parsed.prompt,
                    surface: parsed.surface || 'work',
                    effort: parsed.effort || 'high'
                });
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(dispatchRes));
            } catch (e) {
                res.writeHead(e.statusCode || 500, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: e.message }));
            }
        }

        // Static file serving with strict prefix + realpath containment
        let decodedPath;
        try {
            decodedPath = decodeURIComponent(pathname);
        } catch {
            res.writeHead(400);
            return res.end('Bad Request');
        }
        const rel = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
        let filePath = path.resolve(publicDir, rel);
        if (filePath !== publicDir && !filePath.startsWith(publicDir + path.sep)) {
            res.writeHead(403);
            return res.end('Forbidden');
        }

        if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
            filePath = path.join(publicDir, 'index.html');
        }

        try {
            const realPublic = fs.realpathSync(publicDir);
            const realTarget = fs.realpathSync(filePath);
            if (realTarget !== realPublic && !realTarget.startsWith(realPublic + path.sep)) {
                res.writeHead(403);
                return res.end('Forbidden');
            }
            filePath = realTarget;
        } catch {
            res.writeHead(404);
            return res.end('Not Found');
        }

        const ext = path.extname(filePath).toLowerCase();
        const mime = MIME_TYPES[ext] || 'application/octet-stream';

        try {
            if (ext === '.html') {
                const html = fs.readFileSync(filePath, 'utf-8');
                const meta = `<meta name="chat-codex-token" content="${authToken}">`;
                const out = html.includes('</head>') ? html.replace('</head>', `  ${meta}\n</head>`) : `${meta}\n${html}`;
                res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' });
                return res.end(out);
            }
            const content = fs.readFileSync(filePath);
            res.writeHead(200, { 'Content-Type': mime });
            res.end(content);
        } catch (_) {
            res.writeHead(404);
            res.end('Not Found');
        }
    });

    let broadcastTimer = null;
    let stopped = false;
    function scheduleBroadcast() {
        if (stopped) return;
        if (sseClients.size > 0) {
            const tasks = listTasks();
            const active = tasks.filter(t => t.status === 'RUNNING' || t.status === 'ACCEPTED').length;
            const completed = tasks.filter(t => t.status === 'COMPLETED').length;
            const data = JSON.stringify({ timestamp: Date.now(), activeTasks: active, completedTasks: completed, tasks: tasks.slice(0, 15) });
            for (const client of sseClients) {
                try { client.write(`event: telemetry\ndata: ${data}\n\n`); } catch (_) { sseClients.delete(client); }
            }
        }
        if (!stopped) {
            broadcastTimer = setTimeout(scheduleBroadcast, 1000);
            if (broadcastTimer.unref) broadcastTimer.unref();
        }
    }
    broadcastTimer = setTimeout(scheduleBroadcast, 1000);
    if (broadcastTimer.unref) broadcastTimer.unref();

    return new Promise((resolve, reject) => {
        server.on('error', reject);
        server.listen(port, host, () => {
            const addr = server.address();
            boundPort = typeof addr === 'object' && addr ? addr.port : port;
            console.log(`=======================================================`);
            console.log(`🌟 WebChat-Assistant Studio GUI Server is LIVE!`);
            console.log(`📡 Local Address : http://${host}:${boundPort}`);
            console.log(`⚡ SSE Streaming : http://${host}:${boundPort}/api/events`);
            console.log(`📁 Public Dir    : ${publicDir}`);
            console.log(`=======================================================`);

            if (!options.noOpen) {
                const chrome = getChromePath();
                if (fs.existsSync(chrome)) {
                    const cfg = loadConfig();
                    const appProfile = path.join(cfg.runsRoot ? path.dirname(cfg.runsRoot) : path.dirname(cfg.masterSeedDir), 'gui-app-profile');
                    spawn(chrome, [
                        `--app=http://127.0.0.1:${boundPort}`,
                        '--window-size=1440,900',
                        `--user-data-dir=${appProfile}`
                    ], { detached: true, stdio: 'ignore' }).unref();
                }
            }

            server.authToken = authToken;
            server.boundPort = boundPort;
            server.host = host;
            server.shutdown = () => new Promise((done) => {
                stopped = true;
                if (broadcastTimer) clearTimeout(broadcastTimer);
                for (const c of sseClients) { try { c.end(); } catch (_) {} }
                sseClients.clear();
                server.close(done);
            });
            resolve(server);
        });
    });
}

module.exports = { startGuiServer, MAX_BODY_BYTES };
