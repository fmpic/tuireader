import type { KittyCapabilities } from '../../graphics/kitty.js';
import { encodeKittyPlace } from '../../graphics/kitty.js';
import type { KittyImageCache } from '../../graphics/image-cache.js';
import type {
  CatalogBookDetail,
  CatalogBookListItem,
  CatalogFile,
  CatalogSort,
} from '../../sync/bookorbit-client.js';
import {
  ANSI,
  formatBytes,
  formatPercent,
  formatReadStatus,
  moveTo,
  padRightWidth,
  renderProgressBar,
  truncateWidth,
  visibleWidth,
} from '../ansi.js';
import { ICONS } from '../icons.js';

export type FormatFilter = '' | 'epub' | 'mobi';

export const CATALOG_SORT_OPTIONS: { value: CatalogSort; label: string }[] = [
  { value: 'recently_added', label: '最近添加' },
  { value: 'recently_read', label: '最近阅读' },
  { value: 'title', label: '书名' },
  { value: 'author', label: '作者' },
];

export interface CatalogDownloadProgress {
  bookTitle: string;
  fileName: string;
  receivedBytes: number;
  totalBytes: number;
}

export interface CatalogViewState {
  items: CatalogBookListItem[];
  page: number;
  size: number;
  total: number;
  hasNext: boolean;
  hasPrevious: boolean;
  selectedIndex: number;
  scrollOffset: number;
  loading: boolean;
  error?: string;
  searchMode: boolean;
  searchQuery: string;
  formatFilter: FormatFilter;
  sortIndex: number;
  detailCache: Map<number, CatalogBookDetail>;
  coverBuffers: Map<number, Buffer | null>;
  downloading: CatalogDownloadProgress | null;
  formatPicker: { book: CatalogBookDetail; files: CatalogFile[]; selectedIdx: number } | null;
}

export function createCatalogViewState(): CatalogViewState {
  return {
    items: [],
    page: 1,
    size: 25,
    total: 0,
    hasNext: false,
    hasPrevious: false,
    selectedIndex: 0,
    scrollOffset: 0,
    loading: false,
    searchMode: false,
    searchQuery: '',
    formatFilter: '',
    sortIndex: 0,
    detailCache: new Map(),
    coverBuffers: new Map(),
    downloading: null,
    formatPicker: null,
  };
}

export function getSelectedCatalogBook(state: CatalogViewState): CatalogBookListItem | undefined {
  return state.items[state.selectedIndex];
}

export function pickDownloadableFiles(detail: CatalogBookDetail): CatalogFile[] {
  const supported = detail.files.filter((f) => {
    const fmt = f.format.toLowerCase();
    return fmt === 'epub' || fmt === 'mobi' || fmt === 'azw' || fmt === 'azw3' || fmt === 'prc';
  });
  return supported.sort((a, b) => {
    const score = (fmt: string) => (fmt.toLowerCase() === 'epub' ? 0 : 1);
    return score(a.format) - score(b.format);
  });
}

