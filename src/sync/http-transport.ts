import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { Readable } from 'node:stream';

export interface HttpRequestOptions {
  url: string;
  method: 'GET' | 'PUT' | 'POST' | 'HEAD';
  headers?: Record<string, string>;
  body?: string | Buffer;
  proxyUrl?: string;
  timeoutMs?: number;
  maxRedirects?: number;
}

export interface HttpResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  stream: Readable;
  readText(): Promise<string>;
  readBuffer(): Promise<Buffer>;
}

const VALID_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);

let cachedCaCerts: string[] | undefined;

function getCombinedCaCertificates(): string[] | undefined {
  if (cachedCaCerts !== undefined) return cachedCaCerts;
  const getCa = (tls as unknown as { getCACertificates?: (type: string) => string[] }).getCACertificates;
  if (typeof getCa !== 'function') return undefined;
  try {
    const def = getCa('default') || [];
    const sys = getCa('system') || [];
    if (sys.length > 0) {
      cachedCaCerts = [...def, ...sys];
      return cachedCaCerts;
    }
  } catch {
    // Fallback to Node default CAs
  }
  return undefined;
}

/**
 * Normalizes a user-provided proxy string.
 * Accepts `http://...`, `https://...`, `socks5://...`, `socks5h://...`,
 * or bare `host:port` (auto-prefixed with `http://`).
 */
export function normalizeProxyUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (/\s/.test(trimmed)) return null;

  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;

  try {
    const parsed = new URL(candidate);
    if (!VALID_PROXY_PROTOCOLS.has(parsed.protocol)) return null;
    if (!parsed.hostname) return null;
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function isNoProxyHost(hostname: string, noProxyEnv?: string): boolean {
  if (!noProxyEnv) return false;
  const host = hostname.toLowerCase();
  for (const rawEntry of noProxyEnv.split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    const clean = entry.replace(/:\d+$/, '').replace(/^\./, '');
    if (!clean) continue;
    if (host === clean || host.endsWith(`.${clean}`)) return true;
  }
  return false;
}

export function resolveProxyForUrl(
  targetUrl: URL,
  explicitProxy?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (explicitProxy && explicitProxy.trim()) {
    return normalizeProxyUrl(explicitProxy);
  }
  const noProxy = env.NO_PROXY || env.no_proxy;
  if (isNoProxyHost(targetUrl.hostname, noProxy)) {
    return null;
  }

  const rawEnvProxy =
    targetUrl.protocol === 'https:'
      ? env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy
      : env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy;

  if (!rawEnvProxy) return null;
  return normalizeProxyUrl(rawEnvProxy);
}

function buildProxyAuthHeader(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const user = decodeURIComponent(proxyUrl.username);
  const pass = decodeURIComponent(proxyUrl.password);
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

function openHttpConnectTunnel(
  proxy: URL,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
    const ca = getCombinedCaCertificates();
    const auth = buildProxyAuthHeader(proxy);
    const connectHeaders: Record<string, string> = {
      Host: `${targetHost}:${targetPort}`,
      'Proxy-Connection': 'Keep-Alive',
    };
    if (auth) connectHeaders['Proxy-Authorization'] = auth;

    const transport = proxy.protocol === 'https:' ? https : http;
    const req = transport.request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: connectHeaders,
      ...(proxy.protocol === 'https:' && ca ? { ca } : {}),
    });

    const timer = setTimeout(() => {
      req.destroy(new Error(`连接代理超时 (${proxy.hostname}:${proxyPort})`));
    }, timeoutMs);

    req.once('connect', (res, socket, head) => {
      clearTimeout(timer);
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(
          new Error(
            res.statusCode === 407
              ? '代理服务器需要认证 (HTTP 407 Proxy Authentication Required)'
              : `代理 CONNECT 失败 (HTTP ${res.statusCode})`,
          ),
        );
        return;
      }
      if (head && head.length > 0) {
        socket.unshift(head);
      }
      resolve(socket);
    });

    req.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    req.end();
  });
}

