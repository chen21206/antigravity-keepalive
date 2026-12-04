import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { connect as connectHttp2, constants as h2, sensitiveHeaders } from 'node:http2';
import { dirname, join, resolve } from 'node:path';
import { connect as connectTls } from 'node:tls';
import { fileURLToPath } from 'node:url';

const googleHost = 'daily-cloudcode-pa.googleapis.com';
const localHost = '127.0.0.1';
const proxyPort = 10808;
const idleMs = 35_000;
const responseTimeoutMs = 10_000;
const privateHeaders = ['authorization', 'cookie', 'x-goog-api-key', 'x-api-key'];
const hopHeaders = new Set([
  'connection', 'host', 'keep-alive', 'proxy-authenticate',
  'proxy-authorization', 'proxy-connection', 'te', 'trailer',
  'transfer-encoding', 'upgrade',
]);

function forwardHeaders(headers) {
  const nominated = String(headers.connection ?? '').toLowerCase().split(',').map(name => name.trim());
  return Object.fromEntries(Object.entries(headers).filter(([name]) =>
    !name.startsWith(':') && !hopHeaders.has(name) && !nominated.includes(name),
  ));
}

function tunnelToGoogle() {
  return new Promise((resolveTunnel, reject) => {
    const authority = `${googleHost}:443`;
    const request = httpRequest({
      host: localHost, port: proxyPort, method: 'CONNECT', path: authority,
      headers: { host: authority }, agent: false,
    });
    request.once('error', reject);
    request.setTimeout(responseTimeoutMs, () => request.destroy(new Error('v2rayN proxy timeout')));
    request.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error('v2rayN rejected the tunnel'));
        return;
      }
      socket.setTimeout(0);
      if (head.length) socket.unshift(head);

      const tls = connectTls({ socket, servername: googleHost, ALPNProtocols: ['h2'], rejectUnauthorized: true });
      tls.once('error', reject);
      tls.setTimeout(responseTimeoutMs, () => tls.destroy(new Error('Google TLS handshake timeout')));
      tls.once('secureConnect', () => {
        tls.setTimeout(0);
        if (tls.alpnProtocol !== 'h2') {
          tls.destroy();
          reject(new Error('Google did not negotiate HTTP/2'));
          return;
        }
        resolveTunnel(connectHttp2(`https://${googleHost}`, { createConnection: () => tls }));
      });
    });
    request.end();
  });
}

function monitorConnection(session, keepaliveMs, pingAckMs, onHeartbeat) {
  let active = 0;
  let lastResponse = Date.now();
  let pingTimer;
  let accepting = true;
  const interval = setInterval(() => {
    if (active === 0 || pingTimer || session.connecting || session.closed || session.destroyed) return;
    if (Date.now() - lastResponse < keepaliveMs) return;

    pingTimer = setTimeout(() => session.destroy(new Error('HTTP/2 PING timed out')), pingAckMs);
    session.ping(error => {
      clearTimeout(pingTimer);
      pingTimer = undefined;
      if (error) {
        session.destroy();
        return;
      }
      lastResponse = Date.now();
      onHeartbeat();
    });
  }, Math.min(1_000, keepaliveMs));
  interval.unref();
  session.on('error', () => { accepting = false; });
  session.on('goaway', () => {
    accepting = false;
    session.close();
  });
  session.once('close', () => {
    accepting = false;
    clearInterval(interval);
    clearTimeout(pingTimer);
  });

  return {
    get available() { return accepting && !session.closed && !session.destroyed; },
    request(headers) {
      const stream = session.request(headers);
      if (active++ === 0) lastResponse = Date.now();
      const markResponse = () => { lastResponse = Date.now(); };
      stream.on('response', markResponse);
      stream.on('data', markResponse);
      stream.once('close', () => { active--; });
      return stream;
    },
  };
}

