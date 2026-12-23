'use strict';
const { CdpClient, getBrowserWsUrl } = require('./cdp-client');

function sanitizeCookieForCdp(rawCookie) {
    if (!rawCookie || typeof rawCookie !== 'object' || !rawCookie.name) {
        return null;
    }
    const out = {
        name: String(rawCookie.name),
        value: rawCookie.value !== undefined && rawCookie.value !== null ? String(rawCookie.value) : ''
    };
    const rawDomain = typeof rawCookie.domain === 'string' ? rawCookie.domain.trim() : '';
    const cleanHost = rawDomain.replace(/^\.+/, '');
    const isHostPrefix = out.name.startsWith('__Host-');
    const isSecurePrefix = out.name.startsWith('__Secure-');

    if (isHostPrefix) {
        if (!cleanHost && !rawCookie.url) return null;
        out.url = rawCookie.url && String(rawCookie.url).startsWith('https://')
            ? String(rawCookie.url)
            : `https://${cleanHost}/`;
        out.path = '/';
        out.secure = true;
    } else {
        if (rawDomain) out.domain = rawDomain;
        else if (rawCookie.url) out.url = String(rawCookie.url);
        else return null;
        if (typeof rawCookie.path === 'string' && rawCookie.path) out.path = rawCookie.path;
        out.secure = isSecurePrefix ? true : Boolean(rawCookie.secure);
    }

    if (typeof rawCookie.httpOnly === 'boolean') out.httpOnly = rawCookie.httpOnly;
    if (rawCookie.sameSite === 'Strict' || rawCookie.sameSite === 'Lax' || rawCookie.sameSite === 'None') {
        out.sameSite = rawCookie.sameSite;
        if (out.sameSite === 'None') out.secure = true;
    }
    if (!rawCookie.session && typeof rawCookie.expires === 'number' && Number.isFinite(rawCookie.expires) && rawCookie.expires > 0) {
        out.expires = rawCookie.expires;
    }
    if (typeof rawCookie.partitionKey === 'string') {
        const trimmed = rawCookie.partitionKey.trim();
        if (trimmed) {
            out.partitionKey = { topLevelSite: trimmed, hasCrossSiteAncestor: false };
        }
    } else if (rawCookie.partitionKey && typeof rawCookie.partitionKey === 'object') {
        const topLevelSite = typeof rawCookie.partitionKey.topLevelSite === 'string'
            ? rawCookie.partitionKey.topLevelSite.trim()
            : '';
        if (topLevelSite) {
            out.partitionKey = {
                topLevelSite,
                hasCrossSiteAncestor: Boolean(rawCookie.partitionKey.hasCrossSiteAncestor)
            };
        }
    }
    if (typeof rawCookie.sourceScheme === 'string' && rawCookie.sourceScheme !== 'Unset') {
        if (!(out.secure && rawCookie.sourceScheme === 'NonSecure')) {
            out.sourceScheme = rawCookie.sourceScheme;
        }
    }
    return out;
}

function sanitizeCookiesForCdp(cookies) {
    if (!Array.isArray(cookies)) return [];
    const list = [];
    for (const c of cookies) {
        const s = sanitizeCookieForCdp(c);
        if (s) list.push(s);
    }
    return list;
}

async function dumpCookiesFromBrowserTarget(port = 9225) {
    const wsUrl = await getBrowserWsUrl(port);
    const client = new CdpClient(wsUrl);
    await client.connect();
    try {
        // Browser-target Storage.getCookies ONLY (no page-domain Network.* fallback)
        const res = await client.send('Storage.getCookies');
        return res.cookies || [];
    } finally {
        client.close();
    }
}

async function injectCookiesToWorker(port = 9222, cookies = []) {
    const sanitized = sanitizeCookiesForCdp(cookies);
    if (sanitized.length === 0) return { success: true, injected: 0, failed: [] };
    const wsUrl = await getBrowserWsUrl(port);
    const client = new CdpClient(wsUrl);
    await client.connect();

    try {
        try {
            await client.send('Storage.setCookies', { cookies: sanitized });
            return { success: true, injected: sanitized.length, failed: [] };
        } catch (batchErr) {
            if (batchErr.cdpCode !== -32602 && !/(-32602|Invalid)/i.test(batchErr.message || '')) {
                throw batchErr;
            }
            let injected = 0;
            const failed = [];
            for (const cookie of sanitized) {
                try {
                    await client.send('Storage.setCookies', { cookies: [cookie] });
                    injected++;
                } catch (singleErr) {
                    failed.push({
                        name: cookie.name,
                        domain: cookie.domain || cookie.url || '',
                        code: singleErr.cdpCode || null,
                        message: singleErr.message
                    });
                }
            }
            return {
                success: failed.length === 0,
                partialSuccess: injected > 0 && failed.length > 0,
                injected,
                failed,
                batchError: batchErr.message
            };
        }
    } finally {
        client.close();
    }
}

async function checkMasterSessionStatus(port = 9225) {
    try {
        const cookies = await dumpCookiesFromBrowserTarget(port);
        const sessionToken = cookies.find(c =>
            (String(c.domain || '').includes('chatgpt') || String(c.domain || '').includes('openai')) &&
            String(c.name || '').includes('session-token')
        );
        const cfClearance = cookies.find(c => c.name === 'cf_clearance');
        return {
            connected: true,
            totalCookies: cookies.length,
            hasSessionToken: !!sessionToken,
            hasCfClearance: !!cfClearance,
            sessionTokenExpiry: sessionToken?.expires || 0,
            cookies
        };
    } catch (err) {
        return {
            connected: false,
            error: err.message,
            totalCookies: 0,
            hasSessionToken: false
        };
    }
}

async function syncMasterCookiesToWorkers(masterPort = 9225, workerPorts = [9222, 9223]) {
    const masterStatus = await checkMasterSessionStatus(masterPort);
    if (!masterStatus.connected || !masterStatus.hasSessionToken) {
        throw new Error(
            masterStatus.connected
                ? `Master browser (Port ${masterPort}) is reachable, but ChatGPT session token was not found. Please log in first.`
                : `Master browser (Port ${masterPort}) is not running. Launch it with start_master.bat.`
        );
    }

    const results = {};
    for (const p of workerPorts) {
        try {
            const syncRes = await injectCookiesToWorker(p, masterStatus.cookies);
            results[p] = {
                success: syncRes.success,
                partialSuccess: Boolean(syncRes.partialSuccess),
                count: syncRes.injected,
                failed: syncRes.failed || [],
                error: syncRes.batchError
            };
        } catch (err) {
            results[p] = { success: false, count: 0, failed: [], error: err.message };
        }
    }
    return { masterStatus, workers: results };
}

module.exports = {
    sanitizeCookieForCdp,
    sanitizeCookiesForCdp,
    dumpCookiesFromBrowserTarget,
    injectCookiesToWorker,
    checkMasterSessionStatus,
    syncMasterCookiesToWorkers
};
