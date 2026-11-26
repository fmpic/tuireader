import fs from 'node:fs/promises';
import path from 'node:path';
import { htmlToBlocks, extractHtmlTitle } from './html-to-blocks.js';
import {
  countBlocksChars,
  type BookChapter,
  type BookMetadata,
  type ImageResource,
  type ParsedBook,
  type TocItem,
} from './types.js';

interface PalmDbRecordInfo {
  offset: number;
  length: number;
}

interface HuffDecoderState {
  dict1: { codelen: number; term: boolean; maxcode: number }[];
  mincode: bigint[];
  maxcode: bigint[];
  dictionary: { slice: Buffer; flag: number }[];
}

export function decompressPalmDocLz77(input: Buffer): Buffer {
  const out: number[] = [];
  let i = 0;

  while (i < input.length) {
    const byte = input[i++]!;
    if (byte === 0x00) {
      out.push(0x00);
    } else if (byte >= 0x01 && byte <= 0x08) {
      for (let j = 0; j < byte && i < input.length; j++) {
        out.push(input[i++]!);
      }
    } else if (byte >= 0x09 && byte <= 0x7f) {
      out.push(byte);
    } else if (byte >= 0x80 && byte <= 0xbf) {
      if (i >= input.length) break;
      const next = input[i++]!;
      const pair = ((byte << 8) | next) & 0x3fff;
      const distance = pair >> 3;
      const length = (pair & 0x07) + 3;
      if (distance > 0 && distance <= out.length) {
        for (let j = 0; j < length; j++) {
          out.push(out[out.length - distance]!);
        }
      }
    } else {
      // 0xC0..0xFF: space + (byte ^ 0x80)
      out.push(0x20, byte ^ 0x80);
    }
  }

  return Buffer.from(out);
}

/**
 * Strips MOBI record trailing data (variable-width trailing entries for bits 1..15
 * and multibyte UTF-8 overlap bytes for bit 0) according to extraDataFlags.
 */
export function stripMobiTrailingBytes(record: Buffer, extraDataFlags: number): Buffer {
  let end = record.length;
  if (extraDataFlags === 0 || end === 0) return record;

  for (let bit = 15; bit >= 1; bit--) {
    if ((extraDataFlags & (1 << bit)) === 0) continue;
    // Read backward variable-width size from end of buffer.
    let size = 0;
    let shift = 0;
    let pos = end - 1;
    while (pos >= 0 && pos >= end - 4) {
      const b = record[pos]!;
      size |= (b & 0x7f) << shift;
      shift += 7;
      pos--;
      if ((b & 0x80) !== 0) break;
    }
    if (size > 0 && size <= end) {
      end -= size;
    }
  }

  if ((extraDataFlags & 1) !== 0 && end > 0) {
    const overlap = (record[end - 1]! & 0x03) + 1;
    if (overlap <= end) {
      end -= overlap;
    }
  }

  return record.subarray(0, Math.max(0, end));
}

export function buildHuffDecoder(huffRecord: Buffer, cdicRecords: Buffer[]): HuffDecoderState {
  if (huffRecord.length < 24 || huffRecord.subarray(0, 4).toString('ascii') !== 'HUFF') {
    throw new Error('无效的 MOBI HUFF 记录');
  }
  const off1 = huffRecord.readUInt32BE(16);
  const off2 = huffRecord.readUInt32BE(20);

  const dict1: { codelen: number; term: boolean; maxcode: number }[] = [];
  for (let i = 0; i < 256; i++) {
    const v = huffRecord.readUInt32BE(off1 + i * 4);
    const codelen = v & 0x1f;
    const term = (v & 0x80) !== 0;
    const maxcode = v >>> 8;
    dict1.push({ codelen, term, maxcode });
  }

  const mincode: bigint[] = new Array<bigint>(33).fill(0n);
  const maxcode: bigint[] = new Array<bigint>(33).fill(0n);
  for (let codelen = 1; codelen <= 32; codelen++) {
    const baseIdx = off2 + (codelen - 1) * 8;
    const minVal = BigInt(huffRecord.readUInt32BE(baseIdx));
    const maxVal = BigInt(huffRecord.readUInt32BE(baseIdx + 4));
    const shift = BigInt(32 - codelen);
    mincode[codelen] = minVal << shift;
    maxcode[codelen] = ((maxVal + 1n) << shift) - 1n;
  }

  const dictionary: { slice: Buffer; flag: number }[] = [];
  for (const cdic of cdicRecords) {
    if (cdic.length < 16 || cdic.subarray(0, 4).toString('ascii') !== 'CDIC') {
      continue;
    }
    const headerLen = cdic.readUInt32BE(4);
    const numPhrases = cdic.readUInt32BE(8);
    const codeLen = cdic.readUInt32BE(12);
    const maxEntries = Math.min(1 << codeLen, numPhrases - dictionary.length);
    for (let i = 0; i < maxEntries; i++) {
      const offsetPos = headerLen + i * 2;
      if (offsetPos + 2 > cdic.length) break;
      const entryOffset = headerLen + cdic.readUInt16BE(offsetPos);
      if (entryOffset + 2 > cdic.length) break;
      const blen = cdic.readUInt16BE(entryOffset);
      const sliceLen = blen & 0x7fff;
      const flag = blen & 0x8000;
      const slice = cdic.subarray(entryOffset + 2, entryOffset + 2 + sliceLen);
      dictionary.push({ slice, flag });
    }
  }

  return { dict1, mincode, maxcode, dictionary };
}