export async function startRelay({
  connect = tunnelToGoogle, keepaliveMs = idleMs, pingAckMs = responseTimeoutMs,
  onHeartbeat = () => {}, onUpstreamResponse = () => {},
} = {}) {
  const basePath = `/${randomBytes(24).toString('hex')}`;
  const sessions = new Set();
  let pending;
  let channel;
  let closed = false;

  async function getChannel() {
    if (channel?.available) return channel;
    pending ??= connect().then(session => {
      if (closed) {
        session.destroy();
        throw new Error('Relay closed');
      }
      sessions.add(session);
      session.once('close', () => sessions.delete(session));
      channel = monitorConnection(session, keepaliveMs, pingAckMs, onHeartbeat);
      return channel;
    }).finally(() => { pending = undefined; });
    return pending;
  }

  const server = createServer(async (incoming, outgoing) => {
    const path = incoming.url?.slice(basePath.length) ?? '';
    if (incoming.headers.host !== `${localHost}:${server.address()?.port}` ||
        !incoming.url?.startsWith(`${basePath}/`) ||
        !/^\/v1internal(?::[a-zA-Z][\w]*|\/[\w/-]+)(?:\?.*)?$/.test(path) ||
        !['GET', 'POST'].includes(incoming.method)) {
      outgoing.writeHead(404).end();
      return;
    }

    let upstream;
    const fail = () => {
      if (outgoing.destroyed || outgoing.writableEnded) return;
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(502).end('Antigravity relay: upstream connection failed.');
    };
    outgoing.on('close', () => {
      if (upstream && !upstream.destroyed && !outgoing.writableFinished) upstream.close(h2.NGHTTP2_CANCEL);
    });
    incoming.on('error', () => upstream?.destroy());
    try {
      const connection = await getChannel();
      if (outgoing.destroyed) return;
      upstream = connection.request({
        ':method': incoming.method, ':scheme': 'https',
        ':authority': googleHost, ':path': path, ...forwardHeaders(incoming.headers),
        [sensitiveHeaders]: privateHeaders,
      });
      upstream.on('error', fail);
      upstream.once('end', () => { if (!outgoing.headersSent) fail(); });
      upstream.once('close', () => { if (!outgoing.writableEnded) fail(); });
      upstream.once('response', headers => {
        const status = Number(headers[':status']);
        onUpstreamResponse(status);
        outgoing.writeHead(status, forwardHeaders(headers));
        outgoing.flushHeaders();
        upstream.pipe(outgoing);
      });
      incoming.pipe(upstream);
    } catch {
      upstream?.destroy();
      fail();
    }
  });

  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, localHost, resolveListen);
  });
  return {
    url: `http://${localHost}:${server.address().port}${basePath}`,
    close() {
      closed = true;
      server.close();
      server.closeAllConnections();
      for (const session of sessions) session.destroy();
    },
  };
}

async function check() {
  let session;
  const relay = await startRelay({ connect: async () => {
    session = await tunnelToGoogle();
    return session;
  } });
  try {
    const response = await fetch(`${relay.url}/v1internal:loadCodeAssist`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      signal: AbortSignal.timeout(25_000),
    });
    await response.body?.cancel();
    if (response.status !== 401) throw new Error(`Expected Google to return HTTP 401 without login, got ${response.status}`);
    await new Promise((resolvePing, reject) => {
      const timer = setTimeout(() => reject(new Error('Google did not acknowledge the test PING.')), responseTimeoutMs);
      session.ping(error => {
        clearTimeout(timer);
        if (error) reject(new Error('Test PING failed.'));
        else resolvePing();
      });
    });
    console.log('Verified: v2rayN CONNECT, Google certificate, HTTP 401 without login, and HTTP/2 PING acknowledgement.');
  } finally {
    relay.close();
  }
}

async function launch() {
  const exe = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'antigravity', 'Antigravity.exe');
  if (process.platform !== 'win32' || !existsSync(exe)) throw new Error('Windows Antigravity installation was not found.');
  const previous = spawnSync('tasklist.exe', ['/FI', 'IMAGENAME eq Antigravity.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
  if (previous.status !== 0) throw new Error('Unable to check for an existing Antigravity window.');
  if (/^"Antigravity\.exe",/im.test(previous.stdout)) throw new Error('Quit the current Antigravity session before using this launcher.');

  const relay = await startRelay({
    onHeartbeat: () => console.log('Google HTTP/2 PING acknowledged.'),
    onUpstreamResponse: status => console.log(`Google response: HTTP ${status}`),
  });
  const proxy = `http://${localHost}:${proxyPort}`;
  const child = spawn(exe, [], {
    cwd: dirname(exe), stdio: 'ignore',
    env: { ...process.env, CLOUD_CODE_URL: relay.url, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: 'localhost,127.0.0.1,::1' },
  });
  child.once('error', () => {
    console.error('Could not launch Antigravity.');
    relay.close();
    process.exitCode = 1;
  });
  child.once('exit', () => relay.close());
  process.once('SIGINT', () => relay.close());
  console.log('Antigravity relay started. Keep this window open while using it.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.env.NODE_DEBUG || process.env.NODE_DEBUG_NATIVE ||
        /--tls-keylog(?:=|\s|$)/.test(process.env.NODE_OPTIONS ?? '') ||
        process.execArgv.some(option => /^--tls-keylog(?:=|$)/.test(option))) {
      throw new Error('Turn off Node debug logging and TLS key logging before starting the relay.');
    }
    const mode = process.argv[2];
    if (mode === 'check') await check();
    else if (mode === 'launch') await launch();
    else throw new Error('Choose check or launch.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
