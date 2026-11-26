import fs from 'node:fs';
import path from 'node:path';
import type { KittyCapabilities } from '../../graphics/kitty.js';
import { encodeKittyPlace } from '../../graphics/kitty.js';
import type { KittyImageCache } from '../../graphics/image-cache.js';
import type { LocalBookRecord } from '../../storage/state-store.js';
import {
  ANSI,
  formatPercent,
  formatReadStatus,
  formatTimestamp,
  moveTo,
  padRightWidth,
  renderProgressBar,
  truncateWidth,
  visibleWidth,
} from '../ansi.js';
import { ICONS } from '../icons.js';

export interface LibraryViewState {
  books: LocalBookRecord[];
  filteredBooks: LocalBookRecord[];
  selectedIndex: number;
  scrollOffset: number;
  searchMode: boolean;
  searchQuery: string;
  coverBuffers: Map<string, Buffer | null>; // partialMd5 -> cover buffer
}

export function createLibraryViewState(books: LocalBookRecord[]): LibraryViewState {
  return {
    books,
    filteredBooks: books,
    selectedIndex: 0,
    scrollOffset: 0,
    searchMode: false,
    searchQuery: '',
    coverBuffers: new Map(),
  };
}

export function applyLibraryFilter(state: LibraryViewState): void {
  const q = state.searchQuery.trim().toLowerCase();
  if (!q) {
    state.filteredBooks = state.books;
  } else {
    state.filteredBooks = state.books.filter(
      (b) =>
        b.title.toLowerCase().includes(q) ||
        b.authors.some((a) => a.toLowerCase().includes(q)) ||
        path.basename(b.filePath).toLowerCase().includes(q),
    );
  }
  state.selectedIndex = Math.max(0, Math.min(state.filteredBooks.length - 1, state.selectedIndex));
  state.scrollOffset = Math.max(0, Math.min(state.scrollOffset, state.selectedIndex));
}

export function getSelectedLocalBook(state: LibraryViewState): LocalBookRecord | undefined {
  return state.filteredBooks[state.selectedIndex];
}

