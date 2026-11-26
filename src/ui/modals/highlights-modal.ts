import type { BookChapter } from '../../formats/types.js';
import type { BookHighlight } from '../../storage/state-store.js';
import {
  ANSI,
  drawBoxOverlay,
  formatTimestamp,
  padCenterWidth,
  padRightWidth,
  truncateWidth,
} from '../ansi.js';
import { ICONS } from '../icons.js';
import type { KeyEvent } from '../terminal.js';

export interface HighlightModalItem {
  highlight: BookHighlight;
  chapterLabel: string;
}

export interface HighlightsModalState {
  items: HighlightModalItem[];
  selectedIndex: number;
  scrollOffset: number;
  pendingG: boolean;
}

export function buildHighlightModalItems(
  highlights: BookHighlight[],
  chapters: BookChapter[],
): HighlightModalItem[] {
  return highlights.map((h) => {
    const ch = chapters[h.chapterIndex];
    const chapterLabel = ch?.title?.trim() || h.chapterTitle?.trim() || `第 ${h.chapterIndex + 1} 章`;
    return { highlight: h, chapterLabel };
  });
}

export function createHighlightsModal(
  highlights: BookHighlight[],
  chapters: BookChapter[],
  currentChapterIndex: number,
  currentCharOffset = 0,
): HighlightsModalState {
  const items = buildHighlightModalItems(highlights, chapters);
  let initialIdx = 0;

  if (items.length > 0) {
    let bestIdx = -1;
    for (let i = 0; i < items.length; i++) {
      const h = items[i]!.highlight;
      if (
        h.chapterIndex < currentChapterIndex ||
        (h.chapterIndex === currentChapterIndex && h.startOffset <= currentCharOffset + 80)
      ) {
        bestIdx = i;
      }
    }
    initialIdx = bestIdx >= 0 ? bestIdx : 0;
  }

  return {
    items,
    selectedIndex: initialIdx,
    scrollOffset: Math.max(0, initialIdx - 4),
    pendingG: false,
  };
}

export function handleHighlightsModalKey(
  state: HighlightsModalState,
  key: KeyEvent,
  listHeight: number,
):
  | { action: 'none' }
  | { action: 'close' }
  | { action: 'jump'; item: BookHighlight }
  | { action: 'delete'; item: BookHighlight }
  | { action: 'edit_note'; item: BookHighlight } {
  if (
    key.name === 'escape' ||
    key.name === 'q' ||
    key.name === 'm' ||
    key.name === 'H' ||
    key.name === 'h' ||
    key.name === 'left'
  ) {
    state.pendingG = false;
    return { action: 'close' };
  }

  if (state.items.length === 0) return { action: 'none' };

  const visible = Math.max(3, listHeight);
  const halfPage = Math.max(1, Math.floor(visible / 2));

  if (key.name === 'g' && !key.ctrl && !key.meta) {
    if (state.pendingG) {
      state.pendingG = false;
      state.selectedIndex = 0;
    } else {
      state.pendingG = true;
      return { action: 'none' };
    }
  } else {
    state.pendingG = false;
    if (key.name === 'j' || key.name === 'down') {
      state.selectedIndex = Math.min(state.items.length - 1, state.selectedIndex + 1);
    } else if (key.name === 'k' || key.name === 'up') {
      state.selectedIndex = Math.max(0, state.selectedIndex - 1);
    } else if (key.ctrl && key.name === 'd') {
      state.selectedIndex = Math.min(state.items.length - 1, state.selectedIndex + halfPage);
    } else if (key.ctrl && key.name === 'u') {
      state.selectedIndex = Math.max(0, state.selectedIndex - halfPage);
    } else if ((key.ctrl && key.name === 'f') || key.name === 'pagedown' || key.name === 'space') {
      state.selectedIndex = Math.min(state.items.length - 1, state.selectedIndex + visible);
    } else if ((key.ctrl && key.name === 'b') || key.name === 'pageup') {
      state.selectedIndex = Math.max(0, state.selectedIndex - visible);
    } else if (key.name === 'G' || key.name === 'end') {
      state.selectedIndex = state.items.length - 1;
    } else if (key.name === 'home') {
      state.selectedIndex = 0;
    } else if (key.name === 'enter' || key.name === 'l' || key.name === 'right') {
      const selected = state.items[state.selectedIndex];
      if (selected) return { action: 'jump', item: selected.highlight };
    } else if (key.name === 'K' && !key.ctrl && !key.meta) {
      const selected = state.items[state.selectedIndex];
      if (selected) return { action: 'edit_note', item: selected.highlight };
    } else if ((key.name === 'd' || key.name === 'x' || key.name === 'delete') && !key.ctrl && !key.meta) {
      const selected = state.items[state.selectedIndex];
      if (selected) return { action: 'delete', item: selected.highlight };
    }
  }

  if (state.selectedIndex < state.scrollOffset) {
    state.scrollOffset = state.selectedIndex;
  } else if (state.selectedIndex >= state.scrollOffset + visible) {
    state.scrollOffset = state.selectedIndex - visible + 1;
  }

  return { action: 'none' };
}