function openSocks5Tunnel(
  proxy: URL,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const proxyPort = Number(proxy.port) || 1080;
    const hasAuth = Boolean(proxy.username || proxy.password);
    const socket = net.connect({ host: proxy.hostname, port: proxyPort });
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };

    const timer = setTimeout(() => {
      fail(new Error(`连接 SOCKS5 代理超时 (${proxy.hostname}:${proxyPort})`));
    }, timeoutMs);

    socket.once('error', fail);

    const readExact = (count: number): Promise<Buffer> =>
      new Promise((res, rej) => {
        const tryRead = () => {
          const chunk = socket.read(count) as Buffer | null;
          if (chunk && chunk.length === count) {
            cleanup();
            res(chunk);
          } else if (chunk) {
            socket.unshift(chunk);
          }
        };
        const onReadable = () => tryRead();
        const onErr = (err: Error) => {
          cleanup();
          rej(err);
        };
        const onClose = () => {
          cleanup();
          rej(new Error('SOCKS5 代理意外断开连接'));
        };
        const cleanup = () => {
          socket.off('readable', onReadable);
          socket.off('error', onErr);
          socket.off('close', onClose);
        };
        socket.on('readable', onReadable);
        socket.once('error', onErr);
        socket.once('close', onClose);
        tryRead();
      });

    socket.once('connect', async () => {
      try {
        // 1. Greeting: VER=5, NMETHODS, METHODS (0x00 no-auth, optional 0x02 user/pass)
        const methods = hasAuth ? [0x00, 0x02] : [0x00];
        socket.write(Buffer.from([0x05, methods.length, ...methods]));

        const greetingReply = await readExact(2);
        if (greetingReply[0] !== 0x05) {
          throw new Error('SOCKS5 协议版本不匹配');
        }
        const chosenMethod = greetingReply[1]!;
        if (chosenMethod === 0xff) {
          throw new Error('SOCKS5 代理拒绝认证方式');
        }

        // 2. Optional RFC 1929 username/password subnegotiation
        if (chosenMethod === 0x02) {
          const uBuf = Buffer.from(decodeURIComponent(proxy.username), 'utf8');
          const pBuf = Buffer.from(decodeURIComponent(proxy.password), 'utf8');
          socket.write(Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pBuf.length]), pBuf]));
          const authReply = await readExact(2);
          if (authReply[1] !== 0x00) {
            throw new Error('SOCKS5 代理用户名或密码认证失败');
          }
        }

        // 3. CONNECT request using domain name ATYP=0x03 (remote DNS resolution like socks5h)
        const hostBuf = Buffer.from(targetHost, 'utf8');
        const portBuf = Buffer.alloc(2);
        portBuf.writeUInt16BE(targetPort, 0);
        socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]));

        const replyHdr = await readExact(4);
        if (replyHdr[0] !== 0x05 || replyHdr[1] !== 0x00) {
          throw new Error(`SOCKS5 CONNECT 失败 (reply code: ${replyHdr[1]})`);
        }
        const atyp = replyHdr[3]!;
        if (atyp === 0x01) {
          await readExact(4 + 2);
        } else if (atyp === 0x03) {
          const lenBuf = await readExact(1);
          await readExact(lenBuf[0]! + 2);
        } else if (atyp === 0x04) {
          await readExact(16 + 2);
        }

        settled = true;
        clearTimeout(timer);
        socket.off('error', fail);
        resolve(socket);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

function formatErrorDetail(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const parts: string[] = [];
  const withCode = err as Error & { code?: string; cause?: unknown };
  if (withCode.code) parts.push(withCode.code);
  if (err.message) parts.push(err.message);
  if (withCode.cause && withCode.cause !== err) {
    parts.push(`(${formatErrorDetail(withCode.cause)})`);
  }
  return parts.join(' ').trim() || 'unknown error';
}

function readStreamToBuffer(stream: Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    stream.once('end', () => resolve(Buffer.concat(chunks)));
    stream.once('error', reject);
  });
}

