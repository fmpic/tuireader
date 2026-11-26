import type { ParsedBook } from '../../formats/types.js';
import type { KittyCapabilities } from '../../graphics/kitty.js';
import { encodeKittyPlace } from '../../graphics/kitty.js';
import type { KittyImageCache } from '../../graphics/image-cache.js';
import {
  bookPositionToPercentage,
  extractChapterRangeText,
  findLineIndexForCharOffset,
  layoutChapter,
  percentageToBookPosition,
  type ChapterLayout,
  type StyledSegment,
  type VisualLine,
} from '../../reader/layout.js';
import type { BookHighlight } from '../../storage/state-store.js';
import { ANSI, formatPercent, moveTo, padRightWidth, truncateWidth, visibleWidth } from '../ansi.js';
import { ICONS } from '../icons.js';
import type { KeyEvent } from '../terminal.js';

export interface SearchMatch {
  chapterIndex: number;
  charOffset: number;
  snippet: string;
}

export interface ReaderVisualState {
  lineIndex: number;
  charIndex: number;
  anchor: { lineIndex: number; charIndex: number } | null;
  preferredCol: number;
  pendingG: boolean;
}

export interface ReaderViewState {
  book: ParsedBook;
  chapterIndex: number;
  scrollTop: number;
  maxWidth: number;
  showImages: boolean;
  layout: ChapterLayout | null;
  lastLayoutKey: string;
  imageDimensions: Map<string, { width: number; height: number }>;
  highlights: BookHighlight[];
  visual: ReaderVisualState | null;
  searchMode: boolean;
  searchQuery: string;
  searchMatches: SearchMatch[];
  searchMatchIndex: number;
}

export function createReaderViewState(
  book: ParsedBook,
  initialChapterIndex: number,
  maxWidth: number,
  showImages: boolean,
  initialHighlights: BookHighlight[] = [],
): ReaderViewState {
  const safeIdx = Math.max(0, Math.min(book.chapters.length - 1, initialChapterIndex));
  return {
    book,
    chapterIndex: safeIdx,
    scrollTop: 0,
    maxWidth,
    showImages,
    layout: null,
    lastLayoutKey: '',
    imageDimensions: new Map(),
    highlights: [...initialHighlights],
    visual: null,
    searchMode: false,
    searchQuery: '',
    searchMatches: [],
    searchMatchIndex: -1,
  };
}

export function getCurrentCharOffset(state: ReaderViewState): number {
  const line = state.layout?.lines[state.scrollTop];
  return line?.charOffset ?? 0;
}

export function getCurrentPercentage(state: ReaderViewState): number {
  return bookPositionToPercentage(
    state.book.chapters,
    state.book.totalChars,
    state.chapterIndex,
    getCurrentCharOffset(state),
  );
}

export async function ensureChapterLayout(
  state: ReaderViewState,
  rows: number,
  cols: number,
  cache: KittyImageCache,
  kitty: KittyCapabilities,
  restoreCharOffset?: number,
): Promise<ChapterLayout> {
  const viewportRows = Math.max(4, rows - 2);
  const contentWidth = Math.max(24, Math.min(state.maxWidth, cols - 4));
  const maxImageRows = Math.max(6, Math.min(Math.floor(viewportRows * 0.72), 26));
  const useKittyImages = state.showImages && kitty.supported;
  const layoutKey = `${state.chapterIndex}:${contentWidth}:${maxImageRows}:${useKittyImages ? 1 : 0}:${kitty.cellSize.cellWidthPx}x${kitty.cellSize.cellHeightPx}`;

  if (state.layout && state.lastLayoutKey === layoutKey) {
    return state.layout;
  }

  const prevCharOffset = restoreCharOffset ?? getCurrentCharOffset(state);
  const preserveVisualOffsets =
    state.visual && state.layout && state.layout.chapterIndex === state.chapterIndex
      ? {
          cursorOffset: getPositionStartOffset(state.layout, state.visual.lineIndex, state.visual.charIndex),
          anchorOffset: state.visual.anchor
            ? getPositionStartOffset(
                state.layout,
                state.visual.anchor.lineIndex,
                state.visual.anchor.charIndex,
              )
            : null,
        }
      : null;
  const chapter = state.book.chapters[state.chapterIndex]!;

  // Pre-inspect image dimensions for images in this chapter so layout reserves exact rows.
  const imageIds = new Set<string>();
  const collectImages = (blocks: typeof chapter.blocks) => {
    for (const b of blocks) {
      if (b.type === 'image') imageIds.add(b.imageId);
      else if (b.type === 'blockquote') collectImages(b.blocks);
    }
  };
  collectImages(chapter.blocks);

  for (const imgId of imageIds) {
    if (!state.imageDimensions.has(imgId)) {
      const resource = await state.book.getImage(imgId);
      if (resource) {
        const dims = await cache.inspectDimensions(`${state.book.partialMd5}:${imgId}`, resource.data);
        if (dims) state.imageDimensions.set(imgId, dims);
      }
    }
  }

  const layout = layoutChapter(chapter, {
    width: contentWidth,
    maxImageRows,
    cellSize: kitty.cellSize,
    showImages: useKittyImages,
    imageDimensions: state.imageDimensions,
  });

  state.layout = layout;
  state.lastLayoutKey = layoutKey;
  const maxScroll = Math.max(0, layout.lines.length - viewportRows);
  state.scrollTop = Math.min(maxScroll, findLineIndexForCharOffset(layout, prevCharOffset));

  if (preserveVisualOffsets) {
    const mappedCursor = findGlyphPositionForOffset(layout, preserveVisualOffsets.cursorOffset);
    if (mappedCursor) {
      const mappedAnchor =
        preserveVisualOffsets.anchorOffset !== null
          ? findGlyphPositionForOffset(layout, preserveVisualOffsets.anchorOffset)
          : null;
      const glyphs = Array.from((layout.lines[mappedCursor.lineIndex] as Extract<VisualLine, { kind: 'text' }>).plainText);
      state.visual = {
        lineIndex: mappedCursor.lineIndex,
        charIndex: mappedCursor.charIndex,
        anchor: mappedAnchor,
        preferredCol: getGlyphDisplayCol(glyphs, mappedCursor.charIndex),
        pendingG: false,
      };
    } else {
      state.visual = null;
    }
  } else if (state.visual && state.layout.chapterIndex !== state.chapterIndex) {
    state.visual = null;
  }

  return layout;
}