export async function renderLibraryView(
  state: LibraryViewState,
  rows: number,
  cols: number,
  bookorbitConfigured: boolean,
  toast: string,
  cache: KittyImageCache,
  kitty: KittyCapabilities,
  showImages: boolean,
  suppressKitty: boolean,
  commandLine?: string | null,
  pendingCmd = '',
): Promise<{ textFrame: string; kittySequences: string }> {
  const out: string[] = [];
  const headerLeft = ` ${ICONS.library} TUIReader — 本地书架`;
  const headerRight = bookorbitConfigured
    ? `${ICONS.cloud} BookOrbit: 已配置 `
    : `${ICONS.settings} BookOrbit: 未配置 ([c]设置) `;
  const gap = Math.max(1, cols - visibleWidth(headerLeft) - visibleWidth(headerRight));
  out.push(
    moveTo(1, 1) +
      ANSI.bgHeader +
      ANSI.bold +
      ANSI.fgBrightCyan +
      padRightWidth(headerLeft + ' '.repeat(gap) + headerRight, cols) +
      ANSI.reset,
  );

  // Sub-header / Search bar
  if (state.searchMode || state.searchQuery) {
    const prompt = state.searchMode
      ? ` ${ICONS.search} /${state.searchQuery}▏ (Enter 确认 · Esc 清除)`
      : ` ${ICONS.search} 过滤: "${state.searchQuery}" (${state.filteredBooks.length}/${state.books.length}) — 按 / 修改`;
    out.push(moveTo(2, 1) + ANSI.bgDark + ANSI.fgBrightYellow + padRightWidth(prompt, cols) + ANSI.reset);
  } else {
    const info = ` 共 ${state.books.length} 本本地电子书  │  [l/Enter]阅读  [b]BookOrbit  [s]同步  [c]设置  [:]命令  [?]帮助`;
    out.push(moveTo(2, 1) + ANSI.dim + padRightWidth(info, cols) + ANSI.reset);
  }

  const bodyStartRow = 3;
  const bodyRows = Math.max(4, rows - 3);
  const showDetailPane = cols >= 84;
  const detailW = showDetailPane ? Math.min(38, Math.floor(cols * 0.36)) : 0;
  const listW = showDetailPane ? cols - detailW - 1 : cols;

  // Keep selected index within visible window
  if (state.selectedIndex < state.scrollOffset) {
    state.scrollOffset = state.selectedIndex;
  } else if (state.selectedIndex >= state.scrollOffset + bodyRows) {
    state.scrollOffset = state.selectedIndex - bodyRows + 1;
  }

  const selectedBook = getSelectedLocalBook(state);
  let kittySequences = '';

  // Prepare right-hand detail pane lines + cover
  const detailLines: string[] = [];
  let coverRowsReserved = 0;

  if (showDetailPane) {
    if (selectedBook) {
      const coverBuf = state.coverBuffers.get(selectedBook.partialMd5);
      if (coverBuf && showImages && kitty.supported && !suppressKitty && bodyRows >= 14) {
        const maxCoverRows = Math.min(12, Math.floor(bodyRows * 0.48));
        const maxCoverCols = Math.max(10, detailW - 4);
        const prepared = await cache.prepare(
          `local-cover:${selectedBook.partialMd5}`,
          coverBuf,
          maxCoverCols,
          maxCoverRows,
          kitty.cellSize,
          kitty.inTmux,
        );
        if (prepared) {
          const { image, transmitSequence } = prepared;
          coverRowsReserved = image.rows + 1;
          const placeRow = bodyStartRow + 1;
          const placeCol = listW + 2 + Math.floor((detailW - 2 - image.cols) / 2);
          kittySequences =
            transmitSequence +
            encodeKittyPlace(
              {
                imageId: image.kittyImageId,
                placementId: 8001,
                row: placeRow,
                col: placeCol,
                cols: image.cols,
                rows: image.rows,
              },
              kitty.inTmux,
            );
          for (let r = 0; r < coverRowsReserved; r++) {
            detailLines.push('');
          }
        }
      }

      detailLines.push(ANSI.bold + ANSI.fgBrightWhite + truncateWidth(selectedBook.title, detailW - 2) + ANSI.reset);
      const authorText = selectedBook.authors.length > 0 ? selectedBook.authors.join(', ') : '未知作者';
      detailLines.push(ANSI.fgCyan + truncateWidth(authorText, detailW - 2) + ANSI.reset);
      detailLines.push('');
      detailLines.push(`${ANSI.dim}${ICONS.file} 格式:${ANSI.reset} ${selectedBook.format.toUpperCase()}`);
      detailLines.push(
        `${ANSI.dim}${ICONS.bookmark} 进度:${ANSI.reset} ${formatPercent(selectedBook.progress.percentage)} ${renderProgressBar(selectedBook.progress.percentage, Math.max(8, detailW - 20))}`,
      );
      if (selectedBook.readStatus) {
        detailLines.push(`${ANSI.dim}${ICONS.dot} 状态:${ANSI.reset} ${formatReadStatus(selectedBook.readStatus)}`);
      }
      if (selectedBook.highlights && selectedBook.highlights.length > 0) {
        detailLines.push(`${ANSI.dim}${ICONS.highlight} 划线:${ANSI.reset} ${selectedBook.highlights.length} 处`);
      }
      detailLines.push(
        `${ANSI.dim}${ICONS.sync} 同步:${ANSI.reset} ${selectedBook.lastSyncedAt ? formatTimestamp(selectedBook.lastSyncedAt) : '尚未手动同步'}`,
      );
      detailLines.push(`${ANSI.dim}  哈希:${ANSI.reset} ${selectedBook.partialMd5.slice(0, 12)}…`);
      const exists = fs.existsSync(selectedBook.filePath);
      detailLines.push(
        exists
          ? `${ANSI.dim}${ICONS.folder} 文件:${ANSI.reset} ${truncateWidth(path.basename(selectedBook.filePath), detailW - 10)}`
          : `${ANSI.fgRed}${ICONS.warning} 文件缺失: ${truncateWidth(path.basename(selectedBook.filePath), detailW - 14)}${ANSI.reset}`,
      );
    } else {
      detailLines.push('');
      detailLines.push(ANSI.dim + ' 未选中书籍' + ANSI.reset);
    }
  }

  for (let i = 0; i < bodyRows; i++) {
    const rowNum = bodyStartRow + i;
    let leftCell = '';

    if (state.filteredBooks.length === 0) {
      if (i === Math.floor(bodyRows / 2) - 1) {
        leftCell = ANSI.dim + padRightWidth('   本地书架暂无电子书', listW) + ANSI.reset;
      } else if (i === Math.floor(bodyRows / 2)) {
        leftCell =
          ANSI.fgCyan +
          padRightWidth('   按 [b] 从 BookOrbit 书单下载，或使用 tuireader <book.epub|mobi> 打开', listW) +
          ANSI.reset;
      } else {
        leftCell = ' '.repeat(listW);
      }
    } else {
      const idx = state.scrollOffset + i;
      const book = state.filteredBooks[idx];
      if (!book) {
        leftCell = ' '.repeat(listW);
      } else {
        const isSel = idx === state.selectedIndex;
        const fmtTag = book.format === 'epub' ? 'EPUB' : 'MOBI';
        const pct = formatPercent(book.progress.percentage).padStart(5, ' ');
        const syncIcon = book.lastSyncedAt ? ICONS.sync : ' ';
        const author = book.authors[0] ? ` — ${book.authors[0]}` : '';
        const rightMeta = ` [${fmtTag}] ${pct} ${syncIcon} `;
        const titleBudget = Math.max(8, listW - visibleWidth(rightMeta) - 3);
        const prefix = isSel ? ` ${ICONS.cursor} ` : '   ';
        const titlePart = padRightWidth(book.title + author, titleBudget);
        const rawLine = prefix + titlePart + rightMeta;
        if (isSel) {
          leftCell = ANSI.bgHighlight + ANSI.bold + ANSI.fgBrightWhite + padRightWidth(rawLine, listW) + ANSI.reset;
        } else {
          const tSplit = Math.min(titleBudget, Math.ceil(titleBudget * 0.68));
          leftCell =
            prefix +
            padRightWidth(book.title, tSplit) +
            ANSI.dim +
            padRightWidth(author, Math.max(0, titleBudget - tSplit)) +
            ANSI.fgCyan +
            ` [${fmtTag}]` +
            ANSI.fgGreen +
            ` ${pct}` +
            ANSI.fgGray +
            ` ${syncIcon} ` +
            ANSI.reset;
        }
      }
    }

    if (showDetailPane) {
      const rightContent = detailLines[i] ?? '';
      out.push(
        moveTo(rowNum, 1) +
          leftCell +
          ANSI.fgGray +
          '│' +
          ANSI.reset +
          ' ' +
          rightContent +
          '\x1b[K',
      );
    } else {
      out.push(moveTo(rowNum, 1) + leftCell + '\x1b[K');
    }
  }

  // Bottom status bar / Vim command line
  const statusLeft =
    commandLine !== undefined && commandLine !== null
      ? `:${commandLine}▏`
      : toast
        ? ` ${toast}`
        : ` [j/k]移动 [C-d/u]半页 [gg/G]首尾 [l/Enter]阅读 [b]书单 [s]同步 [:]命令 [q]退出`;
  const rightPending = pendingCmd ? ` ${pendingCmd} ` : '';
  const leftBudget = Math.max(10, cols - visibleWidth(rightPending));
  out.push(
    moveTo(rows, 1) +
      ANSI.bgHeader +
      (commandLine !== undefined && commandLine !== null
        ? ANSI.fgBrightWhite
        : toast
          ? ANSI.fgBrightYellow
          : ANSI.dim) +
      padRightWidth(statusLeft, leftBudget) +
      ANSI.fgBrightCyan +
      rightPending +
      ANSI.reset,
  );

  return { textFrame: out.join(''), kittySequences };
}