export function getHighlightsModalListHeight(rows: number, itemCount: number): number {
  const boxH = Math.min(Math.max(11, itemCount + 7), rows - 4);
  const innerContentH = Math.max(4, boxH - 3);
  return Math.max(3, innerContentH - 3);
}

export function renderHighlightsModal(
  state: HighlightsModalState,
  rows: number,
  cols: number,
  currentChapterIndex: number,
): string {
  const boxW = Math.min(78, cols - 4);
  const innerW = boxW - 2;

  if (state.items.length === 0) {
    const emptyLines = [
      '',
      ANSI.dim + padCenterWidth('当前书籍暂无划线记录', innerW) + ANSI.reset,
      '',
      ANSI.fgCyan +
        padCenterWidth('阅读时按 [v] 进入光标模式，再按 [v] 拉取选区并按 Enter 确认划线', innerW) +
        ANSI.reset,
      '',
    ];
    return drawBoxOverlay(
      rows,
      cols,
      boxW,
      9,
      `${ICONS.highlight} 划线列表 (0)`,
      emptyLines,
      '按 q / Esc 关闭',
    );
  }

  const boxH = Math.min(Math.max(11, state.items.length + 7), rows - 4);
  const innerContentH = Math.max(4, boxH - 3);
  const listH = Math.max(3, innerContentH - 3);

  if (state.selectedIndex < state.scrollOffset) {
    state.scrollOffset = state.selectedIndex;
  } else if (state.selectedIndex >= state.scrollOffset + listH) {
    state.scrollOffset = state.selectedIndex - listH + 1;
  }

  const lines: string[] = [];
  for (let i = 0; i < listH; i++) {
    const idx = state.scrollOffset + i;
    const entry = state.items[idx];
    if (!entry) {
      lines.push('');
      continue;
    }
    const { highlight, chapterLabel } = entry;
    const isCurrentChapter = highlight.chapterIndex === currentChapterIndex;
    const mark = isCurrentChapter ? `${ICONS.dot} ` : '  ';
    const noteBadge = highlight.note ? `${ICONS.comment} ` : '';
    const chTag = `[${truncateWidth(chapterLabel, 14)}] `;
    const oneLineText = highlight.text.replace(/\s+/g, ' ').trim();
    const raw = ` ${mark}${noteBadge}${chTag}${oneLineText}`;
    const padded = padRightWidth(raw, innerW);

    if (idx === state.selectedIndex) {
      lines.push(ANSI.bgHighlight + ANSI.bold + ANSI.fgBrightCyan + padded + ANSI.reset);
    } else if (isCurrentChapter) {
      lines.push(ANSI.fgBrightYellow + padded + ANSI.reset);
    } else {
      lines.push(padded);
    }
  }

  // Selected highlight detail preview at bottom of box
  const selected = state.items[state.selectedIndex];
  lines.push(ANSI.fgGray + '─'.repeat(innerW) + ANSI.reset);
  if (selected) {
    const preview = ` “${selected.highlight.text.replace(/\s+/g, ' ').trim()}”`;
    lines.push(ANSI.fgBrightYellow + padRightWidth(preview, innerW) + ANSI.reset);
    if (selected.highlight.note) {
      const noteLine = ` ${ICONS.comment} 批注: ${selected.highlight.note.replace(/\s+/g, ' ').trim()}`;
      lines.push(ANSI.fgBrightCyan + padRightWidth(noteLine, innerW) + ANSI.reset);
    } else {
      const meta = ` ${ICONS.bookmark} ${selected.chapterLabel} · ${formatTimestamp(selected.highlight.createdAt)} · 按 K 添加批注`;
      lines.push(ANSI.dim + padRightWidth(meta, innerW) + ANSI.reset);
    }
  } else {
    lines.push('');
    lines.push('');
  }

  return drawBoxOverlay(
    rows,
    cols,
    boxW,
    boxH,
    `${ICONS.highlight} 划线列表 (${state.selectedIndex + 1}/${state.items.length})`,
    lines,
    'j/k 移动 · l/Enter 跳转 · K 添加/编辑批注 · d 删除 · q/Esc 关闭',
  );
}
