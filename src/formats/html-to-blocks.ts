import { parseDocument } from 'htmlparser2';
import { isTag, isText, type ChildNode, type Element } from 'domhandler';
import type { BlockNode, TextSpan } from './types.js';

export interface HtmlToBlocksOptions {
  resolveImage: (el: Element) => { imageId: string; alt: string } | null;
}

interface InlineStyle {
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  underline?: boolean;
}

const SKIP_TAGS = new Set(['script', 'style', 'head', 'title', 'noscript', 'meta', 'link']);
const BLOCK_TAGS = new Set([
  'p',
  'div',
  'section',
  'article',
  'main',
  'header',
  'footer',
  'aside',
  'nav',
  'figure',
  'figcaption',
  'blockquote',
  'pre',
  'ul',
  'ol',
  'li',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'dl',
  'dt',
  'dd',
  'center',
  'address',
]);

const CJK_CHAR_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/;

function collapseInlineWhitespace(raw: string): string {
  return raw.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ');
}

function appendSpan(spans: TextSpan[], text: string, style: InlineStyle): void {
  if (!text) return;
  const prev = spans[spans.length - 1];
  // Avoid introducing spurious spaces between adjacent CJK characters across HTML line breaks.
  if (text === ' ' && prev && prev.text.length > 0) {
    const prevLast = prev.text[prev.text.length - 1] ?? '';
    if (CJK_CHAR_RE.test(prevLast)) {
      return;
    }
  }
  if (
    prev &&
    Boolean(prev.bold) === Boolean(style.bold) &&
    Boolean(prev.italic) === Boolean(style.italic) &&
    Boolean(prev.code) === Boolean(style.code) &&
    Boolean(prev.underline) === Boolean(style.underline)
  ) {
    if (prev.text.endsWith(' ') && text.startsWith(' ')) {
      prev.text += text.slice(1);
    } else if (prev.text.endsWith(' ') && CJK_CHAR_RE.test(text[0] ?? '') && prev.text.length >= 2 && CJK_CHAR_RE.test(prev.text[prev.text.length - 2] ?? '')) {
      prev.text = prev.text.slice(0, -1) + text;
    } else {
      prev.text += text;
    }
    return;
  }
  spans.push({
    text,
    ...(style.bold ? { bold: true } : {}),
    ...(style.italic ? { italic: true } : {}),
    ...(style.code ? { code: true } : {}),
    ...(style.underline ? { underline: true } : {}),
  });
}

function trimSpans(spans: TextSpan[]): TextSpan[] {
  const result = spans.map((s) => ({ ...s }));
  while (result.length > 0) {
    const first = result[0]!;
    first.text = first.text.replace(/^ +/, '');
    if (first.text.length === 0) {
      result.shift();
    } else {
      break;
    }
  }
  while (result.length > 0) {
    const last = result[result.length - 1]!;
    last.text = last.text.replace(/ +$/, '');
    if (last.text.length === 0) {
      result.pop();
    } else {
      break;
    }
  }
  return result;
}

function spansToPlainText(spans: TextSpan[]): string {
  return spans.map((s) => s.text).join('').trim();
}

function getAnchor(el: Element): string | undefined {
  const id = el.attribs?.id?.trim();
  if (id) return id;
  const name = el.attribs?.name?.trim();
  if (name) return name;
  return undefined;
}

function hasBlockChild(el: Element): boolean {
  for (const child of el.children) {
    if (isTag(child)) {
      const name = child.name.toLowerCase();
      if (BLOCK_TAGS.has(name) || name === 'img' || name === 'svg') {
        return true;
      }
      if (hasBlockChild(child)) return true;
    }
  }
  return false;
}

function extractPlainText(node: ChildNode): string {
  if (isText(node)) return node.data;
  if (isTag(node)) {
    if (SKIP_TAGS.has(node.name.toLowerCase())) return '';
    return node.children.map(extractPlainText).join('');
  }
  return '';
}

