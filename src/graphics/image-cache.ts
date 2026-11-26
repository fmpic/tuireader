import sharp from 'sharp';
import {
  computeImageCellDimensions,
  encodeKittyFreeImage,
  encodeKittyTransmitPng,
  type CellPixelSize,
} from './kitty.js';

export interface PreparedKittyImage {
  cacheKey: string;
  kittyImageId: number;
  pngBase64: string;
  cols: number;
  rows: number;
  pixelWidth: number;
  pixelHeight: number;
  naturalWidth: number;
  naturalHeight: number;
  transmitted: boolean;
}

export interface ImageDimensions {
  width: number;
  height: number;
}

export class KittyImageCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, PreparedKittyImage>();
  private readonly dimCache = new Map<string, ImageDimensions>();
  private nextImageId = 100;

  constructor(maxEntries = 32) {
    this.maxEntries = maxEntries;
  }

  async inspectDimensions(key: string, rawBuffer: Buffer): Promise<ImageDimensions | null> {
    const cached = this.dimCache.get(key);
    if (cached) return cached;
    try {
      const meta = await sharp(rawBuffer).metadata();
      if (!meta.width || !meta.height) return null;
      const dims = { width: meta.width, height: meta.height };
      this.dimCache.set(key, dims);
      return dims;
    } catch {
      return null;
    }
  }

  async prepare(
    imageKey: string,
    rawBuffer: Buffer,
    maxCols: number,
    maxRows: number,
    cellSize: CellPixelSize,
    inTmux: boolean,
  ): Promise<{ image: PreparedKittyImage; transmitSequence: string } | null> {
    const cacheKey = `${imageKey}@${maxCols}x${maxRows}:${cellSize.cellWidthPx}x${cellSize.cellHeightPx}`;
    const existing = this.entries.get(cacheKey);
    if (existing) {
      // Refresh LRU order
      this.entries.delete(cacheKey);
      this.entries.set(cacheKey, existing);
      if (!existing.transmitted) {
        existing.transmitted = true;
        return {
          image: existing,
          transmitSequence: encodeKittyTransmitPng(existing.kittyImageId, existing.pngBase64, inTmux),
        };
      }
      return { image: existing, transmitSequence: '' };
    }

    try {
      const meta = await sharp(rawBuffer).metadata();
      const naturalWidth = meta.width || 400;
      const naturalHeight = meta.height || 400;
      this.dimCache.set(imageKey, { width: naturalWidth, height: naturalHeight });

      const fitted = computeImageCellDimensions(
        naturalWidth,
        naturalHeight,
        maxCols,
        maxRows,
        cellSize,
      );

      // Resize with transparent background padding to exact cell pixel box so Kitty's
      // source-rectangle clipping (y, h) aligns 1:1 with terminal rows.
      const pngBuffer = await sharp(rawBuffer)
        .resize({
          width: fitted.pixelWidth,
          height: fitted.pixelHeight,
          fit: 'contain',
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        })
        .png({ compressionLevel: 6 })
        .toBuffer();

      const pngBase64 = pngBuffer.toString('base64');
      const kittyImageId = this.nextImageId++;

      let evictionSeq = '';
      while (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (!oldestKey) break;
        const oldest = this.entries.get(oldestKey);
        this.entries.delete(oldestKey);
        if (oldest?.transmitted) {
          evictionSeq += encodeKittyFreeImage(oldest.kittyImageId, inTmux);
        }
      }

      const prepared: PreparedKittyImage = {
        cacheKey,
        kittyImageId,
        pngBase64,
        cols: fitted.cols,
        rows: fitted.rows,
        pixelWidth: fitted.pixelWidth,
        pixelHeight: fitted.pixelHeight,
        naturalWidth,
        naturalHeight,
        transmitted: true,
      };
      this.entries.set(cacheKey, prepared);

      const transmitSequence =
        evictionSeq + encodeKittyTransmitPng(prepared.kittyImageId, prepared.pngBase64, inTmux);
      return { image: prepared, transmitSequence };
    } catch {
      return null;
    }
  }

  invalidateTerminalState(): void {
    for (const entry of this.entries.values()) {
      entry.transmitted = false;
    }
  }

  clear(): void {
    this.entries.clear();
    this.dimCache.clear();
  }
}
