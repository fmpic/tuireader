import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPasswordMd5 } from '../src/storage/config-store.js';
import {
  BookOrbitClient,
  normalizeServerUrl,
  type RemoteProgress,
} from '../src/sync/bookorbit-client.js';
import { computePartialMd5FromBuffer } from '../src/sync/partial-md5.js';
import {
  checkRemoteSync,
  parseDocFragmentIndex,
  pushProgressToBookOrbit,
} from '../src/sync/sync-engine.js';

describe('BookOrbit KOReader API & manual sync integration', () => {
  const TEST_USER = 'reader_alice';
  const TEST_PASS = 'secret-pass-123';
  const TEST_PASS_MD5 = hashPasswordMd5(TEST_PASS);
  const SAMPLE_BOOK_BYTES = Buffer.from('PK\x03\x04' + 'BookOrbit test epub payload '.repeat(200));
  const SAMPLE_BOOK_HASH = computePartialMd5FromBuffer(SAMPLE_BOOK_BYTES);

  let server: http.Server;
  let baseUrl = '';
  let tempDir = '';
  const progressStore = new Map<string, RemoteProgress>();

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tuireader-bo-'));

    server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const authUser = req.headers['x-auth-user'];
      const authKey = req.headers['x-auth-key'];

      if (authUser !== TEST_USER || authKey !== TEST_PASS_MD5) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Invalid credentials' }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/koreader/users/auth') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ authorized: 'OK', username: TEST_USER }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/koreader/plugin/catalog/books') {
        const q = (url.searchParams.get('q') || '').toLowerCase();
        const items = [
          {
            id: 101,
            title: '三体',
            authors: ['刘慈欣'],
            seriesId: null,
            seriesName: '地球往事',
            seriesIndex: 1,
            progressPercentage: 45,
            lastReadAt: '2026-11-20T10:00:00.000Z',
            readStatus: 'reading',
            formats: ['epub', 'mobi'],
            hasCover: false,
            thumbnailUrl: null,
            detailUrl: '/api/v1/koreader/plugin/catalog/books/101',
            addedAt: '2026-11-01T00:00:00.000Z',
            updatedAt: '2026-11-20T10:00:00.000Z',
          },
        ].filter((b) => !q || b.title.toLowerCase().includes(q));

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            items,
            total: items.length,
            page: 1,
            size: 25,
            hasNext: false,
            hasPrevious: false,
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/koreader/plugin/catalog/books/101') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 101,
            title: '三体',
            authors: ['刘慈欣'],
            seriesId: null,
            seriesName: '地球往事',
            seriesIndex: 1,
            progressPercentage: 45,
            lastReadAt: null,
            readStatus: 'reading',
            formats: ['epub'],
            hasCover: false,
            thumbnailUrl: null,
            detailUrl: '/api/v1/koreader/plugin/catalog/books/101',
            addedAt: '2026-11-01T00:00:00.000Z',
            updatedAt: '2026-11-20T10:00:00.000Z',
            subtitle: null,
            description: '科幻小说经典',
            publisher: '重庆出版社',
            publishedYear: 2008,
            language: 'zh',
            libraryName: 'Main',
            rating: 5,
            files: [
              {
                id: 501,
                format: 'epub',
                role: 'primary',
                downloadVariant: 'original',
                sizeBytes: SAMPLE_BOOK_BYTES.length,
                fileHash: SAMPLE_BOOK_HASH,
                downloadUrl: '/api/v1/koreader/plugin/catalog/files/501/download',
                devicePath: '三体.epub',
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/koreader/plugin/catalog/files/501/download') {
        res.writeHead(200, {
          'Content-Type': 'application/epub+zip',
          'Content-Length': String(SAMPLE_BOOK_BYTES.length),
          'x-bookorbit-file-hash': SAMPLE_BOOK_HASH,
        });
        res.end(SAMPLE_BOOK_BYTES);
        return;
      }

      if (req.method === 'GET' && url.pathname.startsWith('/api/v1/koreader/syncs/progress/')) {
        const docHash = decodeURIComponent(url.pathname.slice('/api/v1/koreader/syncs/progress/'.length));
        const stored = progressStore.get(docHash);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(stored ?? {}));
        return;
      }

      if (req.method === 'PUT' && url.pathname === '/api/v1/koreader/syncs/progress') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RemoteProgress;
        if (body.document === '00000000000000000000000000000000') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Book not found for the given document hash' }));
          return;
        }
        progressStore.set(body.document, {
          ...body,
          timestamp: body.timestamp ?? Math.floor(Date.now() / 1000),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ document: body.document, timestamp: body.timestamp }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind mock server');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('normalizes BookOrbit server URLs like the KOReader plugin', () => {
    expect(normalizeServerUrl('https://books.example.com/')).toBe('https://books.example.com/api/v1');
    expect(normalizeServerUrl('https://books.example.com/api/v1/koreader')).toBe('https://books.example.com/api/v1');
    expect(normalizeServerUrl('http://127.0.0.1:8080/api/v1/')).toBe('http://127.0.0.1:8080/api/v1');
    expect(normalizeServerUrl('not a url')).toBeNull();
  });

  it('authenticates, browses catalog, downloads book with partial MD5 verification, and syncs progress', async () => {
    const client = new BookOrbitClient({
      serverUrl: baseUrl,
      username: TEST_USER,
      passwordMd5: TEST_PASS_MD5,
      deviceId: 'tuireader-test01',
      deviceName: 'TUIReader',
    });

    // 1. Auth
    const auth = await client.testAuth();
    expect(auth).toEqual({ authorized: 'OK', username: TEST_USER });

    // 2. Catalog list & detail
    const page = await client.listBooks({ q: '三体' });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]!.title).toBe('三体');

    const detail = await client.getBookDetail(101);
    expect(detail.files).toHaveLength(1);

    // 3. Download file + verify partial MD5
    const destPath = path.join(tempDir, 'threebody.epub');
    let lastProgress = 0;
    const dl = await client.downloadFile(detail.files[0]!, destPath, (received) => {
      lastProgress = received;
    });
    expect(dl.partialMd5).toBe(SAMPLE_BOOK_HASH);
    expect(lastProgress).toBe(SAMPLE_BOOK_BYTES.length);
    expect((await fs.readFile(destPath)).equals(SAMPLE_BOOK_BYTES)).toBe(true);

    // 4. Manual sync: remote empty -> push -> in_sync -> conflict detection
    const emptyCheck = await checkRemoteSync(client, {
      partialMd5: SAMPLE_BOOK_HASH,
      percentage: 0.25,
      updatedAt: 1700000100,
    });
    expect(emptyCheck.kind).toBe('remote_empty');

    const pushed = await pushProgressToBookOrbit(client, {
      partialMd5: SAMPLE_BOOK_HASH,
      percentage: 0.25,
      updatedAt: 1700000100,
    });
    expect(pushed.ok).toBe(true);

    const sameCheck = await checkRemoteSync(client, {
      partialMd5: SAMPLE_BOOK_HASH,
      percentage: 0.252,
      updatedAt: 1700000120,
    });
    expect(sameCheck.kind).toBe('in_sync');

    // Simulate another device (KOReader) reading further ahead
    progressStore.set(SAMPLE_BOOK_HASH, {
      document: SAMPLE_BOOK_HASH,
      percentage: 0.62,
      progress: '/body/DocFragment[7]/body/p[3]/text().0',
      device: 'Kindle',
      device_name: 'My Kindle',
      timestamp: 1700000500,
    });

    const conflictCheck = await checkRemoteSync(client, {
      partialMd5: SAMPLE_BOOK_HASH,
      percentage: 0.25,
      updatedAt: 1700000100,
    });
    expect(conflictCheck.kind).toBe('conflict');
    if (conflictCheck.kind === 'conflict') {
      expect(conflictCheck.remoteIsAhead).toBe(true);
      expect(conflictCheck.remoteIsNewer).toBe(true);
      expect(parseDocFragmentIndex(conflictCheck.remote.progress)).toBe(6);
    }

    // 5. Unmatched book 404 handling
    const unmatchedPush = await pushProgressToBookOrbit(client, {
      partialMd5: '00000000000000000000000000000000',
      percentage: 0.1,
      updatedAt: 1700000100,
    });
    expect(unmatchedPush.ok).toBe(false);
    if (!unmatchedPush.ok) {
      expect(unmatchedPush.unmatched).toBe(true);
    }
  });
});
