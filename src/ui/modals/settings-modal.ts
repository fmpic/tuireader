import type { AppConfig } from '../../storage/config-store.js';
import { ANSI, drawBoxOverlay, padRightWidth, truncateWidth, visibleWidth } from '../ansi.js';
import { ICONS } from '../icons.js';
import type { KeyEvent } from '../terminal.js';

export interface SettingsField {
  key: 'serverUrl' | 'username' | 'password' | 'proxyUrl' | 'deviceName' | 'downloadDir';
  label: string;
  value: string;
  secret?: boolean;
  placeholder: string;
}

export interface SettingsModalState {
  fields: SettingsField[];
  focusedIndex: number;
  statusMessage: string;
  statusOk?: boolean;
  testing: boolean;
}

export function createSettingsModal(config: AppConfig): SettingsModalState {
  return {
    fields: [
      {
        key: 'serverUrl',
        label: 'BookOrbit 地址',
        value: config.bookorbit.serverUrl,
        placeholder: 'https://books.example.com',
      },
      {
        key: 'username',
        label: 'KOReader 用户名',
        value: config.bookorbit.username,
        placeholder: '在 BookOrbit Settings → KOReader 创建',
      },
      {
        key: 'password',
        label: 'KOReader 密码',
        value: '',
        secret: true,
        placeholder: config.bookorbit.passwordMd5 ? '(已配置，留空保持不变)' : '输入同步密码',
      },
      {
        key: 'proxyUrl',
        label: '代理地址',
        value: config.bookorbit.proxyUrl,
        placeholder: '留空自动读环境变量，如 http://127.0.0.1:7890 或 socks5://...',
      },
      {
        key: 'deviceName',
        label: '设备名称',
        value: config.bookorbit.deviceName,
        placeholder: 'TUIReader',
      },
      {
        key: 'downloadDir',
        label: '下载目录',
        value: config.downloadDir,
        placeholder: '~/.local/share/tuireader/books',
      },
    ],
    focusedIndex: 0,
    statusMessage: 'C-j/C-k/Tab 切换字段 · C-t 测试连接 · C-s 保存',
    testing: false,
  };
}

export type SettingsModalAction =
  | { action: 'none' }
  | { action: 'close' }
  | { action: 'test' }
  | { action: 'save' };

export function handleSettingsModalKey(
  state: SettingsModalState,
  key: KeyEvent,
): SettingsModalAction {
  if (state.testing) return { action: 'none' };

  if (key.name === 'escape') {
    return { action: 'close' };
  }
  if (key.ctrl && key.name === 's') {
    return { action: 'save' };
  }
  if (key.ctrl && key.name === 't') {
    return { action: 'test' };
  }
  if (
    key.name === 'down' ||
    (key.name === 'tab' && !key.shift) ||
    key.name === 'enter' ||
    (key.ctrl && key.name === 'j') ||
    (key.ctrl && key.name === 'n')
  ) {
    state.focusedIndex = (state.focusedIndex + 1) % state.fields.length;
    return { action: 'none' };
  }
  if (
    key.name === 'up' ||
    (key.name === 'tab' && key.shift) ||
    (key.ctrl && key.name === 'k') ||
    (key.ctrl && key.name === 'p')
  ) {
    state.focusedIndex = (state.focusedIndex - 1 + state.fields.length) % state.fields.length;
    return { action: 'none' };
  }

  const field = state.fields[state.focusedIndex];
  if (!field) return { action: 'none' };

  if (key.name === 'backspace' || (key.ctrl && key.name === 'h')) {
    if (field.value.length > 0) {
      const chars = Array.from(field.value);
      chars.pop();
      field.value = chars.join('');
    }
    return { action: 'none' };
  }
  if (key.ctrl && key.name === 'w') {
    // Vim insert-mode delete previous word
    field.value = field.value.replace(/\s*\S+\s*$/, '');
    return { action: 'none' };
  }
  if (key.ctrl && key.name === 'u') {
    field.value = '';
    return { action: 'none' };
  }
  if (!key.ctrl && !key.meta && key.char) {
    field.value += key.char;
  }

  return { action: 'none' };
}

export function renderSettingsModal(state: SettingsModalState, rows: number, cols: number): string {
  const boxW = Math.min(76, cols - 4);
  const innerW = boxW - 2;
  const labelW = 16;
  const inputW = Math.max(16, innerW - labelW - 6);

  const lines: string[] = [''];

  for (let i = 0; i < state.fields.length; i++) {
    const f = state.fields[i]!;
    const focused = i === state.focusedIndex;
    const displayVal = f.value
      ? f.secret
        ? '*'.repeat(f.value.length)
        : f.value
      : '';
    const rawBoxText = displayVal || f.placeholder;
    const trimmed = truncateWidth(rawBoxText, inputW - 2);
    const valStyled = displayVal
      ? focused
        ? ANSI.fgBrightWhite + trimmed + '▏' + ANSI.reset
        : ANSI.fgWhite + trimmed + ANSI.reset
      : ANSI.dim + trimmed + (focused ? '▏' : '') + ANSI.reset;

    const cursorMark = focused ? `${ANSI.fgBrightCyan}${ICONS.cursor}${ANSI.reset}` : ' ';
    const labelStr = padRightWidth(f.label, labelW);
    const trimmedW = visibleWidth(trimmed);
    lines.push(
      ` ${cursorMark} ${focused ? ANSI.bold + ANSI.fgBrightCyan : ANSI.fgGray}${labelStr}${ANSI.reset} ${ANSI.bgDark} ${valStyled}${ANSI.bgDark}${' '.repeat(Math.max(0, inputW - trimmedW - (focused ? 2 : 1)))}${ANSI.reset}`,
    );
    lines.push('');
  }

  const statusColor =
    state.statusOk === true
      ? ANSI.fgGreen
      : state.statusOk === false
        ? ANSI.fgRed
        : ANSI.fgYellow;
  lines.push(`  ${statusColor}${truncateWidth(state.statusMessage, innerW - 4)}${ANSI.reset}`);
  lines.push('');

  return drawBoxOverlay(
    rows,
    cols,
    boxW,
    lines.length + 3,
    `${ICONS.settings} BookOrbit 同步设置`,
    lines,
    'C-j/C-k 切行 · C-w 删词 · C-u 清空 · C-t 测试 · C-s 保存 · Esc 取消',
  );
}
