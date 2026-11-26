import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { loadBook } from '../src/formats/loader.js';
import { decompressPalmDocLz77, stripMobiTrailingBytes } from '../src/formats/mobi.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

/**
 * Builds a valid synthetic PalmDB/MOBI6 binary file for deterministic testing.
 */
function buildSyntheticMobi(opts: {
  title: string;
  author: string;
  html: string;
  images: Buffer[];
  compression?: 1 | 2;
}): Buffer {
  const compression = opts.compression ?? 1;
  const textRaw = Buffer.from(opts.html, 'utf8');

  // Split text into 4096-byte records
  const textRecords: Buffer[] = [];
  for (let off = 0; off < textRaw.length; off += 4096) {
    const chunk = textRaw.subarray(off, Math.min(textRaw.length, off + 4096));
    textRecords.push(compression === 2 ? compressSimplePalmDoc(chunk) : chunk);
  }

  // Build EXTH header with author (100), title (503), cover offset (201)
  const exthEntries: Buffer[] = [];
  const pushExth = (type: number, payload: Buffer) => {
    const hdr = Buffer.alloc(8);
    hdr.writeUInt32BE(type, 0);
    hdr.writeUInt32BE(8 + payload.length, 4);
    exthEntries.push(Buffer.concat([hdr, payload]));
  };
  pushExth(100, Buffer.from(opts.author, 'utf8'));
  pushExth(503, Buffer.from(opts.title, 'utf8'));
  if (opts.images.length > 0) {
    const coverOff = Buffer.alloc(4);
    coverOff.writeUInt32BE(0, 0);
    pushExth(201, coverOff);
  }
  const exthBody = Buffer.concat(exthEntries);
  const exthLen = 12 + exthBody.length;
  const exthPad = (4 - (exthLen % 4)) % 4;
  const exthHeader = Buffer.alloc(12);
  exthHeader.write('EXTH', 0, 'ascii');
  exthHeader.writeUInt32BE(exthLen + exthPad, 4);
  exthHeader.writeUInt32BE(exthEntries.length, 8);
  const exthBuf = Buffer.concat([exthHeader, exthBody, Buffer.alloc(exthPad)]);

  // Record 0: 16-byte PalmDOC + 232-byte MOBI header + EXTH + Full Name
  const palmDoc = Buffer.alloc(16);
  palmDoc.writeUInt16BE(compression, 0);
  palmDoc.writeUInt32BE(textRaw.length, 4);
  palmDoc.writeUInt16BE(textRecords.length, 8);
  palmDoc.writeUInt16BE(4096, 10);
  palmDoc.writeUInt16BE(0, 12); // no encryption

  const mobiHdrLen = 232;
  const mobiHdr = Buffer.alloc(mobiHdrLen);
  mobiHdr.write('MOBI', 0, 'ascii');
  mobiHdr.writeUInt32BE(mobiHdrLen, 4);
  mobiHdr.writeUInt32BE(2, 8); // MOBI book
  mobiHdr.writeUInt32BE(65001, 12); // UTF-8
  const fullNameBuf = Buffer.from(opts.title, 'utf8');
  const fullNameOffset = 16 + mobiHdrLen + exthBuf.length;
  mobiHdr.writeUInt32BE(fullNameOffset - 16 + 16, 68); // offset 84 from record0 start
  mobiHdr.writeUInt32BE(fullNameBuf.length, 72); // offset 88 from record0 start
  mobiHdr.writeUInt32BE(1 + textRecords.length, 92); // offset 108: firstImageIndex
  mobiHdr.writeUInt32BE(0x40, 112); // offset 128: EXTH flag present

  const record0 = Buffer.concat([palmDoc, mobiHdr, exthBuf, fullNameBuf]);
  const allRecords = [record0, ...textRecords, ...opts.images];

  // PalmDB header (78 bytes) + record info list (8 bytes * N) + 2 padding bytes
  const headerSize = 78 + allRecords.length * 8 + 2;
  const pdbHeader = Buffer.alloc(78);
  pdbHeader.write('TestMobi', 0, 'ascii');
  pdbHeader.write('BOOKMOBI', 60, 'ascii');
  pdbHeader.writeUInt16BE(allRecords.length, 76);

  const recordTable = Buffer.alloc(allRecords.length * 8 + 2);
  let cursor = headerSize;
  for (let i = 0; i < allRecords.length; i++) {
    recordTable.writeUInt32BE(cursor, i * 8);
    cursor += allRecords[i]!.length;
  }

  return Buffer.concat([pdbHeader, recordTable, ...allRecords]);
}

/**
 * Simple valid PalmDOC encoder (space-pair + literal runs) to verify our LZ77 decoder.
 */
