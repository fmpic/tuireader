import stringWidth from 'string-width';
import type { BlockNode, BookChapter, TextSpan } from '../formats/types.js';
import { computeImageCellDimensions, type CellPixelSize } from '../graphics/kitty.js';
import { ICONS } from '../ui/icons.js';

export interface StyledSegment {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  underline?: boolean;
  dim?: boolean;
  headingLevel?: number;
  highlight?: boolean;
  hasNote?: boolean;
  visualSelect?: boolean;
  cursor?: boolean;
}

export type VisualLine =
  | {
      kind: 'text';
      segments: StyledSegment[];
      plainText: string;
      indent: number;
      prefix?: string;
      charOffset: number;
      charOffsets?: number[];
    }
  | {
      kind: 'blank';
      charOffset: number;
    }
  | {
      kind: 'hr';
      charOffset: number;
    }
  | {
      kind: 'image_slot';
      imageId: string;
      alt: string;
      slotIndex: number; // 0..totalRows-1
      totalRows: number;
      displayCols: number;
      naturalWidth: number;
      naturalHeight: number;
      charOffset: number;
    };

export interface ChapterLayout {
  chapterIndex: number;
  width: number;
  lines: VisualLine[];
  anchors: Map<string, number>;
  images: { imageId: string; alt: string; startLine: number; totalRows: number }[];
}

export interface LayoutOptions {
  width: number;
  maxImageRows: number;
  cellSize: CellPixelSize;
  showImages: boolean;
  imageDimensions: Map<string, { width: number; height: number }>;
}

const NO_START_PUNCTUATION = new Set(
  '，。！？；：、》」』】）〕〉〉.,!?;:)]}%”’'.split(''),
);

interface CharUnit {
  char: string;
  width: number;
  style: Omit<StyledSegment, 'text'>;
  charOffset: number;
}

function spansToUnits(
  spans: TextSpan[],
  baseStyle: Omit<StyledSegment, 'text'> = {},
  baseCharOffset = 0,
): { units: CharUnit[]; nextCharOffset: number } {
  const units: CharUnit[] = [];
  let offset = baseCharOffset;
  for (const span of spans) {
    const style: Omit<StyledSegment, 'text'> = {
      ...baseStyle,
      ...(span.bold ? { bold: true } : {}),
      ...(span.italic ? { italic: true } : {}),
      ...(span.code ? { code: true } : {}),
      ...(span.underline ? { underline: true } : {}),
    };
    for (const ch of span.text) {
      units.push({
        char: ch,
        width: Math.max(0, stringWidth(ch)),
        style,
        charOffset: offset,
      });
      offset += ch.length;
    }
  }
  return { units, nextCharOffset: offset };
}

function sameStyle(a: Omit<StyledSegment, 'text'>, b: Omit<StyledSegment, 'text'>): boolean {
  return (
    Boolean(a.bold) === Boolean(b.bold) &&
    Boolean(a.italic) === Boolean(b.italic) &&
    Boolean(a.code) === Boolean(b.code) &&
    Boolean(a.underline) === Boolean(b.underline) &&
    Boolean(a.dim) === Boolean(b.dim) &&
    Boolean(a.highlight) === Boolean(b.highlight) &&
    Boolean(a.hasNote) === Boolean(b.hasNote) &&
    Boolean(a.visualSelect) === Boolean(b.visualSelect) &&
    Boolean(a.cursor) === Boolean(b.cursor) &&
    a.headingLevel === b.headingLevel
  );
}

function unitsToSegments(units: CharUnit[]): { segments: StyledSegment[]; plainText: string } {
  const segments: StyledSegment[] = [];
  let plainText = '';
  for (const u of units) {
    plainText += u.char;
    const prev = segments[segments.length - 1];
    if (prev && sameStyle(prev, u.style)) {
      prev.text += u.char;
    } else {
      segments.push({ text: u.char, ...u.style });
    }
  }
  return { segments, plainText };
}

