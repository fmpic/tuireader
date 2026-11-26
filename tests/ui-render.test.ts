import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import type { ParsedBook } from '../src/formats/types.js';
import { KittyImageCache } from '../src/graphics/image-cache.js';
import type { KittyCapabilities } from '../src/graphics/kitty.js';
import { extractChapterRangeText } from '../src/reader/layout.js';
import { createDefaultConfig } from '../src/storage/config-store.js';
import { StateStore } from '../src/storage/state-store.js';
import { ANSI } from '../src/ui/ansi.js';
import { renderHelpModal } from '../src/ui/modals/help-modal.js';
import {
  createHighlightsModal,
  handleHighlightsModalKey,
  renderHighlightsModal,
} from '../src/ui/modals/highlights-modal.js';
import { renderImageModal } from '../src/ui/modals/image-modal.js';
import {
  createNoteModal,
  handleNoteModalKey,
  renderNoteModal,
} from '../src/ui/modals/note-modal.js';
import { createSettingsModal, handleSettingsModalKey, renderSettingsModal } from '../src/ui/modals/settings-modal.js';
import { handleSyncModalKey, renderSyncModal, type SyncModalState } from '../src/ui/modals/sync-modal.js';
import { createTocModal, handleTocModalKey, renderTocModal } from '../src/ui/modals/toc-modal.js';
import { parseKeySequence } from '../src/ui/terminal.js';
import { createCatalogViewState, renderCatalogView } from '../src/ui/views/catalog-view.js';
import { createLibraryViewState, renderLibraryView } from '../src/ui/views/library-view.js';
import {
  createReaderViewState,
  enterReaderVisualMode,
  handleReaderNavigationKey,
  handleReaderVisualKey,
  renderReaderView,
} from '../src/ui/views/reader-view.js';

const MOCK_KITTY: KittyCapabilities = {
  supported: true,
  inTmux: false,
  cellSize: { cellWidthPx: 10, cellHeightPx: 20 },
};