export async function renderCatalogView(
  state: CatalogViewState,
  rows: number,
  cols: number,
  isDownloadedFn: (bookId: number) => boolean,
  toast: string,
  cache: KittyImageCache,
  kitty: KittyCapabilities,
  showImages: boolean,
  suppressKitty: boolean,
  commandLine?: string | null,
  pendingCmd = '',
): Promise<{ textFrame: string; kittySequences: string }> {
  const out: string[] = [];
  const sortOpt = CATALOG_SORT_OPTIONS[state.sortIndex] ?? CATALOG_SORT_OPTIONS[0]!;
  const filterLabel = state.formatFilter ? state.formatFilter.toUpperCase() : '全部';
  const totalPages = Math.max(1, Math.ceil(state.total / state.size));

  const headerText = ` ${ICONS.cloud} BookOrbit 远端书单  │  第 ${state.page}/${totalPages} 页 (共 ${state.total} 本)  │  格式:${filterLabel}  排序:${sortOpt.label}`;
  out.push(
    moveTo(1, 1) +
      ANSI.bgHeader +
      ANSI.bold +
      ANSI.fgBrightCyan +
      padRightWidth(headerText, cols) +
      ANSI.reset,
  );

  // Sub-header / search / download progress bar
  if (state.downloading) {
    const dl = state.downloading;
    const ratio = dl.totalBytes > 0 ? dl.receivedBytes / dl.totalBytes : 0;
    const bar = renderProgressBar(ratio, 20);
    const dlLine = ` ${ICONS.download} 正在下载: ${dl.bookTitle} [${bar}] ${formatBytes(dl.receivedBytes)} / ${formatBytes(dl.totalBytes)}`;
    out.push(moveTo(2, 1) + ANSI.bgDark + ANSI.fgGreen + padRightWidth(dlLine, cols) + ANSI.reset);
  } else if (state.searchMode || state.searchQuery) {
    const sLine = state.searchMode
      ? ` ${ICONS.search} /${state.searchQuery}▏ (Enter 搜索 · Esc 清除)`
      : ` ${ICONS.search} 关键词: "${state.searchQuery}" — 按 / 修改或清空`;
    out.push(moveTo(2, 1) + ANSI.bgDark + ANSI.fgBrightYellow + padRightWidth(sLine, cols) + ANSI.reset);
  } else {
    const helpLine = ` [/]搜索  [f]格式  [o]排序  [H/L]上下页  [l/Enter/d]打开或下载  [h/q]返回书架`;
    out.push(moveTo(2, 1) + ANSI.dim + padRightWidth(helpLine, cols) + ANSI.reset);
  }

  const bodyStartRow = 3;
  const bodyRows = Math.max(4, rows - 3);
  const showDetailPane = cols >= 84;
  const detailW = showDetailPane ? Math.min(40, Math.floor(cols * 0.38)) : 0;
  const listW = showDetailPane ? cols - detailW - 1 : cols;

  if (state.selectedIndex < state.scrollOffset) {
    state.scrollOffset = state.selectedIndex;
  } else if (state.selectedIndex >= state.scrollOffset + bodyRows) {
    state.scrollOffset = state.selectedIndex - bodyRows + 1;
  }

  const selectedItem = getSelectedCatalogBook(state);
  let kittySequences = '';
  const detailLines: string[] = [];

  if (showDetailPane && selectedItem) {
    const detail = state.detailCache.get(selectedItem.id);
    const coverBuf = state.coverBuffers.get(selectedItem.id);

    if (
      coverBuf &&
      showImages &&
      kitty.supported &&
      !suppressKitty &&
      !state.formatPicker &&
      bodyRows >= 14
    ) {
      const maxCoverRows = Math.min(12, Math.floor(bodyRows * 0.45));
      const maxCoverCols = Math.max(10, detailW - 4);
      const prepared = await cache.prepare(
        `bo-cover:${selectedItem.id}`,
        coverBuf,
        maxCoverCols,
        maxCoverRows,
        kitty.cellSize,
        kitty.inTmux,
      );
      if (prepared) {
        const { image, transmitSequence } = prepared;
        const placeRow = bodyStartRow + 1;
        const placeCol = listW + 2 + Math.floor((detailW - 2 - image.cols) / 2);
        kittySequences =
          transmitSequence +
          encodeKittyPlace(
            {
              imageId: image.kittyImageId,
              placementId: 8002,
              row: placeRow,
              col: placeCol,
              cols: image.cols,
              rows: image.rows,
            },
            kitty.inTmux,
          );
        for (let r = 0; r < image.rows + 1; r++) detailLines.push('');
      }
    }

    detailLines.push(ANSI.bold + ANSI.fgBrightWhite + truncateWidth(selectedItem.title, detailW - 2) + ANSI.reset);
    const authors = selectedItem.authors.length > 0 ? selectedItem.authors.join(', ') : '未知作者';
    detailLines.push(ANSI.fgCyan + truncateWidth(authors, detailW - 2) + ANSI.reset);
    if (selectedItem.seriesName) {
      const idxStr = selectedItem.seriesIndex != null ? ` #${selectedItem.seriesIndex}` : '';
      detailLines.push(ANSI.dim + truncateWidth(`系列: ${selectedItem.seriesName}${idxStr}`, detailW - 2) + ANSI.reset);
    }
    detailLines.push('');
    const statusText = formatReadStatus(selectedItem.readStatus);
    const pctText =
      selectedItem.progressPercentage != null ? ` (${formatPercent(selectedItem.progressPercentage)})` : '';
    detailLines.push(`${ANSI.dim}${ICONS.cloud} 远端状态:${ANSI.reset} ${statusText}${pctText}`);
    detailLines.push(
      `${ANSI.dim}${ICONS.folder} 本地状态:${ANSI.reset} ${isDownloadedFn(selectedItem.id) ? `${ANSI.fgGreen}${ICONS.check} 已下载${ANSI.reset}` : '未下载'}`,
    );

    if (detail) {
      const files = pickDownloadableFiles(detail);
      if (files.length > 0) {
        detailLines.push(`${ANSI.dim}${ICONS.download} 可下载文件:${ANSI.reset}`);
        for (const f of files.slice(0, 4)) {
          detailLines.push(
            `  ${ICONS.file} ${f.format.toUpperCase()} (${formatBytes(f.sizeBytes ?? f.sourceSizeBytes)})`,
          );
        }
      } else {
        detailLines.push(`${ANSI.fgYellow}${ICONS.warning} 无 EPUB/MOBI 格式文件${ANSI.reset}`);
      }
      if (detail.description) {
        detailLines.push('');
        const cleanDesc = detail.description.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        const descLines = wrapTextSimple(cleanDesc, detailW - 3, 4);
        for (const dl of descLines) {
          detailLines.push(ANSI.dim + dl + ANSI.reset);
        }
      }
    } else {
      detailLines.push(ANSI.dim + '正在加载详情…' + ANSI.reset);
    }
  }

  for (let i = 0; i < bodyRows; i++) {
    const rowNum = bodyStartRow + i;
    let leftCell = '';

    if (state.loading && state.items.length === 0) {
      leftCell =
        i === Math.floor(bodyRows / 2)
          ? ANSI.fgCyan + padRightWidth(`   ${ICONS.sync} 正在从 BookOrbit 获取书单…`, listW) + ANSI.reset
          : ' '.repeat(listW);
    } else if (state.error) {
      leftCell =
        i === Math.floor(bodyRows / 2)
          ? ANSI.fgRed + padRightWidth(`   ${ICONS.cross} 加载失败: ${state.error}`, listW) + ANSI.reset
          : ' '.repeat(listW);
    } else if (state.items.length === 0) {
      leftCell =
        i === Math.floor(bodyRows / 2)
          ? ANSI.dim + padRightWidth('   没有符合条件的书籍', listW) + ANSI.reset
          : ' '.repeat(listW);
    } else {
      const idx = state.scrollOffset + i;
      const item = state.items[idx];
      if (!item) {
        leftCell = ' '.repeat(listW);
      } else {
        const isSel = idx === state.selectedIndex;
        const downloaded = isDownloadedFn(item.id);
        const fmts = item.formats
          .map((f) => f.toUpperCase())
          .filter((f) => f === 'EPUB' || f === 'MOBI' || f === 'AZW3')
          .slice(0, 2)
          .join('/');
        const fmtTag = fmts || (item.formats[0]?.toUpperCase() ?? 'FILE');
        const stTag = downloaded ? `[${ICONS.check}本地]` : `[${formatReadStatus(item.readStatus)}]`;
        const rightMeta = ` [${fmtTag}] ${stTag} `;
        const author = item.authors[0] ? ` — ${item.authors[0]}` : '';
        const prefix = isSel ? ` ${ICONS.cursor} ` : '   ';
        const titleBudget = Math.max(8, listW - visibleWidth(rightMeta) - 4);
        const rawLine = prefix + padRightWidth(item.title + author, titleBudget) + rightMeta;
        if (isSel) {
          leftCell = ANSI.bgHighlight + ANSI.bold + ANSI.fgBrightWhite + padRightWidth(rawLine, listW) + ANSI.reset;
        } else {
          leftCell =
            prefix +
            padRightWidth(item.title + author, titleBudget) +
            ANSI.fgCyan +
            ` [${fmtTag}] ` +
            (downloaded ? ANSI.fgGreen : ANSI.dim) +
            stTag +
            ' ' +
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

  // Format picker overlay when a book has multiple EPUB/MOBI files
  if (state.formatPicker) {
    const fp = state.formatPicker;
    const boxW = Math.min(54, cols - 6);
    const boxH = Math.min(fp.files.length + 6, rows - 4);
    const startR = Math.max(2, Math.floor((rows - boxH) / 2));
    const startC = Math.max(2, Math.floor((cols - boxW) / 2));
    const innerW = boxW - 2;
    out.push(
      moveTo(startR, startC) +
        ANSI.fgCyan +
        '╭' +
        '─'.repeat(innerW) +
        '╮' +
        ANSI.reset,
    );
    out.push(
      moveTo(startR + 1, startC) +
        ANSI.fgCyan +
        '│' +
        ANSI.reset +
        ANSI.bold +
        padRightWidth(` ${ICONS.download} 选择下载格式: ${fp.book.title}`, innerW) +
        ANSI.reset +
        ANSI.fgCyan +
        '│' +
        ANSI.reset,
    );
    fp.files.forEach((f, idx) => {
      const sel = idx === fp.selectedIdx;
      const line = ` ${sel ? ICONS.cursor : ' '} ${f.format.toUpperCase()} — ${formatBytes(f.sizeBytes ?? f.sourceSizeBytes)} (${f.downloadVariant})`;
      out.push(
        moveTo(startR + 2 + idx, startC) +
          ANSI.fgCyan +
          '│' +
          ANSI.reset +
          (sel ? ANSI.bgHighlight + ANSI.bold : '') +
          padRightWidth(line, innerW) +
          ANSI.reset +
          ANSI.fgCyan +
          '│' +
          ANSI.reset,
      );
    });
    out.push(
      moveTo(startR + 2 + fp.files.length, startC) +
        ANSI.fgCyan +
        '│' +
        ANSI.reset +
        ANSI.dim +
        padRightWidth(' j/k 选择 · l/Enter 下载 · h/q/Esc 取消', innerW) +
        ANSI.reset +
        ANSI.fgCyan +
        '│' +
        ANSI.reset,
    );
    out.push(
      moveTo(startR + 3 + fp.files.length, startC) +
        ANSI.fgCyan +
        '╰' +
        '─'.repeat(innerW) +
        '╯' +
        ANSI.reset,
    );
  }

  const statusText =
    commandLine !== undefined && commandLine !== null
      ? `:${commandLine}▏`
      : toast
        ? ` ${toast}`
        : ` [j/k]移动 [C-d/u]半页 [H/L]翻页 [l/Enter/d]打开或下载 [/]搜索 [h/q]返回书架`;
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
      padRightWidth(statusText, leftBudget) +
      ANSI.fgBrightCyan +
      rightPending +
      ANSI.reset,
  );

  return { textFrame: out.join(''), kittySequences };
}

function wrapTextSimple(text: string, maxWidth: number, maxLines: number): string[] {
  const result: string[] = [];
  let rest = text;
  while (rest.length > 0 && result.length < maxLines) {
    const chunk = truncateWidth(rest, maxWidth, '');
    if (!chunk) break;
    result.push(chunk);
    rest = rest.slice(chunk.length).trimStart();
  }
  return result;
}
