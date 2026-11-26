import stringWidth from 'string-width';

export const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  italic: '\x1b[3m',
  underline: '\x1b[4m',
  inverse: '\x1b[7m',

  fgDefault: '\x1b[39m',
  fgBlack: '\x1b[30m',
  fgRed: '\x1b[31m',
  fgGreen: '\x1b[32m',
  fgYellow: '\x1b[33m',
  fgBlue: '\x1b[34m',
  fgMagenta: '\x1b[35m',
  fgCyan: '\x1b[36m',
  fgWhite: '\x1b[37m',
  fgGray: '\x1b[90m',
  fgBrightCyan: '\x1b[96m',
  fgBrightYellow: '\x1b[93m',
  fgBrightWhite: '\x1b[97m',

  bgDefault: '\x1b[49m',
  bgBlue: '\x1b[44m',
  bgCyan: '\x1b[46m',
  bgDark: '\x1b[48;5;236m',
  bgHighlight: '\x1b[48;5;238m',
  bgHeader: '\x1b[48;5;235m',
  bgCode: '\x1b[48;5;237m',
  bgNoteHighlight: '\x1b[48;5;58m',
  bgNoteWithComment: '\x1b[48;5;94m',
  bgVisualSelect: '\x1b[48;5;24m',
} as const;

export function moveTo(row: number, col: number): string {
  return `\x1b[${Math.max(1, row)};${Math.max(1, col)}H`;
}

export function visibleWidth(text: string): number {
  return stringWidth(text);
}

/**
 * Truncates plain text (no ANSI escapes) so its terminal display width <= maxWidth.
 */
export function truncateWidth(text: string, maxWidth: number, ellipsis = '…'): string {
  if (maxWidth <= 0) return '';
  if (stringWidth(text) <= maxWidth) return text;
  const ellipsisW = stringWidth(ellipsis);
  const budget = Math.max(0, maxWidth - ellipsisW);
  let out = '';
  let w = 0;
  for (const ch of text) {
    const cw = stringWidth(ch);
    if (w + cw > budget) break;
    out += ch;
    w += cw;
  }
  return out + (maxWidth >= ellipsisW ? ellipsis : '');
}

export function padRightWidth(text: string, targetWidth: number): string {
  const truncated = truncateWidth(text, targetWidth);
  const w = stringWidth(truncated);
  return truncated + ' '.repeat(Math.max(0, targetWidth - w));
}

export function padCenterWidth(text: string, targetWidth: number): string {
  const truncated = truncateWidth(text, targetWidth);
  const w = stringWidth(truncated);
  const padTotal = Math.max(0, targetWidth - w);
  const left = Math.floor(padTotal / 2);
  const right = padTotal - left;
  return ' '.repeat(left) + truncated + ' '.repeat(right);
}

export function renderProgressBar(fraction: number, width: number): string {
  const clamped = Math.max(0, Math.min(1, fraction));
  const filled = Math.round(clamped * width);
  return '█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled));
}

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return '未知大小';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatPercent(fraction: number | null | undefined): string {
  if (fraction === null || fraction === undefined || Number.isNaN(fraction)) return '0.0%';
  const pct = fraction <= 1 ? fraction * 100 : fraction;
  return `${Math.max(0, Math.min(100, pct)).toFixed(1)}%`;
}

export function formatTimestamp(unixSeconds?: number): string {
  if (!unixSeconds || unixSeconds <= 0) return '未知时间';
  const d = new Date(unixSeconds * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatReadStatus(status?: string | null): string {
  switch ((status || '').toLowerCase()) {
    case 'reading':
      return '在读';
    case 'read':
    case 'finished':
      return '已读';
    case 'want_to_read':
      return '想读';
    case 'on_hold':
      return '搁置';
    case 'abandoned':
      return '弃读';
    case 'unread':
      return '未读';
    default:
      return status ? status : '未读';
  }
}

export function drawBoxOverlay(
  rows: number,
  cols: number,
  boxWidth: number,
  boxHeight: number,
  title: string,
  bodyLines: string[],
  footer?: string,
): string {
  const w = Math.max(24, Math.min(cols - 2, boxWidth));
  const h = Math.max(6, Math.min(rows - 2, boxHeight));
  const startRow = Math.max(1, Math.floor((rows - h) / 2) + 1);
  const startCol = Math.max(1, Math.floor((cols - w) / 2) + 1);
  const innerW = w - 2;

  const out: string[] = [];
  const titleStr = title ? ` ${truncateWidth(title, innerW - 4)} ` : '';
  const titleW = stringWidth(titleStr);
  const leftBorder = Math.max(1, Math.floor((innerW - titleW) / 2));
  const rightBorder = Math.max(0, innerW - leftBorder - titleW);

  out.push(
    moveTo(startRow, startCol) +
      ANSI.fgCyan +
      '╭' +
      '─'.repeat(leftBorder) +
      ANSI.bold +
      titleStr +
      ANSI.reset +
      ANSI.fgCyan +
      '─'.repeat(rightBorder) +
      '╮' +
      ANSI.reset,
  );

  const innerHeight = h - 2;
  const contentHeight = footer ? innerHeight - 1 : innerHeight;

  for (let i = 0; i < contentHeight; i++) {
    const raw = bodyLines[i] ?? '';
    const visW = stringWidth(raw);
    const pad = ' '.repeat(Math.max(0, innerW - visW));
    out.push(
      moveTo(startRow + 1 + i, startCol) +
        ANSI.fgCyan +
        '│' +
        ANSI.reset +
        raw +
        pad +
        ANSI.fgCyan +
        '│' +
        ANSI.reset,
    );
  }

  if (footer) {
    const fText = padCenterWidth(footer, innerW);
    out.push(
      moveTo(startRow + 1 + contentHeight, startCol) +
        ANSI.fgCyan +
        '│' +
        ANSI.reset +
        ANSI.dim +
        fText +
        ANSI.reset +
        ANSI.fgCyan +
        '│' +
        ANSI.reset,
    );
  }

  out.push(
    moveTo(startRow + h - 1, startCol) +
      ANSI.fgCyan +
      '╰' +
      '─'.repeat(innerW) +
      '╯' +
      ANSI.reset,
  );

  return out.join('');
}
