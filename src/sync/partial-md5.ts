import crypto from 'node:crypto';
import fs from 'node:fs/promises';

const BASE = 1024;
const BLOCK_SIZE = 1024;

/**
 * Computes KOReader-compatible partial MD5 hash, byte-for-byte identical to
 * BookOrbit's server/src/common/utils/file-hash.utils.ts and KOReader's util.partialMD5.
 *
 * Reads up to 1024 bytes at offsets:
 *   i = -1 -> 0
 *   i =  0 -> 1024       (1 KiB)
 *   i =  1 -> 4096       (4 KiB)
 *   i =  2 -> 16384      (16 KiB)
 *   ...
 *   i = 10 -> 1073741824 (1 GiB)
 */
export async function computePartialMd5(filePath: string): Promise<string> {
  const fh = await fs.open(filePath, 'r');
  try {
    const { size } = await fh.stat();
    const hash = crypto.createHash('md5');
    const buf = Buffer.allocUnsafe(BLOCK_SIZE);

    for (let i = -1; i <= 10; i++) {
      const position = i === -1 ? 0 : BASE * 4 ** i;
      if (position >= size) break;
      const { bytesRead } = await fh.read(buf, 0, BLOCK_SIZE, position);
      if (bytesRead > 0) {
        hash.update(buf.subarray(0, bytesRead));
      }
    }

    return hash.digest('hex');
  } finally {
    await fh.close();
  }
}

export function computePartialMd5FromBuffer(data: Buffer): string {
  const hash = crypto.createHash('md5');
  const size = data.length;

  for (let i = -1; i <= 10; i++) {
    const position = i === -1 ? 0 : BASE * 4 ** i;
    if (position >= size) break;
    const end = Math.min(size, position + BLOCK_SIZE);
    if (end > position) {
      hash.update(data.subarray(position, end));
    }
  }

  return hash.digest('hex');
}
