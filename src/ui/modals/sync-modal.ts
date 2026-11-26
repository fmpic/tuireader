import type { RemoteProgress } from '../../sync/bookorbit-client.js';
import { formatDeviceLabel } from '../../sync/sync-engine.js';
import {
  ANSI,
  drawBoxOverlay,
  formatPercent,
  formatTimestamp,
  padRightWidth,
  visibleWidth,
} from '../ansi.js';
import { ICONS } from '../icons.js';
import type { KeyEvent } from '../terminal.js';

export type SyncModalPhase =
  | { kind: 'checking' }
  | { kind: 'pushing' }
  | {
      kind: 'conflict';
      bookTitle: string;
      localPercentage: number;
      localUpdatedAt: number;
      remote: RemoteProgress;
      remoteIsAhead: boolean;
      remoteIsNewer: boolean;
      selectedOption: 0 | 1; // 0 = jump remote, 1 = push local
      annotationDetail?: string;
    }
  | { kind: 'result'; ok: boolean; title: string; detail: string };

export interface SyncModalState {
  phase: SyncModalPhase;
}

export type SyncModalAction =
  | { action: 'none' }
  | { action: 'close' }
  | { action: 'jump_remote'; remote: RemoteProgress }
  | { action: 'push_local' };

export function handleSyncModalKey(state: SyncModalState, key: KeyEvent): SyncModalAction {
  if (state.phase.kind === 'checking' || state.phase.kind === 'pushing') {
    return { action: 'none' };
  }
  if (key.name === 'escape' || key.name === 'q' || key.name === 'h') {
    return { action: 'close' };
  }
  if (state.phase.kind === 'result') {
    if (key.name === 'enter' || key.name === 'space') {
      return { action: 'close' };
    }
    return { action: 'none' };
  }
  if (state.phase.kind === 'conflict') {
    if (key.name === 'j' || key.name === 'down') {
      state.phase.selectedOption = 1;
      return { action: 'none' };
    }
    if (key.name === 'k' || key.name === 'up') {
      state.phase.selectedOption = 0;
      return { action: 'none' };
    }
    if (key.name === 'enter' || key.name === 'l') {
      return state.phase.selectedOption === 0
        ? { action: 'jump_remote', remote: state.phase.remote }
        : { action: 'push_local' };
    }
    // Quick Vim-friendly confirmation keys (J/y jump remote, P/p push local)
    if (key.name === 'J' || key.name === 'y') {
      return { action: 'jump_remote', remote: state.phase.remote };
    }
    if (key.name === 'P' || key.name === 'p') {
      return { action: 'push_local' };
    }
  }
  return { action: 'none' };
}

export function renderSyncModal(state: SyncModalState, rows: number, cols: number): string {
  const boxW = Math.min(68, cols - 6);
  const innerW = boxW - 2;

  if (state.phase.kind === 'checking') {
    return drawBoxOverlay(
      rows,
      cols,
      boxW,
      7,
      `${ICONS.sync} BookOrbit 手动同步`,
      ['', `  ${ICONS.sync} 正在与 BookOrbit 同步阅读进度与划线批注…`, ''],
      '请稍候',
    );
  }

  if (state.phase.kind === 'pushing') {
    return drawBoxOverlay(
      rows,
      cols,
      boxW,
      7,
      `${ICONS.sync} BookOrbit 手动同步`,
      ['', `  ${ICONS.sync} 正在推送本地阅读进度到 BookOrbit…`, ''],
      '请稍候',
    );
  }

  if (state.phase.kind === 'result') {
    const icon = state.phase.ok ? `${ANSI.fgGreen}${ICONS.check}` : `${ANSI.fgRed}${ICONS.cross}`;
    const lines = [
      '',
      `  ${icon} ${ANSI.bold}${padRightWidth(state.phase.title, innerW - 4)}${ANSI.reset}`,
      '',
      ...wrapSimple(state.phase.detail, innerW - 4).map((l) => `  ${ANSI.dim}${l}${ANSI.reset}`),
      '',
    ];
    return drawBoxOverlay(
      rows,
      cols,
      boxW,
      Math.max(8, lines.length + 3),
      `${ICONS.sync} BookOrbit 同步结果`,
      lines,
      'Enter / q / Esc 关闭',
    );
  }

  // Conflict view
  const {
    bookTitle,
    localPercentage,
    localUpdatedAt,
    remote,
    remoteIsAhead,
    selectedOption,
    annotationDetail,
  } = state.phase;
  const deviceLabel = formatDeviceLabel(remote);
  const hint = remoteIsAhead
    ? `${ANSI.fgBrightYellow}${ICONS.warning} 远端进度领先本地${ANSI.reset}`
    : `${ANSI.fgBrightCyan}${ICONS.warning} 本地进度领先远端${ANSI.reset}`;

  const opt0Prefix = selectedOption === 0 ? `${ANSI.bgHighlight}${ANSI.bold}${ANSI.fgGreen} ${ICONS.cursor} ` : '   ';
  const opt1Prefix = selectedOption === 1 ? `${ANSI.bgHighlight}${ANSI.bold}${ANSI.fgCyan} ${ICONS.cursor} ` : '   ';

  const opt0Text = `[J] 跳转到 BookOrbit 远端位置 (${formatPercent(remote.percentage)})`;
  const opt1Text = `[P] 保留本地进度并推送到 BookOrbit (${formatPercent(localPercentage)})`;

  const lines = [
    '',
    `  ${ANSI.bold}${padRightWidth(bookTitle, innerW - 4)}${ANSI.reset}`,
    `  ${hint}`,
    ...(annotationDetail
      ? [`  ${ANSI.fgGreen}${ICONS.check} ${padRightWidth(annotationDetail, innerW - 6)}${ANSI.reset}`]
      : []),
    '',
    `  ${ANSI.fgCyan}本地进度:${ANSI.reset} ${ANSI.bold}${formatPercent(localPercentage)}${ANSI.reset}  ${ANSI.dim}(${formatTimestamp(localUpdatedAt)})${ANSI.reset}`,
    `  ${ANSI.fgGreen}远端进度:${ANSI.reset} ${ANSI.bold}${formatPercent(remote.percentage)}${ANSI.reset}  ${ANSI.dim}(来自 ${deviceLabel}, ${formatTimestamp(remote.timestamp)})${ANSI.reset}`,
    '',
    `${opt0Prefix}${padRightWidth(opt0Text, innerW - 4)}${ANSI.reset}`,
    `${opt1Prefix}${padRightWidth(opt1Text, innerW - 4)}${ANSI.reset}`,
    '',
  ];

  return drawBoxOverlay(
    rows,
    cols,
    boxW,
    lines.length + 3,
    `${ICONS.sync} 同步进度冲突`,
    lines,
    'j/k 选择 · Enter/l 确认 · J 跳转 · P 推送 · q/Esc 取消',
  );
}

function wrapSimple(text: string, maxLen: number): string[] {
  const safeMax = Math.max(12, maxLen);
  const out: string[] = [];
  for (const rawLine of text.split('\n')) {
    let cur = '';
    let curW = 0;
    for (const ch of rawLine) {
      const w = Math.max(1, visibleWidth(ch));
      if (curW + w > safeMax && cur.length > 0) {
        out.push(cur);
        cur = ch === ' ' ? '' : ch;
        curW = ch === ' ' ? 0 : w;
      } else {
        cur += ch;
        curW += w;
      }
    }
    if (cur || rawLine === '') out.push(cur);
  }
  return out.length > 0 ? out : [''];
}
