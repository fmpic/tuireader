import type { RemoteProgress } from '../../sync/bookorbit-client.js';
import { formatDeviceLabel } from '../../sync/sync-engine.js';
import { ANSI, drawBoxOverlay, formatPercent, formatTimestamp, padRightWidth } from '../ansi.js';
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
  if (key.name === 'escape' || key.name === 'q') {
    return { action: 'close' };
  }
  if (state.phase.kind === 'result') {
    if (key.name === 'enter' || key.name === 'space') {
      return { action: 'close' };
    }
    return { action: 'none' };
  }
  if (state.phase.kind === 'conflict') {
    const lower = key.name.toLowerCase();
    if (lower === 'j') {
      return { action: 'jump_remote', remote: state.phase.remote };
    }
    if (lower === 'p') {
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
      'BookOrbit 手动同步',
      ['', '  正在从 BookOrbit 拉取远端阅读进度…', ''],
      '请稍候',
    );
  }

  if (state.phase.kind === 'pushing') {
    return drawBoxOverlay(
      rows,
      cols,
      boxW,
      7,
      'BookOrbit 手动同步',
      ['', '  正在推送本地阅读进度到 BookOrbit…', ''],
      '请稍候',
    );
  }

  if (state.phase.kind === 'result') {
    const icon = state.phase.ok ? `${ANSI.fgGreen}✓` : `${ANSI.fgRed}✗`;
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
      'BookOrbit 同步结果',
      lines,
      'Enter / Esc 关闭',
    );
  }

  // Conflict view
  const { bookTitle, localPercentage, localUpdatedAt, remote, remoteIsAhead } = state.phase;
  const deviceLabel = formatDeviceLabel(remote);
  const hint = remoteIsAhead
    ? `${ANSI.fgBrightYellow}远端进度领先本地${ANSI.reset}`
    : `${ANSI.fgBrightCyan}本地进度领先远端${ANSI.reset}`;

  const lines = [
    '',
    `  ${ANSI.bold}${padRightWidth(bookTitle, innerW - 4)}${ANSI.reset}`,
    `  ${hint}`,
    '',
    `  ${ANSI.fgCyan}本地进度:${ANSI.reset} ${ANSI.bold}${formatPercent(localPercentage)}${ANSI.reset}  ${ANSI.dim}(${formatTimestamp(localUpdatedAt)})${ANSI.reset}`,
    `  ${ANSI.fgGreen}远端进度:${ANSI.reset} ${ANSI.bold}${formatPercent(remote.percentage)}${ANSI.reset}  ${ANSI.dim}(来自 ${deviceLabel}, ${formatTimestamp(remote.timestamp)})${ANSI.reset}`,
    '',
    `  ${ANSI.bold}${ANSI.fgGreen}[J]${ANSI.reset} 跳转到 BookOrbit 远端位置 (${formatPercent(remote.percentage)})`,
    `  ${ANSI.bold}${ANSI.fgCyan}[P]${ANSI.reset} 保留本地进度并推送到 BookOrbit (${formatPercent(localPercentage)})`,
    '',
  ];

  return drawBoxOverlay(
    rows,
    cols,
    boxW,
    lines.length + 3,
    '同步进度冲突',
    lines,
    'J 跳转远端 · P 推送本地 · Esc 取消',
  );
}

function wrapSimple(text: string, maxLen: number): string[] {
  const out: string[] = [];
  let cur = '';
  for (const ch of text) {
    if (cur.length >= Math.max(10, Math.floor(maxLen / 2)) && (ch === ' ' || cur.length >= maxLen - 2)) {
      out.push(cur);
      cur = ch === ' ' ? '' : ch;
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out.length > 0 ? out : [''];
}
