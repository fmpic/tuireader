import { encodeKittyClearPlacements, encodeKittyFreeAll } from '../graphics/kitty.js';

export interface KeyEvent {
  name: string;
  char?: string;
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
  raw: string;
}

export interface TerminalSize {
  cols: number;
  rows: number;
}

export class TerminalController {
  private readonly stdin: NodeJS.ReadStream;
  private readonly stdout: NodeJS.WriteStream;
  private active = false;
  private inTmux = false;
  private onKeyHandler?: (key: KeyEvent) => void;
  private onResizeHandler?: (size: TerminalSize) => void;
  private readonly boundOnData: (chunk: Buffer | string) => void;
  private readonly boundOnResize: () => void;

  constructor(
    stdin: NodeJS.ReadStream = process.stdin,
    stdout: NodeJS.WriteStream = process.stdout,
    inTmux = Boolean(process.env.TMUX),
  ) {
    this.stdin = stdin;
    this.stdout = stdout;
    this.inTmux = inTmux;
    this.boundOnData = (chunk) => this.handleData(chunk);
    this.boundOnResize = () => {
      this.onResizeHandler?.(this.getSize());
    };
  }

  getSize(): TerminalSize {
    return {
      cols: Math.max(40, this.stdout.columns || 80),
      rows: Math.max(12, this.stdout.rows || 24),
    };
  }

  start(onKey: (key: KeyEvent) => void, onResize: (size: TerminalSize) => void): void {
    if (this.active) return;
    this.active = true;
    this.onKeyHandler = onKey;
    this.onResizeHandler = onResize;

    if (this.stdin.isTTY) {
      this.stdin.setRawMode(true);
    }
    this.stdin.resume();
    this.stdin.on('data', this.boundOnData);
    this.stdout.on('resize', this.boundOnResize);

    // Enter alternate screen buffer, hide cursor, clear screen
    this.stdout.write('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H');
  }

  stop(): void {
    if (!this.active) return;
    this.active = false;
    this.stdin.off('data', this.boundOnData);
    this.stdout.off('resize', this.boundOnResize);
    try {
      // Free Kitty images, show cursor, leave alternate screen
      this.stdout.write(encodeKittyFreeAll(this.inTmux) + '\x1b[?25h\x1b[?1049l');
    } catch {
      // ignore
    }
    try {
      if (this.stdin.isTTY) {
        this.stdin.setRawMode(false);
      }
      this.stdin.pause();
    } catch {
      // ignore
    }
  }

  renderFrame(textFrame: string, kittySequences = '', clearKitty = true): void {
    if (!this.active) return;
    // Wrap entire frame in DEC Mode 2026 Synchronized Update to eliminate flicker
    const clearSeq = clearKitty ? encodeKittyClearPlacements(this.inTmux) : '';
    this.stdout.write(
      '\x1b[?2026h' +
        clearSeq +
        '\x1b[H' +
        textFrame +
        kittySequences +
        '\x1b[?2026l',
    );
  }

  freeKittyMemory(): void {
    if (!this.active) return;
    this.stdout.write(encodeKittyFreeAll(this.inTmux));
  }

  private handleData(chunk: Buffer | string): void {
    const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    // Ignore terminal capability responses (DA1 / Kitty query / CSI 14t / 16t) that arrive late
    if (/^\x1b(_G|\[\?[\d;]*c|\[[46];\d+;\d+t)/.test(str)) {
      return;
    }

    const events = parseKeySequence(str);
    for (const ev of events) {
      this.onKeyHandler?.(ev);
    }
  }
}

export function parseKeySequence(input: string): KeyEvent[] {
  const events: KeyEvent[] = [];
  let i = 0;

  while (i < input.length) {
    const rest = input.slice(i);

    // CSI escape sequences (\x1b[...)
    if (rest.startsWith('\x1b[')) {
      const csiMatch = rest.match(/^\x1b\[([0-9;]*)([A-Za-z~])/);
      if (csiMatch) {
        const params = csiMatch[1] || '';
        const final = csiMatch[2]!;
        const raw = csiMatch[0];
        i += raw.length;
        const shift = params.includes(';2') || final === 'Z';
        const ctrl = params.includes(';5');
        let name = 'unknown';
        if (final === 'A') name = 'up';
        else if (final === 'B') name = 'down';
        else if (final === 'C') name = 'right';
        else if (final === 'D') name = 'left';
        else if (final === 'H') name = 'home';
        else if (final === 'F') name = 'end';
        else if (final === 'Z') name = 'tab';
        else if (final === '~') {
          const code = params.split(';')[0];
          if (code === '1' || code === '7') name = 'home';
          else if (code === '3') name = 'delete';
          else if (code === '4' || code === '8') name = 'end';
          else if (code === '5') name = 'pageup';
          else if (code === '6') name = 'pagedown';
        }
        events.push({ name, ctrl, meta: false, shift, raw });
        continue;
      }
    }

    // SS3 escape sequences (\x1bO...)
    if (rest.startsWith('\x1bO') && rest.length >= 3) {
      const code = rest[2]!;
      const raw = rest.slice(0, 3);
      i += 3;
      const map: Record<string, string> = {
        A: 'up',
        B: 'down',
        C: 'right',
        D: 'left',
        H: 'home',
        F: 'end',
      };
      events.push({ name: map[code] || 'unknown', ctrl: false, meta: false, shift: false, raw });
      continue;
    }

    const ch = input[i]!;
    const code = ch.charCodeAt(0);

    if (ch === '\x1b') {
      if (rest.length === 1) {
        events.push({ name: 'escape', ctrl: false, meta: false, shift: false, raw: ch });
        i += 1;
      } else {
        // Alt+key
        const next = input[i + 1]!;
        events.push({ name: next.toLowerCase(), char: next, ctrl: false, meta: true, shift: false, raw: ch + next });
        i += 2;
      }
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      events.push({ name: 'enter', ctrl: false, meta: false, shift: false, raw: ch });
      i += 1;
      continue;
    }
    if (ch === '\t') {
      events.push({ name: 'tab', ctrl: false, meta: false, shift: false, raw: ch });
      i += 1;
      continue;
    }
    if (code === 0x7f || code === 0x08) {
      events.push({ name: 'backspace', ctrl: false, meta: false, shift: false, raw: ch });
      i += 1;
      continue;
    }
    if (code >= 1 && code <= 26) {
      const letter = String.fromCharCode(code + 96);
      events.push({ name: letter, ctrl: true, meta: false, shift: false, raw: ch });
      i += 1;
      continue;
    }
    if (ch === ' ') {
      events.push({ name: 'space', char: ' ', ctrl: false, meta: false, shift: false, raw: ch });
      i += 1;
      continue;
    }

    // Handle full Unicode code point (including CJK and astral plane / emoji)
    const cp = input.codePointAt(i)!;
    const glyph = String.fromCodePoint(cp);
    i += glyph.length;
    events.push({
      name: glyph,
      char: glyph,
      ctrl: false,
      meta: false,
      shift: glyph.length === 1 && glyph >= 'A' && glyph <= 'Z',
      raw: glyph,
    });
  }

  return events;
}