export async function jumpToPercentage(
  state: ReaderViewState,
  percentage: number,
  rows: number,
  cols: number,
  cache: KittyImageCache,
  kitty: KittyCapabilities,
  preferredChapterIndex?: number | null,
): Promise<void> {
  const pos = percentageToBookPosition(state.book.chapters, state.book.totalChars, percentage);
  let targetChapter = pos.chapterIndex;
  let targetCharOffset = pos.charOffset;

  if (
    preferredChapterIndex !== undefined &&
    preferredChapterIndex !== null &&
    preferredChapterIndex >= 0 &&
    preferredChapterIndex < state.book.chapters.length &&
    Math.abs(preferredChapterIndex - pos.chapterIndex) <= 1 &&
    percentage === 0
  ) {
    targetChapter = preferredChapterIndex;
    targetCharOffset = 0;
  }

  state.chapterIndex = targetChapter;
  state.visual = null;
  state.lastLayoutKey = '';
  await ensureChapterLayout(state, rows, cols, cache, kitty, targetCharOffset);
}

type SelectableTextLine = Extract<VisualLine, { kind: 'text' }> & { charOffsets: number[] };

function isSelectableTextLine(line: VisualLine | undefined): line is SelectableTextLine {
  return Boolean(line && line.kind === 'text' && line.charOffsets && line.charOffsets.length > 0);
}

function getSelectableLineIndices(layout: ChapterLayout): number[] {
  const indices: number[] = [];
  for (let i = 0; i < layout.lines.length; i++) {
    if (isSelectableTextLine(layout.lines[i])) {
      indices.push(i);
    }
  }
  return indices;
}

function getGlyphDisplayCol(glyphs: string[], charIndex: number): number {
  let col = 0;
  const limit = Math.max(0, Math.min(glyphs.length, charIndex));
  for (let i = 0; i < limit; i++) {
    col += visibleWidth(glyphs[i]!);
  }
  return col;
}

