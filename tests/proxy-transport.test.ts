import http from 'node:http';
import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPasswordMd5 } from '../src/storage/config-store.js';
import { BookOrbitClient } from '../src/sync/bookorbit-client.js';
import { normalizeProxyUrl, resolveProxyForUrl } from '../src/sync/http-transport.js';

describe('Proxy transport (HTTP proxy, CONNECT tunnel, SOCKS5)', () => {
  const TEST_USER = 'koreader';
  const TEST_PASS_MD5 = hashPasswordMd5('pass123');

  let targetServer: http.Server;
  let targetPort = 0;

  let httpProxyServer: http.Server;
  let httpProxyPort = 0;
  let httpProxyHits = 0;
  let lastProxyAuth = '';

  let socks5Server: net.Server;
  let socks5Port = 0;
  let socks5Hits = 0;

  beforeAll(async () => {
    // 1. Target mock BookOrbit server
    targetServer = http.createServer((req, res) => {
      if (req.url === '/api/v1/koreader/users/auth') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ authorized: 'OK', username: req.headers['x-auth-user'] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
    targetPort = (targetServer.address() as net.AddressInfo).port;

    // 2. Local HTTP proxy server supporting both absolute-URI HTTP forwarding and CONNECT tunneling
    httpProxyServer = http.createServer((req, res) => {
      httpProxyHits++;
      lastProxyAuth = String(req.headers['proxy-authorization'] || '');
      const expectedAuth = `Basic ${Buffer.from('corpuser:corppass').toString('base64')}`;
      if (lastProxyAuth !== expectedAuth) {
        res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="corp"' });
        res.end('Proxy auth required');
        return;
      }
      const targetUrl = new URL(req.url!);
      const upstream = http.request(
        {
          hostname: targetUrl.hostname,
          port: targetUrl.port,
          path: targetUrl.pathname + targetUrl.search,
          method: req.method,
          headers: req.headers,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          upRes.pipe(res);
        },
      );
      req.pipe(upstream);
    });
    httpProxyServer.on('connect', (req, clientSocket, head) => {
      httpProxyHits++;
      const [host, portStr] = (req.url || '').split(':');
      const serverSocket = net.connect(Number(portStr), host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) serverSocket.write(head);
        serverSocket.pipe(clientSocket);
        clientSocket.pipe(serverSocket);
      });
      serverSocket.on('error', () => clientSocket.destroy());
    });
    await new Promise<void>((resolve) => httpProxyServer.listen(0, '127.0.0.1', resolve));
    httpProxyPort = (httpProxyServer.address() as net.AddressInfo).port;

    // 3. Local minimal RFC 1928 + RFC 1929 SOCKS5 proxy server
    socks5Server = net.createServer((client) => {
      let stage = 0;
      let buf = Buffer.alloc(0);

      const onData = (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (stage === 0) {
          if (buf.length < 2) return;
          const nmethods = buf[1]!;
          if (buf.length < 2 + nmethods) return;
          const methods = buf.subarray(2, 2 + nmethods);
          buf = buf.subarray(2 + nmethods);
          if (methods.includes(0x02)) {
            stage = 1;
            client.write(Buffer.from([0x05, 0x02]));
          } else {
            stage = 2;
            client.write(Buffer.from([0x05, 0x00]));
          }
        }
        if (stage === 1) {
          if (buf.length < 2) return;
          const ulen = buf[1]!;
          if (buf.length < 2 + ulen + 1) return;
          const plen = buf[2 + ulen]!;
          if (buf.length < 3 + ulen + plen) return;
          const user = buf.subarray(2, 2 + ulen).toString('utf8');
          const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
          buf = buf.subarray(3 + ulen + plen);
          if (user === 'suser' && pass === 'spass') {
            stage = 2;
            client.write(Buffer.from([0x01, 0x00]));
          } else {
            client.end(Buffer.from([0x01, 0x01]));
            return;
          }
        }
        if (stage === 2) {
          if (buf.length < 5) return;
          const atyp = buf[3]!;
          if (atyp !== 0x03) return;
          const hostLen = buf[4]!;
          if (buf.length < 5 + hostLen + 2) return;
          const host = buf.subarray(5, 5 + hostLen).toString('utf8');
          const port = buf.readUInt16BE(5 + hostLen);
          const rest = buf.subarray(5 + hostLen + 2);
          stage = 3;
          client.off('data', onData);
          socks5Hits++;

          const upstream = net.connect(port, host, () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            if (rest.length > 0) upstream.write(rest);
            upstream.pipe(client);
            client.pipe(upstream);
          });
          upstream.on('error', () => client.destroy());
        }
      };

      client.on('data', onData);
    });
    await new Promise<void>((resolve) => socks5Server.listen(0, '127.0.0.1', resolve));
    socks5Port = (socks5Server.address() as net.AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
    await new Promise<void>((resolve) => httpProxyServer.close(() => resolve()));
    await new Promise<void>((resolve) => socks5Server.close(() => resolve()));
  });

  it('normalizes proxy URLs and resolves env/NO_PROXY rules cleanly', () => {
    expect(normalizeProxyUrl('127.0.0.1:7890')).toBe('http://127.0.0.1:7890');
    expect(normalizeProxyUrl('http://proxy.corp:8080/')).toBe('http://proxy.corp:8080');
    expect(normalizeProxyUrl('socks5://127.0.0.1:1080')).toBe('socks5://127.0.0.1:1080');
    expect(normalizeProxyUrl('ftp://invalid:21')).toBeNull();

    const httpsTarget = new URL('https://book.example.com/api/v1/koreader/users/auth');
    expect(
      resolveProxyForUrl(httpsTarget, undefined, { HTTPS_PROXY: 'http://127.0.0.1:7890' }),
    ).toBe('http://127.0.0.1:7890');

    expect(
      resolveProxyForUrl(httpsTarget, undefined, {
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        NO_PROXY: 'localhost,.example.com',
      }),
    ).toBeNull();

    // Explicit proxy overrides env & NO_PROXY
    expect(
      resolveProxyForUrl(httpsTarget, 'socks5://127.0.0.1:1080', {
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        NO_PROXY: '*',
      }),
    ).toBe('socks5://127.0.0.1:1080');
  });

  it('routes BookOrbitClient requests through an authenticated HTTP proxy', async () => {
    const client = new BookOrbitClient({
      serverUrl: `http://127.0.0.1:${targetPort}`,
      username: TEST_USER,
      passwordMd5: TEST_PASS_MD5,
      deviceId: 'tuireader-proxy1',
      proxyUrl: `http://corpuser:corppass@127.0.0.1:${httpProxyPort}`,
    });

    const auth = await client.testAuth();
    expect(auth).toEqual({ authorized: 'OK', username: TEST_USER });
    expect(httpProxyHits).toBeGreaterThan(0);
  });

  it('routes BookOrbitClient requests through an authenticated SOCKS5 proxy', async () => {
    const client = new BookOrbitClient({
      serverUrl: `http://127.0.0.1:${targetPort}`,
      username: TEST_USER,
      passwordMd5: TEST_PASS_MD5,
      deviceId: 'tuireader-proxy2',
      proxyUrl: `socks5://suser:spass@127.0.0.1:${socks5Port}`,
    });

    const auth = await client.testAuth();
    expect(auth).toEqual({ authorized: 'OK', username: TEST_USER });
    expect(socks5Hits).toBe(1);
  });
});
