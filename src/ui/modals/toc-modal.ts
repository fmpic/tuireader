import type { TocItem } from '../../formats/types.js';
import { ANSI, drawBoxOverlay, padRightWidth } from '../ansi.js';
import type { KeyEvent } from '../terminal.js';

export interface TocModalState {
  items: TocItem[];
  selectedIndex: number;
  scrollOffset: number;
}

export function createTocModal(items: TocItem[], currentChapterIndex: number): TocModalState {
  let initialIdx = items.findIndex((item) => item.chapterIndex === currentChapterIndex);
  if (initialIdx < 0) initialIdx = 0;
  return {
    items,
    selectedIndex: initialIdx,
    scrollOffset: Math.max(0, initialIdx - 5),
  };
}

export function handleTocModalKey(
  state: TocModalState,
  key: KeyEvent,
  listHeight: number,
): { action: 'none' } | { action: 'close' } | { action: 'select'; item: TocItem } {
  if (key.name === 'escape' || key.name === 'q' || key.name === 't') {
    return { action: 'close' };
  }
  if (state.items.length === 0) return { action: 'none' };

  const visible = Math.max(3, listHeight);
  if (key.name === 'j' || key.name === 'down') {
    state.selectedIndex = Math.min(state.items.length - 1, state.selectedIndex + 1);
  } else if (key.name === 'k' || key.name === 'up') {
    state.selectedIndex = Math.max(0, state.selectedIndex - 1);
  } else if (key.name === 'pagedown' || key.name === 'space') {
    state.selectedIndex = Math.min(state.items.length - 1, state.selectedIndex + visible);
  } else if (key.name === 'pageup') {
    state.selectedIndex = Math.max(0, state.selectedIndex - visible);
  } else if (key.name === 'g') {
    state.selectedIndex = 0;
  } else if (key.name === 'G') {
    state.selectedIndex = state.items.length - 1;
  } else if (key.name === 'enter') {
    const item = state.items[state.selectedIndex];
    if (item) return { action: 'select', item };
  }

  if (state.selectedIndex < state.scrollOffset) {
    state.scrollOffset = state.selectedIndex;
  } else if (state.selectedIndex >= state.scrollOffset + visible) {
    state.scrollOffset = state.selectedIndex - visible + 1;
  }

  return { action: 'none' };
}

export function renderTocModal(
  state: TocModalState,
  rows: number,
  cols: number,
  currentChapterIndex: number,
): string {
  const boxW = Math.min(72, cols - 6);
  const boxH = Math.min(Math.max(10, state.items.length + 4), rows - 4);
  const innerW = boxW - 2;
  const listH = Math.max(3, boxH - 3);

  const lines: string[] = [];
  for (let i = 0; i < listH; i++) {
    const idx = state.scrollOffset + i;
    const item = state.items[idx];
    if (!item) {
      lines.push('');
      continue;
    }
    const indent = '  '.repeat(Math.min(4, item.depth));
    const currentMark = item.chapterIndex === currentChapterIndex ? '● ' : '  ';
    const raw = ` ${currentMark}${indent}${item.label}`;
    const padded = padRightWidth(raw, innerW);
    if (idx === state.selectedIndex) {
      lines.push(ANSI.bgHighlight + ANSI.bold + ANSI.fgBrightCyan + padded + ANSI.reset);
    } else if (item.chapterIndex === currentChapterIndex) {
      lines.push(ANSI.fgBrightYellow + padded + ANSI.reset);
    } else {
      lines.push(padded);
    }
  }

  return drawBoxOverlay(
    rows,
    cols,
    boxW,
    boxH,
    `目录 (${state.selectedIndex + 1}/${state.items.length})`,
    lines,
    'j/k 选择 · Enter 跳转 · Esc 关闭',
  );
}
