import type { KittyCapabilities } from '../../graphics/kitty.js';
import { encodeKittyPlace } from '../../graphics/kitty.js';
import type { KittyImageCache } from '../../graphics/image-cache.js';
import type { ImageResource } from '../../formats/types.js';
import { ANSI, moveTo, padRightWidth, padCenterWidth } from '../ansi.js';
import type { KeyEvent } from '../terminal.js';

export interface ChapterImageRef {
  imageId: string;
  alt: string;
}

export interface ImageModalState {
  images: ChapterImageRef[];
  currentIndex: number;
  loading: boolean;
  error?: string;
}

export function handleImageModalKey(
  state: ImageModalState,
  key: KeyEvent,
): { action: 'none' } | { action: 'close' } | { action: 'changed' } {
  if (key.name === 'escape' || key.name === 'q' || key.name === 'i') {
    return { action: 'close' };
  }
  if (state.images.length <= 1) return { action: 'none' };

  if (key.name === 'l' || key.name === 'right' || key.name === 'n' || key.name === 'space') {
    state.currentIndex = (state.currentIndex + 1) % state.images.length;
    return { action: 'changed' };
  }
  if (key.name === 'h' || key.name === 'left' || key.name === 'p') {
    state.currentIndex = (state.currentIndex - 1 + state.images.length) % state.images.length;
    return { action: 'changed' };
  }
  return { action: 'none' };
}

export async function renderImageModal(
  state: ImageModalState,
  rows: number,
  cols: number,
  getImage: (imageId: string) => Promise<ImageResource | null>,
  cache: KittyImageCache,
  kitty: KittyCapabilities,
  bookKey: string,
): Promise<{ textFrame: string; kittySequences: string }> {
  const ref = state.images[state.currentIndex];
  const headerText = ref
    ? ` 图片预览 (${state.currentIndex + 1}/${state.images.length}) — ${ref.alt || ref.imageId}`
    : ' 图片预览';
  const footerText =
    state.images.length > 1
      ? ' h/l 切换图片 · Esc / i 关闭全屏预览 '
      : ' Esc / i 关闭全屏预览 ';

  const lines: string[] = [];
  lines.push(ANSI.bgHeader + ANSI.bold + ANSI.fgBrightCyan + padRightWidth(headerText, cols) + ANSI.reset);

  const viewRows = Math.max(4, rows - 2);
  let kittySequences = '';
  let centerMessage = '';

  if (!ref) {
    centerMessage = '当前章节没有可预览的图片';
  } else if (!kitty.supported) {
    centerMessage = `当前终端不支持 Kitty Graphics Protocol (${ref.alt || ref.imageId})`;
  } else {
    const resource = await getImage(ref.imageId);
    if (!resource) {
      centerMessage = `无法加载图片资源: ${ref.imageId}`;
    } else {
      const maxImgCols = Math.max(10, cols - 4);
      const maxImgRows = Math.max(4, viewRows - 2);
      const prepared = await cache.prepare(
        `${bookKey}:full:${ref.imageId}`,
        resource.data,
        maxImgCols,
        maxImgRows,
        kitty.cellSize,
        kitty.inTmux,
      );
      if (!prepared) {
        centerMessage = `图片解码失败: ${ref.imageId}`;
      } else {
        const { image, transmitSequence } = prepared;
        const placeRow = 2 + Math.floor((viewRows - image.rows) / 2);
        const placeCol = 1 + Math.floor((cols - image.cols) / 2);
        kittySequences =
          transmitSequence +
          encodeKittyPlace(
            {
              imageId: image.kittyImageId,
              placementId: 9001,
              row: placeRow,
              col: placeCol,
              cols: image.cols,
              rows: image.rows,
            },
            kitty.inTmux,
          );
      }
    }
  }

  for (let r = 0; r < viewRows; r++) {
    if (centerMessage && r === Math.floor(viewRows / 2)) {
      lines.push(ANSI.dim + padCenterWidth(centerMessage, cols) + ANSI.reset);
    } else {
      lines.push(' '.repeat(cols));
    }
  }

  lines.push(ANSI.bgHeader + ANSI.dim + padCenterWidth(footerText, cols) + ANSI.reset);

  const textFrame = lines.map((line, idx) => moveTo(idx + 1, 1) + line).join('');
  return { textFrame, kittySequences };
}
