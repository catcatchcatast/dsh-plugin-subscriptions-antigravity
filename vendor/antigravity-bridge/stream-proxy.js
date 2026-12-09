/**
 * Zero-MITM L4 HTTP CONNECT forward proxy with an active idle-stream watchdog
 * for Google Antigravity / Cloud Code AI endpoints.
 *
 * - Pure TCP pass-through for TLS/HTTPS: zero TLS decryption, zero certificates,
 *   and zero access to credentials or request payloads.
 * - Binds strictly to `127.0.0.1` on an ephemeral port.
 * - Watches only AI streaming hosts (`daily-cloudcode-pa.googleapis.com`, etc.);
 *   auth, telemetry, webchannel, and other external hosts pass straight through
 *   with zero idle-timeout interference.
 * - Optionally chains through an explicit upstream HTTP CONNECT proxy (such as
 *   FlClash / Clash `http://127.0.0.1:52198`) to bypass TUN/transparent-proxy
 *   TCP keepalive blind spots.
 * - When a watched AI stream receives zero bytes from upstream for
 *   `idleTimeoutSec` after a client request burst, the tunnel is closed cleanly
 *   so `agy`'s Go client triggers its built-in ~4s fast retry inside the same
 *   turn instead of stalling for 180s or triggering `session/cancel`.
 * @module dsh-llm-antigravity-acp/stream-proxy
 */
import http from 'node:http';
import net from 'node:net';
/** Google AI streaming hosts monitored by the L4 idle-stream watchdog. */
export const DEFAULT_WATCH_HOSTS = Object.freeze([
    'daily-cloudcode-pa.googleapis.com',
    'cloudcode-pa.googleapis.com',
    'generativelanguage.googleapis.com',
    'aiplatform.googleapis.com',
]);
/** Parse a `CONNECT host:port` authority (IPv4, hostname, or bracketed IPv6). */
export function parseConnectAuthority(authority) {
    const raw = String(authority ?? '').trim();
    if (raw.length === 0)
        return null;
    let host = '';
    let portStr = '';
    if (raw.startsWith('[')) {
        const close = raw.indexOf(']');
        if (close < 0)
            return null;
        host = raw.slice(1, close);
        if (raw[close + 1] === ':')
            portStr = raw.slice(close + 2);
    }
    else {
        const idx = raw.lastIndexOf(':');
        if (idx <= 0)
            return null;
        host = raw.slice(0, idx);
        portStr = raw.slice(idx + 1);
    }
    const port = Number(portStr || 443);
    if (host.length === 0 || !Number.isInteger(port) || port < 1 || port > 65535)
        return null;
    return { host: host.toLowerCase(), port };
}
/** Whether `host` matches one of the watched AI streaming hostnames. */
export function isWatchedAiHost(host, watchHosts = DEFAULT_WATCH_HOSTS) {
    const h = String(host ?? '').toLowerCase().trim();
    if (h.length === 0)
        return false;
    for (const pattern of watchHosts) {
        const p = pattern.toLowerCase().trim();
        if (p.length === 0)
            continue;
        if (p.startsWith('.')) {
            if (h.endsWith(p) || h === p.slice(1))
                return true;
        }
        else if (h === p) {
            return true;
        }
    }
    return false;
}
/** Parse an upstream `http://` proxy URL suitable for HTTP CONNECT chaining. */
export function parseUpstreamHttpProxy(raw) {
    const trimmed = String(raw ?? '').trim();
    if (trimmed.length === 0)
        return null;
    let parsed;
    try {
        parsed = new URL(trimmed);
    }
    catch {
        return null;
    }
    if (parsed.protocol !== 'http:' || parsed.hostname.length === 0)
        return null;
    const port = Number(parsed.port || 80);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
        return null;
    const rawHost = parsed.hostname.toLowerCase();
    const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
    if (host.length === 0)
        return null;
    let authHeader = null;
    const hasCreds = Boolean(parsed.username || parsed.password);
    if (hasCreds) {
        const user = decodeURIComponent(parsed.username || '');
        const pass = decodeURIComponent(parsed.password || '');
        authHeader = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
    }
    const hostFmt = host.includes(':') ? `[${host}]` : host;
    const masked = `http://${hasCreds ? '***@' : ''}${hostFmt}:${port}`;
    return { raw: trimmed, host, port, authHeader, masked };
}
/**
 * Whether {@link AiStreamProxy} can wrap the given upstream proxy URL:
 * true for empty (direct TCP) or `http://` proxies, false for `socks5://`/`https://`
 * so unsupported schemes pass straight through untouched.
 */