function compressSimplePalmDoc(input: Buffer): Buffer {
  const out: number[] = [];
  let i = 0;
  while (i < input.length) {
    const b = input[i]!;
    if (b === 0x20 && i + 1 < input.length && input[i + 1]! >= 0x40 && input[i + 1]! <= 0x7f) {
      out.push(input[i + 1]! ^ 0x80);
      i += 2;
    } else if (b >= 0x09 && b <= 0x7f) {
      out.push(b);
      i += 1;
    } else {
      // Literal byte sequence up to 8 bytes
      const run: number[] = [];
      while (i < input.length && run.length < 8 && (input[i]! < 0x09 || input[i]! > 0x7f)) {
        run.push(input[i++]!);
      }
      out.push(run.length, ...run);
    }
  }
  return Buffer.from(out);
}

describe('MOBI parser & decompression', () => {
  it('decompresses PalmDOC LZ77 back-references and space+char pairs accurately', () => {
    // Literal "abc" + back-ref (distance 3, length 3 -> "abc") + space+'d' (0x64 ^ 0x80 = 0xE4)
    const pair = ((3 << 3) | (3 - 3)) | 0x8000;
    const encoded = Buffer.from([0x61, 0x62, 0x63, (pair >> 8) & 0xff, pair & 0xff, 0x64 ^ 0x80]);
    expect(decompressPalmDocLz77(encoded).toString('utf8')).toBe('abcabc d');
  });

  it('strips MOBI trailing multibyte overlap and extra data entries', () => {
    // extraDataFlags = 0b11 (bit 0 overlap + bit 1 variable-width entry)
    // payload "hello" + varint trailing entry of 3 bytes [0xaa, 0xbb, 0x83] + multibyte overlap 2 bytes [0xcc, 0x01]
    const rec = Buffer.from([
      ...Buffer.from('hello'),
      0xaa,
      0xbb,
      0x83, // bit 1 size = 3
      0xcc,
      0x01, // bit 0 overlap = (0x01 & 3) + 1 = 2
    ]);
    // Note: bit 1 is stripped BEFORE bit 0 in MOBI spec!
    // Wait: let's place bit 0 overlap BEFORE bit 1 trailing entry (bit 1 is at the very end of record!)
    const orderedRec = Buffer.from([
      ...Buffer.from('hello'),
      0xcc,
      0x01, // bit 0 (stripped after bit 1) -> length 2
      0xaa,
      0xbb,
      0x83, // bit 1 (stripped first from end) -> length 3
    ]);
    void rec;
    expect(stripMobiTrailingBytes(orderedRec, 0b11).toString('utf8')).toBe('hello');
  });

  it('parses a compressed MOBI6 book with EXTH metadata, pagebreaks, and inline images', async () => {
    const imgBuf = await sharp({
      create: { width: 40, height: 30, channels: 4, background: { r: 220, g: 80, b: 40, alpha: 1 } },
    })
      .jpeg()
      .toBuffer();

    const html = `<html><body>
      <h1>第一章 开始</h1>
      <p>这是 MOBI 电子书正文测试，包含中文与 English text。</p>
      <img recindex="00001" alt="封面图"/>
      <mbp:pagebreak/>
      <h1>第二章 结局</h1>
      <p>第二章的内容在这里。</p>
    </body></html>`;

    const mobiBytes = buildSyntheticMobi({
      title: '测试 MOBI 书籍',
      author: 'MOBI 作者',
      html,
      images: [imgBuf],
      compression: 2,
    });

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tuireader-mobi-'));
    tempDirs.push(dir);
    const mobiPath = path.join(dir, 'sample.mobi');
    await fs.writeFile(mobiPath, mobiBytes);

    const book = await loadBook(mobiPath);
    try {
      expect(book.format).toBe('mobi');
      expect(book.metadata.title).toBe('测试 MOBI 书籍');
      expect(book.metadata.authors).toEqual(['MOBI 作者']);
      expect(book.metadata.coverImageId).toBe('mobi-img-1');
      expect(book.chapters).toHaveLength(2);
      expect(book.chapters[0]!.title).toBe('第一章 开始');
      expect(book.chapters[1]!.title).toBe('第二章 结局');

      const imgBlock = book.chapters[0]!.blocks.find((b) => b.type === 'image');
      expect(imgBlock).toMatchObject({ type: 'image', imageId: 'mobi-img-1', alt: '封面图' });

      const extracted = await book.getImage('mobi-img-1');
      expect(extracted).not.toBeNull();
      expect(extracted!.mimeType).toBe('image/jpeg');
      expect(extracted!.data.equals(imgBuf)).toBe(true);
    } finally {
      book.close();
    }
  });
});