export function decompressHuffCdic(input: Buffer, state: HuffDecoderState): Buffer {
  const chunks: Buffer[] = [];
  const padded = Buffer.concat([input, Buffer.alloc(8)]);

  const unpack = (data: Buffer, depth = 0): void => {
    if (depth > 32) return;
    let bitsLeft = data.length * 8;
    const buf = Buffer.concat([data, Buffer.alloc(8)]);
    let pos = 0;
    let x = buf.readBigUInt64BE(0);
    let n = 32;

    while (bitsLeft > 0) {
      if (n <= 0) {
        pos += 4;
        x = buf.readBigUInt64BE(pos);
        n += 32;
      }
      const code = Number((x >> BigInt(n)) & 0xffffffffn) >>> 0;
      const entry = state.dict1[code >>> 24]!;
      let codelen = entry.codelen;
      let maxcode = BigInt(entry.maxcode);
      if (!entry.term) {
        while (codelen < 32 && BigInt(code) < state.mincode[codelen]!) {
          codelen++;
        }
        maxcode = state.maxcode[codelen]!;
      }
      if (codelen === 0) break;
      n -= codelen;
      bitsLeft -= codelen;
      if (bitsLeft < 0) break;

      const r = Number((maxcode - BigInt(code)) >> BigInt(32 - codelen));
      const dictEntry = state.dictionary[r];
      if (!dictEntry) break;
      if (dictEntry.flag === 0) {
        unpack(dictEntry.slice, depth + 1);
      } else {
        chunks.push(dictEntry.slice);
      }
    }
  };

  void padded;
  unpack(input);
  return Buffer.concat(chunks);
}

