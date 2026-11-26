import type { TocItem } from '../../formats/types.js';
import { ANSI, drawBoxOverlay, padRightWidth } from '../ansi.js';
import { ICONS } from '../icons.js';
import type { KeyEvent } from '../terminal.js';

export interface TocModalState {
  items: TocItem[];
  selectedIndex: number;
  scrollOffset: number;
  pendingG: boolean;
}

export function createTocModal(items: TocItem[], currentChapterIndex: number): TocModalState {
  let initialIdx = items.findIndex((item) => item.chapterIndex === currentChapterIndex);
  if (initialIdx < 0) initialIdx = 0;
  return {
    items,
    selectedIndex: initialIdx,
    scrollOffset: Math.max(0, initialIdx - 5),
    pendingG: false,
  };
}

export function handleTocModalKey(
  state: TocModalState,
  key: KeyEvent,
  listHeight: number,
): { action: 'none' } | { action: 'close' } | { action: 'select'; item: TocItem } {
  if (key.name === 'escape' || key.name === 'q' || key.name === 't' || key.name === 'h' || key.name === 'left') {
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
      const item = state.items[state.selectedIndex];
      if (item) return { action: 'select', item };
    }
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
    const currentMark = item.chapterIndex === currentChapterIndex ? `${ICONS.dot} ` : '  ';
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
    `${ICONS.toc} 目录 (${state.selectedIndex + 1}/${state.items.length})`,
    lines,
    'j/k 移动 · C-d/C-u 半页 · gg/G 首尾 · l/Enter 跳转 · h/q/Esc 关闭',
  );
}