async function performSingleRequest(
  target: URL,
  method: 'GET' | 'PUT' | 'POST' | 'HEAD',
  headers: Record<string, string>,
  body: Buffer | undefined,
  proxyStr: string | null,
  timeoutMs: number,
): Promise<HttpResponse> {
  const isHttps = target.protocol === 'https:';
  const targetPort = Number(target.port) || (isHttps ? 443 : 80);
  const ca = getCombinedCaCertificates();
  const reqHeaders: Record<string, string> = { ...headers };
  if (body !== undefined && !('Content-Length' in reqHeaders) && !('content-length' in reqHeaders)) {
    reqHeaders['Content-Length'] = String(body.byteLength);
  }

  let reqOptions: http.RequestOptions | https.RequestOptions;
  let transport: typeof http | typeof https = isHttps ? https : http;

  if (!proxyStr) {
    reqOptions = {
      protocol: target.protocol,
      hostname: target.hostname,
      port: targetPort,
      method,
      path: `${target.pathname}${target.search}`,
      headers: reqHeaders,
      ...(isHttps && ca ? { ca } : {}),
    };
  } else {
    const proxy = new URL(proxyStr);
    const isSocks = proxy.protocol === 'socks5:' || proxy.protocol === 'socks5h:';

    if (!isSocks && !isHttps) {
      // Plain HTTP target over HTTP/HTTPS proxy: send absolute-form request URL directly to proxy
      const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
      const auth = buildProxyAuthHeader(proxy);
      if (auth) reqHeaders['Proxy-Authorization'] = auth;
      reqHeaders.Host = target.host;
      transport = proxy.protocol === 'https:' ? https : http;
      reqOptions = {
        protocol: proxy.protocol,
        hostname: proxy.hostname,
        port: proxyPort,
        method,
        path: target.toString(),
        headers: reqHeaders,
        ...(proxy.protocol === 'https:' && ca ? { ca } : {}),
      };
    } else {
      // Tunnel required (HTTPS over HTTP/HTTPS proxy, or HTTP/HTTPS over SOCKS5 proxy)
      const rawSocket = isSocks
        ? await openSocks5Tunnel(proxy, target.hostname, targetPort, timeoutMs)
        : await openHttpConnectTunnel(proxy, target.hostname, targetPort, timeoutMs);

      const finalSocket: net.Socket = isHttps
        ? tls.connect({
            socket: rawSocket,
            servername: net.isIP(target.hostname) ? undefined : target.hostname,
            ...(ca ? { ca } : {}),
          })
        : rawSocket;

      reqOptions = {
        protocol: target.protocol,
        hostname: target.hostname,
        port: targetPort,
        method,
        path: `${target.pathname}${target.search}`,
        headers: reqHeaders,
        agent: false,
        createConnection: () => finalSocket,
      };
    }
  }

  return new Promise<HttpResponse>((resolve, reject) => {
    const req = transport.request(reqOptions, (res) => {
      clearTimeout(timer);
      const statusCode = res.statusCode ?? 0;
      const response: HttpResponse = {
        statusCode,
        headers: res.headers,
        stream: res,
        async readBuffer() {
          return readStreamToBuffer(res);
        },
        async readText() {
          const buf = await readStreamToBuffer(res);
          return buf.toString('utf8');
        },
      };
      resolve(response);
    });

    const timer = setTimeout(() => {
      req.destroy(new Error(`请求超时 (${timeoutMs}ms)`));
    }, timeoutMs);

    req.once('error', (err) => {
      clearTimeout(timer);
      reject(new Error(formatErrorDetail(err)));
    });

    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

export async function httpRequest(opts: HttpRequestOptions): Promise<HttpResponse> {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const maxRedirects = opts.maxRedirects ?? 5;
  const bodyBuf =
    opts.body === undefined
      ? undefined
      : typeof opts.body === 'string'
        ? Buffer.from(opts.body, 'utf8')
        : opts.body;

  let currentUrl = new URL(opts.url);
  let currentMethod = opts.method;
  let currentBody = bodyBuf;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const proxyStr = resolveProxyForUrl(currentUrl, opts.proxyUrl);
    const res = await performSingleRequest(
      currentUrl,
      currentMethod,
      opts.headers ?? {},
      currentBody,
      proxyStr,
      timeoutMs,
    );

    const isRedirect =
      res.statusCode === 301 ||
      res.statusCode === 302 ||
      res.statusCode === 303 ||
      res.statusCode === 307 ||
      res.statusCode === 308;

    const location = res.headers.location;
    if (!isRedirect || !location || hop === maxRedirects) {
      return res;
    }

    // Drain redirected body before following
    res.stream.resume();
    const nextUrl = new URL(location, currentUrl);
    if (res.statusCode === 303) {
      currentMethod = 'GET';
      currentBody = undefined;
    }
    currentUrl = nextUrl;
  }

  throw new Error('重定向次数过多');
}
