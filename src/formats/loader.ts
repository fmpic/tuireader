import fs from 'node:fs/promises';
import path from 'node:path';
import { computePartialMd5 } from '../sync/partial-md5.js';
import { parseEpub } from './epub.js';
import { parseMobi } from './mobi.js';
import type { BookFormat, ParsedBook } from './types.js';

const EPUB_EXTENSIONS = new Set(['.epub']);
const MOBI_EXTENSIONS = new Set(['.mobi', '.prc', '.azw', '.azw3']);

export function isSupportedBookExtension(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return EPUB_EXTENSIONS.has(ext) || MOBI_EXTENSIONS.has(ext);
}

export async function detectBookFormat(filePath: string): Promise<BookFormat> {
  const fh = await fs.open(filePath, 'r');
  try {
    const header = Buffer.alloc(68);
    const { bytesRead } = await fh.read(header, 0, 68, 0);
    if (bytesRead >= 4 && header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x03 && header[3] === 0x04) {
      return 'epub';
    }
    if (bytesRead >= 68) {
      const palmIdent = header.subarray(60, 68).toString('ascii');
      if (palmIdent === 'BOOKMOBI' || palmIdent === 'TEXtREAd') {
        return 'mobi';
      }
    }
  } finally {
    await fh.close();
  }

  const ext = path.extname(filePath).toLowerCase();
  if (EPUB_EXTENSIONS.has(ext)) return 'epub';
  if (MOBI_EXTENSIONS.has(ext)) return 'mobi';
  throw new Error(`不支持的电子书格式: ${path.basename(filePath)} (仅支持 EPUB / MOBI)`);
}

export async function loadBook(filePath: string): Promise<ParsedBook> {
  const resolved = path.resolve(filePath);
  const [format, partialMd5] = await Promise.all([
    detectBookFormat(resolved),
    computePartialMd5(resolved),
  ]);

  if (format === 'epub') {
    return parseEpub(resolved, partialMd5);
  }
  return parseMobi(resolved, partialMd5);
}