function findCharIndexForDisplayCol(glyphs: string[], targetCol: number): number {
  if (glyphs.length === 0) return 0;
  let col = 0;
  let bestIdx = 0;
  let bestDiff = Math.abs(targetCol);

  for (let i = 0; i < glyphs.length; i++) {
    const diff = Math.abs(col - targetCol);
    if (diff <= bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
    col += visibleWidth(glyphs[i]!);
  }
  return bestIdx;
}

function getPositionStartOffset(layout: ChapterLayout, lineIndex: number, charIndex: number): number {
  const line = layout.lines[lineIndex];
  if (!isSelectableTextLine(line)) return line?.charOffset ?? 0;
  const clamped = Math.max(0, Math.min(line.charOffsets.length - 1, charIndex));
  return line.charOffsets[clamped]!;
}

function getPositionEndOffset(layout: ChapterLayout, lineIndex: number, charIndex: number): number {
  const line = layout.lines[lineIndex];
  if (!isSelectableTextLine(line)) return (line?.charOffset ?? 0) + 1;
  const glyphs = Array.from(line.plainText);
  const clamped = Math.max(0, Math.min(line.charOffsets.length - 1, charIndex));
  const ch = glyphs[clamped] ?? ' ';
  return line.charOffsets[clamped]! + ch.length;
}

function findGlyphPositionForOffset(
  layout: ChapterLayout,
  targetOffset: number,
): { lineIndex: number; charIndex: number } | null {
  let fallback: { lineIndex: number; charIndex: number } | null = null;
  for (let i = 0; i < layout.lines.length; i++) {
    const line = layout.lines[i];
    if (!isSelectableTextLine(line)) continue;
    for (let c = 0; c < line.charOffsets.length; c++) {
      const off = line.charOffsets[c]!;
      if (off === targetOffset) return { lineIndex: i, charIndex: c };
      if (off <= targetOffset) fallback = { lineIndex: i, charIndex: c };
    }
  }
  return fallback;
}

export function getVisualSelectionRange(
  layout: ChapterLayout,
  visual: ReaderVisualState,
): { startOffset: number; endOffset: number } | null {
  if (!visual.anchor) return null;
  const aFirst =
    visual.anchor.lineIndex < visual.lineIndex ||
    (visual.anchor.lineIndex === visual.lineIndex && visual.anchor.charIndex <= visual.charIndex);
  const first = aFirst ? visual.anchor : { lineIndex: visual.lineIndex, charIndex: visual.charIndex };
  const last = aFirst ? { lineIndex: visual.lineIndex, charIndex: visual.charIndex } : visual.anchor;
  const startOffset = getPositionStartOffset(layout, first.lineIndex, first.charIndex);
  const endOffset = getPositionEndOffset(layout, last.lineIndex, last.charIndex);
  return { startOffset, endOffset };
}

function classifyGlyph(ch: string): 'space' | 'ascii_word' | 'cjk' | 'punct' {
  if (/\s/.test(ch)) return 'space';
  if (/[A-Za-z0-9_'-]/.test(ch)) return 'ascii_word';
  if (visibleWidth(ch) >= 2 && !/[，。！？；：、（）《》「」『』【】“”‘’—…]/.test(ch)) {
    return 'cjk';
  }
  return 'punct';
}

export async function enterReaderVisualMode(
  state: ReaderViewState,
  rows: number,
  cols: number,
  cache: KittyImageCache,
  kitty: KittyCapabilities,
): Promise<{ ok: boolean; toast?: string }> {
  const layout = await ensureChapterLayout(state, rows, cols, cache, kitty);
  const viewportRows = Math.max(4, rows - 2);
  const selectable = getSelectableLineIndices(layout);
  if (selectable.length === 0) {
    return { ok: false, toast: '当前章节没有可划线的正文' };
  }

  let targetLine = selectable.find(
    (idx) => idx >= state.scrollTop && idx < state.scrollTop + viewportRows,
  );
  if (targetLine === undefined) {
    targetLine =
      selectable.find((idx) => idx >= state.scrollTop) ?? selectable[selectable.length - 1]!;
    const maxScroll = Math.max(0, layout.lines.length - viewportRows);
    state.scrollTop = Math.max(0, Math.min(maxScroll, targetLine));
  }

  state.visual = {
    lineIndex: targetLine,
    charIndex: 0,
    anchor: null,
    preferredCol: 0,
    pendingG: false,
  };
  return { ok: true };
}

export type ReaderVisualKeyResult =
  | { kind: 'moved'; scrollChanged: boolean }
  | { kind: 'exit' }
  | { kind: 'toast'; message: string }
  | { kind: 'create_highlight'; startOffset: number; endOffset: number; text: string }
  | { kind: 'delete_range'; startOffset: number; endOffset: number }
  | { kind: 'delete_at_cursor'; charOffset: number }
  | { kind: 'open_note'; charOffset: number };

export async function handleReaderVisualKey(
  state: ReaderViewState,
  key: KeyEvent,
  rows: number,
  cols: number,
  cache: KittyImageCache,
  kitty: KittyCapabilities,
): Promise<ReaderVisualKeyResult> {
  const layout = await ensureChapterLayout(state, rows, cols, cache, kitty);
  const viewportRows = Math.max(4, rows - 2);
  const halfPage = Math.max(1, Math.floor(viewportRows / 2));
  const selectable = getSelectableLineIndices(layout);
  const vis = state.visual;

  if (!vis || selectable.length === 0) {
    state.visual = null;
    return { kind: 'exit' };
  }

  if (key.name === 'escape' || (key.name === 'q' && !key.ctrl && !key.meta)) {
    state.visual = null;
    return { kind: 'exit' };
  }

  if (key.name === 'v' && !key.ctrl && !key.meta) {
    vis.pendingG = false;
    if (vis.anchor === null) {
      vis.anchor = { lineIndex: vis.lineIndex, charIndex: vis.charIndex };
    } else {
      vis.anchor = null;
    }
    return { kind: 'moved', scrollChanged: false };
  }

  if ((key.name === 'enter' || key.name === 'y') && !key.ctrl && !key.meta) {
    vis.pendingG = false;
    const range = getVisualSelectionRange(layout, vis);
    if (!range) {
      return { kind: 'toast', message: '请再按一次 v 拉取选区，选好后按 Enter 确认划线' };
    }
    const text = extractChapterRangeText(layout, range.startOffset, range.endOffset);
    state.visual = null;
    if (!text) {
      return { kind: 'toast', message: '选区不包含有效文字' };
    }
    return {
      kind: 'create_highlight',
      startOffset: range.startOffset,
      endOffset: range.endOffset,
      text,
    };
  }

  if ((key.name === 'd' || key.name === 'x' || key.name === 'delete') && !key.ctrl && !key.meta) {
    vis.pendingG = false;
    const range = getVisualSelectionRange(layout, vis);
    if (range) {
      state.visual = null;
      return {
        kind: 'delete_range',
        startOffset: range.startOffset,
        endOffset: range.endOffset,
      };
    }
    const charOffset = getPositionStartOffset(layout, vis.lineIndex, vis.charIndex);
    return { kind: 'delete_at_cursor', charOffset };
  }

  if (key.name === 'K' && !key.ctrl && !key.meta) {
    vis.pendingG = false;
    vis.anchor = null;
    const charOffset = getPositionStartOffset(layout, vis.lineIndex, vis.charIndex);
    return { kind: 'open_note', charOffset };
  }

  let selPos = selectable.indexOf(vis.lineIndex);
  if (selPos < 0) {
    selPos = 0;
    vis.lineIndex = selectable[0]!;
    vis.charIndex = 0;
  }

  const getGlyphs = (lineIdx: number) =>
    Array.from((layout.lines[lineIdx] as SelectableTextLine).plainText);

  if (key.name === 'g' && !key.ctrl && !key.meta) {
    if (vis.pendingG) {
      vis.pendingG = false;
      vis.lineIndex = selectable[0]!;
      vis.charIndex = 0;
      vis.preferredCol = 0;
    } else {
      vis.pendingG = true;
      return { kind: 'moved', scrollChanged: false };
    }
  } else {
    vis.pendingG = false;

    if (key.name === 'G' && !key.ctrl && !key.meta) {
      const lastLine = selectable[selectable.length - 1]!;
      const glyphs = getGlyphs(lastLine);
      vis.lineIndex = lastLine;
      vis.charIndex = Math.max(0, glyphs.length - 1);
      vis.preferredCol = getGlyphDisplayCol(glyphs, vis.charIndex);
    } else if (
      (key.name === '0' || key.name === '^' || key.name === 'home') &&
      !key.ctrl &&
      !key.meta
    ) {
      vis.charIndex = 0;
      vis.preferredCol = 0;
    } else if ((key.name === '$' || key.name === 'end') && !key.ctrl && !key.meta) {
      const glyphs = getGlyphs(vis.lineIndex);
      vis.charIndex = Math.max(0, glyphs.length - 1);
      vis.preferredCol = getGlyphDisplayCol(glyphs, vis.charIndex);
    } else if ((key.name === 'h' || key.name === 'left') && !key.ctrl && !key.meta) {
      if (vis.charIndex > 0) {
        vis.charIndex -= 1;
      } else if (selPos > 0) {
        vis.lineIndex = selectable[selPos - 1]!;
        const prevGlyphs = getGlyphs(vis.lineIndex);
        vis.charIndex = Math.max(0, prevGlyphs.length - 1);
      }
      vis.preferredCol = getGlyphDisplayCol(getGlyphs(vis.lineIndex), vis.charIndex);
    } else if ((key.name === 'l' || key.name === 'right') && !key.ctrl && !key.meta) {
      const glyphs = getGlyphs(vis.lineIndex);
      if (vis.charIndex < glyphs.length - 1) {
        vis.charIndex += 1;
      } else if (selPos < selectable.length - 1) {
        vis.lineIndex = selectable[selPos + 1]!;
        vis.charIndex = 0;
      }
      vis.preferredCol = getGlyphDisplayCol(getGlyphs(vis.lineIndex), vis.charIndex);
    } else if ((key.name === 'j' || key.name === 'down') && !key.ctrl && !key.meta) {
      if (selPos < selectable.length - 1) {
        vis.lineIndex = selectable[selPos + 1]!;
        vis.charIndex = findCharIndexForDisplayCol(getGlyphs(vis.lineIndex), vis.preferredCol);
      }
    } else if ((key.name === 'k' || key.name === 'up') && !key.ctrl && !key.meta) {
      if (selPos > 0) {
        vis.lineIndex = selectable[selPos - 1]!;
        vis.charIndex = findCharIndexForDisplayCol(getGlyphs(vis.lineIndex), vis.preferredCol);
      }
    } else if ((key.ctrl && key.name === 'd') || key.name === 'pagedown') {
      const nextSelPos = Math.min(selectable.length - 1, selPos + halfPage);
      vis.lineIndex = selectable[nextSelPos]!;
      vis.charIndex = findCharIndexForDisplayCol(getGlyphs(vis.lineIndex), vis.preferredCol);
    } else if ((key.ctrl && key.name === 'u') || key.name === 'pageup') {
      const prevSelPos = Math.max(0, selPos - halfPage);
      vis.lineIndex = selectable[prevSelPos]!;
      vis.charIndex = findCharIndexForDisplayCol(getGlyphs(vis.lineIndex), vis.preferredCol);
    } else if (key.name === 'w' && !key.ctrl && !key.meta) {
      const glyphs = getGlyphs(vis.lineIndex);
      if (vis.charIndex >= glyphs.length - 1) {
        if (selPos < selectable.length - 1) {
          vis.lineIndex = selectable[selPos + 1]!;
          vis.charIndex = 0;
        }
      } else {
        const startKind = classifyGlyph(glyphs[vis.charIndex]!);
        let idx = vis.charIndex;
        let steps = 0;
        const maxSteps = startKind === 'cjk' ? 4 : glyphs.length;
        while (idx < glyphs.length - 1 && classifyGlyph(glyphs[idx]!) === startKind && steps < maxSteps) {
          idx++;
          steps++;
        }
        while (idx < glyphs.length - 1 && classifyGlyph(glyphs[idx]!) === 'space') {
          idx++;
        }
        vis.charIndex = idx;
      }
      vis.preferredCol = getGlyphDisplayCol(getGlyphs(vis.lineIndex), vis.charIndex);
    } else if (key.name === 'b' && !key.ctrl && !key.meta) {
      if (vis.charIndex <= 0) {
        if (selPos > 0) {
          vis.lineIndex = selectable[selPos - 1]!;
          const prevGlyphs = getGlyphs(vis.lineIndex);
          vis.charIndex = Math.max(0, prevGlyphs.length - 1);
        }
      } else {
        const glyphs = getGlyphs(vis.lineIndex);
        let idx = vis.charIndex - 1;
        while (idx > 0 && classifyGlyph(glyphs[idx]!) === 'space') {
          idx--;
        }
        const targetKind = classifyGlyph(glyphs[idx]!);
        let steps = 0;
        const maxSteps = targetKind === 'cjk' ? 3 : glyphs.length;
        while (idx > 0 && classifyGlyph(glyphs[idx - 1]!) === targetKind && steps < maxSteps) {
          idx--;
          steps++;
        }
        vis.charIndex = idx;
      }
      vis.preferredCol = getGlyphDisplayCol(getGlyphs(vis.lineIndex), vis.charIndex);
    } else {
      return { kind: 'moved', scrollChanged: false };
    }
  }

  const maxScroll = Math.max(0, layout.lines.length - viewportRows);
  let nextScroll = state.scrollTop;
  if (vis.lineIndex < nextScroll) {
    nextScroll = vis.lineIndex;
  } else if (vis.lineIndex >= nextScroll + viewportRows) {
    nextScroll = vis.lineIndex - viewportRows + 1;
  }
  nextScroll = Math.max(0, Math.min(maxScroll, nextScroll));
  const scrollChanged = nextScroll !== state.scrollTop;
  state.scrollTop = nextScroll;
  return { kind: 'moved', scrollChanged };
}

export interface ReaderNavigationResult {
  progressChanged: boolean;
  toast?: string;
  clearToast?: boolean;
}

export async function handleReaderNavigationKey(
  state: ReaderViewState,
  key: KeyEvent,
  rows: number,
  cols: number,
  cache: KittyImageCache,
  kitty: KittyCapabilities,
): Promise<ReaderNavigationResult | null> {
  const layout = await ensureChapterLayout(state, rows, cols, cache, kitty);
  const viewportRows = Math.max(4, rows - 2);
  const halfPage = Math.max(1, Math.floor(viewportRows / 2));
  const fullPage = Math.max(1, viewportRows - 2);
  const maxScroll = Math.max(0, layout.lines.length - viewportRows);

  let downStep = 0;
  if (
    (key.name === 'j' && !key.ctrl && !key.meta) ||
    (key.name === 'down' && !key.ctrl && !key.meta) ||
    (key.ctrl && !key.meta && key.name === 'e')
  ) {
    downStep = 1;
  } else if (key.ctrl && !key.meta && key.name === 'd') {
    downStep = halfPage;
  } else if (
    (key.ctrl && !key.meta && key.name === 'f') ||
    (key.name === 'space' && !key.ctrl && !key.meta) ||
    (key.name === 'pagedown' && !key.ctrl && !key.meta)
  ) {
    downStep = fullPage;
  }

  if (downStep > 0) {
    if (state.scrollTop < maxScroll) {
      state.scrollTop = Math.min(maxScroll, state.scrollTop + downStep);
      return { progressChanged: true, clearToast: true };
    }
    const toast =
      state.chapterIndex < state.book.chapters.length - 1
        ? '已到达本章末尾，请按 h/l 切换上下章节'
        : '已到达本章末尾（已是最后一章）';
    return { progressChanged: false, toast };
  }

  let upStep = 0;
  if (
    (key.name === 'k' && !key.ctrl && !key.meta) ||
    (key.name === 'up' && !key.ctrl && !key.meta) ||
    (key.ctrl && !key.meta && key.name === 'y')
  ) {
    upStep = 1;
  } else if (key.ctrl && !key.meta && key.name === 'u') {
    upStep = halfPage;
  } else if (
    (key.ctrl && !key.meta && key.name === 'b') ||
    (key.name === 'pageup' && !key.ctrl && !key.meta)
  ) {
    upStep = fullPage;
  }

  if (upStep > 0) {
    if (state.scrollTop > 0) {
      state.scrollTop = Math.max(0, state.scrollTop - upStep);
      return { progressChanged: true, clearToast: true };
    }
    const toast =
      state.chapterIndex > 0
        ? '已到达本章开头，请按 h/l 切换上下章节'
        : '已到达本章开头（已是第一章）';
    return { progressChanged: false, toast };
  }

  if (key.name === 'l' && !key.ctrl && !key.meta) {
    if (state.chapterIndex < state.book.chapters.length - 1) {
      state.visual = null;
      state.chapterIndex += 1;
      state.lastLayoutKey = '';
      await ensureChapterLayout(state, rows, cols, cache, kitty, 0);
      state.scrollTop = 0;
      return { progressChanged: true, clearToast: true };
    }
    return { progressChanged: false, toast: '已是最后一章' };
  }

  if (key.name === 'h' && !key.ctrl && !key.meta) {
    if (state.chapterIndex > 0) {
      state.visual = null;
      state.chapterIndex -= 1;
      state.lastLayoutKey = '';
      const prevLayout = await ensureChapterLayout(state, rows, cols, cache, kitty, 0);
      state.scrollTop = Math.max(0, prevLayout.lines.length - viewportRows);
      return { progressChanged: true, clearToast: true };
    }
    return { progressChanged: false, toast: '已是第一章' };
  }

  if (key.name === 'home' && !key.ctrl && !key.meta) {
    state.scrollTop = 0;
    return { progressChanged: true, clearToast: true };
  }

  if (
    (key.name === 'G' && !key.ctrl && !key.meta) ||
    (key.name === 'end' && !key.ctrl && !key.meta)
  ) {
    state.scrollTop = maxScroll;
    return { progressChanged: true, clearToast: true };
  }

  return null;
}

export function findVisibleImageIndex(state: ReaderViewState, viewportRows: number): number {
  const layout = state.layout;
  if (!layout || layout.images.length === 0) return -1;
  const viewEnd = state.scrollTop + viewportRows;
  const idx = layout.images.findIndex(
    (img) => img.startLine + img.totalRows > state.scrollTop && img.startLine < viewEnd,
  );
  return idx >= 0 ? idx : 0;
}

export function searchInBook(book: ParsedBook, query: string): SearchMatch[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const matches: SearchMatch[] = [];

  for (const ch of book.chapters) {
    let charOffset = 0;
    for (const block of ch.blocks) {
      let text = '';
      if (block.type === 'heading') text = block.text;
      else if (block.type === 'paragraph' || block.type === 'list_item') {
        text = block.spans.map((s) => s.text).join('');
      } else if (block.type === 'code') {
        text = block.lines.join('\n');
      }
      if (text) {
        const lower = text.toLowerCase();
        let pos = lower.indexOf(q);
        while (pos !== -1) {
          matches.push({
            chapterIndex: ch.index,
            charOffset: charOffset + pos,
            snippet: text.slice(Math.max(0, pos - 12), pos + q.length + 20),
          });
          if (matches.length >= 200) return matches;
          pos = lower.indexOf(q, pos + q.length);
        }
      }
      charOffset += Math.max(1, text.length);
    }
  }
  return matches;
}

function renderStyledSegment(seg: StyledSegment): string {
  let prefix = '';
  if (seg.cursor) {
    prefix += ANSI.inverse + ANSI.bold;
  } else if (seg.visualSelect) {
    prefix += ANSI.bgVisualSelect + ANSI.fgBrightWhite;
  } else if (seg.highlight) {
    prefix +=
      (seg.hasNote ? ANSI.bgNoteWithComment : ANSI.bgNoteHighlight) +
      ANSI.fgBrightWhite +
      ANSI.underline;
  } else {
    if (seg.headingLevel === 1) prefix += ANSI.bold + ANSI.fgBrightCyan;
    else if (seg.headingLevel === 2) prefix += ANSI.bold + ANSI.fgBrightYellow;
    else if (seg.headingLevel && seg.headingLevel >= 3) prefix += ANSI.bold + ANSI.fgCyan;
    if (seg.code) prefix += ANSI.bgCode + ANSI.fgBrightYellow;
  }
  if (seg.bold) prefix += ANSI.bold;
  if (seg.italic) prefix += ANSI.italic;
  if (seg.underline && !seg.highlight) prefix += ANSI.underline;
  if (seg.dim && !seg.highlight && !seg.visualSelect && !seg.cursor) prefix += ANSI.dim;
  if (!prefix) return seg.text;
  return prefix + seg.text + ANSI.reset;
}

function renderTextLineWithOverlays(
  line: Extract<VisualLine, { kind: 'text' }>,
  lineIdx: number,
  chapterHighlights: BookHighlight[],
  visual: ReaderVisualState | null,
  selectionRange: { startOffset: number; endOffset: number } | null,
): string {
  if (!line.charOffsets || line.charOffsets.length === 0) {
    return line.segments.map(renderStyledSegment).join('');
  }

  const lineStart = line.charOffsets[0]!;
  const lastGlyphOff = line.charOffsets[line.charOffsets.length - 1]!;
  const lineEnd = lastGlyphOff + 2;

  const hasCursor = visual?.lineIndex === lineIdx;
  const hasSelection =
    selectionRange !== null &&
    selectionRange.startOffset < lineEnd &&
    selectionRange.endOffset > lineStart;
  const overlappingHighlights = chapterHighlights.filter(
    (h) => h.startOffset < lineEnd && h.endOffset > lineStart,
  );

  if (!hasCursor && !hasSelection && overlappingHighlights.length === 0) {
    return line.segments.map(renderStyledSegment).join('');
  }

  const merged: StyledSegment[] = [];
  let glyphIdx = 0;

  for (const seg of line.segments) {
    for (const ch of seg.text) {
      const off = line.charOffsets[glyphIdx] ?? lineStart;
      const isCursor = hasCursor && visual!.charIndex === glyphIdx;
      const isSelected =
        selectionRange !== null &&
        off >= selectionRange.startOffset &&
        off < selectionRange.endOffset;
      const matchingHighlights = overlappingHighlights.filter(
        (h) => off >= h.startOffset && off < h.endOffset,
      );
      const isHighlighted = matchingHighlights.length > 0;
      const hasNote = matchingHighlights.some((h) => Boolean(h.note?.trim()));

      const styled: StyledSegment = {
        ...seg,
        text: ch,
        ...(isHighlighted ? { highlight: true } : {}),
        ...(hasNote ? { hasNote: true } : {}),
        ...(isSelected ? { visualSelect: true } : {}),
        ...(isCursor ? { cursor: true } : {}),
      };

      const prev = merged[merged.length - 1];
      if (
        prev &&
        Boolean(prev.bold) === Boolean(styled.bold) &&
        Boolean(prev.italic) === Boolean(styled.italic) &&
        Boolean(prev.code) === Boolean(styled.code) &&
        Boolean(prev.underline) === Boolean(styled.underline) &&
        Boolean(prev.dim) === Boolean(styled.dim) &&
        Boolean(prev.highlight) === Boolean(styled.highlight) &&
        Boolean(prev.hasNote) === Boolean(styled.hasNote) &&
        Boolean(prev.visualSelect) === Boolean(styled.visualSelect) &&
        Boolean(prev.cursor) === Boolean(styled.cursor) &&
        prev.headingLevel === styled.headingLevel
      ) {
        prev.text += ch;
      } else {
        merged.push(styled);
      }
      glyphIdx++;
    }
  }

  return merged.map(renderStyledSegment).join('');
}

export async function renderReaderView(
  state: ReaderViewState,
  rows: number,
  cols: number,
  toast: string,
  cache: KittyImageCache,
  kitty: KittyCapabilities,
  suppressKitty: boolean,
  commandLine?: string | null,
  pendingCmd = '',
): Promise<{ textFrame: string; kittySequences: string }> {
  const layout = await ensureChapterLayout(state, rows, cols, cache, kitty);
  const viewportRows = Math.max(4, rows - 2);
  const contentWidth = layout.width;
  const leftMargin = Math.max(1, Math.floor((cols - contentWidth) / 2));
  const chapter = state.book.chapters[state.chapterIndex]!;

  const out: string[] = [];

  // Row 1: Top header bar
  const titlePart = ` ${ICONS.library} ${state.book.metadata.title} — ${chapter.title}`;
  const pct = getCurrentPercentage(state);
  const rightTop = ` ${ICONS.bookmark} ${formatPercent(pct)} `;
  const headerAvail = Math.max(10, cols - visibleWidth(rightTop));
  out.push(
    moveTo(1, 1) +
      ANSI.bgHeader +
      ANSI.bold +
      ANSI.fgBrightCyan +
      padRightWidth(titlePart, headerAvail) +
      ANSI.fgBrightYellow +
      rightTop +
      ANSI.reset,
  );

  // Body lines (rows 2 .. rows - 1)
  const visibleImages = new Map<
    string,
    {
      imageId: string;
      alt: string;
      firstScreenRow: number;
      firstSlotIndex: number;
      visibleRowCount: number;
      totalRows: number;
      displayCols: number;
    }
  >();

  const chapterHighlights = state.highlights.filter((h) => h.chapterIndex === state.chapterIndex);
  const selectionRange = state.visual ? getVisualSelectionRange(layout, state.visual) : null;

  for (let i = 0; i < viewportRows; i++) {
    const screenRow = 2 + i;
    const lineIdx = state.scrollTop + i;
    const line = layout.lines[lineIdx];

    if (!line || line.kind === 'blank') {
      out.push(moveTo(screenRow, 1) + '\x1b[2K');
      continue;
    }

    if (line.kind === 'hr') {
      out.push(
        moveTo(screenRow, 1) +
          '\x1b[2K' +
          ' '.repeat(leftMargin) +
          ANSI.dim +
          '─'.repeat(contentWidth) +
          ANSI.reset,
      );
      continue;
    }

    if (line.kind === 'image_slot') {
      out.push(moveTo(screenRow, 1) + '\x1b[2K');
      const groupKey = `${line.imageId}@${lineIdx - line.slotIndex}`;
      const existing = visibleImages.get(groupKey);
      if (!existing) {
        visibleImages.set(groupKey, {
          imageId: line.imageId,
          alt: line.alt,
          firstScreenRow: screenRow,
          firstSlotIndex: line.slotIndex,
          visibleRowCount: 1,
          totalRows: line.totalRows,
          displayCols: line.displayCols,
        });
      } else {
        existing.visibleRowCount += 1;
      }
      continue;
    }

    const indentStr = ' '.repeat(leftMargin + line.indent);
    const prefixStr = line.prefix ? ANSI.fgCyan + line.prefix + ANSI.reset : '';
    const bodyText = renderTextLineWithOverlays(
      line,
      lineIdx,
      chapterHighlights,
      state.visual,
      selectionRange,
    );
    out.push(moveTo(screenRow, 1) + '\x1b[2K' + indentStr + prefixStr + bodyText);
  }

  // Emit Kitty graphics placements for all visible inline images (with vertical viewport cropping!)
  let kittySequences = '';
  if (state.showImages && kitty.supported && !suppressKitty && visibleImages.size > 0) {
    let placementCounter = 1;
    const maxImageRows = Math.max(6, Math.min(Math.floor(viewportRows * 0.72), 26));
    for (const vis of visibleImages.values()) {
      const resource = await state.book.getImage(vis.imageId);
      if (!resource) continue;
      const prepared = await cache.prepare(
        `${state.book.partialMd5}:inline:${vis.imageId}`,
        resource.data,
        contentWidth,
        maxImageRows,
        kitty.cellSize,
        kitty.inTmux,
      );
      if (!prepared) continue;
      const { image, transmitSequence } = prepared;
      const srcY = vis.firstSlotIndex * kitty.cellSize.cellHeightPx;
      const srcH = Math.min(
        image.pixelHeight - srcY,
        vis.visibleRowCount * kitty.cellSize.cellHeightPx,
      );
      if (srcH <= 0) continue;

      const placeCol = leftMargin + 1 + Math.max(0, Math.floor((contentWidth - image.cols) / 2));
      kittySequences +=
        transmitSequence +
        encodeKittyPlace(
          {
            imageId: image.kittyImageId,
            placementId: placementCounter++,
            row: vis.firstScreenRow,
            col: placeCol,
            cols: image.cols,
            rows: vis.visibleRowCount,
            srcY: srcY > 0 ? srcY : undefined,
            srcH: srcY > 0 || vis.visibleRowCount < image.rows ? srcH : undefined,
          },
          kitty.inTmux,
        );
    }
  }

  // Bottom status bar (row = rows)
  let statusBar: string;
  const isCmd = commandLine !== undefined && commandLine !== null;
  if (isCmd) {
    statusBar = `:${commandLine}▏`;
  } else if (state.searchMode) {
    statusBar = `/${state.searchQuery}▏`;
  } else if (toast) {
    statusBar = ` ${toast}`;
  } else if (state.visual) {
    if (state.visual.anchor) {
      statusBar = ` ${ICONS.highlight} -- 选区划线 --  [h/j/k/l·w/b·0/$]扩展选区  [Enter/y]确认划线  [d]删除选区划线  [v]重定位  [Esc]退出`;
    } else {
      const curOff = getPositionStartOffset(layout, state.visual.lineIndex, state.visual.charIndex);
      const hlUnderCursor = chapterHighlights.find(
        (h) => h.startOffset <= curOff && curOff < h.endOffset,
      );
      if (hlUnderCursor) {
        statusBar = hlUnderCursor.note
          ? ` ${ICONS.comment} 批注: "${truncateWidth(hlUnderCursor.note.replace(/\s+/g, ' ').trim(), 26)}"  │  [K]编辑批注 [d]删除划线 [v]拉选区 [Esc]退出`
          : ` ${ICONS.highlight} 光标在划线上  │  [K]添加批注 [d]删除划线 [v]拉选区 [Esc]退出`;
      } else {
        statusBar = ` ${ICONS.highlight} -- 光标模式 --  [h/j/k/l·w/b·0/$]移动  [v]拉选区  [K]划线上批注  [d]删划线  [Esc]退出`;
      }
    }
  } else {
    const imgCount = layout.images.length;
    const imgHint = imgCount > 0 ? ` · ${ICONS.image}[i](${imgCount})` : '';
    const hlCount = state.highlights.length;
    const hlHint = hlCount > 0 ? ` · ${ICONS.highlight}[m](${hlCount})` : '';
    const matchHint =
      state.searchMatches.length > 0
        ? ` · ${ICONS.search} ${state.searchMatchIndex + 1}/${state.searchMatches.length} (n/N)`
        : '';
    statusBar = ` ${ICONS.toc} 第 ${state.chapterIndex + 1}/${state.book.chapters.length} 章 · ${formatPercent(pct)} · ${state.book.format.toUpperCase()}${imgHint}${hlHint}${matchHint}  │  [h/l]章节 [v]划线 [m]列表 [t]目录 [?]帮助 [q]返回`;
  }

  const activePending = state.visual?.pendingG ? 'g' : pendingCmd;
  const rightPending = activePending ? ` ${activePending} ` : '';
  const leftBudget = Math.max(10, cols - visibleWidth(rightPending));
  out.push(
    moveTo(rows, 1) +
      ANSI.bgHeader +
      (isCmd
        ? ANSI.fgBrightWhite
        : state.searchMode || toast
          ? ANSI.fgBrightYellow
          : state.visual
            ? ANSI.bold + ANSI.fgBrightCyan
            : ANSI.dim) +
      padRightWidth(truncateWidth(statusBar, leftBudget), leftBudget) +
      ANSI.fgBrightCyan +
      rightPending +
      ANSI.reset,
  );

  return { textFrame: out.join(''), kittySequences };
}
