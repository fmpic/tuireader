import fs from 'node:fs/promises';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { parseDocument } from 'htmlparser2';
import { isTag, isText, type ChildNode, type Element } from 'domhandler';
import { htmlToBlocks, extractHtmlTitle } from './html-to-blocks.js';
import {
  countBlocksChars,
  type BookChapter,
  type BookMetadata,
  type ImageResource,
  type ParsedBook,
  type TocItem,
} from './types.js';

interface ManifestItem {
  id: string;
  href: string; // normalized zip path
  mediaType: string;
  properties: string[];
}

function normalizeZipPath(p: string): string {
  const decoded = safeDecodeURIComponent(p).replace(/\\/g, '/');
  return path.posix.normalize(decoded).replace(/^\/+/, '');
}

function resolveRelativeZipPath(baseFile: string, relativeHref: string): string {
  const [hrefPart] = relativeHref.split('#');
  const cleanHref = safeDecodeURIComponent((hrefPart || '').trim());
  const baseDir = path.posix.dirname(baseFile);
  const joined = baseDir === '.' ? cleanHref : path.posix.join(baseDir, cleanHref);
  return normalizeZipPath(joined);
}

function safeDecodeURIComponent(str: string): string {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

function getInnerText(node: ChildNode): string {
  if (isText(node)) return node.data;
  if (isTag(node)) return node.children.map(getInnerText).join('');
  return '';
}

function findElements(nodes: ChildNode[], predicate: (el: Element) => boolean): Element[] {
  const out: Element[] = [];
  const walk = (list: ChildNode[]) => {
    for (const node of list) {
      if (!isTag(node)) continue;
      if (predicate(node)) out.push(node);
      walk(node.children);
    }
  };
  walk(nodes);
  return out;
}

function localName(tagName: string): string {
  const idx = tagName.indexOf(':');
  return (idx >= 0 ? tagName.slice(idx + 1) : tagName).toLowerCase();
}

function inferImageMime(filePath: string, data: Buffer): string {
  const ext = path.posix.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.svg') return 'image/svg+xml';
  if (ext === '.bmp') return 'image/bmp';
  if (data.length >= 4 && data[0] === 0x89 && data[1] === 0x50) return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8) return 'image/jpeg';
  return 'application/octet-stream';
}

