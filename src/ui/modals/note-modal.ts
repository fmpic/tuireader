import type { BookHighlight } from '../../storage/state-store.js';
import {
  ANSI,
  drawBoxOverlay,
  padRightWidth,
  truncateWidth,
  visibleWidth,
} from '../ansi.js';
import { ICONS } from '../icons.js';
import type { KeyEvent } from '../terminal.js';

const MAX_NOTE_CHARS = 5000;

export interface NoteModalState {
  highlightId: string;
  chapterLabel: string;
  quoteText: string;
  chars: string[];
  cursorIndex: number;
}

export function createNoteModal(highlight: BookHighlight, chapterLabel: string): NoteModalState {
  const chars = Array.from(highlight.note ?? '');
  return {
    highlightId: highlight.id,
    chapterLabel,
    quoteText: highlight.text.replace(/\s+/g, ' ').trim(),
    chars,
    cursorIndex: chars.length,
  };
}

export type NoteModalAction =
  | { action: 'none' }
  | { action: 'close' }
  | { action: 'save'; highlightId: string; note: string };

export function handleNoteModalKey(state: NoteModalState, key: KeyEvent): NoteModalAction {
  if (key.name === 'escape') {
    return { action: 'close' };
  }

  if (key.name === 'enter' || (key.ctrl && key.name === 's')) {
    return {
      action: 'save',
      highlightId: state.highlightId,
      note: state.chars.join('').trim(),
    };
  }

  if (key.name === 'left' || (key.ctrl && key.name === 'b')) {
    state.cursorIndex = Math.max(0, state.cursorIndex - 1);
    return { action: 'none' };
  }

  if (key.name === 'right' || (key.ctrl && key.name === 'f')) {
    state.cursorIndex = Math.min(state.chars.length, state.cursorIndex + 1);
    return { action: 'none' };
  }

  if (key.name === 'home' || (key.ctrl && key.name === 'a')) {
    state.cursorIndex = 0;
    return { action: 'none' };
  }

  if (key.name === 'end' || (key.ctrl && key.name === 'e')) {
    state.cursorIndex = state.chars.length;
    return { action: 'none' };
  }

  if (key.name === 'backspace' || (key.ctrl && key.name === 'h')) {
    if (state.cursorIndex > 0) {
      state.chars.splice(state.cursorIndex - 1, 1);
      state.cursorIndex -= 1;
    }
    return { action: 'none' };
  }

  if (key.name === 'delete' || (key.ctrl && key.name === 'd')) {
    if (state.cursorIndex < state.chars.length) {
      state.chars.splice(state.cursorIndex, 1);
    }
    return { action: 'none' };
  }

  if (key.ctrl && key.name === 'u') {
    state.chars = [];
    state.cursorIndex = 0;
    return { action: 'none' };
  }

  if (key.ctrl && key.name === 'w') {
    if (state.cursorIndex > 0) {
      let idx = state.cursorIndex;
      while (idx > 0 && /\s/.test(state.chars[idx - 1]!)) idx--;
      while (idx > 0 && !/\s/.test(state.chars[idx - 1]!)) idx--;
      state.chars.splice(idx, state.cursorIndex - idx);
      state.cursorIndex = idx;
    }
    return { action: 'none' };
  }

  if (!key.ctrl && !key.meta && key.char) {
    const clean = key.char.replace(/[\r\n\t]+/g, ' ');
    const incoming = Array.from(clean);
    if (incoming.length > 0 && state.chars.length < MAX_NOTE_CHARS) {
      const allowed = incoming.slice(0, MAX_NOTE_CHARS - state.chars.length);
      state.chars.splice(state.cursorIndex, 0, ...allowed);
      state.cursorIndex += allowed.length;
    }
    return { action: 'none' };
  }

  return { action: 'none' };
}

function wrapCharsWithCursor(
  chars: string[],
  cursorIndex: number,
  lineWidth: number,
): { wrappedLines: string[]; cursorRow: number } {
  const safeW = Math.max(12, lineWidth);
  const wrappedLines: string[] = [];
  let cur = '';
  let curW = 0;
  let cursorRow = 0;

  for (let i = 0; i <= chars.length; i++) {
    if (i === cursorIndex) {
      if (curW + 1 > safeW && cur.length > 0) {
        wrappedLines.push(cur);
        cur = '';
        curW = 0;
      }
      cursorRow = wrappedLines.length;
      cur += '▏';
      curW += 1;
    }
    if (i === chars.length) break;

    const ch = chars[i]!;
    const w = Math.max(1, visibleWidth(ch));
    if (curW + w > safeW && cur.length > 0) {
      wrappedLines.push(cur);
      cur = ch;
      curW = w;
    } else {
      cur += ch;
      curW += w;
    }
  }

  if (cur.length > 0 || wrappedLines.length === 0) {
    wrappedLines.push(cur);
  }

  return { wrappedLines, cursorRow };
}

export function renderNoteModal(state: NoteModalState, rows: number, cols: number): string {
  const boxW = Math.min(72, cols - 4);
  const innerW = boxW - 2;
  const textAreaW = Math.max(16, innerW - 4);
  const editorRows = 4;

  const { wrappedLines, cursorRow } = wrapCharsWithCursor(
    state.chars,
    state.cursorIndex,
    textAreaW,
  );

  let startLine = 0;
  if (cursorRow >= editorRows) {
    startLine = cursorRow - editorRows + 1;
  }

  const lines: string[] = [
    '',
    `  ${ANSI.dim}${ICONS.bookmark} ${truncateWidth(state.chapterLabel, innerW - 6)}${ANSI.reset}`,
    `  ${ANSI.fgBrightYellow}“${truncateWidth(state.quoteText, innerW - 6)}”${ANSI.reset}`,
    '',
    `  ${ANSI.bold}${ANSI.fgBrightCyan}${ICONS.comment} 批注内容${ANSI.reset} ${ANSI.dim}(${state.chars.length}/${MAX_NOTE_CHARS})${ANSI.reset}`,
  ];

  for (let r = 0; r < editorRows; r++) {
    const rawLine = wrappedLines[startLine + r] ?? '';
    lines.push(
      `  ${ANSI.bgDark}${ANSI.fgBrightWhite} ${padRightWidth(rawLine, textAreaW)} ${ANSI.reset}`,
    );
  }
  lines.push('');

  return drawBoxOverlay(
    rows,
    cols,
    boxW,
    lines.length + 3,
    `${ICONS.comment} 划线批注 (Shift+K)`,
    lines,
    'Enter 保存 · C-u 清空(回车可删除批注) · ←/→ 移动 · Esc 取消',
  );
}
