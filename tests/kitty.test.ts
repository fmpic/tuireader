import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { KittyImageCache } from '../src/graphics/image-cache.js';
import {
  computeImageCellDimensions,
  detectKittyEnvHint,
  encodeKittyClearPlacements,
  encodeKittyFreeAll,
  encodeKittyPlace,
  encodeKittyTransmitPng,
} from '../src/graphics/kitty.js';

describe('Kitty Graphics Protocol encoder & image cache', () => {
  it('chunks large base64 PNG payloads into 4096-byte Kitty APC frames', () => {
    const payload = 'A'.repeat(9000);
    const encoded = encodeKittyTransmitPng(42, payload, false);
    const frames = encoded.split('\x1b\\').filter(Boolean);

    expect(frames).toHaveLength(3);
    expect(frames[0]).toMatch(/^\x1b_Ga=t,f=100,i=42,q=2,m=1;A{4096}$/);
    expect(frames[1]).toMatch(/^\x1b_Gm=1;A{4096}$/);
    expect(frames[2]).toMatch(/^\x1b_Gm=0;A{808}$/);
  });

  it('encodes explicit cursor placement with vertical source-rectangle cropping', () => {
    const seq = encodeKittyPlace(
      {
        imageId: 101,
        placementId: 3,
        row: 2,
        col: 15,
        cols: 40,
        rows: 8,
        srcY: 60,
        srcH: 160,
      },
      false,
    );
    expect(seq).toBe('\x1b[2;15H\x1b_Ga=p,i=101,p=3,c=40,r=8,C=1,q=2,y=60,h=160\x1b\\');
  });

  it('wraps sequences in tmux DCS passthrough when inside tmux', () => {
    const seq = encodeKittyClearPlacements(true);
    expect(seq).toBe('\x1bPtmux;\x1b\x1b_Ga=d,d=a,q=2\x1b\x1b\\\x1b\\');

    const freeAll = encodeKittyFreeAll(false);
    expect(freeAll).toBe('\x1b_Ga=d,d=A,q=2\x1b\\');
  });

  it('detects Kitty/Ghostty/WezTerm terminal hints accurately', () => {
    expect(detectKittyEnvHint({ TERM: 'xterm-kitty' }).hintSupported).toBe(true);
    expect(detectKittyEnvHint({ TERM_PROGRAM: 'ghostty' }).hintSupported).toBe(true);
    expect(detectKittyEnvHint({ TERM_PROGRAM: 'WezTerm', TMUX: '/tmp/tmux' })).toEqual({
      hintSupported: true,
      inTmux: true,
    });
    expect(detectKittyEnvHint({ TERM: 'dumb' }).hintSupported).toBe(false);
  });

  it('preserves aspect ratio and caches transmitted PNGs via sharp', async () => {
    const dims = computeImageCellDimensions(800, 400, 40, 20, { cellWidthPx: 10, cellHeightPx: 20 });
    expect(dims.cols).toBe(40);
    expect(dims.rows).toBe(10); // 400px wide / 200px tall -> 40 cols x 10 rows

    const jpeg = await sharp({
      create: { width: 120, height: 60, channels: 3, background: { r: 10, g: 180, b: 90 } },
    })
      .jpeg()
      .toBuffer();

    const cache = new KittyImageCache(4);
    const first = await cache.prepare('book:img1', jpeg, 20, 10, { cellWidthPx: 10, cellHeightPx: 20 }, false);
    expect(first).not.toBeNull();
    expect(first!.transmitSequence).toContain('a=t,f=100,i=');

    // Second call hits cache and avoids retransmitting bytes
    const second = await cache.prepare('book:img1', jpeg, 20, 10, { cellWidthPx: 10, cellHeightPx: 20 }, false);
    expect(second).not.toBeNull();
    expect(second!.transmitSequence).toBe('');
    expect(second!.image.kittyImageId).toBe(first!.image.kittyImageId);
  });
});
