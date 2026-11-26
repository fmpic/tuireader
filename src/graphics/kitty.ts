export interface CellPixelSize {
  cellWidthPx: number;
  cellHeightPx: number;
}

export interface KittyCapabilities {
  supported: boolean;
  inTmux: boolean;
  cellSize: CellPixelSize;
}

export interface KittyPlacementOptions {
  imageId: number;
  placementId: number;
  row: number; // 1-based terminal row
  col: number; // 1-based terminal column
  cols: number;
  rows: number;
  srcX?: number;
  srcY?: number;
  srcW?: number;
  srcH?: number;
  zIndex?: number;
}

const CHUNK_SIZE = 4096;

export function wrapKittyEscape(payload: string, inTmux: boolean): string {
  const apc = `\x1b_G${payload}\x1b\\`;
  if (!inTmux) return apc;
  // tmux DCS passthrough requires doubling every ESC byte inside the payload.
  const doubled = apc.replace(/\x1b/g, '\x1b\x1b');
  return `\x1bPtmux;${doubled}\x1b\\`;
}

/**
 * Encodes a PNG buffer as a sequence of Kitty Graphics Protocol transmit (`a=t,f=100`) chunks.
 */
export function encodeKittyTransmitPng(
  imageId: number,
  pngBase64: string,
  inTmux = false,
): string {
  if (pngBase64.length === 0) return '';
  const parts: string[] = [];
  for (let offset = 0; offset < pngBase64.length; offset += CHUNK_SIZE) {
    const chunk = pngBase64.slice(offset, offset + CHUNK_SIZE);
    const isLast = offset + CHUNK_SIZE >= pngBase64.length;
    const m = isLast ? 0 : 1;
    if (offset === 0) {
      parts.push(wrapKittyEscape(`a=t,f=100,i=${imageId},q=2,m=${m};${chunk}`, inTmux));
    } else {
      parts.push(wrapKittyEscape(`m=${m};${chunk}`, inTmux));
    }
  }
  return parts.join('');
}

/**
 * Encodes a Kitty Graphics Protocol placement (`a=p`) at explicit 1-based (row, col).
 * Supports vertical/horizontal source-rectangle cropping (x, y, w, h) for clean inline scrolling.
 */
export function encodeKittyPlace(opts: KittyPlacementOptions, inTmux = false): string {
  const params: string[] = [
    'a=p',
    `i=${opts.imageId}`,
    `p=${opts.placementId}`,
    `c=${Math.max(1, Math.round(opts.cols))}`,
    `r=${Math.max(1, Math.round(opts.rows))}`,
    'C=1', // do not move cursor
    'q=2', // quiet: suppress OK/error responses
  ];
  if (opts.srcX !== undefined && opts.srcX > 0) params.push(`x=${Math.round(opts.srcX)}`);
  if (opts.srcY !== undefined && opts.srcY > 0) params.push(`y=${Math.round(opts.srcY)}`);
  if (opts.srcW !== undefined && opts.srcW > 0) params.push(`w=${Math.round(opts.srcW)}`);
  if (opts.srcH !== undefined && opts.srcH > 0) params.push(`h=${Math.round(opts.srcH)}`);
  if (opts.zIndex !== undefined) params.push(`z=${Math.round(opts.zIndex)}`);

  const move = `\x1b[${Math.max(1, Math.round(opts.row))};${Math.max(1, Math.round(opts.col))}H`;
  return move + wrapKittyEscape(params.join(','), inTmux);
}

/**
 * Deletes all visible placements on screen while keeping transmitted image data in terminal cache.
 */
export function encodeKittyClearPlacements(inTmux = false): string {
  return wrapKittyEscape('a=d,d=a,q=2', inTmux);
}

/**
 * Deletes all placements AND frees all stored image data in terminal memory.
 */
export function encodeKittyFreeAll(inTmux = false): string {
  return wrapKittyEscape('a=d,d=A,q=2', inTmux);
}

/**
 * Deletes a specific image ID and frees its stored data.
 */
export function encodeKittyFreeImage(imageId: number, inTmux = false): string {
  return wrapKittyEscape(`a=d,d=I,i=${imageId},q=2`, inTmux);
}

export function detectKittyEnvHint(env: NodeJS.ProcessEnv = process.env): {
  hintSupported: boolean;
  inTmux: boolean;
} {
  const inTmux = Boolean(env.TMUX);
  const term = (env.TERM || '').toLowerCase();
  const termProgram = (env.TERM_PROGRAM || '').toLowerCase();

  const hintSupported =
    Boolean(env.KITTY_WINDOW_ID) ||
    term.includes('kitty') ||
    term.includes('ghostty') ||
    termProgram.includes('ghostty') ||
    termProgram.includes('wezterm') ||
    termProgram.includes('konsole') ||
    Boolean(env.WEZTERM_EXECUTABLE);

  return { hintSupported, inTmux };
}