function isAsciiWordChar(ch: string): boolean {
  return /[A-Za-z0-9'_-]/.test(ch);
}

/**
 * Wraps styled character units cleanly for mixed CJK + Latin text.
 */
export function wrapStyledSpans(
  spans: TextSpan[],
  maxWidth: number,
  baseStyle: Omit<StyledSegment, 'text'> = {},
  baseCharOffset = 0,
): {
  segments: StyledSegment[];
  plainText: string;
  charDelta: number;
  lineCharOffset: number;
  charOffsets: number[];
}[] {
  const safeWidth = Math.max(10, maxWidth);
  const { units } = spansToUnits(spans, baseStyle, baseCharOffset);
  if (units.length === 0) return [];

  const lines: {
    segments: StyledSegment[];
    plainText: string;
    charDelta: number;
    lineCharOffset: number;
    charOffsets: number[];
  }[] = [];
  let start = 0;

  while (start < units.length) {
    // Skip leading spaces on wrapped continuation lines
    if (lines.length > 0) {
      while (start < units.length && units[start]!.char === ' ') {
        start++;
      }
      if (start >= units.length) break;
    }

    let col = 0;
    let end = start;
    let lastBreak = -1;

    while (end < units.length) {
      const u = units[end]!;
      if (col + u.width > safeWidth && end > start) {
        break;
      }
      col += u.width;
      end++;

      if (u.char === ' ' || u.char === '-') {
        lastBreak = end;
      } else if (u.width >= 2) {
        // CJK wide char can break right after it
        lastBreak = end;
      }
    }

    let splitAt = end;
    if (end < units.length) {
      const nextChar = units[end]!.char;
      // Avoid breaking inside an ASCII word if we have a reasonable previous break point
      if (isAsciiWordChar(nextChar) && isAsciiWordChar(units[end - 1]!.char) && lastBreak > start) {
        splitAt = lastBreak;
      } else if (NO_START_PUNCTUATION.has(nextChar) && end - start > 3) {
        // Pull one character back so line doesn't start with closing/trailing punctuation
        splitAt = end - 1;
      }
    }

    // Trim trailing spaces from wrapped line
    let trimmedEnd = splitAt;
    while (trimmedEnd > start && units[trimmedEnd - 1]!.char === ' ') {
      trimmedEnd--;
    }
    if (trimmedEnd === start) {
      trimmedEnd = Math.min(units.length, start + 1);
      splitAt = trimmedEnd;
    }

    const slice = units.slice(start, trimmedEnd);
    const { segments, plainText } = unitsToSegments(slice);
    const charOffsets = slice.map((u) => u.charOffset);
    const lineCharOffset = charOffsets[0] ?? units[start]!.charOffset;
    lines.push({
      segments,
      plainText,
      charDelta: splitAt - start,
      lineCharOffset,
      charOffsets,
    });
    start = splitAt;
  }

  return lines;
}

export function layoutChapter(chapter: BookChapter, options: LayoutOptions): ChapterLayout {
  const width = Math.max(24, options.width);
  const lines: VisualLine[] = [];
  const anchors = new Map<string, number>();
  const images: { imageId: string; alt: string; startLine: number; totalRows: number }[] = [];
  let charOffset = 0;

  const recordAnchor = (anchor?: string) => {
    if (anchor && !anchors.has(anchor)) {
      anchors.set(anchor, lines.length);
    }
  };

  const emitBlock = (block: BlockNode, indent = 0, prefix?: string): void => {
    const availWidth = Math.max(16, width - indent - (prefix ? stringWidth(prefix) : 0));

    switch (block.type) {
      case 'heading': {
        recordAnchor(block.anchor);
        if (lines.length > 0 && lines[lines.length - 1]?.kind !== 'blank') {
          lines.push({ kind: 'blank', charOffset });
        }
        const wrapped = wrapStyledSpans(
          [{ text: block.text, bold: true }],
          availWidth,
          { headingLevel: block.level },
          charOffset,
        );
        for (const w of wrapped) {
          lines.push({
            kind: 'text',
            segments: w.segments,
            plainText: w.plainText,
            indent,
            prefix,
            charOffset: w.lineCharOffset,
            charOffsets: w.charOffsets,
          });
        }
        charOffset += Math.max(1, block.text.length);
        lines.push({ kind: 'blank', charOffset });
        break;
      }

      case 'paragraph': {
        recordAnchor(block.anchor);
        const blockLen = block.spans.reduce((acc, s) => acc + s.text.length, 0);
        const wrapped = wrapStyledSpans(block.spans, availWidth, {}, charOffset);
        for (const w of wrapped) {
          lines.push({
            kind: 'text',
            segments: w.segments,
            plainText: w.plainText,
            indent,
            prefix,
            charOffset: w.lineCharOffset,
            charOffsets: w.charOffsets,
          });
        }
        charOffset += Math.max(1, blockLen);
        lines.push({ kind: 'blank', charOffset });
        break;
      }

      case 'list_item': {
        recordAnchor(block.anchor);
        const itemIndent = indent + block.depth * 2;
        const bulletPrefix = `${block.bullet} `;
        const bulletWidth = stringWidth(bulletPrefix);
        const firstAvail = Math.max(16, width - itemIndent - bulletWidth);
        const blockLen = block.spans.reduce((acc, s) => acc + s.text.length, 0);
        const wrapped = wrapStyledSpans(block.spans, firstAvail, {}, charOffset);
        wrapped.forEach((w, idx) => {
          lines.push({
            kind: 'text',
            segments: w.segments,
            plainText: w.plainText,
            indent: idx === 0 ? itemIndent : itemIndent + bulletWidth,
            prefix: idx === 0 ? bulletPrefix : prefix,
            charOffset: w.lineCharOffset,
            charOffsets: w.charOffsets,
          });
        });
        charOffset += Math.max(1, blockLen);
        break;
      }

      case 'blockquote': {
        recordAnchor(block.anchor);
        const beforeQuote = charOffset;
        for (const inner of block.blocks) {
          emitBlock(inner, indent + 1, '│ ');
        }
        if (charOffset === beforeQuote) {
          charOffset += 1;
        }
        break;
      }

      case 'code': {
        recordAnchor(block.anchor);
        for (const codeLine of block.lines) {
          const isEmptyCodeLine = codeLine.length === 0;
          const wrapped = wrapStyledSpans(
            [{ text: isEmptyCodeLine ? ' ' : codeLine, code: true }],
            Math.max(16, availWidth - 2),
            {},
            charOffset,
          );
          for (const w of wrapped) {
            lines.push({
              kind: 'text',
              segments: w.segments,
              plainText: w.plainText,
              indent: indent + 2,
              prefix,
              charOffset: isEmptyCodeLine ? charOffset : w.lineCharOffset,
              charOffsets: isEmptyCodeLine ? undefined : w.charOffsets,
            });
          }
          charOffset += codeLine.length + 1;
        }
        lines.push({ kind: 'blank', charOffset });
        break;
      }

      case 'hr': {
        lines.push({ kind: 'hr', charOffset });
        lines.push({ kind: 'blank', charOffset });
        charOffset += 4;
        break;
      }

      case 'image': {
        recordAnchor(block.anchor);
        const dims = options.imageDimensions.get(block.imageId) ?? { width: 600, height: 400 };
        if (options.showImages) {
          const fitted = computeImageCellDimensions(
            dims.width,
            dims.height,
            Math.max(12, width - indent),
            Math.max(4, options.maxImageRows),
            options.cellSize,
          );
          const startLine = lines.length;
          images.push({
            imageId: block.imageId,
            alt: block.alt,
            startLine,
            totalRows: fitted.rows,
          });
          for (let r = 0; r < fitted.rows; r++) {
            lines.push({
              kind: 'image_slot',
              imageId: block.imageId,
              alt: block.alt,
              slotIndex: r,
              totalRows: fitted.rows,
              displayCols: fitted.cols,
              naturalWidth: dims.width,
              naturalHeight: dims.height,
              charOffset,
            });
          }
        } else {
          const startLine = lines.length;
          images.push({
            imageId: block.imageId,
            alt: block.alt,
            startLine,
            totalRows: 1,
          });
          const label = `[${ICONS.image} 图片: ${block.alt || block.imageId} (${dims.width}×${dims.height})]`;
          lines.push({
            kind: 'text',
            segments: [{ text: label, dim: true, italic: true }],
            plainText: label,
            indent,
            charOffset,
          });
        }
        charOffset += 120;
        lines.push({ kind: 'blank', charOffset });
        break;
      }
    }
  };

  for (const block of chapter.blocks) {
    emitBlock(block);
  }

  // Trim trailing blank lines
  while (lines.length > 1 && lines[lines.length - 1]?.kind === 'blank') {
    lines.pop();
  }

  if (lines.length === 0) {
    lines.push({ kind: 'text', segments: [{ text: '(空章节)', dim: true }], plainText: '(空章节)', indent: 0, charOffset: 0 });
  }

  return {
    chapterIndex: chapter.index,
    width,
    lines,
    anchors,
    images,
  };
}

export function extractChapterRangeText(
  layout: ChapterLayout,
  startOffset: number,
  endOffset: number,
): string {
  if (endOffset <= startOffset) return '';
  let out = '';
  let prevGlyphEnd = -1;
  let pendingParagraphBreak = false;

  for (const line of layout.lines) {
    if (line.kind === 'blank' || line.kind === 'hr') {
      if (out.length > 0) {
        pendingParagraphBreak = true;
      }
      continue;
    }
    if (line.kind !== 'text' || !line.charOffsets || line.charOffsets.length === 0) {
      continue;
    }
    const glyphs = Array.from(line.plainText);
    for (let i = 0; i < glyphs.length; i++) {
      const ch = glyphs[i]!;
      const off = line.charOffsets[i]!;
      if (off < startOffset || off >= endOffset) continue;
      if (pendingParagraphBreak) {
        out += '\n';
        pendingParagraphBreak = false;
      } else if (i === 0 && prevGlyphEnd >= 0 && off > prevGlyphEnd) {
        out += ' ';
      }
      out += ch;
      prevGlyphEnd = off + ch.length;
    }
  }

  return out.trim();
}

export function findLineIndexForCharOffset(layout: ChapterLayout, targetCharOffset: number): number {
  if (layout.lines.length === 0) return 0;
  let best = 0;
  for (let i = 0; i < layout.lines.length; i++) {
    if (layout.lines[i]!.charOffset <= targetCharOffset) {
      best = i;
    } else {
      break;
    }
  }
  return best;
}

export function percentageToBookPosition(
  chapters: BookChapter[],
  totalChars: number,
  percentage: number,
): { chapterIndex: number; charOffset: number } {
  if (chapters.length === 0) return { chapterIndex: 0, charOffset: 0 };
  const clamped = Math.max(0, Math.min(1, percentage));
  const targetGlobal = Math.floor(clamped * Math.max(1, totalChars));

  let chapterIdx = chapters.length - 1;
  for (let i = 0; i < chapters.length; i++) {
    const ch = chapters[i]!;
    if (targetGlobal < ch.charOffsetStart + ch.charCount) {
      chapterIdx = i;
      break;
    }
  }

  const chapter = chapters[chapterIdx]!;
  const localCharOffset = Math.max(0, Math.min(chapter.charCount, targetGlobal - chapter.charOffsetStart));
  return { chapterIndex: chapterIdx, charOffset: localCharOffset };
}

export function bookPositionToPercentage(
  chapters: BookChapter[],
  totalChars: number,
  chapterIndex: number,
  charOffset: number,
): number {
  const ch = chapters[chapterIndex];
  if (!ch || totalChars <= 0) return 0;
  const globalPos = ch.charOffsetStart + Math.max(0, Math.min(ch.charCount, charOffset));
  return Math.max(0, Math.min(1, globalPos / totalChars));
}
