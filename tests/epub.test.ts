import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { loadBook } from '../src/formats/loader.js';

const tempDirs: string[] = [];

async function writeTempEpub(files: Record<string, Uint8Array>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tuireader-epub-'));
  tempDirs.push(dir);
  const epubPath = path.join(dir, 'sample.epub');
  const zipped = zipSync(files);
  await fs.writeFile(epubPath, zipped);
  return epubPath;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('EPUB parser', () => {
  it('parses EPUB 3 metadata, NAV TOC, CJK/English chapters, and inline + cover images', async () => {
    const pngBuf = await sharp({
      create: { width: 32, height: 24, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const epubPath = await writeTempEpub({
      mimetype: strToU8('application/epub+zip'),
      'META-INF/container.xml': strToU8(`<?xml version="1.0"?>
        <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
          <rootfiles>
            <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
          </rootfiles>
        </container>`),
      'OEBPS/content.opf': strToU8(`<?xml version="1.0" encoding="utf-8"?>
        <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
          <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
            <dc:title>终端阅读指南</dc:title>
            <dc:creator>测试作者</dc:creator>
            <dc:language>zh-CN</dc:language>
          </metadata>
          <manifest>
            <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
            <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
            <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
            <item id="cover" href="images/cover.png" media-type="image/png" properties="cover-image"/>
          </manifest>
          <spine>
            <itemref idref="ch1"/>
            <itemref idref="ch2"/>
          </spine>
        </package>`),
      'OEBPS/nav.xhtml': strToU8(`<?xml version="1.0" encoding="utf-8"?>
        <html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
          <body>
            <nav epub:type="toc">
              <ol>
                <li><a href="text/ch1.xhtml">第一章 启程</a>
                  <ol><li><a href="text/ch1.xhtml#sec1">1.1 插图测试</a></li></ol>
                </li>
                <li><a href="text/ch2.xhtml">第二章 深入</a></li>
              </ol>
            </nav>
          </body>
        </html>`),
      'OEBPS/text/ch1.xhtml': strToU8(`<?xml version="1.0" encoding="utf-8"?>
        <html xmlns="http://www.w3.org/1999/xhtml">
          <body>
            <h1>第一章 启程</h1>
            <p>这是一段包含<strong>粗体</strong>和<em>斜体</em>的中文测试段落。</p>
            <h2 id="sec1">1.1 插图测试</h2>
            <p><img src="../images/cover.png" alt="示例插图"/></p>
          </body>
        </html>`),
      'OEBPS/text/ch2.xhtml': strToU8(`<?xml version="1.0" encoding="utf-8"?>
        <html xmlns="http://www.w3.org/1999/xhtml">
          <body>
            <h1>第二章 深入</h1>
            <blockquote><p>引用内容 Quote here.</p></blockquote>
          </body>
        </html>`),
      'OEBPS/images/cover.png': new Uint8Array(pngBuf),
    });

    const book = await loadBook(epubPath);
    try {
      expect(book.format).toBe('epub');
      expect(book.partialMd5).toMatch(/^[0-9a-f]{32}$/);
      expect(book.metadata.title).toBe('终端阅读指南');
      expect(book.metadata.authors).toEqual(['测试作者']);
      expect(book.metadata.coverImageId).toBe('OEBPS/images/cover.png');

      expect(book.chapters).toHaveLength(2);
      expect(book.chapters[0]!.title).toBe('第一章 启程');
      expect(book.chapters[1]!.title).toBe('第二章 深入');

      expect(book.toc).toEqual([
        { label: '第一章 启程', chapterIndex: 0, depth: 0 },
        { label: '1.1 插图测试', chapterIndex: 0, anchor: 'sec1', depth: 1 },
        { label: '第二章 深入', chapterIndex: 1, depth: 0 },
      ]);

      const imgBlock = book.chapters[0]!.blocks.find((b) => b.type === 'image');
      expect(imgBlock).toMatchObject({
        type: 'image',
        imageId: 'OEBPS/images/cover.png',
        alt: '示例插图',
      });

      const imgRes = await book.getImage('OEBPS/images/cover.png');
      expect(imgRes).not.toBeNull();
      expect(imgRes!.mimeType).toBe('image/png');
      expect(imgRes!.data.equals(pngBuf)).toBe(true);
    } finally {
      book.close();
    }
  });

  it('falls back to EPUB 2 NCX TOC cleanly', async () => {
    const epubPath = await writeTempEpub({
      'META-INF/container.xml': strToU8(`<?xml version="1.0"?>
        <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
          <rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles>
        </container>`),
      'content.opf': strToU8(`<?xml version="1.0"?>
        <package xmlns="http://www.idpf.org/2007/opf" version="2.0">
          <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
            <dc:title>EPUB2 Book</dc:title>
          </metadata>
          <manifest>
            <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
            <item id="c1" href="ch1.html" media-type="application/xhtml+xml"/>
          </manifest>
          <spine toc="ncx"><itemref idref="c1"/></spine>
        </package>`),
      'toc.ncx': strToU8(`<?xml version="1.0"?>
        <ncx xmlns="http://www.daisy.org/z3986/2005/ncx/">
          <navMap>
            <navPoint id="n1"><navLabel><text>Opening</text></navLabel><content src="ch1.html"/></navPoint>
          </navMap>
        </ncx>`),
      'ch1.html': strToU8(`<html><body><p>Hello EPUB 2!</p></body></html>`),
    });

    const book = await loadBook(epubPath);
    try {
      expect(book.metadata.title).toBe('EPUB2 Book');
      expect(book.toc).toEqual([{ label: 'Opening', chapterIndex: 0, depth: 0 }]);
    } finally {
      book.close();
    }
  });
});