function sniffImageMime(buf: Buffer): string | null {
  if (buf.length < 4) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

function decodeTextBuffer(buf: Buffer, encoding: number): string {
  if (encoding === 65001) {
    return buf.toString('utf8');
  }
  // CP1252 / Latin-1 fallback
  return new TextDecoder('windows-1252').decode(buf);
}

interface ExthMetadata {
  title?: string;
  authors: string[];
  publisher?: string;
  description?: string;
  language?: string;
  coverOffset?: number;
  thumbnailOffset?: number;
  kf8Boundary?: number;
}

function parseExth(record0: Buffer, exthOffset: number, encoding: number): ExthMetadata {
  const result: ExthMetadata = { authors: [] };
  if (exthOffset + 12 > record0.length) return result;
  if (record0.subarray(exthOffset, exthOffset + 4).toString('ascii') !== 'EXTH') return result;

  const recordCount = record0.readUInt32BE(exthOffset + 8);
  let cursor = exthOffset + 12;

  for (let i = 0; i < recordCount; i++) {
    if (cursor + 8 > record0.length) break;
    const type = record0.readUInt32BE(cursor);
    const length = record0.readUInt32BE(cursor + 4);
    if (length < 8 || cursor + length > record0.length) break;
    const data = record0.subarray(cursor + 8, cursor + length);
    cursor += length;

    switch (type) {
      case 100: {
        const author = decodeTextBuffer(data, encoding).trim();
        if (author) result.authors.push(author);
        break;
      }
      case 101:
        result.publisher = decodeTextBuffer(data, encoding).trim();
        break;
      case 103:
        result.description = decodeTextBuffer(data, encoding).trim();
        break;
      case 121:
        if (data.length >= 4) result.kf8Boundary = data.readUInt32BE(0);
        break;
      case 201:
        if (data.length >= 4) result.coverOffset = data.readUInt32BE(0);
        break;
      case 202:
        if (data.length >= 4) result.thumbnailOffset = data.readUInt32BE(0);
        break;
      case 503:
        result.title = decodeTextBuffer(data, encoding).trim();
        break;
      case 524:
        result.language = decodeTextBuffer(data, encoding).trim();
        break;
    }
  }

  return result;
}

export async function parseMobi(filePath: string, partialMd5: string): Promise<ParsedBook> {
  const fileBuf = await fs.readFile(filePath);
  if (fileBuf.length < 80) {
    throw new Error('无效的 MOBI 文件：文件过小');
  }

  // 1. Parse PalmDB Header
  const pdbName = fileBuf.subarray(0, 32).toString('utf8').replace(/\0.*$/, '').trim();
  const recordCount = fileBuf.readUInt16BE(76);
  if (recordCount < 1 || 78 + recordCount * 8 > fileBuf.length) {
    throw new Error('无效的 MOBI 文件：PalmDB 记录表损坏');
  }

  const records: PalmDbRecordInfo[] = [];
  for (let i = 0; i < recordCount; i++) {
    const offset = fileBuf.readUInt32BE(78 + i * 8);
    records.push({ offset, length: 0 });
  }
  for (let i = 0; i < recordCount; i++) {
    const nextOffset = i + 1 < recordCount ? records[i + 1]!.offset : fileBuf.length;
    records[i]!.length = Math.max(0, nextOffset - records[i]!.offset);
  }

  const getRecord = (index: number): Buffer => {
    const info = records[index];
    if (!info || info.offset >= fileBuf.length) return Buffer.alloc(0);
    return fileBuf.subarray(info.offset, Math.min(fileBuf.length, info.offset + info.length));
  };

  // 2. Parse Record 0 (PalmDOC + MOBI + EXTH headers)
  const record0 = getRecord(0);
  if (record0.length < 16) {
    throw new Error('无效的 MOBI 文件：缺少 PalmDOC 头');
  }

  const compression = record0.readUInt16BE(0);
  const textRecordCount = record0.readUInt16BE(8);
  const encryption = record0.readUInt16BE(12);

  if (encryption !== 0) {
    throw new Error('该 MOBI 文件受 DRM 加密保护，无法直接阅读');
  }

  let encoding = 65001;
  let fullTitle = pdbName;
  let firstImageIndex = textRecordCount + 1;
  let extraDataFlags = 0;
  let huffOffset = 0;
  let huffCount = 0;
  let exth: ExthMetadata = { authors: [] };

  const hasMobiHeader =
    record0.length >= 24 && record0.subarray(16, 20).toString('ascii') === 'MOBI';

  if (hasMobiHeader) {
    const mobiHeaderLen = record0.readUInt32BE(20);
    encoding = record0.length >= 32 ? record0.readUInt32BE(28) : 65001;

    if (record0.length >= 92) {
      const fullNameOffset = record0.readUInt32BE(84);
      const fullNameLen = record0.readUInt32BE(88);
      if (fullNameLen > 0 && fullNameOffset + fullNameLen <= record0.length) {
        fullTitle = decodeTextBuffer(
          record0.subarray(fullNameOffset, fullNameOffset + fullNameLen),
          encoding,
        ).trim();
      }
    }

    if (record0.length >= 112) {
      const candidateImgIdx = record0.readUInt32BE(108);
      if (candidateImgIdx !== 0xffffffff && candidateImgIdx < recordCount) {
        firstImageIndex = candidateImgIdx;
      }
    }

    if (record0.length >= 120) {
      huffOffset = record0.readUInt32BE(112);
      huffCount = record0.readUInt32BE(116);
    }

    const exthFlags = record0.length >= 132 ? record0.readUInt32BE(128) : 0;
    if (mobiHeaderLen >= 228 && record0.length >= 244) {
      extraDataFlags = record0.readUInt16BE(242);
    }

    if ((exthFlags & 0x40) !== 0) {
      exth = parseExth(record0, 16 + mobiHeaderLen, encoding);
    }
  }

  // 3. Decompress text records
  let huffState: HuffDecoderState | null = null;
  if (compression === 17480) {
    if (huffOffset === 0 || huffCount < 2 || huffOffset + huffCount > recordCount) {
      throw new Error('MOBI HUFF/CDIC 压缩头信息不完整');
    }
    const huffRec = getRecord(huffOffset);
    const cdicRecs: Buffer[] = [];
    for (let i = 1; i < huffCount; i++) {
      cdicRecs.push(getRecord(huffOffset + i));
    }
    huffState = buildHuffDecoder(huffRec, cdicRecs);
  } else if (compression !== 1 && compression !== 2) {
    throw new Error(`不支持的 MOBI 压缩格式: ${compression}`);
  }

  const textChunks: Buffer[] = [];
  const maxTextRec = Math.min(textRecordCount, recordCount - 1);
  for (let i = 1; i <= maxTextRec; i++) {
    const stripped = stripMobiTrailingBytes(getRecord(i), extraDataFlags);
    if (stripped.length === 0) continue;
    if (compression === 1) {
      textChunks.push(stripped);
    } else if (compression === 2) {
      textChunks.push(decompressPalmDocLz77(stripped));
    } else if (huffState) {
      textChunks.push(decompressHuffCdic(stripped, huffState));
    }
  }

  const rawTextBuf = Buffer.concat(textChunks);
  const fullHtml = decodeTextBuffer(rawTextBuf, encoding);

  // 4. Index image resources starting at firstImageIndex
  const images = new Map<string, ImageResource>();
  const recordLimit = exth.kf8Boundary && exth.kf8Boundary < recordCount ? recordCount : recordCount;
  for (let recIdx = firstImageIndex; recIdx < recordLimit; recIdx++) {
    const rec = getRecord(recIdx);
    const mime = sniffImageMime(rec);
    if (!mime) continue;
    const recindex = recIdx - firstImageIndex + 1; // 1-based recindex used in <img recindex="00001">
    const id = `mobi-img-${recindex}`;
    images.set(id, { id, mimeType: mime, data: Buffer.from(rec) });
  }

  let coverImageId: string | undefined;
  const coverOffset = exth.coverOffset ?? exth.thumbnailOffset;
  if (coverOffset !== undefined && coverOffset !== 0xffffffff) {
    const candidate = `mobi-img-${coverOffset + 1}`;
    if (images.has(candidate)) {
      coverImageId = candidate;
    }
  }
  if (!coverImageId && images.size > 0) {
    coverImageId = images.keys().next().value;
  }

  // 5. Split MOBI HTML into chapters while recording byte/char filepos boundaries
  const rawSegments = splitMobiHtml(fullHtml);
  const chapters: BookChapter[] = [];
  const segmentStarts: number[] = [];
  let cumulativeChars = 0;

  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i]!;
    segmentStarts.push(seg.startOffset);
    const blocks = htmlToBlocks(seg.html, {
      resolveImage: (el) => {
        const rawRecIdx = el.attribs?.recindex || el.attribs?.mediaindex;
        if (rawRecIdx) {
          const parsedIdx = Number.parseInt(rawRecIdx, 10);
          if (Number.isFinite(parsedIdx) && parsedIdx >= 1) {
            const id = `mobi-img-${parsedIdx}`;
            if (images.has(id)) {
              return { imageId: id, alt: (el.attribs?.alt || `Image ${parsedIdx}`).trim() };
            }
          }
        }
        return null;
      },
    });
    const title = extractHtmlTitle(seg.html) || `第 ${i + 1} 节`;
    const charCount = countBlocksChars(blocks);
    chapters.push({
      index: i,
      id: `mobi-ch-${i}`,
      href: `mobi-ch-${i}`,
      title,
      blocks,
      charCount,
      charOffsetStart: cumulativeChars,
      rawHtml: seg.html,
    });
    cumulativeChars += charCount;
  }

  if (chapters.length === 0) {
    chapters.push({
      index: 0,
      id: 'mobi-ch-0',
      href: 'mobi-ch-0',
      title: exth.title || fullTitle || '正文',
      blocks: [{ type: 'paragraph', spans: [{ text: '(空白内容)' }] }],
      charCount: 6,
      charOffsetStart: 0,
    });
    cumulativeChars = 6;
  }

  // 6. Extract TOC from <a filepos="..."> links if present, otherwise use chapter headings
  const toc = extractMobiFileposToc(fullHtml, segmentStarts, chapters);

  const metadata: BookMetadata = {
    title:
      exth.title ||
      fullTitle ||
      path.basename(filePath, path.extname(filePath)),
    authors: exth.authors,
    publisher: exth.publisher,
    description: exth.description,
    language: exth.language,
    coverImageId,
  };

  return {
    filePath: path.resolve(filePath),
    format: 'mobi',
    partialMd5,
    metadata,
    chapters,
    toc,
    totalChars: Math.max(1, cumulativeChars),
    async getImage(imageId: string): Promise<ImageResource | null> {
      return images.get(imageId) ?? null;
    },
    close() {
      images.clear();
    },
  };
}