describe('TUI views, modals, key parser, and Kitty inline scrolling crop', () => {
  it('parses arrow keys, Ctrl shortcuts, UTF-8 Chinese input, and PageUp/Down', () => {
    const events = parseKeySequence('\x1b[A\x1b[6~\x13中');
    expect(events.map((e) => ({ name: e.name, ctrl: e.ctrl, char: e.char }))).toEqual([
      { name: 'up', ctrl: false, char: undefined },
      { name: 'pagedown', ctrl: false, char: undefined },
      { name: 's', ctrl: true, char: undefined },
      { name: '中', ctrl: false, char: '中' },
    ]);
  });

  it('renders reader view with Kitty inline image and crops vertically when scrolled', async () => {
    const imgBuf = await sharp({
      create: { width: 200, height: 200, channels: 4, background: { r: 30, g: 140, b: 240, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const book: ParsedBook = {
      filePath: '/tmp/test.epub',
      format: 'epub',
      partialMd5: 'a'.repeat(32),
      metadata: { title: '图文测试', authors: ['作者'] },
      toc: [{ label: '第一章', chapterIndex: 0, depth: 0 }],
      totalChars: 300,
      chapters: [
        {
          index: 0,
          id: 'c0',
          href: 'c0.xhtml',
          title: '第一章',
          charCount: 300,
          charOffsetStart: 0,
          blocks: [
            { type: 'heading', level: 1, text: '第一章' },
            { type: 'image', imageId: 'img1', alt: '插图' },
            { type: 'paragraph', spans: [{ text: '正文内容测试段落。'.repeat(10) }] },
          ],
        },
      ],
      async getImage(id) {
        return id === 'img1' ? { id, mimeType: 'image/png', data: imgBuf } : null;
      },
      close() {},
    };

    const cache = new KittyImageCache(8);
    const reader = createReaderViewState(book, 0, 70, true);

    // Top of chapter: image fully visible -> transmits + places without vertical crop
    const frameTop = await renderReaderView(reader, 24, 90, '', cache, MOCK_KITTY, false);
    expect(frameTop.textFrame).toContain('图文测试');
    expect(frameTop.kittySequences).toContain('a=t,f=100');
    expect(frameTop.kittySequences).toContain('a=p,i=');

    // Scroll partially into the image slot -> emits Kitty source-rectangle crop (y=...)
    const firstSlotIdx = reader.layout!.lines.findIndex((l) => l.kind === 'image_slot');
    expect(firstSlotIdx).toBeGreaterThanOrEqual(0);
    reader.scrollTop = firstSlotIdx + 2;

    const frameScrolled = await renderReaderView(reader, 24, 90, '', cache, MOCK_KITTY, false);
    expect(frameScrolled.kittySequences).not.toContain('a=t,f=100'); // cached on terminal!
    expect(frameScrolled.kittySequences).toContain('y=40'); // 2 rows * 20px

    // Fullscreen image modal
    const modalFrame = await renderImageModal(
      { images: [{ imageId: 'img1', alt: '插图' }], currentIndex: 0, loading: false },
      24,
      90,
      (id) => book.getImage(id),
      cache,
      MOCK_KITTY,
      book.partialMd5,
    );
    expect(modalFrame.textFrame).toContain('图片预览 (1/1)');
    expect(modalFrame.kittySequences).toContain('a=p,i=');
  });

  it('renders library, catalog, TOC, sync, settings, and help views cleanly', async () => {
    const cache = new KittyImageCache(4);
    const lib = createLibraryViewState([
      {
        partialMd5: 'b'.repeat(32),
        filePath: '/tmp/demo.epub',
        format: 'epub',
        title: '三体',
        authors: ['刘慈欣'],
        progress: { chapterIndex: 1, charOffset: 100, percentage: 0.35, updatedAt: 1700000000 },
        addedAt: 1700000000,
      },
    ]);
    const libFrame = await renderLibraryView(lib, 24, 100, true, '', cache, MOCK_KITTY, true, false);
    expect(libFrame.textFrame).toContain('本地书架');
    expect(libFrame.textFrame).toContain('三体');

    const cat = createCatalogViewState();
    cat.items = [
      {
        id: 1,
        title: '银河帝国',
        authors: ['阿西莫夫'],
        seriesId: null,
        seriesName: null,
        seriesIndex: null,
        progressPercentage: 12,
        lastReadAt: null,
        readStatus: 'reading',
        formats: ['epub', 'mobi'],
        hasCover: false,
        thumbnailUrl: null,
        detailUrl: '/detail/1',
        addedAt: '2026-01-01',
        updatedAt: '2026-01-01',
      },
    ];
    cat.total = 1;
    const catFrame = await renderCatalogView(cat, 24, 100, () => false, '', cache, MOCK_KITTY, true, false);
    expect(catFrame.textFrame).toContain('BookOrbit 远端书单');
    expect(catFrame.textFrame).toContain('银河帝国');

    const toc = createTocModal(
      [
        { label: '第一章', chapterIndex: 0, depth: 0 },
        { label: '第二章', chapterIndex: 1, depth: 0 },
      ],
      0,
    );
    // Test Vim G / gg / l selection in TOC modal
    handleTocModalKey(toc, { name: 'G', ctrl: false, meta: false, shift: true, raw: 'G' }, 10);
    expect(toc.selectedIndex).toBe(1);
    handleTocModalKey(toc, { name: 'g', ctrl: false, meta: false, shift: false, raw: 'g' }, 10);
    handleTocModalKey(toc, { name: 'g', ctrl: false, meta: false, shift: false, raw: 'g' }, 10);
    expect(toc.selectedIndex).toBe(0);
    expect(handleTocModalKey(toc, { name: 'l', ctrl: false, meta: false, shift: false, raw: 'l' }, 10)).toMatchObject({
      action: 'select',
    });
    expect(renderTocModal(toc, 24, 80, 0)).toContain('目录');

    const syncState: SyncModalState = {
      phase: {
        kind: 'conflict',
        bookTitle: '三体',
        localPercentage: 0.2,
        localUpdatedAt: 1700000000,
        remote: { document: 'b'.repeat(32), percentage: 0.55, device: 'KOReader', timestamp: 1700000500 },
        remoteIsAhead: true,
        remoteIsNewer: true,
        selectedOption: 0,
      },
    };
    expect(renderSyncModal(syncState, 24, 80)).toContain('同步进度冲突');
    // Vim j/k toggles conflict choice, Enter confirms, J jumps directly
    expect(handleSyncModalKey(syncState, { name: 'j', ctrl: false, meta: false, shift: false, raw: 'j' }).action).toBe(
      'none',
    );
    expect(
      handleSyncModalKey(syncState, { name: 'enter', ctrl: false, meta: false, shift: false, raw: '\r' }).action,
    ).toBe('push_local');
    expect(handleSyncModalKey(syncState, { name: 'J', ctrl: false, meta: false, shift: true, raw: 'J' }).action).toBe(
      'jump_remote',
    );

    const settings = createSettingsModal(createDefaultConfig());
    handleSettingsModalKey(settings, { name: 'h', char: 'h', ctrl: false, meta: false, shift: false, raw: 'h' });
    expect(settings.fields[0]!.value).toBe('h');
    expect(renderSettingsModal(settings, 24, 80)).toContain('BookOrbit 同步设置');

    expect(renderHelpModal('reader', 24, 80)).toContain('快捷键帮助');
  });

  it('stops at chapter end/start with toast on j/k/page scroll and only switches chapters via h/l', async () => {
    const book: ParsedBook = {
      filePath: '/tmp/multi-chapter.epub',
      format: 'epub',
      partialMd5: 'c'.repeat(32),
      metadata: { title: '多章测试', authors: ['作者'] },
      toc: [
        { label: '第一章', chapterIndex: 0, depth: 0 },
        { label: '第二章', chapterIndex: 1, depth: 0 },
      ],
      totalChars: 1200,
      chapters: [
        {
          index: 0,
          id: 'c0',
          href: 'c0.xhtml',
          title: '第一章',
          charCount: 600,
          charOffsetStart: 0,
          blocks: Array.from({ length: 12 }, (_, idx) => ({
            type: 'paragraph' as const,
            spans: [{ text: `第一章第 ${idx + 1} 段内容，用于测试滚动到底部不自动翻章。` }],
          })),
        },
        {
          index: 1,
          id: 'c1',
          href: 'c1.xhtml',
          title: '第二章',
          charCount: 600,
          charOffsetStart: 600,
          blocks: Array.from({ length: 12 }, (_, idx) => ({
            type: 'paragraph' as const,
            spans: [{ text: `第二章第 ${idx + 1} 段内容，用于测试 h/l 切换上下章节。` }],
          })),
        },
      ],
      async getImage() {
        return null;
      },
      close() {},
    };

    const cache = new KittyImageCache(4);
    const reader = createReaderViewState(book, 0, 60, false);
    const rows = 14;
    const cols = 80;

    const keyOf = (seq: string) => parseKeySequence(seq)[0]!;

    // Jump to end of chapter 0 with G
    const jumpEnd = await handleReaderNavigationKey(reader, keyOf('G'), rows, cols, cache, MOCK_KITTY);
    expect(jumpEnd).toMatchObject({ progressChanged: true, clearToast: true });
    const endScrollTop = reader.scrollTop;
    expect(endScrollTop).toBeGreaterThan(0);

    // Pressing j (and C-d / Space / Down) at chapter end stays in chapter 0 and returns end-of-chapter toast
    for (const seq of ['j', '\x04', ' ', '\x1b[B']) {
      const res = await handleReaderNavigationKey(reader, keyOf(seq), rows, cols, cache, MOCK_KITTY);
      expect(reader.chapterIndex).toBe(0);
      expect(reader.scrollTop).toBe(endScrollTop);
      expect(res?.progressChanged).toBe(false);
      expect(res?.toast).toContain('已到达本章末尾');
    }

    // Status bar displays the end-of-chapter prompt
    const endFrame = await renderReaderView(
      reader,
      rows,
      cols,
      '已到达本章末尾，请按 h/l 切换上下章节',
      cache,
      MOCK_KITTY,
      false,
    );
    expect(endFrame.textFrame).toContain('已到达本章末尾，请按 h/l 切换上下章节');

    // Non-h/l keys (right arrow / ] / left arrow / [) do not switch chapters
    for (const seq of ['\x1b[C', ']', '\x1b[D', '[']) {
      const res = await handleReaderNavigationKey(reader, keyOf(seq), rows, cols, cache, MOCK_KITTY);
      expect(res).toBeNull();
      expect(reader.chapterIndex).toBe(0);
    }

    // Pressing l switches to chapter 1 at scrollTop 0
    const nextCh = await handleReaderNavigationKey(reader, keyOf('l'), rows, cols, cache, MOCK_KITTY);
    expect(nextCh).toMatchObject({ progressChanged: true, clearToast: true });
    expect(reader.chapterIndex).toBe(1);
    expect(reader.scrollTop).toBe(0);

    // Pressing k (and C-u / Up) at top of chapter 1 does NOT auto-jump back to chapter 0
    for (const seq of ['k', '\x15', '\x1b[A']) {
      const res = await handleReaderNavigationKey(reader, keyOf(seq), rows, cols, cache, MOCK_KITTY);
      expect(reader.chapterIndex).toBe(1);
      expect(reader.scrollTop).toBe(0);
      expect(res?.progressChanged).toBe(false);
      expect(res?.toast).toContain('已到达本章开头');
    }

    // Pressing l on the last chapter warns it's already the last chapter
    const lastChWarn = await handleReaderNavigationKey(reader, keyOf('l'), rows, cols, cache, MOCK_KITTY);
    expect(reader.chapterIndex).toBe(1);
    expect(lastChWarn).toEqual({ progressChanged: false, toast: '已是最后一章' });

    // Pressing j at the bottom of the last chapter also prompts end of chapter without changing chapter
    await handleReaderNavigationKey(reader, keyOf('G'), rows, cols, cache, MOCK_KITTY);
    const lastChBottom = await handleReaderNavigationKey(reader, keyOf('j'), rows, cols, cache, MOCK_KITTY);
    expect(reader.chapterIndex).toBe(1);
    expect(lastChBottom).toEqual({
      progressChanged: false,
      toast: '已到达本章末尾（已是最后一章）',
    });

    // Pressing h switches back to the end of chapter 0, and pressing h again warns it's the first chapter
    const prevCh = await handleReaderNavigationKey(reader, keyOf('h'), rows, cols, cache, MOCK_KITTY);
    expect(prevCh).toMatchObject({ progressChanged: true, clearToast: true });
    expect(reader.chapterIndex).toBe(0);
    expect(reader.scrollTop).toBe(endScrollTop);

    const firstChWarn = await handleReaderNavigationKey(reader, keyOf('h'), rows, cols, cache, MOCK_KITTY);
    expect(firstChWarn).toEqual({ progressChanged: false, toast: '已是第一章' });
  });

  it('supports Vim visual selection highlighting, persistent storage, reflow rendering, and highlights modal jump/delete', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuireader-hl-test-'));
    const stateFile = path.join(tmpDir, 'state.json');
    const store = new StateStore(stateFile);

    const bookHash = 'd'.repeat(32);
    store.upsertBook({
      partialMd5: bookHash,
      filePath: '/tmp/hl-book.epub',
      format: 'epub',
      title: '划线测试书',
      authors: ['苏轼'],
      progress: { chapterIndex: 0, charOffset: 0, percentage: 0, updatedAt: 1700000000 },
      addedAt: 1700000000,
    });

    const book: ParsedBook = {
      filePath: '/tmp/hl-book.epub',
      format: 'epub',
      partialMd5: bookHash,
      metadata: { title: '划线测试书', authors: ['苏轼'] },
      toc: [
        { label: '第一章 临江仙', chapterIndex: 0, depth: 0 },
        { label: '第二章 定风波', chapterIndex: 1, depth: 0 },
      ],
      totalChars: 200,
      chapters: [
        {
          index: 0,
          id: 'c0',
          href: 'c0.xhtml',
          title: '第一章 临江仙',
          charCount: 100,
          charOffsetStart: 0,
          blocks: [
            { type: 'heading', level: 1, text: '第一章 临江仙' },
            { type: 'paragraph', spans: [{ text: '夜饮东坡醒复醉，归来仿佛三更。长恨此身非我有，何时忘却营营。' }] },
          ],
        },
        {
          index: 1,
          id: 'c1',
          href: 'c1.xhtml',
          title: '第二章 定风波',
          charCount: 100,
          charOffsetStart: 100,
          blocks: [
            { type: 'heading', level: 1, text: '第二章 定风波' },
            { type: 'paragraph', spans: [{ text: '莫听穿林打叶声，何妨吟啸且徐行。一蓑烟雨任平生。' }] },
          ],
        },
      ],
      async getImage() {
        return null;
      },
      close() {},
    };

    const cache = new KittyImageCache(4);
    const reader = createReaderViewState(book, 0, 60, false);
    const rows = 18;
    const cols = 80;
    const keyOf = (seq: string) => parseKeySequence(seq)[0]!;

    // Empty highlights modal renders clean empty prompt
    const emptyModal = createHighlightsModal([], book.chapters, 0, 0);
    expect(renderHighlightsModal(emptyModal, rows, cols, 0)).toContain('当前书籍暂无划线记录');

    // 1. Press v to enter cursor mode
    const enterRes = await enterReaderVisualMode(reader, rows, cols, cache, MOCK_KITTY);
    expect(enterRes.ok).toBe(true);
    expect(reader.visual).not.toBeNull();
    expect(reader.visual!.anchor).toBeNull();

    const cursorFrame = await renderReaderView(reader, rows, cols, '', cache, MOCK_KITTY, false);
    expect(cursorFrame.textFrame).toContain('-- 光标模式 --');
    expect(cursorFrame.textFrame).toContain(ANSI.inverse);

    // 2. Move down to paragraph line (`j`), press `v` to start visual selection, move right 6 chars (`l` x 6) to select "夜饮东坡醒复醉", press Enter
    await handleReaderVisualKey(reader, keyOf('j'), rows, cols, cache, MOCK_KITTY);
    await handleReaderVisualKey(reader, keyOf('v'), rows, cols, cache, MOCK_KITTY);
    expect(reader.visual!.anchor).not.toBeNull();

    for (let i = 0; i < 6; i++) {
      await handleReaderVisualKey(reader, keyOf('l'), rows, cols, cache, MOCK_KITTY);
    }

    const selFrame = await renderReaderView(reader, rows, cols, '', cache, MOCK_KITTY, false);
    expect(selFrame.textFrame).toContain('-- 选区划线 --');
    expect(selFrame.textFrame).toContain(ANSI.bgVisualSelect);

    const confirmRes = await handleReaderVisualKey(reader, keyOf('\r'), rows, cols, cache, MOCK_KITTY);
    expect(confirmRes).toMatchObject({
      kind: 'create_highlight',
      text: '夜饮东坡醒复醉',
    });
    expect(reader.visual).toBeNull();

    if (confirmRes.kind === 'create_highlight') {
      store.saveHighlight(
        bookHash,
        {
          chapterIndex: 0,
          chapterTitle: book.chapters[0]!.title,
          startOffset: confirmRes.startOffset,
          endOffset: confirmRes.endOffset,
          text: confirmRes.text,
        },
        (s, e) => extractChapterRangeText(reader.layout!, s, e),
      );
    }

    // Add a second highlight in chapter 1 as well
    store.saveHighlight(bookHash, {
      chapterIndex: 1,
      chapterTitle: book.chapters[1]!.title,
      startOffset: 24,
      endOffset: 31,
      text: '一蓑烟雨任平生',
    });

    // Verify upsertBook preserves existing highlights on reload
    store.upsertBook({
      partialMd5: bookHash,
      filePath: '/tmp/hl-book.epub',
      format: 'epub',
      title: '划线测试书',
      authors: ['苏轼'],
      progress: { chapterIndex: 0, charOffset: 0, percentage: 0.1, updatedAt: 1700000100 },
      addedAt: 1700000000,
    });
    const persisted = new StateStore(stateFile).listHighlights(bookHash);
    expect(persisted).toHaveLength(2);
    expect(persisted[0]!.text).toBe('夜饮东坡醒复醉');
    expect(persisted[1]!.text).toBe('一蓑烟雨任平生');

    // 3. Render reader with narrower maxWidth (reflow) and verify highlight ANSI styling remains intact
    reader.highlights = persisted;
    reader.maxWidth = 32;
    reader.lastLayoutKey = '';
    const hlFrame = await renderReaderView(reader, rows, cols, '', cache, MOCK_KITTY, false);
    expect(hlFrame.textFrame).toContain(ANSI.bgNoteHighlight);
    expect(hlFrame.textFrame).toContain('[m](2)');

    // 4. Open highlights modal, navigate to 2nd highlight ("一蓑烟雨任平生"), jump, and delete
    const hlModal = createHighlightsModal(reader.highlights, book.chapters, 0, 0);
    const modalRendered = renderHighlightsModal(hlModal, rows, cols, 0);
    expect(modalRendered).toContain('划线列表 (1/2)');
    expect(modalRendered).toContain('夜饮东坡醒复醉');
    expect(modalRendered).toContain('一蓑烟雨任平生');

    handleHighlightsModalKey(hlModal, keyOf('j'), 8);
    expect(hlModal.selectedIndex).toBe(1);

    const jumpRes = handleHighlightsModalKey(hlModal, keyOf('\r'), 8);
    expect(jumpRes).toMatchObject({
      action: 'jump',
      item: { chapterIndex: 1, text: '一蓑烟雨任平生' },
    });

    const delRes = handleHighlightsModalKey(hlModal, keyOf('d'), 8);
    expect(delRes).toMatchObject({
      action: 'delete',
      item: { chapterIndex: 1, text: '一蓑烟雨任平生' },
    });

    // 5. Shift+K (`K`) on highlight in cursor mode opens Note Modal to add/edit note
    await enterReaderVisualMode(reader, rows, cols, cache, MOCK_KITTY);
    await handleReaderVisualKey(reader, keyOf('j'), rows, cols, cache, MOCK_KITTY);
    const openNoteRes = await handleReaderVisualKey(reader, keyOf('K'), rows, cols, cache, MOCK_KITTY);
    expect(openNoteRes.kind).toBe('open_note');

    const firstHl = store.listHighlights(bookHash)[0]!;
    const originalDatetime = firstHl.datetime;
    const noteModal = createNoteModal(firstHl, book.chapters[0]!.title);
    for (const ev of parseKeySequence('苏轼夜归抒怀')) {
      handleNoteModalKey(noteModal, ev);
    }
    expect(renderNoteModal(noteModal, rows, cols)).toContain('苏轼夜归抒怀');
    const saveNoteRes = handleNoteModalKey(noteModal, keyOf('\r'));
    expect(saveNoteRes).toEqual({
      action: 'save',
      highlightId: firstHl.id,
      note: '苏轼夜归抒怀',
    });

    if (saveNoteRes.action === 'save') {
      store.updateHighlightNote(bookHash, saveNoteRes.highlightId, saveNoteRes.note);
    }
    reader.highlights = store.listHighlights(bookHash);
    expect(reader.highlights[0]!.note).toBe('苏轼夜归抒怀');
    expect(reader.highlights[0]!.datetime).toBe(originalDatetime);
    expect(reader.highlights[0]!.datetimeUpdated).toBeTruthy();

    // Noted highlight renders with `bgNoteWithComment` and previews note in cursor mode status bar
    const notedFrame = await renderReaderView(reader, rows, cols, '', cache, MOCK_KITTY, false);
    expect(notedFrame.textFrame).toContain(ANSI.bgNoteWithComment);
    expect(notedFrame.textFrame).toContain('苏轼夜归抒怀');

    // 6. Deleting highlight at cursor via `d`
    const delAtCursor = await handleReaderVisualKey(reader, keyOf('d'), rows, cols, cache, MOCK_KITTY);
    expect(delAtCursor.kind).toBe('delete_at_cursor');
    if (delAtCursor.kind === 'delete_at_cursor') {
      const removed = store.removeHighlightsInRange(
        bookHash,
        0,
        delAtCursor.charOffset,
        delAtCursor.charOffset + 1,
      );
      expect(removed).toBe(1);
    }

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
