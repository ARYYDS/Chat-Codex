'use strict';
const http = require('http');

class CdpClient {
    constructor(wsUrl, options = {}) {
        this.wsUrl = wsUrl;
        this.ws = null;
        this.msgId = 1;
        this.callbacks = new Map();
        this.eventListeners = new Map();
        this.defaultTimeoutMs = options.timeoutMs || 15000;
    }

    _rejectPending(reason, filterSessionId = undefined) {
        const err = reason instanceof Error ? reason : new Error(String(reason));
        for (const [id, cb] of this.callbacks.entries()) {
            if (filterSessionId !== undefined && cb.sessionId !== filterSessionId) continue;
            clearTimeout(cb.timer);
            this.callbacks.delete(id);
            cb.reject(err);
        }
    }

    async connect(timeoutMs = 10000) {
        const WS = globalThis.WebSocket;
        if (!WS) throw new Error('Global WebSocket not available in current Node.js runtime.');

        return new Promise((resolve, reject) => {
            let connected = false;
            const timer = setTimeout(() => {
                if (connected) return;
                if (this.ws) try { this.ws.close(); } catch (_) {}
                reject(new Error(`CDP WebSocket connect timeout after ${timeoutMs}ms: ${this.wsUrl}`));
            }, timeoutMs);

            try {
                this.ws = new WS(this.wsUrl);
            } catch (err) {
                clearTimeout(timer);
                return reject(err);
            }

            this.ws.onopen = () => {
                connected = true;
                clearTimeout(timer);
                resolve();
            };

            this.ws.onerror = (err) => {
                clearTimeout(timer);
                const error = err instanceof Error ? err : new Error('CDP WebSocket error');
                if (!connected) {
                    reject(error);
                } else {
                    this._rejectPending(error);
                }
            };

            this.ws.onmessage = (event) => {
                try {
                    const raw = typeof event.data === 'string' ? event.data : event.data.toString();
                    const data = JSON.parse(raw);

                    if (data.method === 'Target.detachedFromTarget' && data.params?.sessionId) {
                        this._rejectPending(`Target detached (${data.params.sessionId})`, data.params.sessionId);
                    } else if (data.method === 'Target.targetCrashed' || data.method === 'Inspector.targetCrashed') {
                        this._rejectPending('Target crashed', data.sessionId);
                    }

                    if (data.id && this.callbacks.has(data.id)) {
                        const cb = this.callbacks.get(data.id);
                        clearTimeout(cb.timer);
                        this.callbacks.delete(data.id);
                        if (data.error) {
                            const err = new Error(data.error.message || JSON.stringify(data.error));
                            err.cdpCode = data.error.code;
                            cb.reject(err);
                        } else {
                            cb.resolve(data.result);
                        }
                    } else if (data.method) {
                        const listeners = this.eventListeners.get(data.method) || [];
                        listeners.forEach(fn => {
                            try { fn(data.params); } catch (_) {}
                        });
                    }
                } catch (_) {}
            };

            this.ws.onclose = () => {
                clearTimeout(timer);
                this._rejectPending('CDP connection closed');
            };
        });
    }

    send(method, params = {}, sessionId = undefined, timeoutMs = this.defaultTimeoutMs) {
        return new Promise((resolve, reject) => {
            if (!this.ws || this.ws.readyState !== 1) {
                return reject(new Error('CDP WebSocket is not open'));
            }
            const id = ++this.msgId;
            const timer = setTimeout(() => {
                if (this.callbacks.has(id)) {
                    this.callbacks.delete(id);
                    reject(new Error(`CDP command timeout after ${timeoutMs}ms: ${method}`));
                }
            }, timeoutMs);
            this.callbacks.set(id, { resolve, reject, timer, sessionId });
            const payload = { id, method, params };
            if (sessionId) payload.sessionId = sessionId;
            try {
                this.ws.send(JSON.stringify(payload));
            } catch (err) {
                clearTimeout(timer);
                this.callbacks.delete(id);
                reject(err);
            }
        });
    }

    on(event, handler) {
        if (!this.eventListeners.has(event)) {
            this.eventListeners.set(event, []);
        }
        this.eventListeners.get(event).push(handler);
    }

    async evaluate(expression, awaitPromise = false, sessionId = undefined, timeoutMs = this.defaultTimeoutMs) {
        const res = await this.send('Runtime.evaluate', {
            expression,
            returnByValue: true,
            awaitPromise
        }, sessionId, timeoutMs);
        if (res?.exceptionDetails) {
            const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text;
            process.stderr.write(`CDP Runtime.evaluate exception: ${desc}\n`);
        }
        return res?.result?.value;
    }

    close() {
        this._rejectPending('CDP client closed');
        if (this.ws) {
            try { this.ws.close(); } catch (_) {}
            this.ws = null;
        }
    }
}

class FlatSessionClient {
    constructor(browserClient, sessionId, targetId, options = {}) {
        this.browserClient = browserClient;
        this.sessionId = sessionId;
        this.targetId = targetId;
        this.ownsBrowserClient = options.ownsBrowserClient !== false;
    }

    send(method, params = {}, timeoutMs) {
        return this.browserClient.send(method, params, this.sessionId, timeoutMs);
    }

    async evaluate(expression, awaitPromise = false, timeoutMs) {
        return this.browserClient.evaluate(expression, awaitPromise, this.sessionId, timeoutMs);
    }

    async close() {
        try {
            await this.browserClient.send('Target.detachFromTarget', { sessionId: this.sessionId });
        } catch (_) {}
        finally {
            if (this.ownsBrowserClient && this.browserClient) {
                this.browserClient.close();
            }
        }
    }
}

function fetchJson(url, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
        const req = http.get(url, (res) => {
            let buf = '';
            res.on('data', chunk => buf += chunk);
            res.on('end', () => {
                try {
                    resolve(JSON.parse(buf));
                } catch (e) {
                    reject(e);
                }
            });
        });
        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error(`HTTP timeout fetching ${url}`));
        });
        req.on('error', reject);
    });
}

async function getBrowserWsUrl(port = 9222) {
    const info = await fetchJson(`http://127.0.0.1:${port}/json/version`);
    return info.webSocketDebuggerUrl;
}

async function attachFlatSession(port, targetId) {
    const browserWs = await getBrowserWsUrl(port);
    const browserClient = new CdpClient(browserWs);
    await browserClient.connect();
    try {
        const attachRes = await browserClient.send('Target.attachToTarget', {
            targetId,
            flatten: true
        });
        return new FlatSessionClient(browserClient, attachRes.sessionId, targetId, { ownsBrowserClient: true });
    } catch (err) {
        browserClient.close();
        throw err;
    }
}

module.exports = {
    CdpClient,
    FlatSessionClient,
    fetchJson,
    getBrowserWsUrl,
    attachFlatSession
};
