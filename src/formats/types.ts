export type BookFormat = 'epub' | 'mobi';

export interface BookMetadata {
  title: string;
  authors: string[];
  language?: string;
  description?: string;
  publisher?: string;
  coverImageId?: string;
}

export interface TocItem {
  label: string;
  chapterIndex: number;
  anchor?: string;
  depth: number;
}

export interface TextSpan {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  underline?: boolean;
}

export type BlockNode =
  | { type: 'heading'; level: number; text: string; anchor?: string }
  | { type: 'paragraph'; spans: TextSpan[]; anchor?: string }
  | { type: 'blockquote'; blocks: BlockNode[]; anchor?: string }
  | { type: 'list_item'; bullet: string; spans: TextSpan[]; depth: number; anchor?: string }
  | { type: 'code'; lines: string[]; anchor?: string }
  | { type: 'hr' }
  | { type: 'image'; imageId: string; alt: string; anchor?: string };

export interface BookChapter {
  index: number;
  id: string;
  href: string;
  title: string;
  blocks: BlockNode[];
  charCount: number;
  charOffsetStart: number;
  rawHtml?: string;
}

export interface ImageResource {
  id: string;
  mimeType: string;
  data: Buffer;
}

export interface ParsedBook {
  filePath: string;
  format: BookFormat;
  partialMd5: string;
  metadata: BookMetadata;
  chapters: BookChapter[];
  toc: TocItem[];
  totalChars: number;
  getImage(imageId: string): Promise<ImageResource | null>;
  close(): void;
}

export function countSpansChars(spans: TextSpan[]): number {
  let count = 0;
  for (const span of spans) {
    count += span.text.length;
  }
  return count;
}

export function countBlocksChars(blocks: BlockNode[]): number {
  let count = 0;
  for (const block of blocks) {
    switch (block.type) {
      case 'heading':
        count += Math.max(1, block.text.length);
        break;
      case 'paragraph':
      case 'list_item':
        count += Math.max(1, countSpansChars(block.spans));
        break;
      case 'blockquote':
        count += Math.max(1, countBlocksChars(block.blocks));
        break;
      case 'code':
        count += Math.max(1, block.lines.reduce((acc, l) => acc + l.length + 1, 0));
        break;
      case 'image':
        count += 120; // Give images a small progress weight so cover/image chapters are non-zero.
        break;
      case 'hr':
        count += 4;
        break;
    }
  }
  return Math.max(1, count);
}