function extractRubyText(el: Element): string {
  let base = '';
  let reading = '';
  for (const child of el.children) {
    if (isText(child)) {
      base += child.data;
    } else if (isTag(child)) {
      const tag = child.name.toLowerCase();
      if (tag === 'rt') {
        reading += extractPlainText(child);
      } else if (tag !== 'rp') {
        base += extractPlainText(child);
      }
    }
  }
  base = collapseInlineWhitespace(base).trim();
  reading = collapseInlineWhitespace(reading).trim();
  return reading ? `${base}(${reading})` : base;
}

export function htmlToBlocks(html: string, options: HtmlToBlocksOptions): BlockNode[] {
  const doc = parseDocument(html, { decodeEntities: true });
  const blocks: BlockNode[] = [];
  let pendingAnchor: string | undefined;

  function takeAnchor(el?: Element): string | undefined {
    const direct = el ? getAnchor(el) : undefined;
    const picked = direct ?? pendingAnchor;
    if (pendingAnchor && picked === pendingAnchor) {
      pendingAnchor = undefined;
    } else if (direct) {
      pendingAnchor = undefined;
    }
    return picked;
  }

  function flushSpans(spans: TextSpan[], anchor?: string): void {
    const trimmed = trimSpans(spans);
    if (trimmed.length === 0) return;
    // Split on explicit newline markers emitted by <br>
    const segments: TextSpan[][] = [[]];
    for (const span of trimmed) {
      if (!span.text.includes('\n')) {
        segments[segments.length - 1]!.push(span);
      } else {
        const parts = span.text.split('\n');
        parts.forEach((part, idx) => {
          if (idx > 0) segments.push([]);
          if (part.length > 0) {
            segments[segments.length - 1]!.push({ ...span, text: part });
          }
        });
      }
    }
    let usedAnchor = false;
    for (const seg of segments) {
      const clean = trimSpans(seg);
      if (clean.length === 0) continue;
      blocks.push({
        type: 'paragraph',
        spans: clean,
        ...(!usedAnchor && anchor ? { anchor } : {}),
      });
      usedAnchor = true;
    }
  }

  function collectInline(
    nodes: ChildNode[],
    style: InlineStyle,
    spans: TextSpan[],
    onBlock?: (block: BlockNode) => void,
  ): void {
    for (const node of nodes) {
      if (isText(node)) {
        const cleaned = collapseInlineWhitespace(node.data);
        if (cleaned) appendSpan(spans, cleaned, style);
        continue;
      }
      if (!isTag(node)) continue;
      const tag = node.name.toLowerCase();
      if (SKIP_TAGS.has(tag)) continue;

      const nodeAnchor = getAnchor(node);
      if (nodeAnchor && !pendingAnchor) {
        pendingAnchor = nodeAnchor;
      }

      if (tag === 'br') {
        appendSpan(spans, '\n', style);
        continue;
      }

      if (tag === 'img' || tag === 'image') {
        const img = options.resolveImage(node);
        if (img) {
          if (spans.length > 0) {
            flushSpans(spans, takeAnchor());
            spans.length = 0;
          }
          const imgBlock: BlockNode = {
            type: 'image',
            imageId: img.imageId,
            alt: img.alt,
            ...(nodeAnchor ? { anchor: nodeAnchor } : {}),
          };
          if (onBlock) onBlock(imgBlock);
          else blocks.push(imgBlock);
        }
        continue;
      }

      if (tag === 'svg') {
        const svgImg = findSvgImage(node, options.resolveImage);
        if (svgImg) {
          if (spans.length > 0) {
            flushSpans(spans, takeAnchor());
            spans.length = 0;
          }
          const imgBlock: BlockNode = {
            type: 'image',
            imageId: svgImg.imageId,
            alt: svgImg.alt,
            ...(nodeAnchor ? { anchor: nodeAnchor } : {}),
          };
          if (onBlock) onBlock(imgBlock);
          else blocks.push(imgBlock);
        }
        continue;
      }

      if (tag === 'ruby') {
        const rubyText = extractRubyText(node);
        if (rubyText) appendSpan(spans, rubyText, style);
        continue;
      }

      const nextStyle: InlineStyle = { ...style };
      if (tag === 'b' || tag === 'strong') nextStyle.bold = true;
      if (tag === 'i' || tag === 'em' || tag === 'cite') nextStyle.italic = true;
      if (tag === 'code' || tag === 'tt' || tag === 'kbd' || tag === 'samp') nextStyle.code = true;
      if (tag === 'u' || tag === 'ins') nextStyle.underline = true;

      collectInline(node.children, nextStyle, spans, onBlock);
    }
  }

  function processList(el: Element, ordered: boolean, depth: number): void {
    let idx = Number.parseInt(el.attribs?.start || '1', 10);
    if (!Number.isFinite(idx)) idx = 1;

    for (const child of el.children) {
      if (!isTag(child)) continue;
      const tag = child.name.toLowerCase();
      if (tag !== 'li') continue;
      const bullet = ordered ? `${idx++}.` : depth === 0 ? '•' : '◦';
      const anchor = takeAnchor(child);
      const inlineNodes: ChildNode[] = [];
      const nestedLists: Element[] = [];
      for (const liChild of child.children) {
        if (isTag(liChild) && (liChild.name.toLowerCase() === 'ul' || liChild.name.toLowerCase() === 'ol')) {
          nestedLists.push(liChild);
        } else {
          inlineNodes.push(liChild);
        }
      }
      const spans: TextSpan[] = [];
      collectInline(inlineNodes, {}, spans);
      const clean = trimSpans(spans);
      if (clean.length > 0) {
        blocks.push({
          type: 'list_item',
          bullet,
          spans: clean,
          depth,
          ...(anchor ? { anchor } : {}),
        });
      }
      for (const nl of nestedLists) {
        processList(nl, nl.name.toLowerCase() === 'ol', depth + 1);
      }
    }
  }

  function processTable(el: Element): void {
    const rows: Element[] = [];
    const walk = (node: Element) => {
      for (const child of node.children) {
        if (!isTag(child)) continue;
        const t = child.name.toLowerCase();
        if (t === 'tr') rows.push(child);
        else if (t === 'thead' || t === 'tbody' || t === 'tfoot') walk(child);
      }
    };
    walk(el);
    for (const row of rows) {
      const cells: string[] = [];
      let isHeaderRow = false;
      for (const cell of row.children) {
        if (!isTag(cell)) continue;
        const ct = cell.name.toLowerCase();
        if (ct === 'th' || ct === 'td') {
          if (ct === 'th') isHeaderRow = true;
          const cellText = collapseInlineWhitespace(extractPlainText(cell)).trim();
          cells.push(cellText);
        }
      }
      if (cells.some((c) => c.length > 0)) {
        blocks.push({
          type: 'paragraph',
          spans: [{ text: cells.join(' │ '), ...(isHeaderRow ? { bold: true } : {}) }],
          ...(takeAnchor(row) ? { anchor: takeAnchor(row) } : {}),
        });
      }
    }
  }

  function walkNodes(nodes: ChildNode[]): void {
    let inlineBuffer: TextSpan[] = [];
    let inlineAnchor: string | undefined;

    const flushInline = () => {
      if (inlineBuffer.length > 0) {
        flushSpans(inlineBuffer, inlineAnchor ?? takeAnchor());
        inlineBuffer = [];
        inlineAnchor = undefined;
      }
    };

    for (const node of nodes) {
      if (isText(node)) {
        const cleaned = collapseInlineWhitespace(node.data);
        if (cleaned.trim().length > 0 || (inlineBuffer.length > 0 && cleaned === ' ')) {
          if (!inlineAnchor) inlineAnchor = pendingAnchor;
          appendSpan(inlineBuffer, cleaned, {});
        }
        continue;
      }
      if (!isTag(node)) continue;
      const tag = node.name.toLowerCase();
      if (SKIP_TAGS.has(tag)) continue;

      if (tag === 'html' || tag === 'body') {
        walkNodes(node.children);
        continue;
      }

      if (tag === 'img' || tag === 'image') {
        flushInline();
        const img = options.resolveImage(node);
        if (img) {
          blocks.push({
            type: 'image',
            imageId: img.imageId,
            alt: img.alt,
            ...(takeAnchor(node) ? { anchor: takeAnchor(node) } : {}),
          });
        }
        continue;
      }

      if (tag === 'svg') {
        flushInline();
        const svgImg = findSvgImage(node, options.resolveImage);
        if (svgImg) {
          blocks.push({
            type: 'image',
            imageId: svgImg.imageId,
            alt: svgImg.alt,
            ...(takeAnchor(node) ? { anchor: takeAnchor(node) } : {}),
          });
        }
        continue;
      }

      if (tag === 'hr') {
        flushInline();
        blocks.push({ type: 'hr' });
        continue;
      }

      if (/^h[1-6]$/.test(tag)) {
        flushInline();
        const level = Number.parseInt(tag[1]!, 10);
        const anchor = takeAnchor(node);
        const spans: TextSpan[] = [];
        collectInline(node.children, {}, spans);
        const text = spansToPlainText(spans);
        if (text) {
          blocks.push({ type: 'heading', level, text, ...(anchor ? { anchor } : {}) });
        }
        continue;
      }

      if (tag === 'pre') {
        flushInline();
        const anchor = takeAnchor(node);
        const raw = extractPlainText(node).replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '');
        if (raw.length > 0) {
          blocks.push({ type: 'code', lines: raw.split('\n'), ...(anchor ? { anchor } : {}) });
        }
        continue;
      }

      if (tag === 'blockquote') {
        flushInline();
        const anchor = takeAnchor(node);
        const startIdx = blocks.length;
        walkNodes(node.children);
        const inner = blocks.splice(startIdx);
        if (inner.length > 0) {
          blocks.push({ type: 'blockquote', blocks: inner, ...(anchor ? { anchor } : {}) });
        }
        continue;
      }

      if (tag === 'ul' || tag === 'ol') {
        flushInline();
        processList(node, tag === 'ol', 0);
        continue;
      }

      if (tag === 'table') {
        flushInline();
        processTable(node);
        continue;
      }

      if (BLOCK_TAGS.has(tag)) {
        flushInline();
        const elAnchor = getAnchor(node);
        if (elAnchor) pendingAnchor = elAnchor;
        if (hasBlockChild(node)) {
          walkNodes(node.children);
        } else {
          const spans: TextSpan[] = [];
          const anchor = takeAnchor(node);
          collectInline(node.children, {}, spans);
          flushSpans(spans, anchor);
        }
        continue;
      }

      // Inline tag at block level
      const anchor = getAnchor(node);
      if (anchor && !pendingAnchor) pendingAnchor = anchor;
      collectInline([node], {}, inlineBuffer);
    }

    flushInline();
  }

  walkNodes(doc.children);
  return blocks;
}

function findSvgImage(
  svg: Element,
  resolveImage: (el: Element) => { imageId: string; alt: string } | null,
): { imageId: string; alt: string } | null {
  for (const child of svg.children) {
    if (!isTag(child)) continue;
    const tag = child.name.toLowerCase();
    if (tag === 'image' || tag === 'img') {
      const resolved = resolveImage(child);
      if (resolved) return resolved;
    }
    const nested = findSvgImage(child, resolveImage);
    if (nested) return nested;
  }
  return null;
}

export function extractHtmlTitle(html: string): string | null {
  const doc = parseDocument(html, { decodeEntities: true });
  let found: string | null = null;
  const walk = (nodes: ChildNode[]) => {
    for (const node of nodes) {
      if (found) return;
      if (!isTag(node)) continue;
      const tag = node.name.toLowerCase();
      if (tag === 'h1' || tag === 'h2' || tag === 'title') {
        const text = collapseInlineWhitespace(extractPlainText(node)).trim();
        if (text) {
          found = text;
          return;
        }
      }
      walk(node.children);
    }
  };
  walk(doc.children);
  return found;
}
