import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computePartialMd5, computePartialMd5FromBuffer } from '../src/sync/partial-md5.js';

const tempDirs: string[] = [];

async function makeTempFile(name: string, data: Buffer): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tuireader-md5-'));
  tempDirs.push(dir);
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, data);
  return filePath;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('computePartialMd5 (KOReader / BookOrbit algorithm)', () => {
  it('matches standard MD5 for files <= 1024 bytes', async () => {
    const data = Buffer.from('Hello BookOrbit & KOReader!', 'utf8');
    const file = await makeTempFile('small.bin', data);
    const expected = crypto.createHash('md5').update(data).digest('hex');

    expect(await computePartialMd5(file)).toBe(expected);
    expect(computePartialMd5FromBuffer(data)).toBe(expected);
  });

  it('samples exact 1KB blocks at offsets 0, 1024, 4096, 16384 matching BookOrbit file-hash.utils.ts', async () => {
    // 25 KB file with distinct byte patterns at each offset
    const data = Buffer.alloc(25 * 1024, 0xaa);
    data.fill(0x11, 0, 1024);
    data.fill(0x22, 1024, 2048);
    data.fill(0x33, 4096, 5120);
    data.fill(0x44, 16384, 17408);
    // Unsampled region (e.g. offset 8192) should not affect partial MD5
    const dataVariant = Buffer.from(data);
    dataVariant.fill(0xff, 8192, 9216);

    const expected = crypto
      .createHash('md5')
      .update(data.subarray(0, 1024))
      .update(data.subarray(1024, 2048))
      .update(data.subarray(4096, 5120))
      .update(data.subarray(16384, 17408))
      .digest('hex');

    const file1 = await makeTempFile('a.epub', data);
    const file2 = await makeTempFile('b.epub', dataVariant);

    expect(await computePartialMd5(file1)).toBe(expected);
    expect(await computePartialMd5(file2)).toBe(expected);
    expect(computePartialMd5FromBuffer(data)).toBe(expected);
  });

  it('handles empty files cleanly', async () => {
    const empty = Buffer.alloc(0);
    const file = await makeTempFile('empty.bin', empty);
    const expected = crypto.createHash('md5').update(empty).digest('hex');

    expect(await computePartialMd5(file)).toBe(expected);
    expect(computePartialMd5FromBuffer(empty)).toBe(expected);
  });
});
