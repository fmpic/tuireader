import stringWidth from 'string-width';
import { describe, expect, it } from 'vitest';
import type { BookChapter } from '../src/formats/types.js';
import {
  bookPositionToPercentage,
  extractChapterRangeText,
  findLineIndexForCharOffset,
  layoutChapter,
  percentageToBookPosition,
  wrapStyledSpans,
} from '../src/reader/layout.js';

describe('Layout & CJK reflow engine', () => {
  it('wraps mixed CJK and English lines within target display width', () => {
    const lines = wrapStyledSpans(
      [{ text: '这是一个用于验证终端阅读器中英文混合换行宽度的段落，包含 supercalifragilistic 和普通单词。' }],
      24,
    );
    expect(lines.length).toBeGreaterThan(2);
    for (const l of lines) {
      expect(stringWidth(l.plainText)).toBeLessThanOrEqual(24);
    }
    // Should not start a continuation line with Chinese comma/period
    for (let i = 1; i < lines.length; i++) {
      expect(lines[i]!.plainText[0]).not.toMatch(/[，。！？]/);
    }
  });

  it('reserves inline image_slot rows when showImages is true and falls back when false', () => {
    const chapter: BookChapter = {
      index: 0,
      id: 'ch0',
      href: 'ch0.xhtml',
      title: 'Test',
      charCount: 200,
      charOffsetStart: 0,
      blocks: [
        { type: 'heading', level: 1, text: '标题', anchor: 'top' },
        { type: 'image', imageId: 'img1', alt: '插图' },
        { type: 'paragraph', spans: [{ text: '后续正文内容。' }], anchor: 'after' },
      ],
    };

    const dims = new Map([['img1', { width: 400, height: 300 }]]);
    const withImg = layoutChapter(chapter, {
      width: 60,
      maxImageRows: 15,
      cellSize: { cellWidthPx: 10, cellHeightPx: 20 },
      showImages: true,
      imageDimensions: dims,
    });

    const slots = withImg.lines.filter((l) => l.kind === 'image_slot');
    expect(slots.length).toBe(15);
    expect(withImg.images).toHaveLength(1);
    expect(withImg.anchors.has('top')).toBe(true);
    expect(withImg.anchors.has('after')).toBe(true);

    const withoutImg = layoutChapter(chapter, {
      width: 60,
      maxImageRows: 15,
      cellSize: { cellWidthPx: 10, cellHeightPx: 20 },
      showImages: false,
      imageDimensions: dims,
    });
    expect(withoutImg.lines.some((l) => l.kind === 'image_slot')).toBe(false);
    expect(withoutImg.lines.some((l) => l.kind === 'text' && l.plainText.includes('图片: 插图'))).toBe(true);
  });

  it('maps percentage <-> book position accurately across multiple chapters', () => {
    const chapters: BookChapter[] = [
      { index: 0, id: '0', href: '0', title: 'Ch1', blocks: [], charCount: 1000, charOffsetStart: 0 },
      { index: 1, id: '1', href: '1', title: 'Ch2', blocks: [], charCount: 2000, charOffsetStart: 1000 },
      { index: 2, id: '2', href: '2', title: 'Ch3', blocks: [], charCount: 1000, charOffsetStart: 3000 },
    ];
    const total = 4000;

    const pos = percentageToBookPosition(chapters, total, 0.5);
    expect(pos).toEqual({ chapterIndex: 1, charOffset: 1000 });

    const roundTrip = bookPositionToPercentage(chapters, total, pos.chapterIndex, pos.charOffset);
    expect(roundTrip).toBeCloseTo(0.5, 4);

    const layout = layoutChapter(
      {
        ...chapters[0]!,
        blocks: [
          { type: 'paragraph', spans: [{ text: 'First paragraph here' }] },
          { type: 'paragraph', spans: [{ text: 'Second paragraph here' }] },
        ],
      },
      {
        width: 40,
        maxImageRows: 10,
        cellSize: { cellWidthPx: 10, cellHeightPx: 20 },
        showImages: false,
        imageDimensions: new Map(),
      },
    );
    expect(findLineIndexForCharOffset(layout, 25)).toBeGreaterThan(0);
  });

  it('preserves exact character offsets across line wraps and width changes for highlights', () => {
    const chapter: BookChapter = {
      index: 0,
      id: 'ch0',
      href: 'ch0.xhtml',
      title: '测试章',
      charCount: 200,
      charOffsetStart: 0,
      blocks: [
        { type: 'heading', level: 1, text: '第一章' },
        {
          type: 'paragraph',
          spans: [{ text: '人生如逆旅，我亦是行人。Hello world from terminal reader.' }],
        },
      ],
    };

    const narrow = layoutChapter(chapter, {
      width: 26,
      maxImageRows: 10,
      cellSize: { cellWidthPx: 10, cellHeightPx: 20 },
      showImages: false,
      imageDimensions: new Map(),
    });
    const wide = layoutChapter(chapter, {
      width: 72,
      maxImageRows: 10,
      cellSize: { cellWidthPx: 10, cellHeightPx: 20 },
      showImages: false,
      imageDimensions: new Map(),
    });

    // Heading "第一章" occupies [0..3), so paragraph starts at offset 3.
    // Highlighting "我亦是行人。Hello world" across wrapped lines should yield identical text on both widths!
    const target = '我亦是行人。Hello world';
    const fullPara = '人生如逆旅，我亦是行人。Hello world from terminal reader.';
    const startOffset = 3 + fullPara.indexOf(target);
    const endOffset = startOffset + target.length;

    expect(extractChapterRangeText(narrow, startOffset, endOffset)).toBe(target);
    expect(extractChapterRangeText(wide, startOffset, endOffset)).toBe(target);
  });
});