export async function parseEpub(filePath: string, partialMd5: string): Promise<ParsedBook> {
  const fileBuf = await fs.readFile(filePath);
  const entries = unzipSync(new Uint8Array(fileBuf));

  // Build normalized & case-insensitive path maps
  const entryMap = new Map<string, Uint8Array>();
  const lowerMap = new Map<string, string>();
  for (const [rawKey, bytes] of Object.entries(entries)) {
    const norm = normalizeZipPath(rawKey);
    entryMap.set(norm, bytes);
    lowerMap.set(norm.toLowerCase(), norm);
  }

  const getBytes = (zipPath: string): Buffer | null => {
    const norm = normalizeZipPath(zipPath);
    const direct = entryMap.get(norm);
    if (direct) return Buffer.from(direct);
    const lowerKey = lowerMap.get(norm.toLowerCase());
    if (lowerKey) {
      const fallback = entryMap.get(lowerKey);
      if (fallback) return Buffer.from(fallback);
    }
    return null;
  };

  const getText = (zipPath: string): string | null => {
    const buf = getBytes(zipPath);
    return buf ? buf.toString('utf8') : null;
  };

  // 1. Locate OPF via META-INF/container.xml
  const containerXml = getText('META-INF/container.xml');
  if (!containerXml) {
    throw new Error('无效的 EPUB 文件：缺少 META-INF/container.xml');
  }
  const containerDoc = parseDocument(containerXml, { xmlMode: true });
  const rootfile = findElements(containerDoc.children, (el) => localName(el.name) === 'rootfile')[0];
  const opfPath = rootfile?.attribs?.['full-path'];
  if (!opfPath) {
    throw new Error('无效的 EPUB 文件：container.xml 中未找到 OPF 路径');
  }
  const normalizedOpfPath = normalizeZipPath(opfPath);
  const opfXml = getText(normalizedOpfPath);
  if (!opfXml) {
    throw new Error(`无效的 EPUB 文件：无法读取 OPF (${normalizedOpfPath})`);
  }

  // 2. Parse OPF metadata, manifest, spine
  const opfDoc = parseDocument(opfXml, { xmlMode: true });
  const metadataEl = findElements(opfDoc.children, (el) => localName(el.name) === 'metadata')[0];
  const manifestEl = findElements(opfDoc.children, (el) => localName(el.name) === 'manifest')[0];
  const spineEl = findElements(opfDoc.children, (el) => localName(el.name) === 'spine')[0];

  const titleEl = metadataEl
    ? findElements(metadataEl.children, (el) => localName(el.name) === 'title')[0]
    : undefined;
  const creatorEls = metadataEl
    ? findElements(metadataEl.children, (el) => localName(el.name) === 'creator')
    : [];
  const languageEl = metadataEl
    ? findElements(metadataEl.children, (el) => localName(el.name) === 'language')[0]
    : undefined;
  const descEl = metadataEl
    ? findElements(metadataEl.children, (el) => localName(el.name) === 'description')[0]
    : undefined;
  const pubEl = metadataEl
    ? findElements(metadataEl.children, (el) => localName(el.name) === 'publisher')[0]
    : undefined;

  let coverMetaId: string | undefined;
  if (metadataEl) {
    const metas = findElements(metadataEl.children, (el) => localName(el.name) === 'meta');
    for (const meta of metas) {
      if (meta.attribs?.name?.toLowerCase() === 'cover' && meta.attribs?.content) {
        coverMetaId = meta.attribs.content.trim();
        break;
      }
    }
  }

  const manifestById = new Map<string, ManifestItem>();
  const manifestByHref = new Map<string, ManifestItem>();
  let navItem: ManifestItem | undefined;
  let ncxItem: ManifestItem | undefined;
  let coverItem: ManifestItem | undefined;

  if (manifestEl) {
    const items = findElements(manifestEl.children, (el) => localName(el.name) === 'item');
    for (const item of items) {
      const id = item.attribs?.id?.trim();
      const rawHref = item.attribs?.href?.trim();
      if (!id || !rawHref) continue;
      const href = resolveRelativeZipPath(normalizedOpfPath, rawHref);
      const mediaType = (item.attribs?.['media-type'] || '').trim().toLowerCase();
      const properties = (item.attribs?.properties || '')
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const entry: ManifestItem = { id, href, mediaType, properties };
      manifestById.set(id, entry);
      manifestByHref.set(href.toLowerCase(), entry);

      if (properties.includes('nav')) navItem = entry;
      if (mediaType === 'application/x-dtbncx+xml') ncxItem = entry;
      if (properties.includes('cover-image')) coverItem = entry;
    }
  }

  if (!coverItem && coverMetaId) {
    coverItem = manifestById.get(coverMetaId);
  }
  if (!coverItem) {
    for (const item of manifestById.values()) {
      if (
        item.mediaType.startsWith('image/') &&
        (item.id.toLowerCase().includes('cover') || item.href.toLowerCase().includes('cover'))
      ) {
        coverItem = item;
        break;
      }
    }
  }

  const spineTocId = spineEl?.attribs?.toc?.trim();
  if (!ncxItem && spineTocId) {
    ncxItem = manifestById.get(spineTocId);
  }

  // 3. Build spine chapter list
  const spineRefs = spineEl
    ? findElements(spineEl.children, (el) => localName(el.name) === 'itemref')
        .map((el) => el.attribs?.idref?.trim())
        .filter((id): id is string => Boolean(id))
    : [];

  const spineItems: ManifestItem[] = [];
  const hrefToChapterIndex = new Map<string, number>();

  for (const idref of spineRefs) {
    const item = manifestById.get(idref);
    if (!item) continue;
    hrefToChapterIndex.set(item.href.toLowerCase(), spineItems.length);
    spineItems.push(item);
  }

  if (spineItems.length === 0) {
    throw new Error('EPUB 中未找到可阅读的章节 (spine 为空)');
  }

  // 4. Parse TOC (prefer EPUB3 nav, fallback to EPUB2 NCX)
  let toc: TocItem[] = [];
  if (navItem) {
    const navHtml = getText(navItem.href);
    if (navHtml) {
      toc = parseEpub3Nav(navHtml, navItem.href, hrefToChapterIndex);
    }
  }
  if (toc.length === 0 && ncxItem) {
    const ncxXml = getText(ncxItem.href);
    if (ncxXml) {
      toc = parseEpub2Ncx(ncxXml, ncxItem.href, hrefToChapterIndex);
    }
  }

  const tocTitleByChapter = new Map<number, string>();
  for (const item of toc) {
    if (!tocTitleByChapter.has(item.chapterIndex)) {
      tocTitleByChapter.set(item.chapterIndex, item.label);
    }
  }

  // 5. Parse chapter HTML into structured blocks
  const chapters: BookChapter[] = [];
  let cumulativeChars = 0;

  for (let i = 0; i < spineItems.length; i++) {
    const item = spineItems[i]!;
    const html = getText(item.href) ?? '';
    const blocks = htmlToBlocks(html, {
      resolveImage: (el) => {
        const src =
          el.attribs?.src ||
          el.attribs?.['xlink:href'] ||
          el.attribs?.href ||
          '';
        if (!src || src.startsWith('data:') || /^https?:\/\//i.test(src)) return null;
        const resolved = resolveRelativeZipPath(item.href, src);
        const existing = getBytes(resolved);
        if (!existing) return null;
        return {
          imageId: resolved,
          alt: (el.attribs?.alt || el.attribs?.title || path.posix.basename(resolved)).trim(),
        };
      },
    });

    const title =
      tocTitleByChapter.get(i) ||
      extractHtmlTitle(html) ||
      `第 ${i + 1} 章`;
    const charCount = countBlocksChars(blocks);

    chapters.push({
      index: i,
      id: item.id,
      href: item.href,
      title,
      blocks,
      charCount,
      charOffsetStart: cumulativeChars,
      rawHtml: html,
    });
    cumulativeChars += charCount;
  }

  if (toc.length === 0) {
    toc = chapters.map((ch) => ({
      label: ch.title,
      chapterIndex: ch.index,
      depth: 0,
    }));
  }

  const metadata: BookMetadata = {
    title:
      (titleEl ? getInnerText(titleEl).trim() : '') ||
      path.basename(filePath, path.extname(filePath)),
    authors: creatorEls.map((el) => getInnerText(el).trim()).filter(Boolean),
    language: languageEl ? getInnerText(languageEl).trim() : undefined,
    description: descEl ? getInnerText(descEl).trim() : undefined,
    publisher: pubEl ? getInnerText(pubEl).trim() : undefined,
    coverImageId: coverItem?.href,
  };

  return {
    filePath: path.resolve(filePath),
    format: 'epub',
    partialMd5,
    metadata,
    chapters,
    toc,
    totalChars: Math.max(1, cumulativeChars),
    async getImage(imageId: string): Promise<ImageResource | null> {
      const data = getBytes(imageId);
      if (!data) return null;
      const manifest = manifestByHref.get(normalizeZipPath(imageId).toLowerCase());
      return {
        id: imageId,
        mimeType: manifest?.mediaType || inferImageMime(imageId, data),
        data,
      };
    },
    close() {
      entryMap.clear();
      lowerMap.clear();
    },
  };
}

function parseEpub3Nav(
  navHtml: string,
  navHref: string,
  hrefToChapterIndex: Map<string, number>,
): TocItem[] {
  const doc = parseDocument(navHtml, { decodeEntities: true });
  const navs = findElements(doc.children, (el) => localName(el.name) === 'nav');
  const tocNav =
    navs.find((el) => (el.attribs?.['epub:type'] || el.attribs?.type || '').toLowerCase().includes('toc')) ??
    navs[0];
  if (!tocNav) return [];

  const items: TocItem[] = [];
  const walkList = (el: Element, depth: number) => {
    for (const child of el.children) {
      if (!isTag(child)) continue;
      const tag = localName(child.name);
      if (tag === 'ol' || tag === 'ul') {
        walkList(child, depth);
      } else if (tag === 'li') {
        const anchorEl = child.children.find(
          (c): c is Element => isTag(c) && localName(c.name) === 'a',
        );
        if (anchorEl?.attribs?.href) {
          const [rawPath, fragment] = anchorEl.attribs.href.split('#');
          const resolved = resolveRelativeZipPath(navHref, rawPath || '');
          const chapterIndex = hrefToChapterIndex.get(resolved.toLowerCase());
          const label = getInnerText(anchorEl).replace(/\s+/g, ' ').trim();
          if (chapterIndex !== undefined && label) {
            items.push({
              label,
              chapterIndex,
              ...(fragment ? { anchor: safeDecodeURIComponent(fragment) } : {}),
              depth,
            });
          }
        }
        for (const sub of child.children) {
          if (isTag(sub) && (localName(sub.name) === 'ol' || localName(sub.name) === 'ul')) {
            walkList(sub, depth + 1);
          }
        }
      }
    }
  };

  walkList(tocNav, 0);
  return items;
}

function parseEpub2Ncx(
  ncxXml: string,
  ncxHref: string,
  hrefToChapterIndex: Map<string, number>,
): TocItem[] {
  const doc = parseDocument(ncxXml, { xmlMode: true, decodeEntities: true });
  const navMap = findElements(doc.children, (el) => localName(el.name) === 'navmap')[0];
  if (!navMap) return [];

  const items: TocItem[] = [];
  const walkPoints = (parent: Element, depth: number) => {
    for (const child of parent.children) {
      if (!isTag(child) || localName(child.name) !== 'navpoint') continue;
      const labelEl = findElements(child.children, (el) => localName(el.name) === 'text')[0];
      const contentEl = child.children.find(
        (c): c is Element => isTag(c) && localName(c.name) === 'content',
      );
      const src = contentEl?.attribs?.src?.trim();
      const label = labelEl ? getInnerText(labelEl).replace(/\s+/g, ' ').trim() : '';
      if (src && label) {
        const [rawPath, fragment] = src.split('#');
        const resolved = resolveRelativeZipPath(ncxHref, rawPath || '');
        const chapterIndex = hrefToChapterIndex.get(resolved.toLowerCase());
        if (chapterIndex !== undefined) {
          items.push({
            label,
            chapterIndex,
            ...(fragment ? { anchor: safeDecodeURIComponent(fragment) } : {}),
            depth,
          });
        }
      }
      walkPoints(child, depth + 1);
    }
  };

  walkPoints(navMap, 0);
  return items;
}
