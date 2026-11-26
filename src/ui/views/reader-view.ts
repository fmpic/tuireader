import type { ParsedBook } from '../../formats/types.js';
import type { KittyCapabilities } from '../../graphics/kitty.js';
import { encodeKittyPlace } from '../../graphics/kitty.js';
import type { KittyImageCache } from '../../graphics/image-cache.js';
import {
  bookPositionToPercentage,
  findLineIndexForCharOffset,
  layoutChapter,
  percentageToBookPosition,
  type ChapterLayout,
  type StyledSegment,
} from '../../reader/layout.js';
import { ANSI, formatPercent, moveTo, padRightWidth, truncateWidth, visibleWidth } from '../ansi.js';
import { ICONS } from '../icons.js';
import type { KeyEvent } from '../terminal.js';

export interface SearchMatch {
  chapterIndex: number;
  charOffset: number;
  snippet: string;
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
  state.lastLayoutKey = '';
  await ensureChapterLayout(state, rows, cols, cache, kitty, targetCharOffset);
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
  if (seg.headingLevel === 1) prefix += ANSI.bold + ANSI.fgBrightCyan;
  else if (seg.headingLevel === 2) prefix += ANSI.bold + ANSI.fgBrightYellow;
  else if (seg.headingLevel && seg.headingLevel >= 3) prefix += ANSI.bold + ANSI.fgCyan;
  if (seg.bold) prefix += ANSI.bold;
  if (seg.italic) prefix += ANSI.italic;
  if (seg.underline) prefix += ANSI.underline;
  if (seg.dim) prefix += ANSI.dim;
  if (seg.code) prefix += ANSI.bgCode + ANSI.fgBrightYellow;
  if (!prefix) return seg.text;
  return prefix + seg.text + ANSI.reset;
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
    const bodyText = line.segments.map(renderStyledSegment).join('');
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
  } else {
    const imgCount = layout.images.length;
    const imgHint = imgCount > 0 ? ` · ${ICONS.image}[i](${imgCount})` : '';
    const matchHint =
      state.searchMatches.length > 0
        ? ` · ${ICONS.search} ${state.searchMatchIndex + 1}/${state.searchMatches.length} (n/N)`
        : '';
    statusBar = ` ${ICONS.toc} 第 ${state.chapterIndex + 1}/${state.book.chapters.length} 章 · ${formatPercent(pct)} · ${state.book.format.toUpperCase()}${imgHint}${matchHint}  │  [h/l]章节 [t]目录 ${ICONS.sync}[s] [:]命令 [?]帮助 [q]返回`;
  }

  const rightPending = pendingCmd ? ` ${pendingCmd} ` : '';
  const leftBudget = Math.max(10, cols - visibleWidth(rightPending));
  out.push(
    moveTo(rows, 1) +
      ANSI.bgHeader +
      (isCmd
        ? ANSI.fgBrightWhite
        : state.searchMode || toast
          ? ANSI.fgBrightYellow
          : ANSI.dim) +
      padRightWidth(truncateWidth(statusBar, leftBudget), leftBudget) +
      ANSI.fgBrightCyan +
      rightPending +
      ANSI.reset,
  );

  return { textFrame: out.join(''), kittySequences };
}