export function canWrapUpstreamProxy(raw) {
    const trimmed = String(raw ?? '').trim();
    if (trimmed.length === 0)
        return true;
    return parseUpstreamHttpProxy(trimmed) !== null;
}
/** Zero-MITM L4 HTTP CONNECT forward proxy with idle-stream reset for AI hosts. */
export class AiStreamProxy {
    host;
    port;
    idleTimeoutSec;
    midStreamTimeoutSec;
    connectTimeoutMs;
    watchHosts;
    onLog;
    upstreamProxy;
    server = null;
    boundPort = 0;
    tunnels = new Set();
    sweepTimer = null;
    lastSweepMs = 0;
    /** Timestamp (ms) of the latest downstream chunk observed on any watched AI tunnel. */
    lastWatchedDownstreamMs = 0;
    /** Rolling 1-second buckets of downstream bytes on watched AI tunnels (pruned to last 60s). */
    watchedDownstreamBuckets = [];
    stats = {
        totalConnections: 0,
        watchedConnections: 0,
        stalledResets: 0,
        midStreamRecycles: 0,
        connectErrors: 0,
    };
    constructor(options = {}) {
        this.host = options.host || '127.0.0.1';
        this.port = typeof options.port === 'number' && Number.isInteger(options.port) ? options.port : 0;
        const rawIdle = options.idleTimeoutSec;
        this.idleTimeoutSec = rawIdle !== undefined && Number.isFinite(rawIdle) && rawIdle >= 0 ? Math.floor(rawIdle) : 90;
        const rawMid = options.midStreamTimeoutSec;
        this.midStreamTimeoutSec = rawMid !== undefined && Number.isFinite(rawMid) && rawMid >= 0 ? Math.floor(rawMid) : 0;
        this.connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
        this.watchHosts = options.watchHosts && options.watchHosts.length > 0 ? [...options.watchHosts] : [...DEFAULT_WATCH_HOSTS];
        this.onLog = options.onLog ?? (() => undefined);
        const parsedUp = parseUpstreamHttpProxy(options.upstreamProxyUrl);
        this.upstreamProxy = parsedUp && !this.isSelfTarget(parsedUp.host, parsedUp.port) ? parsedUp : null;
    }
    /** Bound loopback URL once started, e.g. `http://127.0.0.1:54321`. */
    get url() {
        return this.boundPort > 0 ? `http://${this.host}:${this.boundPort}` : '';
    }
    isSelfTarget(targetHost, targetPort) {
        const activePort = this.boundPort || this.port;
        if (activePort <= 0 || targetPort !== activePort)
            return false;
        const h = targetHost.toLowerCase();
        return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === this.host.toLowerCase();
    }
    handleHttpRequest(clientReq, clientRes) {
        this.stats.totalConnections += 1;
        let targetUrl;
        try {
            targetUrl = new URL(clientReq.url ?? '');
        }
        catch {
            clientRes.writeHead(400, { 'Content-Type': 'text/plain' });
            clientRes.end('Bad Request');
            return;
        }
        const port = Number(targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80));
        if (this.isSelfTarget(targetUrl.hostname, port)) {
            clientRes.writeHead(400, { 'Content-Type': 'text/plain' });
            clientRes.end('Loop rejected');
            return;
        }
        const headers = { ...clientReq.headers };
        delete headers['proxy-connection'];
        delete headers['proxy-authorization'];
        const up = this.upstreamProxy;
        if (up?.authHeader)
            headers['proxy-authorization'] = up.authHeader;
        const reqOpts = up
            ? {
                hostname: up.host,
                port: up.port,
                method: clientReq.method,
                path: targetUrl.toString(),
                headers,
                timeout: this.connectTimeoutMs,
            }
            : {
                hostname: targetUrl.hostname,
                port,
                method: clientReq.method,
                path: `${targetUrl.pathname}${targetUrl.search}`,
                headers,
                timeout: this.connectTimeoutMs,
            };
        const upReq = http.request(reqOpts, (upRes) => {
            clientRes.writeHead(upRes.statusCode ?? 502, upRes.headers);
            upRes.pipe(clientRes);
        });
        upReq.on('timeout', () => { upReq.destroy(new Error('Upstream HTTP request timeout')); });
        upReq.on('error', (err) => {
            this.stats.connectErrors += 1;
            if (!clientRes.headersSent)
                clientRes.writeHead(502, { 'Content-Type': 'text/plain' });
            if (!clientRes.writableEnded)
                clientRes.end(`Upstream error: ${err.message}`);
        });
        clientReq.on('error', () => { upReq.destroy(); });
        clientReq.pipe(upReq);
    }
    handleConnect(req, clientSocket, head) {
        this.stats.totalConnections += 1;
        const parsed = parseConnectAuthority(req.url);
        if (parsed === null || this.isSelfTarget(parsed.host, parsed.port)) {
            try {
                clientSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
            }
            catch { /* ignore */ }
            clientSocket.destroy();
            return;
        }
        const watched = isWatchedAiHost(parsed.host, this.watchHosts);
        if (watched)
            this.stats.watchedConnections += 1;
        const up = this.upstreamProxy;
        const now = Date.now();
        const upstreamSocket = up
            ? net.connect({ host: up.host, port: up.port })
            : net.connect({ host: parsed.host, port: parsed.port });
        upstreamSocket.setNoDelay(true);
        clientSocket.setNoDelay(true);
        upstreamSocket.setKeepAlive(true, 15_000);
        clientSocket.setKeepAlive(true, 15_000);
        const tunnel = {
            host: parsed.host,
            port: parsed.port,
            watched,
            clientSocket,
            upstreamSocket,
            connected: false,
            closed: false,
            createdAt: now,
            lastClientDataMs: now,
            lastUpstreamDataMs: 0,
            lastActivityMs: now,
            clientBytes: 0,
            upstreamBytes: 0,
            connectTimer: null,
            recycleTimer: null,
        };
        this.tunnels.add(tunnel);
        const cleanup = () => {
            if (tunnel.closed)
                return;
            tunnel.closed = true;
            if (tunnel.connectTimer) {
                clearTimeout(tunnel.connectTimer);
                tunnel.connectTimer = null;
            }
            if (tunnel.recycleTimer) {
                clearTimeout(tunnel.recycleTimer);
                tunnel.recycleTimer = null;
            }
            this.tunnels.delete(tunnel);
            if (!clientSocket.destroyed)
                clientSocket.destroy();
            if (!upstreamSocket.destroyed)
                upstreamSocket.destroy();
        };
        const establishTunnel = (leftover = null) => {
            if (tunnel.closed) {
                upstreamSocket.destroy();
                return;
            }
            tunnel.connected = true;
            if (tunnel.connectTimer) {
                clearTimeout(tunnel.connectTimer);
                tunnel.connectTimer = null;
            }
            const ts = Date.now();
            tunnel.lastActivityMs = ts;
            try {
                clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
                if (head.length > 0) {
                    tunnel.clientBytes += head.length;
                    tunnel.lastClientDataMs = ts;
                    upstreamSocket.write(head);
                }
                if (leftover !== null && leftover.length > 0) {
                    if (watched) {
                        tunnel.upstreamBytes += leftover.length;
                        tunnel.lastUpstreamDataMs = ts;
                        this.recordWatchedDownstream(leftover.length, ts);
                    }
                    clientSocket.write(leftover);
                }
            }
            catch {
                cleanup();
                return;
            }
            if (watched) {
                clientSocket.on('data', (chunk) => {
                    const t = Date.now();
                    tunnel.clientBytes += chunk.length;
                    tunnel.lastClientDataMs = t;
                    tunnel.lastActivityMs = t;
                });
                upstreamSocket.on('data', (chunk) => {
                    const t = Date.now();
                    tunnel.upstreamBytes += chunk.length;
                    tunnel.lastUpstreamDataMs = t;
                    tunnel.lastActivityMs = t;
                    this.recordWatchedDownstream(chunk.length, t);
                });
            }
            clientSocket.pipe(upstreamSocket);
            upstreamSocket.pipe(clientSocket);
        };
        tunnel.connectTimer = setTimeout(() => {
            if (!tunnel.connected && !tunnel.closed) {
                this.stats.connectErrors += 1;
                try {
                    clientSocket.write('HTTP/1.1 504 Gateway Timeout\r\n\r\n');
                }
                catch { /* ignore */ }
                cleanup();
            }
        }, this.connectTimeoutMs);
        tunnel.connectTimer.unref?.();
        upstreamSocket.on('connect', () => {
            if (tunnel.closed) {
                upstreamSocket.destroy();
                return;
            }
            if (!up) {
                establishTunnel();
                return;
            }
            const authority = parsed.host.includes(':') ? `[${parsed.host}]:${parsed.port}` : `${parsed.host}:${parsed.port}`;
            let reqStr = `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Connection: Keep-Alive\r\n`;
            if (up.authHeader)
                reqStr += `Proxy-Authorization: ${up.authHeader}\r\n`;
            reqStr += '\r\n';
            let handshakeBuf = Buffer.alloc(0);
            const failHandshake = (statusCode, statusLine) => {
                if (tunnel.closed || tunnel.connected)
                    return;
                this.stats.connectErrors += 1;
                this.onLog('WARN', `antigravity-acp: [stream-proxy] upstream CONNECT failed (${statusCode || 'ERR'}) ${statusLine} target=${authority} upstream=${up.masked}`);
                try {
                    clientSocket.write(`HTTP/1.1 502 Bad Gateway\r\nX-Upstream-Status: ${statusCode || 'ERR'}\r\n\r\n`);
                }
                catch { /* ignore */ }
                cleanup();
            };
            const onHandshakeData = (chunk) => {
                if (tunnel.closed || tunnel.connected)
                    return;
                handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
                const hdrEnd = handshakeBuf.indexOf('\r\n\r\n');
                if (hdrEnd < 0) {
                    if (handshakeBuf.length > 16_384) {
                        upstreamSocket.off('data', onHandshakeData);
                        failHandshake(0, 'CONNECT response header exceeded 16 KiB');
                    }
                    return;
                }
                upstreamSocket.off('data', onHandshakeData);
                const headerText = handshakeBuf.subarray(0, hdrEnd).toString('latin1');
                const statusLine = headerText.split('\r\n')[0] ?? '';
                const match = /^HTTP\/1\.[01]\s+(\d{3})/.exec(statusLine);
                const statusCode = match ? Number(match[1]) : 0;
                if (statusCode === 200) {
                    establishTunnel(handshakeBuf.subarray(hdrEnd + 4));
                }
                else {
                    failHandshake(statusCode, statusLine);
                }
            };
            upstreamSocket.on('data', onHandshakeData);
            upstreamSocket.once('end', () => {
                if (!tunnel.connected && !tunnel.closed) {
                    upstreamSocket.off('data', onHandshakeData);
                    failHandshake(0, 'upstream closed before CONNECT 200');
                }
            });
            try {
                upstreamSocket.write(reqStr);
            }
            catch (err) {
                upstreamSocket.off('data', onHandshakeData);
                failHandshake(0, err instanceof Error ? err.message : String(err));
            }
        });
        upstreamSocket.on('error', (err) => {
            if (!tunnel.connected) {
                this.stats.connectErrors += 1;
                const code = err.code ?? 'ERR';
                try {
                    clientSocket.write(`HTTP/1.1 502 Bad Gateway\r\nX-Proxy-Error: ${code}\r\n\r\n`);
                }
                catch { /* ignore */ }
            }
            cleanup();
        });
        clientSocket.on('error', cleanup);
        upstreamSocket.on('close', cleanup);
        clientSocket.on('close', cleanup);
    }
    /**
     * Sweep watched tunnels for pre-first-byte silence or optional mid-stream idle.
     * Exposed for deterministic tests.
     */
    sweepNow(nowMs = Date.now(), skipSleepGuard = false) {
        // OS sleep / lid-close drift guard: do not false-reset streams after host sleep.
        if (!skipSleepGuard && this.lastSweepMs > 0 && nowMs - this.lastSweepMs > 15_000) {
            for (const tunnel of this.tunnels)
                tunnel.lastActivityMs = nowMs;
            this.lastSweepMs = nowMs;
            return { slept: true, resetCount: 0 };
        }
        this.lastSweepMs = nowMs;
        const preFirstByteMs = this.idleTimeoutSec > 0 ? Math.max(15_000, this.idleTimeoutSec * 1000) : 0;
        const midStreamMs = this.midStreamTimeoutSec > 0 ? Math.max(20_000, this.midStreamTimeoutSec * 1000) : 0;
        let resetCount = 0;
        for (const tunnel of [...this.tunnels]) {
            if (!tunnel.watched || !tunnel.connected || tunnel.closed)
                continue;
            if (tunnel.clientBytes < 256)
                continue;
            const silentMs = nowMs - tunnel.lastActivityMs;
            const waitingPreFirstByte = tunnel.lastClientDataMs > tunnel.lastUpstreamDataMs;
            if (preFirstByteMs > 0 && waitingPreFirstByte && silentMs >= preFirstByteMs) {
                const sec = Math.floor(silentMs / 1000);
                this.stats.stalledResets += 1;
                resetCount += 1;
                this.onLog('WARN', `antigravity-acp: [stream-proxy] reset stalled AI stream (${tunnel.host}:${tunnel.port}, no upstream bytes for ${sec}s) to trigger built-in fast retry`);
                tunnel.closed = true;
                this.tunnels.delete(tunnel);
                tunnel.upstreamSocket.destroy();
                tunnel.clientSocket.destroy();
            }
            else if (midStreamMs > 0 && !waitingPreFirstByte && silentMs >= midStreamMs) {
                const sec = Math.floor(silentMs / 1000);
                this.stats.midStreamRecycles += 1;
                resetCount += 1;
                this.onLog('WARN', `antigravity-acp: [stream-proxy] recycled mid-stream/idle AI tunnel (${tunnel.host}:${tunnel.port}, silent ${sec}s)`);
                tunnel.closed = true;
                this.tunnels.delete(tunnel);
                try {
                    tunnel.upstreamSocket.end();
                    tunnel.clientSocket.end();
                }
                catch { /* ignore */ }
                tunnel.recycleTimer = setTimeout(() => {
                    tunnel.recycleTimer = null;
                    if (!tunnel.upstreamSocket.destroyed)
                        tunnel.upstreamSocket.destroy();
                    if (!tunnel.clientSocket.destroyed)
                        tunnel.clientSocket.destroy();
                }, 300);
                tunnel.recycleTimer.unref?.();
            }
        }
        return { slept: false, resetCount };
    }
    /** Start listening on loopback and arm the 2-second tunnel watchdog sweep. */
    async start() {
        if (this.server !== null) {
            return { host: this.host, port: this.boundPort, url: this.url };
        }
        const server = http.createServer((req, res) => this.handleHttpRequest(req, res));
        server.timeout = 0;
        server.requestTimeout = 0;
        server.on('connect', (req, socket, head) => this.handleConnect(req, socket, head));
        server.on('clientError', (_err, socket) => {
            try {
                socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
            }
            catch { /* ignore */ }
        });
        await new Promise((resolve, reject) => {
            const onErr = (err) => { reject(err); };
            server.once('error', onErr);
            server.listen(this.port, this.host, () => {
                server.off('error', onErr);
                const addr = server.address();
                this.boundPort = typeof addr === 'object' && addr !== null ? addr.port : this.port;
                this.server = server;
                resolve();
            });
        });
        this.lastSweepMs = Date.now();
        this.sweepTimer = setInterval(() => {
            try {
                this.sweepNow(Date.now());
            }
            catch { /* ignore */ }
        }, 2_000);
        this.sweepTimer.unref?.();
        this.onLog('INFO', `antigravity-acp: [stream-proxy] listening on ${this.url} (idle=${this.idleTimeoutSec}s, mid=${this.midStreamTimeoutSec}s, upstream=${this.upstreamProxy?.masked ?? 'direct'})`);
        return { host: this.host, port: this.boundPort, url: this.url };
    }
    /**
     * Record downstream bytes received from a watched AI streaming host into
     * 1-second buckets so the ACP idle watchdog can distinguish sustained SSE
     * generation (e.g. large `write_file` arguments) from brief 60s metadata polls.
     */
    recordWatchedDownstream(bytes, nowMs = Date.now()) {
        if (bytes <= 0)
            return;
        if (nowMs > this.lastWatchedDownstreamMs)
            this.lastWatchedDownstreamMs = nowMs;
        const sec = Math.floor(nowMs / 1000);
        const last = this.watchedDownstreamBuckets[this.watchedDownstreamBuckets.length - 1];
        if (last !== undefined && last.sec === sec) {
            last.bytes += bytes;
        }
        else if (last !== undefined && last.sec > sec) {
            const existing = this.watchedDownstreamBuckets.find(entry => entry.sec === sec);
            if (existing !== undefined)
                existing.bytes += bytes;
            else
                this.watchedDownstreamBuckets.push({ sec, bytes });
        }
        else {
            this.watchedDownstreamBuckets.push({ sec, bytes });
        }
        const minSec = sec - 60;
        if (this.watchedDownstreamBuckets.length > 64) {
            this.watchedDownstreamBuckets = this.watchedDownstreamBuckets.filter(entry => entry.sec >= minSec);
        }
        else {
            while (this.watchedDownstreamBuckets.length > 0 && this.watchedDownstreamBuckets[0].sec < minSec) {
                this.watchedDownstreamBuckets.shift();
            }
        }
    }
    /**
     * Summarize recent L4 downstream activity on watched AI streaming tunnels.
     * Requires an open watched tunnel, recent downstream traffic within `windowMs`,
     * and sustained delivery across at least `minActiveSeconds` distinct seconds
     * with at least `minBytes` total bytes to filter out brief `fetchAvailableModels`
     * / `loadCodeAssist` metadata polls and TLS handshakes.
     */
    getDownstreamActivity(nowMs = Date.now(), options = {}) {
        const windowMs = options.windowMs ?? 30_000;
        const minActiveSeconds = options.minActiveSeconds ?? 3;
        const minBytes = options.minBytes ?? 512;
        let activeWatchedTunnels = 0;
        for (const t of this.tunnels) {
            if (t.watched && t.connected && !t.closed)
                activeWatchedTunnels += 1;
        }
        const nowSec = Math.floor(nowMs / 1000);
        const cutoffSec = Math.floor((nowMs - windowMs) / 1000);
        let activeSeconds = 0;
        let bytesInWindow = 0;
        for (const entry of this.watchedDownstreamBuckets) {
            if (entry.sec >= cutoffSec && entry.sec <= nowSec) {
                activeSeconds += 1;
                bytesInWindow += entry.bytes;
            }
        }
        const lastDownstreamMs = this.lastWatchedDownstreamMs;
        const recent = activeWatchedTunnels > 0
            && lastDownstreamMs > 0
            && nowMs - lastDownstreamMs <= windowMs;
        const streaming = recent && activeSeconds >= minActiveSeconds && bytesInWindow >= minBytes;
        return {
            activeWatchedTunnels,
            lastDownstreamMs,
            activeSeconds,
            bytesInWindow,
            streaming,
        };
    }
    /** Current live diagnostics snapshot. */
    getStats() {
        let watchedActive = 0;
        for (const t of this.tunnels) {
            if (t.watched && !t.closed)
                watchedActive += 1;
        }
        return {
            running: this.server !== null,
            host: this.host,
            port: this.boundPort || this.port,
            idleTimeoutSec: this.idleTimeoutSec,
            midStreamTimeoutSec: this.midStreamTimeoutSec,
            upstreamProxy: this.upstreamProxy?.masked ?? '',
            activeTunnels: this.tunnels.size,
            watchedActiveTunnels: watchedActive,
            lastWatchedDownstreamMs: this.lastWatchedDownstreamMs,
            ...this.stats,
        };
    }
    /** Stop the proxy server and destroy all active tunnels immediately. */
    async stop() {
        if (this.sweepTimer !== null) {
            clearInterval(this.sweepTimer);
            this.sweepTimer = null;
        }
        this.lastWatchedDownstreamMs = 0;
        this.watchedDownstreamBuckets = [];
        for (const tunnel of [...this.tunnels]) {
            tunnel.closed = true;
            if (tunnel.connectTimer)
                clearTimeout(tunnel.connectTimer);
            if (tunnel.recycleTimer)
                clearTimeout(tunnel.recycleTimer);
            if (!tunnel.upstreamSocket.destroyed)
                tunnel.upstreamSocket.destroy();
            if (!tunnel.clientSocket.destroyed)
                tunnel.clientSocket.destroy();
        }
        this.tunnels.clear();
        const srv = this.server;
        this.server = null;
        this.boundPort = 0;
        if (srv !== null) {
            await new Promise((resolve) => {
                srv.closeAllConnections?.();
                srv.close(() => resolve());
            });
        }
    }
}