interface HtmlSegment {
  startOffset: number;
  html: string;
}

function splitMobiHtml(fullHtml: string): HtmlSegment[] {
  const pagebreakRe = /<mbp:pagebreak\b[^>]*\/?>/gi;
  const segments: HtmlSegment[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pagebreakRe.exec(fullHtml)) !== null) {
    const chunk = fullHtml.slice(lastIndex, match.index);
    if (chunk.trim().length > 0) {
      segments.push({ startOffset: lastIndex, html: chunk });
    }
    lastIndex = match.index + match[0].length;
  }
  const tail = fullHtml.slice(lastIndex);
  if (tail.trim().length > 0) {
    segments.push({ startOffset: lastIndex, html: tail });
  }

  if (segments.length > 1) {
    return segments;
  }

  // Fallback for MOBI files without <mbp:pagebreak>: split on <h1>/<h2> if long.
  if (fullHtml.length > 15_000) {
    const headingSplitRe = /(?=<h[12]\b[^>]*>)/gi;
    const parts: HtmlSegment[] = [];
    let prev = 0;
    let hm: RegExpExecArray | null;
    while ((hm = headingSplitRe.exec(fullHtml)) !== null) {
      if (hm.index > prev && hm.index - prev > 200) {
        parts.push({ startOffset: prev, html: fullHtml.slice(prev, hm.index) });
        prev = hm.index;
      }
    }
    if (prev < fullHtml.length) {
      parts.push({ startOffset: prev, html: fullHtml.slice(prev) });
    }
    if (parts.length > 1) return parts;
  }

  return segments.length > 0 ? segments : [{ startOffset: 0, html: fullHtml }];
}

