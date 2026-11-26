import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { htmlToBlocks } from '../src/formats/html-to-blocks.js';
import { countBlocksChars, type ParsedBook } from '../src/formats/types.js';
import { hashPasswordMd5 } from '../src/storage/config-store.js';
import { buildAnnotationKey, StateStore } from '../src/storage/state-store.js';
import { syncBookAnnotations } from '../src/sync/annotation-sync.js';
import {
  BookOrbitClient,
  normalizeServerUrl,
  type ExchangeAckBookRequest,
  type ExchangeBookRequest,
  type RemoteProgress,
} from '../src/sync/bookorbit-client.js';
import { computePartialMd5FromBuffer } from '../src/sync/partial-md5.js';
import {
  checkRemoteSync,
  parseDocFragmentIndex,
  pushProgressToBookOrbit,
} from '../src/sync/sync-engine.js';
import { chapterHighlightToXPointer, resolveXPointerInBook } from '../src/sync/xpointer.js';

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
  const exchangeRequests: ExchangeBookRequest[] = [];
  const ackRequests: ExchangeAckBookRequest[] = [];
  let nextToApply: {
    add: Record<string, unknown>[];
    edit: Record<string, unknown>[];
    delete: Record<string, unknown>[];
  } = { add: [], edit: [], delete: [] };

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

      if (req.method === 'GET' && url.pathname === '/api/v1/koreader/plugin/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            pluginVersion: '1.7.0',
            serverVersion: '0.5.0',
            capabilities: ['sidecarState', 'bookmarkSync'],
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/koreader/plugin/match-check') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { hashes: string[] };
        const matches = body.hashes
          .filter((h) => h === SAMPLE_BOOK_HASH)
          .map((h) => ({
            hash: h,
            bookId: 101,
            bookFileId: 501,
            positionCompatible: true,
          }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ libraryVersion: 'v1', matches }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/koreader/plugin/annotations/exchange') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          books: ExchangeBookRequest[];
        };
        const reqBook = body.books[0]!;
        exchangeRequests.push(reqBook);

        if (reqBook.hash !== SAMPLE_BOOK_HASH) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ results: [], unmatched: [reqBook.hash], positionIncompatible: [] }));
          return;
        }

        const pending = nextToApply;
        nextToApply = { add: [], edit: [], delete: [] };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            results: [
              {
                hash: reqBook.hash,
                bookId: 101,
                applied: {
                  created: reqBook.changes.length,
                  updated: 0,
                  moved: 0,
                  unchanged: 0,
                  skippedDeleted: 0,
                  deviceDeleted: 0,
                },
                toApply: pending,
                more: false,
                skippedNoPosition: 0,
              },
            ],
            unmatched: [],
            positionIncompatible: [],
          }),
        );
        return;
      }

      if (
        req.method === 'POST' &&
        url.pathname === '/api/v1/koreader/plugin/annotations/exchange-ack'
      ) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          books: ExchangeAckBookRequest[];
        };
        ackRequests.push(body.books[0]!);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            results: [{ hash: body.books[0]!.hash, acked: body.books[0]!.applied.length }],
            unmatched: [],
            positionIncompatible: [],
          }),
        );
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

  it('converts XPointers accurately and performs two-way highlight + note exchange with BookOrbit', async () => {
    const ch0Html = `<?xml version="1.0" encoding="utf-8"?>
      <html><body>
        <h1>第一章 科学边界</h1>
        <p>汪淼觉得有些奇怪，但他还是走进了房间。</p>
        <p>物理学从来就没有存在过，将来也不会存在。</p>
        <p>重复出现的句子。中间隔开一段话。重复出现的句子。</p>
      </body></html>`;

    const blocks = htmlToBlocks(ch0Html, { resolveImage: () => null });
    const charCount = countBlocksChars(blocks);
    const parsedBook: ParsedBook = {
      filePath: path.join(tempDir, 'threebody.epub'),
      format: 'epub',
      partialMd5: SAMPLE_BOOK_HASH,
      metadata: { title: '三体', authors: ['刘慈欣'] },
      toc: [{ label: '第一章 科学边界', chapterIndex: 0, depth: 0 }],
      totalChars: charCount,
      chapters: [
        {
          index: 0,
          id: 'ch0',
          href: 'ch0.xhtml',
          title: '第一章 科学边界',
          blocks,
          charCount,
          charOffsetStart: 0,
          rawHtml: ch0Html,
        },
      ],
      async getImage() {
        return null;
      },
      close() {},
    };

    // Verify DOM CREngine XPointer generation & exact resolution
    const quote = '物理学从来就没有存在过';
    const xp = chapterHighlightToXPointer(parsedBook.chapters[0]!, 26, 26 + quote.length, quote);
    expect(xp.pos0).toBe('/body/DocFragment[1]/body/p[2]/text().0');
    expect(xp.pos1).toBe(`/body/DocFragment[1]/body/p[2]/text().${quote.length}`);

    const resolvedExact = resolveXPointerInBook(parsedBook, {
      pos0: xp.pos0,
      pos1: xp.pos1,
      text: quote,
    });
    expect(resolvedExact).toMatchObject({
      ok: true,
      chapterIndex: 0,
      corrected: false,
      pos0: xp.pos0,
      pos1: xp.pos1,
    });

    // Ambiguous repeated text with broken XPointer must NOT guess a passage
    const ambiguous = resolveXPointerInBook(parsedBook, {
      pos0: '/invalid',
      pos1: '/invalid',
      text: '重复出现的句子',
    });
    expect(ambiguous.ok).toBe(false);

    const client = new BookOrbitClient({
      serverUrl: baseUrl,
      username: TEST_USER,
      passwordMd5: TEST_PASS_MD5,
      deviceId: 'tuireader-hl01',
      deviceName: 'TUIReader',
    });

    const statePath = path.join(tempDir, 'state.json');
    const store = new StateStore(statePath);
    store.upsertBook({
      partialMd5: SAMPLE_BOOK_HASH,
      filePath: parsedBook.filePath,
      format: 'epub',
      title: '三体',
      authors: ['刘慈欣'],
      bookorbitBookId: 101,
      bookorbitFileId: 501,
      progress: { chapterIndex: 0, charOffset: 0, percentage: 0.1, updatedAt: 1700000000 },
      addedAt: 1700000000,
    });

    // Round 1: Fresh local copy (0 local highlights) reports `sidecarState: 'new'` and pulls a web highlight + note
    exchangeRequests.length = 0;
    ackRequests.length = 0;
    nextToApply = {
      add: [
        {
          serverId: 77,
          version: 2,
          datetime: '2026-11-26 10:00:00',
          datetimeUpdated: '2026-11-26 10:05:00',
          drawer: 'lighten',
          color: 'yellow',
          text: quote,
          note: '叶文洁与杨冬的伏笔',
          chapter: '第一章 科学边界',
          posFormat: 'xpointer',
          pos0: xp.pos0,
          pos1: xp.pos1,
          pageno: null,
        },
      ],
      edit: [],
      delete: [],
    };

    const round1 = await syncBookAnnotations({
      client,
      partialMd5: SAMPLE_BOOK_HASH,
      book: parsedBook,
      highlights: store.listHighlights(SAMPLE_BOOK_HASH),
      syncState: store.getByHash(SAMPLE_BOOK_HASH)?.annotationSync,
      bookorbitFileId: 501,
    });
    store.setBookHighlightsAndSyncState(SAMPLE_BOOK_HASH, round1.highlights, round1.syncState);

    expect(exchangeRequests[0]!.sidecarState).toBe('new');
    expect(exchangeRequests[0]!.keysComplete).toBe(true);
    expect(round1.summary).toMatchObject({ uploaded: 0, applied: 1, deleted: 0, failed: 0 });
    expect(ackRequests).toHaveLength(1);
    expect(ackRequests[0]!.applied[0]).toMatchObject({
      serverId: 77,
      version: 2,
      status: 'applied',
      verified: true,
      corrected: false,
    });
    expect(store.listHighlights(SAMPLE_BOOK_HASH)).toHaveLength(1);
    expect(store.listHighlights(SAMPLE_BOOK_HASH)[0]!.note).toBe('叶文洁与杨冬的伏笔');

    // Round 2: Edit the pulled highlight's note locally via Shift+K flow AND add a new local highlight.
    // Verify: untouched fields stay intact, edited note + new highlight upload, `sidecarState` is now `'known'`.
    const pulledHl = store.listHighlights(SAMPLE_BOOK_HASH)[0]!;
    store.updateHighlightNote(SAMPLE_BOOK_HASH, pulledHl.id, '改写后的终端批注');

    const localQuote = '汪淼觉得有些奇怪';
    const localXp = chapterHighlightToXPointer(parsedBook.chapters[0]!, 8, 8 + localQuote.length, localQuote);
    store.saveHighlight(SAMPLE_BOOK_HASH, {
      chapterIndex: 0,
      chapterTitle: '第一章 科学边界',
      startOffset: 8,
      endOffset: 8 + localQuote.length,
      text: localQuote,
      pos0: localXp.pos0,
      pos1: localXp.pos1,
    });

    const round2 = await syncBookAnnotations({
      client,
      partialMd5: SAMPLE_BOOK_HASH,
      book: parsedBook,
      highlights: store.listHighlights(SAMPLE_BOOK_HASH),
      syncState: store.getByHash(SAMPLE_BOOK_HASH)?.annotationSync,
      bookorbitFileId: 501,
    });
    store.setBookHighlightsAndSyncState(SAMPLE_BOOK_HASH, round2.highlights, round2.syncState);

    const req2 = exchangeRequests[exchangeRequests.length - 1]!;
    expect(req2.sidecarState).toBe('known');
    expect(req2.keys).toHaveLength(2);
    expect(round2.summary.uploaded).toBe(2);
    expect(req2.changes.some((c) => c.text === quote && c.note === '改写后的终端批注')).toBe(true);
    expect(req2.changes.some((c) => c.text === localQuote)).toBe(true);

    // Round 3: Server deletes the first highlight (`toApply.delete`) while nothing changed locally -> 0 uploads, 1 deleted
    nextToApply = {
      add: [],
      edit: [],
      delete: [
        {
          serverId: 77,
          key: buildAnnotationKey('2026-11-26 10:00:00', xp.pos0),
          datetime: '2026-11-26 10:00:00',
        },
      ],
    };

    const round3 = await syncBookAnnotations({
      client,
      partialMd5: SAMPLE_BOOK_HASH,
      book: parsedBook,
      highlights: store.listHighlights(SAMPLE_BOOK_HASH),
      syncState: store.getByHash(SAMPLE_BOOK_HASH)?.annotationSync,
      bookorbitFileId: 501,
    });
    store.setBookHighlightsAndSyncState(SAMPLE_BOOK_HASH, round3.highlights, round3.syncState);

    expect(round3.summary).toMatchObject({ uploaded: 0, applied: 0, deleted: 1 });
    expect(store.listHighlights(SAMPLE_BOOK_HASH)).toHaveLength(1);
    expect(store.listHighlights(SAMPLE_BOOK_HASH)[0]!.text).toBe(localQuote);
  });
});