/**
 * Actively probes Kitty Graphics Protocol support and terminal cell pixel size when running on a TTY.
 * Falls back cleanly to environment hints and default cell pixel metrics (10x20) within timeoutMs.
 */
export async function probeKittyCapabilities(
  stdin: NodeJS.ReadStream = process.stdin,
  stdout: NodeJS.WriteStream = process.stdout,
  options?: { forceDisable?: boolean; timeoutMs?: number },
): Promise<KittyCapabilities> {
  const { hintSupported, inTmux } = detectKittyEnvHint();
  const defaultCellSize: CellPixelSize = { cellWidthPx: 10, cellHeightPx: 20 };

  if (options?.forceDisable || !stdin.isTTY || !stdout.isTTY) {
    return { supported: false, inTmux, cellSize: defaultCellSize };
  }

  const timeoutMs = options?.timeoutMs ?? 150;
  const wasRaw = stdin.isRaw;

  return new Promise<KittyCapabilities>((resolve) => {
    let buffer = '';
    let settled = false;
    let supported = hintSupported;
    let cellSize = { ...defaultCellSize };

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdin.off('data', onData);
      try {
        if (!wasRaw && stdin.isTTY) stdin.setRawMode(false);
      } catch {
        // Ignore restore errors
      }
      resolve({ supported, inTmux, cellSize });
    };

    const onData = (chunk: Buffer | string) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');

      // Kitty graphics query response: \x1b_Gi=31;OK\x1b\\
      if (/\x1b_Gi=31;OK\x1b\\/.test(buffer)) {
        supported = true;
      }

      // CSI 16t cell pixel size response: \x1b[6;<height>;<width>t
      const cellMatch = buffer.match(/\x1b\[6;(\d+);(\d+)t/);
      if (cellMatch?.[1] && cellMatch[2]) {
        const h = Number.parseInt(cellMatch[1], 10);
        const w = Number.parseInt(cellMatch[2], 10);
        if (w >= 4 && w <= 64 && h >= 6 && h <= 128) {
          cellSize = { cellWidthPx: w, cellHeightPx: h };
        }
      }

      // CSI 14t window pixel size fallback: \x1b[4;<height>;<width>t
      if (!cellMatch) {
        const winMatch = buffer.match(/\x1b\[4;(\d+);(\d+)t/);
        if (winMatch?.[1] && winMatch[2] && stdout.columns > 0 && stdout.rows > 0) {
          const wh = Number.parseInt(winMatch[1], 10);
          const ww = Number.parseInt(winMatch[2], 10);
          const cw = Math.round(ww / stdout.columns);
          const ch = Math.round(wh / stdout.rows);
          if (cw >= 4 && cw <= 64 && ch >= 6 && ch <= 128) {
            cellSize = { cellWidthPx: cw, cellHeightPx: ch };
          }
        }
      }

      // DA1 response ends probe early if present
      if (/\x1b\[\?[\d;]*c/.test(buffer)) {
        finish();
      }
    };

    const timer = setTimeout(finish, timeoutMs);

    try {
      stdin.setRawMode(true);
      stdin.resume();
      stdin.on('data', onData);
      // Send Kitty query + cell pixel size query (CSI 16t) + window pixel size (CSI 14t) + DA1 sentinel
      const probeSeq =
        wrapKittyEscape('i=31,s=1,v=1,a=q,t=d,f=24;AAAA', inTmux) +
        '\x1b[16t' +
        '\x1b[14t' +
        '\x1b[c';
      stdout.write(probeSeq);
    } catch {
      finish();
    }
  });
}

export function computeImageCellDimensions(
  naturalWidth: number,
  naturalHeight: number,
  maxCols: number,
  maxRows: number,
  cellSize: CellPixelSize,
): { cols: number; rows: number; pixelWidth: number; pixelHeight: number } {
  const safeNatW = Math.max(1, naturalWidth);
  const safeNatH = Math.max(1, naturalHeight);
  const maxPxW = Math.max(cellSize.cellWidthPx, maxCols * cellSize.cellWidthPx);
  const maxPxH = Math.max(cellSize.cellHeightPx, maxRows * cellSize.cellHeightPx);

  const scale = Math.min(maxPxW / safeNatW, maxPxH / safeNatH, 1);
  // Don't shrink small icons too weirdly, allow upscaling slightly only if very tiny? Keep natural <= max.
  const targetPxW = Math.max(cellSize.cellWidthPx, Math.round(safeNatW * scale));
  const targetPxH = Math.max(cellSize.cellHeightPx, Math.round(safeNatH * scale));

  const cols = Math.max(1, Math.min(maxCols, Math.ceil(targetPxW / cellSize.cellWidthPx)));
  const rows = Math.max(1, Math.min(maxRows, Math.ceil(targetPxH / cellSize.cellHeightPx)));

  return {
    cols,
    rows,
    pixelWidth: cols * cellSize.cellWidthPx,
    pixelHeight: rows * cellSize.cellHeightPx,
  };
}