function extractMobiFileposToc(
  fullHtml: string,
  segmentStarts: number[],
  chapters: BookChapter[],
): TocItem[] {
  const linkRe = /<a\b[^>]*\bfilepos=["']?(\d+)["']?[^>]*>([\s\S]*?)<\/a>/gi;
  const toc: TocItem[] = [];
  const seenChapters = new Set<number>();
  let match: RegExpExecArray | null;

  while ((match = linkRe.exec(fullHtml)) !== null) {
    const filepos = Number.parseInt(match[1]!, 10);
    const label = match[2]!.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (!Number.isFinite(filepos) || !label) continue;

    // Find the chapter whose startOffset is <= filepos
    let chapterIdx = 0;
    for (let i = 0; i < segmentStarts.length; i++) {
      if (segmentStarts[i]! <= filepos) {
        chapterIdx = i;
      } else {
        break;
      }
    }
    if (!seenChapters.has(chapterIdx)) {
      seenChapters.add(chapterIdx);
      toc.push({ label, chapterIndex: chapterIdx, depth: 0 });
      if (chapters[chapterIdx] && chapters[chapterIdx]!.title.startsWith('第 ')) {
        chapters[chapterIdx]!.title = label;
      }
    }
  }

  if (toc.length >= 2) return toc;

  return chapters.map((ch) => ({
    label: ch.title,
    chapterIndex: ch.index,
    depth: 0,
  }));
}
