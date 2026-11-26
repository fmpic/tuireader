import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { getCoverCacheDir } from '../config/paths.js';
import { isSupportedBookExtension, loadBook } from '../formats/loader.js';
import type { ParsedBook } from '../formats/types.js';
import { KittyImageCache } from '../graphics/image-cache.js';
import { probeKittyCapabilities, type KittyCapabilities } from '../graphics/kitty.js';
import { extractChapterRangeText } from '../reader/layout.js';
import {
  ConfigStore,
  hashPasswordMd5,
  isBookOrbitConfigured,
} from '../storage/config-store.js';
import { StateStore, type LocalBookRecord } from '../storage/state-store.js';
import {
  formatAnnotationSyncSummary,
  syncBookAnnotations,
  type AnnotationSyncSummary,
} from '../sync/annotation-sync.js';
import {
  BookOrbitClient,
  BookOrbitError,
  normalizeServerUrl,
  sanitizeDownloadFilename,
  type CatalogBookDetail,
  type CatalogFile,
  type RemoteProgress,
} from '../sync/bookorbit-client.js';
import { normalizeProxyUrl } from '../sync/http-transport.js';
import { computePartialMd5 } from '../sync/partial-md5.js';
import {
  checkRemoteSync,
  parseDocFragmentIndex,
  pushProgressToBookOrbit,
} from '../sync/sync-engine.js';
import { chapterHighlightToXPointer } from '../sync/xpointer.js';
import { formatPercent } from './ansi.js';
import { ICONS } from './icons.js';
import { renderHelpModal } from './modals/help-modal.js';
import {
  buildHighlightModalItems,
  createHighlightsModal,
  getHighlightsModalListHeight,
  handleHighlightsModalKey,
  renderHighlightsModal,
  type HighlightsModalState,
} from './modals/highlights-modal.js';
import {
  handleImageModalKey,
  renderImageModal,
  type ImageModalState,
} from './modals/image-modal.js';
import {
  createNoteModal,
  handleNoteModalKey,
  renderNoteModal,
  type NoteModalState,
} from './modals/note-modal.js';
import {
  createSettingsModal,
  handleSettingsModalKey,
  renderSettingsModal,
  type SettingsModalState,
} from './modals/settings-modal.js';
import {
  handleSyncModalKey,
  renderSyncModal,
  type SyncModalState,
} from './modals/sync-modal.js';
import {
  createTocModal,
  handleTocModalKey,
  renderTocModal,
  type TocModalState,
} from './modals/toc-modal.js';
import { TerminalController, type KeyEvent } from './terminal.js';
import {
  CATALOG_SORT_OPTIONS,
  createCatalogViewState,
  getSelectedCatalogBook,
  pickDownloadableFiles,
  renderCatalogView,
  type CatalogViewState,
  type FormatFilter,
} from './views/catalog-view.js';
import {
  applyLibraryFilter,
  createLibraryViewState,
  getSelectedLocalBook,
  renderLibraryView,
  type LibraryViewState,
} from './views/library-view.js';
import {
  createReaderViewState,
  ensureChapterLayout,
  enterReaderVisualMode,
  findVisibleImageIndex,
  getCurrentCharOffset,
  getCurrentPercentage,
  handleReaderNavigationKey,
  handleReaderVisualKey,
  jumpToPercentage,
  renderReaderView,
  searchInBook,
  type ReaderViewState,
} from './views/reader-view.js';

export interface AppLaunchOptions {
  initialBookPath?: string;
  openCatalogOnStart?: boolean;
  openSettingsOnStart?: boolean;
  disableImages?: boolean;
  proxyUrl?: string;
}

type ActiveView = 'library' | 'catalog' | 'reader';

type ActiveModal =
  | { kind: 'toc'; state: TocModalState }
  | { kind: 'highlights'; state: HighlightsModalState }
  | {
      kind: 'note';
      state: NoteModalState;
      returnToHighlights?: { selectedIndex: number; scrollOffset: number };
    }
  | {
      kind: 'sync';
      state: SyncModalState;
      targetBook: LocalBookRecord;
      inReader: boolean;
      annotationDetail?: string;
    }
  | { kind: 'image'; state: ImageModalState }
  | { kind: 'settings'; state: SettingsModalState }
  | { kind: 'help' };

export class TuiReaderApp {
  private readonly configStore = new ConfigStore();
  private readonly stateStore = new StateStore();
  private readonly imageCache = new KittyImageCache(32);
  private terminal!: TerminalController;
  private kitty!: KittyCapabilities;

  private activeView: ActiveView = 'library';
  private modal: ActiveModal | null = null;
  private libraryState: LibraryViewState;
  private catalogState: CatalogViewState;
  private readerState: ReaderViewState | null = null;

  // Vim command-line mode (`:`) and multi-key chord buffer (`gg`)
  private commandLine: string | null = null;
  private pendingKey = '';
  private pendingKeyTimer: ReturnType<typeof setTimeout> | null = null;

  private toast = '';
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private cliProxyOverride?: string;
  private renderInFlight = false;
  private renderQueued = false;
  private running = false;

  constructor() {
    this.libraryState = createLibraryViewState(this.stateStore.listBooks());
    this.catalogState = createCatalogViewState();
  }

  async run(options: AppLaunchOptions = {}): Promise<void> {
    this.cliProxyOverride = options.proxyUrl;
    const config = this.configStore.get();
    this.kitty = await probeKittyCapabilities(process.stdin, process.stdout, {
      forceDisable: options.disableImages || !config.reader.showImages,
    });

    this.terminal = new TerminalController(process.stdin, process.stdout, this.kitty.inTmux);
    this.running = true;

    const cleanupAndExit = () => {
      this.shutdown();
      process.exit(0);
    };
    process.once('SIGINT', cleanupAndExit);
    process.once('SIGTERM', cleanupAndExit);

    this.terminal.start(
      (key) => {
        void this.handleKey(key);
      },
      () => {
        this.imageCache.invalidateTerminalState();
        if (this.readerState) this.readerState.lastLayoutKey = '';
        this.scheduleRender();
      },
    );

    // Scan local download directory in background
    void this.scanDownloadDirectory();

    if (options.initialBookPath) {
      await this.openBookFile(options.initialBookPath);
    } else if (options.openSettingsOnStart) {
      this.modal = { kind: 'settings', state: createSettingsModal(this.configStore.get()) };
    } else if (options.openCatalogOnStart) {
      await this.switchToCatalog();
    } else {
      void this.preloadSelectedLocalCover();
    }

    this.scheduleRender();

    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (!this.running) {
          clearInterval(check);
          resolve();
        }
      }, 100);
    });
  }

  private shutdown(): void {
    if (!this.running) return;
    this.running = false;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    if (this.pendingKeyTimer) clearTimeout(this.pendingKeyTimer);
    this.saveCurrentReaderProgress();
    if (this.readerState) {
      this.readerState.book.close();
      this.readerState = null;
    }
    this.imageCache.clear();
    this.terminal.stop();
  }

  private clearPendingKey(): void {
    this.pendingKey = '';
    if (this.pendingKeyTimer) {
      clearTimeout(this.pendingKeyTimer);
      this.pendingKeyTimer = null;
    }
  }

  private setPendingKey(k: string): void {
    this.clearPendingKey();
    this.pendingKey = k;
    this.pendingKeyTimer = setTimeout(() => {
      this.pendingKey = '';
      this.pendingKeyTimer = null;
      this.scheduleRender();
    }, 800);
  }

  private clearToast(): void {
    this.toast = '';
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
  }

  private showToast(msg: string, durationMs = 3500): void {
    this.toast = msg;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toast = '';
      this.toastTimer = null;
      this.scheduleRender();
    }, durationMs);
    this.scheduleRender();
  }

  private createBookOrbitClient(): BookOrbitClient | null {
    const cfg = this.configStore.get();
    if (!isBookOrbitConfigured(cfg)) return null;
    try {
      return new BookOrbitClient({
        serverUrl: cfg.bookorbit.serverUrl,
        username: cfg.bookorbit.username,
        passwordMd5: cfg.bookorbit.passwordMd5,
        deviceId: cfg.bookorbit.deviceId,
        deviceName: cfg.bookorbit.deviceName,
        proxyUrl: this.cliProxyOverride || cfg.bookorbit.proxyUrl || undefined,
      });
    } catch {
      return null;
    }
  }

  private scheduleRender(): void {
    if (!this.running) return;
    if (this.renderInFlight) {
      this.renderQueued = true;
      return;
    }
    void this.renderLoop();
  }

  private async renderLoop(): Promise<void> {
    this.renderInFlight = true;
    try {
      do {
        this.renderQueued = false;
        await this.renderOnce();
      } while (this.renderQueued && this.running);
    } finally {
      this.renderInFlight = false;
    }
  }

  private async renderOnce(): Promise<void> {
    if (!this.running) return;
    const { rows, cols } = this.terminal.getSize();
    const cfg = this.configStore.get();

    if (this.modal?.kind === 'image' && this.readerState) {
      const frame = await renderImageModal(
        this.modal.state,
        rows,
        cols,
        (id) => this.readerState!.book.getImage(id),
        this.imageCache,
        this.kitty,
        this.readerState.book.partialMd5,
      );
      this.terminal.renderFrame(frame.textFrame, frame.kittySequences, true);
      return;
    }

    const suppressKitty = this.modal !== null;
    let baseFrame: { textFrame: string; kittySequences: string };

    if (this.activeView === 'reader' && this.readerState) {
      baseFrame = await renderReaderView(
        this.readerState,
        rows,
        cols,
        this.toast,
        this.imageCache,
        this.kitty,
        suppressKitty,
        this.commandLine,
        this.pendingKey,
      );
    } else if (this.activeView === 'catalog') {
      baseFrame = await renderCatalogView(
        this.catalogState,
        rows,
        cols,
        (bookId) => Boolean(this.stateStore.getByBookOrbitId(bookId)),
        this.toast,
        this.imageCache,
        this.kitty,
        cfg.reader.showImages,
        suppressKitty,
        this.commandLine,
        this.pendingKey,
      );
    } else {
      baseFrame = await renderLibraryView(
        this.libraryState,
        rows,
        cols,
        isBookOrbitConfigured(cfg),
        this.toast,
        this.imageCache,
        this.kitty,
        cfg.reader.showImages,
        suppressKitty,
        this.commandLine,
        this.pendingKey,
      );
    }

    let modalOverlay = '';
    if (this.modal) {
      switch (this.modal.kind) {
        case 'toc':
          modalOverlay = renderTocModal(
            this.modal.state,
            rows,
            cols,
            this.readerState?.chapterIndex ?? 0,
          );
          break;
        case 'highlights':
          modalOverlay = renderHighlightsModal(
            this.modal.state,
            rows,
            cols,
            this.readerState?.chapterIndex ?? 0,
          );
          break;
        case 'note':
          modalOverlay = renderNoteModal(this.modal.state, rows, cols);
          break;
        case 'sync':
          modalOverlay = renderSyncModal(this.modal.state, rows, cols);
          break;
        case 'settings':
          modalOverlay = renderSettingsModal(this.modal.state, rows, cols);
          break;
        case 'help':
          modalOverlay = renderHelpModal(this.activeView, rows, cols);
          break;
      }
    }

    this.terminal.renderFrame(
      baseFrame.textFrame + modalOverlay,
      suppressKitty ? '' : baseFrame.kittySequences,
      true,
    );
  }

  private async handleKey(key: KeyEvent): Promise<void> {
    if (key.ctrl && key.name === 'c') {
      this.shutdown();
      return;
    }

    if (this.modal) {
      this.clearPendingKey();
      await this.handleModalKey(key);
      return;
    }

    // Vim `:` Ex command-line mode
    if (this.commandLine !== null) {
      await this.handleCommandLineKey(key);
      return;
    }

    // Ignore `?` and `:` while in search input modes
    const inSearch =
      (this.activeView === 'library' && this.libraryState.searchMode) ||
      (this.activeView === 'catalog' && this.catalogState.searchMode) ||
      (this.activeView === 'reader' && Boolean(this.readerState?.searchMode));

    if (!inSearch) {
      if (key.name === '?') {
        this.clearPendingKey();
        this.modal = { kind: 'help' };
        this.scheduleRender();
        return;
      }
      if (key.name === ':') {
        this.clearPendingKey();
        this.commandLine = '';
        this.scheduleRender();
        return;
      }
    }

    if (this.activeView === 'library') {
      await this.handleLibraryKey(key);
    } else if (this.activeView === 'catalog') {
      await this.handleCatalogKey(key);
    } else if (this.activeView === 'reader') {
      await this.handleReaderKey(key);
    }
  }

  private async handleCommandLineKey(key: KeyEvent): Promise<void> {
    if (key.name === 'escape') {
      this.commandLine = null;
      this.scheduleRender();
      return;
    }
    if (key.name === 'backspace' || (key.ctrl && key.name === 'h')) {
      if (!this.commandLine) {
        this.commandLine = null;
      } else {
        const chars = Array.from(this.commandLine);
        chars.pop();
        this.commandLine = chars.join('');
      }
      this.scheduleRender();
      return;
    }
    if (key.ctrl && key.name === 'u') {
      this.commandLine = '';
      this.scheduleRender();
      return;
    }
    if (key.ctrl && key.name === 'w') {
      this.commandLine = (this.commandLine ?? '').replace(/\s*\S+\s*$/, '');
      this.scheduleRender();
      return;
    }
    if (key.name === 'enter') {
      const cmd = (this.commandLine ?? '').trim();
      this.commandLine = null;
      await this.executeExCommand(cmd);
      this.scheduleRender();
      return;
    }
    if (!key.ctrl && !key.meta && key.char) {
      this.commandLine = (this.commandLine ?? '') + key.char;
      this.scheduleRender();
    }
  }

  private async executeExCommand(raw: string): Promise<void> {
    if (!raw) return;
    const cmd = raw.toLowerCase();

    if (cmd === 'qa' || cmd === 'qa!' || cmd === 'q!' || cmd === 'wq!') {
      this.shutdown();
      return;
    }
    if (cmd === 'q' || cmd === 'quit' || cmd === 'bd') {
      if (this.activeView === 'reader') {
        this.closeReaderToLibrary();
      } else if (this.activeView === 'catalog') {
        this.returnToLibrary();
      } else {
        this.shutdown();
      }
      return;
    }
    if (cmd === 'help' || cmd === 'h') {
      this.modal = { kind: 'help' };
      return;
    }
    if (cmd === 'set' || cmd === 'config' || cmd === 'settings') {
      this.modal = { kind: 'settings', state: createSettingsModal(this.configStore.get()) };
      return;
    }
    if (cmd === 'bo' || cmd === 'bookorbit' || cmd === 'catalog') {
      if (this.activeView === 'reader') this.closeReaderToLibrary();
      await this.switchToCatalog();
      return;
    }
    if (cmd === 'lib' || cmd === 'library' || cmd === 'shelf') {
      if (this.activeView === 'reader') this.closeReaderToLibrary();
      else this.returnToLibrary();
      return;
    }
    if (cmd === 'sync' || cmd === 'w') {
      if (this.activeView === 'reader' && this.readerState) {
        this.saveCurrentReaderProgress();
        const rec = this.stateStore.getByHash(this.readerState.book.partialMd5);
        if (rec) await this.triggerManualSync(rec, true);
      } else if (this.activeView === 'library') {
        const book = getSelectedLocalBook(this.libraryState);
        if (book) await this.triggerManualSync(book, false);
        else this.showToast('请先选择一本书');
      }
      return;
    }
    if (cmd === 'toc' && this.activeView === 'reader' && this.readerState) {
      this.modal = {
        kind: 'toc',
        state: createTocModal(this.readerState.book.toc, this.readerState.chapterIndex),
      };
      return;
    }
    if (
      (cmd === 'marks' || cmd === 'highlights' || cmd === 'hl' || cmd === 'notes') &&
      this.activeView === 'reader' &&
      this.readerState
    ) {
      this.modal = {
        kind: 'highlights',
        state: createHighlightsModal(
          this.readerState.highlights,
          this.readerState.book.chapters,
          this.readerState.chapterIndex,
          getCurrentCharOffset(this.readerState),
        ),
      };
      return;
    }

    // Reader percentage jump (`:50%`) or chapter jump (`:3`)
    if (this.activeView === 'reader' && this.readerState) {
      const pctMatch = cmd.match(/^(\d+(?:\.\d+)?)%$/);
      if (pctMatch?.[1]) {
        const pct = Math.max(0, Math.min(100, Number.parseFloat(pctMatch[1]))) / 100;
        const { rows, cols } = this.terminal.getSize();
        await jumpToPercentage(this.readerState, pct, rows, cols, this.imageCache, this.kitty);
        this.saveCurrentReaderProgress();
        this.showToast(`已跳转到 ${formatPercent(pct)}`);
        return;
      }
      const chMatch = cmd.match(/^(\d+)$/);
      if (chMatch?.[1]) {
        const targetCh = Number.parseInt(chMatch[1], 10) - 1;
        if (targetCh >= 0 && targetCh < this.readerState.book.chapters.length) {
          await this.goToChapter(targetCh, 0);
          this.saveCurrentReaderProgress();
          this.showToast(`已跳转到第 ${targetCh + 1} 章`);
          return;
        }
        this.showToast(`章节号超出范围 (1..${this.readerState.book.chapters.length})`);
        return;
      }
    }

    this.showToast(`未知命令: :${raw}`);
  }

  private async handleModalKey(key: KeyEvent): Promise<void> {
    const m = this.modal;
    if (!m) return;

    if (m.kind === 'help') {
      this.modal = null;
      this.scheduleRender();
      return;
    }

    if (m.kind === 'image') {
      const res = handleImageModalKey(m.state, key);
      if (res.action === 'close') {
        this.modal = null;
      }
      this.scheduleRender();
      return;
    }

    if (m.kind === 'toc') {
      const { rows } = this.terminal.getSize();
      const res = handleTocModalKey(m.state, key, Math.max(4, rows - 8));
      if (res.action === 'close') {
        this.modal = null;
      } else if (res.action === 'select' && this.readerState) {
        this.modal = null;
        this.readerState.visual = null;
        this.readerState.chapterIndex = res.item.chapterIndex;
        this.readerState.lastLayoutKey = '';
        const { cols } = this.terminal.getSize();
        const layout = await ensureChapterLayout(
          this.readerState,
          rows,
          cols,
          this.imageCache,
          this.kitty,
          0,
        );
        if (res.item.anchor && layout.anchors.has(res.item.anchor)) {
          this.readerState.scrollTop = layout.anchors.get(res.item.anchor)!;
        } else {
          this.readerState.scrollTop = 0;
        }
        this.saveCurrentReaderProgress();
      }
      this.scheduleRender();
      return;
    }

    if (m.kind === 'highlights') {
      const { rows, cols } = this.terminal.getSize();
      const listH = getHighlightsModalListHeight(rows, m.state.items.length);
      const res = handleHighlightsModalKey(m.state, key, listH);
      if (res.action === 'close') {
        this.modal = null;
      } else if (res.action === 'jump' && this.readerState) {
        this.modal = null;
        this.clearToast();
        this.readerState.visual = null;
        this.readerState.chapterIndex = res.item.chapterIndex;
        this.readerState.lastLayoutKey = '';
        await ensureChapterLayout(
          this.readerState,
          rows,
          cols,
          this.imageCache,
          this.kitty,
          res.item.startOffset,
        );
        this.saveCurrentReaderProgress();
      } else if (res.action === 'edit_note' && this.readerState) {
        const chapterLabel =
          this.readerState.book.chapters[res.item.chapterIndex]?.title ||
          res.item.chapterTitle ||
          `第 ${res.item.chapterIndex + 1} 章`;
        this.modal = {
          kind: 'note',
          state: createNoteModal(res.item, chapterLabel),
          returnToHighlights: {
            selectedIndex: m.state.selectedIndex,
            scrollOffset: m.state.scrollOffset,
          },
        };
      } else if (res.action === 'delete' && this.readerState) {
        this.stateStore.removeHighlight(this.readerState.book.partialMd5, res.item.id);
        this.readerState.highlights = this.stateStore.listHighlights(
          this.readerState.book.partialMd5,
        );
        m.state.items = buildHighlightModalItems(
          this.readerState.highlights,
          this.readerState.book.chapters,
        );
        m.state.selectedIndex = Math.max(0, Math.min(m.state.items.length - 1, m.state.selectedIndex));
        this.refreshLibraryList();
      }
      this.scheduleRender();
      return;
    }

    if (m.kind === 'note') {
      const res = handleNoteModalKey(m.state, key);
      if (res.action === 'close') {
        if (m.returnToHighlights && this.readerState) {
          const restored = createHighlightsModal(
            this.readerState.highlights,
            this.readerState.book.chapters,
            this.readerState.chapterIndex,
            getCurrentCharOffset(this.readerState),
          );
          restored.selectedIndex = Math.max(
            0,
            Math.min(restored.items.length - 1, m.returnToHighlights.selectedIndex),
          );
          restored.scrollOffset = m.returnToHighlights.scrollOffset;
          this.modal = { kind: 'highlights', state: restored };
        } else {
          this.modal = null;
        }
        this.scheduleRender();
      } else if (res.action === 'save' && this.readerState) {
        this.stateStore.updateHighlightNote(
          this.readerState.book.partialMd5,
          res.highlightId,
          res.note,
        );
        this.readerState.highlights = this.stateStore.listHighlights(
          this.readerState.book.partialMd5,
        );
        this.refreshLibraryList();
        if (m.returnToHighlights) {
          const restored = createHighlightsModal(
            this.readerState.highlights,
            this.readerState.book.chapters,
            this.readerState.chapterIndex,
            getCurrentCharOffset(this.readerState),
          );
          restored.selectedIndex = Math.max(
            0,
            Math.min(restored.items.length - 1, m.returnToHighlights.selectedIndex),
          );
          restored.scrollOffset = m.returnToHighlights.scrollOffset;
          this.modal = { kind: 'highlights', state: restored };
          this.scheduleRender();
        } else {
          this.modal = null;
          this.showToast(res.note ? `${ICONS.comment} 批注已保存` : '已清空批注');
        }
      } else {
        this.scheduleRender();
      }
      return;
    }

    if (m.kind === 'sync') {
      const res = handleSyncModalKey(m.state, key);
      if (res.action === 'close') {
        this.modal = null;
        this.scheduleRender();
      } else if (res.action === 'jump_remote') {
        await this.applyRemoteJump(m.targetBook, res.remote, m.inReader);
      } else if (res.action === 'push_local') {
        await this.executeManualPush(m.targetBook, m.inReader, m.annotationDetail);
      } else {
        this.scheduleRender();
      }
      return;
    }

    if (m.kind === 'settings') {
      const res = handleSettingsModalKey(m.state, key);
      if (res.action === 'close') {
        this.modal = null;
        this.scheduleRender();
      } else if (res.action === 'test') {
        await this.testSettingsConnection(m.state);
      } else if (res.action === 'save') {
        this.saveSettingsModal(m.state);
      } else {
        this.scheduleRender();
      }
    }
  }

  private async handleLibraryKey(key: KeyEvent): Promise<void> {
    const st = this.libraryState;
    if (st.searchMode) {
      if (key.name === 'escape') {
        st.searchMode = false;
        st.searchQuery = '';
        applyLibraryFilter(st);
      } else if (key.name === 'enter') {
        st.searchMode = false;
      } else if (key.name === 'backspace' || (key.ctrl && key.name === 'h')) {
        const chars = Array.from(st.searchQuery);
        chars.pop();
        st.searchQuery = chars.join('');
        applyLibraryFilter(st);
      } else if (key.ctrl && key.name === 'u') {
        st.searchQuery = '';
        applyLibraryFilter(st);
      } else if (!key.ctrl && !key.meta && key.char) {
        st.searchQuery += key.char;
        applyLibraryFilter(st);
      }
      void this.preloadSelectedLocalCover();
      this.scheduleRender();
      return;
    }

    const { rows } = this.terminal.getSize();
    const bodyRows = Math.max(4, rows - 3);
    const halfPage = Math.max(1, Math.floor(bodyRows / 2));

    // Handle Vim `gg` chord
    if (key.name === 'g' && !key.ctrl && !key.meta) {
      if (this.pendingKey === 'g') {
        this.clearPendingKey();
        st.selectedIndex = 0;
        void this.preloadSelectedLocalCover();
      } else {
        this.setPendingKey('g');
      }
      this.scheduleRender();
      return;
    }
    this.clearPendingKey();

    if (key.name === 'q') {
      this.shutdown();
      return;
    }
    if (key.name === 'j' || key.name === 'down') {
      if (st.filteredBooks.length > 0) {
        st.selectedIndex = Math.min(st.filteredBooks.length - 1, st.selectedIndex + 1);
        void this.preloadSelectedLocalCover();
      }
      this.scheduleRender();
      return;
    }
    if (key.name === 'k' || key.name === 'up') {
      if (st.filteredBooks.length > 0) {
        st.selectedIndex = Math.max(0, st.selectedIndex - 1);
        void this.preloadSelectedLocalCover();
      }
      this.scheduleRender();
      return;
    }
    if (key.ctrl && key.name === 'd') {
      if (st.filteredBooks.length > 0) {
        st.selectedIndex = Math.min(st.filteredBooks.length - 1, st.selectedIndex + halfPage);
        void this.preloadSelectedLocalCover();
      }
      this.scheduleRender();
      return;
    }
    if (key.ctrl && key.name === 'u') {
      if (st.filteredBooks.length > 0) {
        st.selectedIndex = Math.max(0, st.selectedIndex - halfPage);
        void this.preloadSelectedLocalCover();
      }
      this.scheduleRender();
      return;
    }
    if ((key.ctrl && key.name === 'f') || key.name === 'pagedown') {
      if (st.filteredBooks.length > 0) {
        st.selectedIndex = Math.min(st.filteredBooks.length - 1, st.selectedIndex + bodyRows);
        void this.preloadSelectedLocalCover();
      }
      this.scheduleRender();
      return;
    }
    if ((key.ctrl && key.name === 'b') || key.name === 'pageup') {
      if (st.filteredBooks.length > 0) {
        st.selectedIndex = Math.max(0, st.selectedIndex - bodyRows);
        void this.preloadSelectedLocalCover();
      }
      this.scheduleRender();
      return;
    }
    if (key.name === 'G' || key.name === 'end') {
      if (st.filteredBooks.length > 0) {
        st.selectedIndex = st.filteredBooks.length - 1;
        void this.preloadSelectedLocalCover();
      }
      this.scheduleRender();
      return;
    }
    if (key.name === 'home') {
      st.selectedIndex = 0;
      void this.preloadSelectedLocalCover();
      this.scheduleRender();
      return;
    }
    if (key.name === '/') {
      st.searchMode = true;
      this.scheduleRender();
      return;
    }
    if (key.name === 'c') {
      this.modal = { kind: 'settings', state: createSettingsModal(this.configStore.get()) };
      this.scheduleRender();
      return;
    }
    if (key.name === 'b') {
      await this.switchToCatalog();
      return;
    }
    if (key.name === 'r') {
      this.showToast(`${ICONS.sync} 正在扫描本地书籍目录…`);
      await this.scanDownloadDirectory();
      this.showToast(`${ICONS.check} 扫描完成，共 ${this.libraryState.books.length} 本书籍`);
      return;
    }
    if (key.name === 's') {
      const book = getSelectedLocalBook(st);
      if (!book) {
        this.showToast('请先选择一本书');
        return;
      }
      await this.triggerManualSync(book, false);
      return;
    }
    if (key.name === 'enter' || key.name === 'l' || key.name === 'right') {
      const book = getSelectedLocalBook(st);
      if (!book) return;
      await this.openBookFile(book.filePath);
    }
  }

  private async handleCatalogKey(key: KeyEvent): Promise<void> {
    const st = this.catalogState;

    if (st.formatPicker) {
      const fp = st.formatPicker;
      if (key.name === 'escape' || key.name === 'q' || key.name === 'h' || key.name === 'left') {
        st.formatPicker = null;
      } else if (key.name === 'j' || key.name === 'down') {
        fp.selectedIdx = Math.min(fp.files.length - 1, fp.selectedIdx + 1);
      } else if (key.name === 'k' || key.name === 'up') {
        fp.selectedIdx = Math.max(0, fp.selectedIdx - 1);
      } else if (key.name === 'enter' || key.name === 'l' || key.name === 'right') {
        const chosen = fp.files[fp.selectedIdx];
        const book = fp.book;
        st.formatPicker = null;
        if (chosen) {
          void this.downloadCatalogBookFile(book, chosen);
        }
      }
      this.scheduleRender();
      return;
    }

    if (st.searchMode) {
      if (key.name === 'escape') {
        st.searchMode = false;
        st.searchQuery = '';
        st.page = 1;
        void this.loadCatalogPage();
      } else if (key.name === 'enter') {
        st.searchMode = false;
        st.page = 1;
        void this.loadCatalogPage();
      } else if (key.name === 'backspace' || (key.ctrl && key.name === 'h')) {
        const chars = Array.from(st.searchQuery);
        chars.pop();
        st.searchQuery = chars.join('');
      } else if (key.ctrl && key.name === 'u') {
        st.searchQuery = '';
      } else if (!key.ctrl && !key.meta && key.char) {
        st.searchQuery += key.char;
      }
      this.scheduleRender();
      return;
    }

    const { rows } = this.terminal.getSize();
    const bodyRows = Math.max(4, rows - 3);
    const halfPage = Math.max(1, Math.floor(bodyRows / 2));

    // Handle Vim `gg` chord
    if (key.name === 'g' && !key.ctrl && !key.meta) {
      if (this.pendingKey === 'g') {
        this.clearPendingKey();
        st.selectedIndex = 0;
        void this.loadSelectedCatalogDetail();
      } else {
        this.setPendingKey('g');
      }
      this.scheduleRender();
      return;
    }
    this.clearPendingKey();

    if (
      key.name === 'escape' ||
      key.name === 'q' ||
      key.name === 'h' ||
      key.name === 'left' ||
      key.name === 'b' ||
      (key.ctrl && key.name === 'o')
    ) {
      this.returnToLibrary();
      return;
    }
    if (key.name === 'c') {
      this.modal = { kind: 'settings', state: createSettingsModal(this.configStore.get()) };
      this.scheduleRender();
      return;
    }
    if (key.name === '/') {
      st.searchMode = true;
      this.scheduleRender();
      return;
    }
    if (key.name === 'j' || key.name === 'down') {
      if (st.items.length > 0) {
        st.selectedIndex = Math.min(st.items.length - 1, st.selectedIndex + 1);
        void this.loadSelectedCatalogDetail();
      }
      this.scheduleRender();
      return;
    }
    if (key.name === 'k' || key.name === 'up') {
      if (st.items.length > 0) {
        st.selectedIndex = Math.max(0, st.selectedIndex - 1);
        void this.loadSelectedCatalogDetail();
      }
      this.scheduleRender();
      return;
    }
    if (key.ctrl && key.name === 'd') {
      if (st.items.length > 0) {
        st.selectedIndex = Math.min(st.items.length - 1, st.selectedIndex + halfPage);
        void this.loadSelectedCatalogDetail();
      }
      this.scheduleRender();
      return;
    }
    if (key.ctrl && key.name === 'u') {
      if (st.items.length > 0) {
        st.selectedIndex = Math.max(0, st.selectedIndex - halfPage);
        void this.loadSelectedCatalogDetail();
      }
      this.scheduleRender();
      return;
    }
    if (key.name === 'G' || key.name === 'end') {
      if (st.items.length > 0) {
        st.selectedIndex = st.items.length - 1;
        void this.loadSelectedCatalogDetail();
      }
      this.scheduleRender();
      return;
    }
    if (key.name === 'home') {
      st.selectedIndex = 0;
      void this.loadSelectedCatalogDetail();
      this.scheduleRender();
      return;
    }
    if (
      key.name === 'L' ||
      key.name === ']' ||
      key.name === 'n' ||
      key.name === 'pagedown' ||
      (key.ctrl && key.name === 'f')
    ) {
      if (st.hasNext && !st.loading) {
        st.page += 1;
        st.selectedIndex = 0;
        st.scrollOffset = 0;
        void this.loadCatalogPage();
      }
      return;
    }
    if (
      key.name === 'H' ||
      key.name === '[' ||
      key.name === 'p' ||
      key.name === 'pageup' ||
      (key.ctrl && key.name === 'b')
    ) {
      if (st.hasPrevious && !st.loading && st.page > 1) {
        st.page -= 1;
        st.selectedIndex = 0;
        st.scrollOffset = 0;
        void this.loadCatalogPage();
      }
      return;
    }
    if (key.name === 'f') {
      const order: FormatFilter[] = ['', 'epub', 'mobi'];
      const nextIdx = (order.indexOf(st.formatFilter) + 1) % order.length;
      st.formatFilter = order[nextIdx]!;
      st.page = 1;
      st.selectedIndex = 0;
      void this.loadCatalogPage();
      return;
    }
    if (key.name === 'o') {
      st.sortIndex = (st.sortIndex + 1) % CATALOG_SORT_OPTIONS.length;
      st.page = 1;
      st.selectedIndex = 0;
      void this.loadCatalogPage();
      return;
    }
    if (key.name === 'r') {
      void this.loadCatalogPage();
      return;
    }
    if (key.name === 'enter' || key.name === 'l' || key.name === 'right' || key.name === 'd') {
      if (st.downloading) {
        this.showToast('当前已有下载任务进行中');
        return;
      }
      const item = getSelectedCatalogBook(st);
      if (!item) return;

      if (key.name !== 'd') {
        const local = this.stateStore.getByBookOrbitId(item.id);
        if (local && fs.existsSync(local.filePath)) {
          await this.openBookFile(local.filePath);
          return;
        }
      }

      const client = this.createBookOrbitClient();
      if (!client) {
        this.showToast('请先按 [c] 配置 BookOrbit');
        return;
      }

      let detail = st.detailCache.get(item.id);
      if (!detail) {
        this.showToast(`${ICONS.sync} 正在获取书籍文件列表…`);
        try {
          detail = await client.getBookDetail(item.id);
          st.detailCache.set(item.id, detail);
        } catch (err) {
          this.showToast(err instanceof Error ? err.message : '获取详情失败');
          return;
        }
      }

      const files = pickDownloadableFiles(detail);
      if (files.length === 0) {
        this.showToast('该书没有可下载的 EPUB 或 MOBI 文件');
        return;
      }
      if (files.length === 1) {
        void this.downloadCatalogBookFile(detail, files[0]!);
      } else {
        st.formatPicker = { book: detail, files, selectedIdx: 0 };
        this.scheduleRender();
      }
    }
  }

  private async handleReaderKey(key: KeyEvent): Promise<void> {
    const st = this.readerState;
    if (!st) return;
    const { rows, cols } = this.terminal.getSize();
    const viewportRows = Math.max(4, rows - 2);

    if (st.searchMode) {
      if (key.name === 'escape') {
        st.searchMode = false;
      } else if (key.name === 'enter') {
        st.searchMode = false;
        st.searchMatches = searchInBook(st.book, st.searchQuery);
        st.searchMatchIndex = st.searchMatches.length > 0 ? 0 : -1;
        if (st.searchMatches.length > 0) {
          await this.jumpToSearchMatch(0);
        } else {
          this.showToast(`未找到 "${st.searchQuery}"`);
        }
      } else if (key.name === 'backspace' || (key.ctrl && key.name === 'h')) {
        const chars = Array.from(st.searchQuery);
        chars.pop();
        st.searchQuery = chars.join('');
      } else if (key.ctrl && key.name === 'u') {
        st.searchQuery = '';
      } else if (!key.ctrl && !key.meta && key.char) {
        st.searchQuery += key.char;
      }
      this.scheduleRender();
      return;
    }

    const layout = await ensureChapterLayout(st, rows, cols, this.imageCache, this.kitty);

    if (st.visual) {
      this.clearPendingKey();
      const visRes = await handleReaderVisualKey(st, key, rows, cols, this.imageCache, this.kitty);
      if (visRes.kind === 'moved') {
        this.clearToast();
        if (visRes.scrollChanged) {
          this.saveCurrentReaderProgress();
        }
        this.scheduleRender();
      } else if (visRes.kind === 'exit') {
        this.clearToast();
        this.scheduleRender();
      } else if (visRes.kind === 'toast') {
        this.showToast(visRes.message);
      } else if (visRes.kind === 'create_highlight') {
        const chapter = st.book.chapters[st.chapterIndex];
        const xp = chapter
          ? chapterHighlightToXPointer(chapter, visRes.startOffset, visRes.endOffset, visRes.text)
          : undefined;
        this.stateStore.saveHighlight(
          st.book.partialMd5,
          {
            chapterIndex: st.chapterIndex,
            chapterTitle: chapter?.title,
            startOffset: visRes.startOffset,
            endOffset: visRes.endOffset,
            text: visRes.text,
            pos0: xp?.pos0,
            pos1: xp?.pos1,
          },
          (mergedStart, mergedEnd) => extractChapterRangeText(layout, mergedStart, mergedEnd),
          chapter
            ? (mergedStart, mergedEnd, mergedText) =>
                chapterHighlightToXPointer(chapter, mergedStart, mergedEnd, mergedText)
            : undefined,
        );
        st.highlights = this.stateStore.listHighlights(st.book.partialMd5);
        this.refreshLibraryList();
        this.showToast(`${ICONS.highlight} 已添加划线（光标移至划线上按 K 可添加批注）`);
      } else if (visRes.kind === 'open_note') {
        const targetHl = st.highlights.find(
          (h) =>
            h.chapterIndex === st.chapterIndex &&
            h.startOffset <= visRes.charOffset &&
            visRes.charOffset < h.endOffset,
        );
        if (!targetHl) {
          this.showToast('请先将光标移到已有划线上，再按 Shift+K 添加或编辑批注');
        } else {
          const chapterLabel =
            st.book.chapters[targetHl.chapterIndex]?.title ||
            targetHl.chapterTitle ||
            `第 ${targetHl.chapterIndex + 1} 章`;
          this.clearToast();
          this.modal = {
            kind: 'note',
            state: createNoteModal(targetHl, chapterLabel),
          };
          this.scheduleRender();
        }
      } else if (visRes.kind === 'delete_range') {
        const removed = this.stateStore.removeHighlightsInRange(
          st.book.partialMd5,
          st.chapterIndex,
          visRes.startOffset,
          visRes.endOffset,
        );
        st.highlights = this.stateStore.listHighlights(st.book.partialMd5);
        this.refreshLibraryList();
        this.showToast(removed > 0 ? `已删除 ${removed} 条划线` : '选区内没有已有划线');
      } else if (visRes.kind === 'delete_at_cursor') {
        const removed = this.stateStore.removeHighlightsInRange(
          st.book.partialMd5,
          st.chapterIndex,
          visRes.charOffset,
          visRes.charOffset + 1,
        );
        st.highlights = this.stateStore.listHighlights(st.book.partialMd5);
        this.refreshLibraryList();
        this.showToast(removed > 0 ? '已删除光标处划线' : '光标处没有已有划线');
      }
      return;
    }

    // Handle Vim `gg` chord -> jump to top of chapter
    if (key.name === 'g' && !key.ctrl && !key.meta) {
      if (this.pendingKey === 'g') {
        this.clearPendingKey();
        this.clearToast();
        st.scrollTop = 0;
        this.saveCurrentReaderProgress();
      } else {
        this.setPendingKey('g');
      }
      this.scheduleRender();
      return;
    }
    this.clearPendingKey();

    if (key.name === 'q' || key.name === 'escape' || (key.ctrl && key.name === 'o')) {
      this.closeReaderToLibrary();
      return;
    }

    const nav = await handleReaderNavigationKey(st, key, rows, cols, this.imageCache, this.kitty);
    if (nav) {
      if (nav.clearToast) {
        this.clearToast();
      }
      if (nav.progressChanged) {
        this.saveCurrentReaderProgress();
      }
      if (nav.toast) {
        this.showToast(nav.toast);
      } else {
        this.scheduleRender();
      }
      return;
    }

    if (key.name === 'v' && !key.ctrl && !key.meta) {
      const res = await enterReaderVisualMode(st, rows, cols, this.imageCache, this.kitty);
      if (!res.ok && res.toast) {
        this.showToast(res.toast);
      } else {
        this.clearToast();
        this.scheduleRender();
      }
      return;
    }

    if ((key.name === 'm' || key.name === 'H') && !key.ctrl && !key.meta) {
      this.modal = {
        kind: 'highlights',
        state: createHighlightsModal(
          st.highlights,
          st.book.chapters,
          st.chapterIndex,
          getCurrentCharOffset(st),
        ),
      };
      this.scheduleRender();
      return;
    }

    if (key.name === 't') {
      this.modal = {
        kind: 'toc',
        state: createTocModal(st.book.toc, st.chapterIndex),
      };
      this.scheduleRender();
      return;
    }

    if (key.name === 'i') {
      const imgs = layout.images.map((img) => ({ imageId: img.imageId, alt: img.alt }));
      if (imgs.length === 0) {
        this.showToast('当前章节没有图片');
        return;
      }
      const startIdx = Math.max(0, findVisibleImageIndex(st, viewportRows));
      this.modal = {
        kind: 'image',
        state: { images: imgs, currentIndex: startIdx, loading: false },
      };
      this.scheduleRender();
      return;
    }

    if (key.name === 'I') {
      st.showImages = !st.showImages;
      st.lastLayoutKey = '';
      this.configStore.update((c) => {
        c.reader.showImages = st.showImages;
        return c;
      });
      this.showToast(st.showImages ? `${ICONS.image} 已开启正文内嵌图片渲染` : `${ICONS.image} 已关闭正文内嵌图片渲染`);
      return;
    }

    if (key.name === '+' || key.name === '=') {
      st.maxWidth = Math.min(160, st.maxWidth + 6);
      st.lastLayoutKey = '';
      this.configStore.update((c) => {
        c.reader.maxWidth = st.maxWidth;
        return c;
      });
      this.showToast(`版心宽度: ${st.maxWidth} 列`);
      return;
    }

    if (key.name === '-') {
      st.maxWidth = Math.max(40, st.maxWidth - 6);
      st.lastLayoutKey = '';
      this.configStore.update((c) => {
        c.reader.maxWidth = st.maxWidth;
        return c;
      });
      this.showToast(`版心宽度: ${st.maxWidth} 列`);
      return;
    }

    if (key.name === '/') {
      st.searchMode = true;
      this.scheduleRender();
      return;
    }

    if (key.name === 'n' && st.searchMatches.length > 0) {
      const next = (st.searchMatchIndex + 1) % st.searchMatches.length;
      await this.jumpToSearchMatch(next);
      return;
    }

    if (key.name === 'N' && st.searchMatches.length > 0) {
      const prev = (st.searchMatchIndex - 1 + st.searchMatches.length) % st.searchMatches.length;
      await this.jumpToSearchMatch(prev);
      return;
    }

    if (key.name === 's') {
      this.saveCurrentReaderProgress();
      const rec = this.stateStore.getByHash(st.book.partialMd5);
      if (rec) {
        await this.triggerManualSync(rec, true);
      }
    }
  }

  private returnToLibrary(): void {
    this.activeView = 'library';
    this.refreshLibraryList();
    void this.preloadSelectedLocalCover();
    this.scheduleRender();
  }

  private closeReaderToLibrary(): void {
    if (this.readerState) {
      this.saveCurrentReaderProgress();
      this.readerState.book.close();
      this.readerState = null;
    }
    this.terminal.freeKittyMemory();
    this.imageCache.invalidateTerminalState();
    this.returnToLibrary();
  }

  private async goToChapter(targetIdx: number, scrollTarget: number): Promise<void> {
    const st = this.readerState;
    if (!st) return;
    this.clearToast();
    const { rows, cols } = this.terminal.getSize();
    const viewportRows = Math.max(4, rows - 2);
    st.visual = null;
    st.chapterIndex = Math.max(0, Math.min(st.book.chapters.length - 1, targetIdx));
    st.lastLayoutKey = '';
    const layout = await ensureChapterLayout(st, rows, cols, this.imageCache, this.kitty, 0);
    if (scrollTarget < 0) {
      st.scrollTop = Math.max(0, layout.lines.length - viewportRows);
    } else {
      st.scrollTop = Math.min(Math.max(0, layout.lines.length - viewportRows), scrollTarget);
    }
  }

  private async jumpToSearchMatch(index: number): Promise<void> {
    const st = this.readerState;
    if (!st) return;
    const match = st.searchMatches[index];
    if (!match) return;
    st.searchMatchIndex = index;
    const { rows, cols } = this.terminal.getSize();
    st.visual = null;
    st.chapterIndex = match.chapterIndex;
    st.lastLayoutKey = '';
    await ensureChapterLayout(st, rows, cols, this.imageCache, this.kitty, match.charOffset);
    this.saveCurrentReaderProgress();
    this.scheduleRender();
  }

  private async openBookFile(filePath: string): Promise<void> {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) {
      this.showToast(`${ICONS.cross} 文件不存在: ${resolved}`);
      return;
    }

    this.showToast(`${ICONS.library} 正在打开 ${path.basename(resolved)}…`);
    let book: ParsedBook;
    try {
      book = await loadBook(resolved);
    } catch (err) {
      this.showToast(`${ICONS.cross} 打开失败: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    const existing = this.stateStore.getByHash(book.partialMd5);
    const now = Math.floor(Date.now() / 1000);
    const record = this.stateStore.upsertBook({
      partialMd5: book.partialMd5,
      filePath: book.filePath,
      format: book.format,
      title: book.metadata.title,
      authors: book.metadata.authors,
      bookorbitBookId: existing?.bookorbitBookId,
      bookorbitFileId: existing?.bookorbitFileId,
      readStatus: existing?.readStatus,
      progress: existing?.progress ?? {
        chapterIndex: 0,
        charOffset: 0,
        percentage: 0,
        updatedAt: now,
      },
      lastSyncedAt: existing?.lastSyncedAt,
      lastSyncedPercentage: existing?.lastSyncedPercentage,
      addedAt: existing?.addedAt ?? now,
      lastOpenedAt: now,
    });

    if (this.readerState) {
      this.readerState.book.close();
    }
    const cfg = this.configStore.get();
    this.readerState = createReaderViewState(
      book,
      record.progress.chapterIndex,
      cfg.reader.maxWidth,
      cfg.reader.showImages,
      this.stateStore.listHighlights(book.partialMd5),
    );
    const { rows, cols } = this.terminal.getSize();
    if (
      record.progress.chapterIndex === 0 &&
      record.progress.charOffset === 0 &&
      record.progress.percentage > 0.005
    ) {
      await jumpToPercentage(
        this.readerState,
        record.progress.percentage,
        rows,
        cols,
        this.imageCache,
        this.kitty,
      );
    } else {
      await ensureChapterLayout(
        this.readerState,
        rows,
        cols,
        this.imageCache,
        this.kitty,
        record.progress.charOffset,
      );
    }

    this.activeView = 'reader';
    this.toast = '';
    this.scheduleRender();
  }

  private saveCurrentReaderProgress(): void {
    const st = this.readerState;
    if (!st) return;
    this.stateStore.updateProgress(st.book.partialMd5, {
      chapterIndex: st.chapterIndex,
      charOffset: getCurrentCharOffset(st),
      percentage: getCurrentPercentage(st),
      updatedAt: Math.floor(Date.now() / 1000),
    });
  }

  private refreshLibraryList(): void {
    this.libraryState.books = this.stateStore.listBooks();
    applyLibraryFilter(this.libraryState);
  }

  private async scanDownloadDirectory(): Promise<void> {
    const dir = this.configStore.get().downloadDir;
    try {
      await fsp.mkdir(dir, { recursive: true });
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      let changed = false;
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const fullPath = path.join(dir, entry.name);
        if (!isSupportedBookExtension(fullPath)) continue;
        if (this.stateStore.getByFilePath(fullPath)) continue;
        try {
          const parsed = await loadBook(fullPath);
          const now = Math.floor(Date.now() / 1000);
          this.stateStore.upsertBook({
            partialMd5: parsed.partialMd5,
            filePath: parsed.filePath,
            format: parsed.format,
            title: parsed.metadata.title,
            authors: parsed.metadata.authors,
            progress: { chapterIndex: 0, charOffset: 0, percentage: 0, updatedAt: 0 },
            addedAt: now,
          });
          parsed.close();
          changed = true;
        } catch {
          // Skip unreadable files
        }
      }
      if (changed) {
        this.refreshLibraryList();
        void this.preloadSelectedLocalCover();
        this.scheduleRender();
      }
    } catch {
      // Ignore scan errors
    }
  }

  private async preloadSelectedLocalCover(): Promise<void> {
    const book = getSelectedLocalBook(this.libraryState);
    if (!book || this.libraryState.coverBuffers.has(book.partialMd5)) return;
    if (!fs.existsSync(book.filePath)) {
      this.libraryState.coverBuffers.set(book.partialMd5, null);
      return;
    }

    if (book.bookorbitBookId) {
      const cachedCover = path.join(getCoverCacheDir(), `${book.bookorbitBookId}.img`);
      if (fs.existsSync(cachedCover)) {
        try {
          const buf = await fsp.readFile(cachedCover);
          this.libraryState.coverBuffers.set(book.partialMd5, buf);
          this.scheduleRender();
          return;
        } catch {
          // fallback to reading from ebook
        }
      }
    }

    try {
      const parsed = await loadBook(book.filePath);
      const coverId = parsed.metadata.coverImageId;
      const img = coverId ? await parsed.getImage(coverId) : null;
      parsed.close();
      this.libraryState.coverBuffers.set(book.partialMd5, img ? img.data : null);
      this.scheduleRender();
    } catch {
      this.libraryState.coverBuffers.set(book.partialMd5, null);
    }
  }

  private async switchToCatalog(): Promise<void> {
    const client = this.createBookOrbitClient();
    if (!client) {
      this.modal = { kind: 'settings', state: createSettingsModal(this.configStore.get()) };
      this.showToast('请先配置 BookOrbit 服务器与 KOReader 同步凭据');
      return;
    }
    this.activeView = 'catalog';
    this.scheduleRender();
    if (this.catalogState.items.length === 0) {
      await this.loadCatalogPage();
    } else {
      void this.loadSelectedCatalogDetail();
    }
  }

  private async loadCatalogPage(): Promise<void> {
    const client = this.createBookOrbitClient();
    if (!client) return;
    const st = this.catalogState;
    st.loading = true;
    st.error = undefined;
    this.scheduleRender();

    const sortOpt = CATALOG_SORT_OPTIONS[st.sortIndex] ?? CATALOG_SORT_OPTIONS[0]!;
    try {
      const page = await client.listBooks({
        page: st.page,
        size: st.size,
        sort: sortOpt.value,
        q: st.searchQuery || undefined,
        format: st.formatFilter || undefined,
      });
      st.items = page.items;
      st.total = page.total;
      st.page = page.page;
      st.hasNext = page.hasNext;
      st.hasPrevious = page.hasPrevious;
      st.selectedIndex = Math.max(0, Math.min(page.items.length - 1, st.selectedIndex));
      st.loading = false;
      this.scheduleRender();
      void this.loadSelectedCatalogDetail();
    } catch (err) {
      st.loading = false;
      st.error = err instanceof Error ? err.message : String(err);
      this.scheduleRender();
    }
  }

  private async loadSelectedCatalogDetail(): Promise<void> {
    const item = getSelectedCatalogBook(this.catalogState);
    if (!item) return;
    const client = this.createBookOrbitClient();
    if (!client) return;

    if (!this.catalogState.detailCache.has(item.id)) {
      try {
        const detail = await client.getBookDetail(item.id);
        this.catalogState.detailCache.set(item.id, detail);
        this.scheduleRender();
      } catch {
        // ignore background detail fetch failure
      }
    }

    if (item.hasCover && !this.catalogState.coverBuffers.has(item.id)) {
      const coverPath = path.join(getCoverCacheDir(), `${item.id}.img`);
      const savedPath = await client.downloadThumbnail(item.id, coverPath);
      if (savedPath) {
        try {
          const buf = await fsp.readFile(savedPath);
          this.catalogState.coverBuffers.set(item.id, buf);
          this.scheduleRender();
          return;
        } catch {
          // ignore
        }
      }
      this.catalogState.coverBuffers.set(item.id, null);
    }
  }

  private async downloadCatalogBookFile(detail: CatalogBookDetail, file: CatalogFile): Promise<void> {
    const client = this.createBookOrbitClient();
    if (!client) return;

    const cfg = this.configStore.get();
    const rawName = file.devicePath || `${detail.title}.${file.format.toLowerCase()}`;
    const safeName = sanitizeDownloadFilename(rawName, file.format.toLowerCase());
    const destPath = path.join(cfg.downloadDir, safeName);

    this.catalogState.downloading = {
      bookTitle: detail.title,
      fileName: safeName,
      receivedBytes: 0,
      totalBytes: file.sizeBytes ?? file.sourceSizeBytes ?? 0,
    };
    this.scheduleRender();

    let lastRender = 0;
    try {
      const result = await client.downloadFile(file, destPath, (received, total) => {
        if (this.catalogState.downloading) {
          this.catalogState.downloading.receivedBytes = received;
          if (total > 0) this.catalogState.downloading.totalBytes = total;
        }
        const now = Date.now();
        if (now - lastRender > 80) {
          lastRender = now;
          this.scheduleRender();
        }
      });

      const format = file.format.toLowerCase() === 'epub' ? 'epub' : 'mobi';
      const nowSec = Math.floor(Date.now() / 1000);
      const initialPct =
        detail.progressPercentage != null
          ? detail.progressPercentage > 1
            ? detail.progressPercentage / 100
            : detail.progressPercentage
          : 0;

      this.stateStore.upsertBook({
        partialMd5: result.partialMd5,
        filePath: result.filePath,
        format,
        title: detail.title,
        authors: detail.authors,
        bookorbitBookId: detail.id,
        bookorbitFileId: file.id,
        readStatus: detail.readStatus,
        progress: {
          chapterIndex: 0,
          charOffset: 0,
          percentage: initialPct,
          updatedAt: 0,
        },
        addedAt: nowSec,
      });

      this.catalogState.downloading = null;
      this.refreshLibraryList();
      this.showToast(`${ICONS.check} 下载完成: ${detail.title}（按 l / Enter 立即阅读）`, 5000);
    } catch (err) {
      this.catalogState.downloading = null;
      this.showToast(`${ICONS.cross} ${err instanceof Error ? err.message : '下载失败'}`, 5000);
    }
  }

  private async syncAnnotationsForBook(
    client: BookOrbitClient,
    book: LocalBookRecord,
    partialMd5: string,
    inReader: boolean,
  ): Promise<AnnotationSyncSummary | null> {
    let parsedBook: ParsedBook | null = null;
    let shouldClose = false;

    try {
      if (inReader && this.readerState && this.readerState.book.partialMd5 === book.partialMd5) {
        parsedBook = this.readerState.book;
      } else if (fs.existsSync(book.filePath)) {
        parsedBook = await loadBook(book.filePath);
        shouldClose = true;
      } else {
        return null;
      }

      const stored = this.stateStore.getByHash(book.partialMd5);
      const localHighlights = this.stateStore.listHighlights(book.partialMd5);
      const out = await syncBookAnnotations({
        client,
        partialMd5,
        book: parsedBook,
        highlights: localHighlights,
        syncState: stored?.annotationSync,
        bookorbitFileId: stored?.bookorbitFileId,
      });

      if (!out.summary.unmatched) {
        this.stateStore.setBookHighlightsAndSyncState(
          book.partialMd5,
          out.highlights,
          out.syncState,
        );
        if (inReader && this.readerState && this.readerState.book.partialMd5 === book.partialMd5) {
          this.readerState.highlights = this.stateStore.listHighlights(book.partialMd5);
        }
        this.refreshLibraryList();
      }
      return out.summary;
    } finally {
      if (shouldClose && parsedBook) {
        parsedBook.close();
      }
    }
  }

  private async triggerManualSync(book: LocalBookRecord, inReader: boolean): Promise<void> {
    const client = this.createBookOrbitClient();
    if (!client) {
      this.modal = { kind: 'settings', state: createSettingsModal(this.configStore.get()) };
      this.showToast('请先配置 BookOrbit 账号后再同步');
      return;
    }

    let partialMd5 = book.partialMd5;
    if (fs.existsSync(book.filePath)) {
      try {
        partialMd5 = await computePartialMd5(book.filePath);
      } catch {
        // use stored hash
      }
    }

    const syncModal: SyncModalState = { phase: { kind: 'checking' } };
    this.modal = { kind: 'sync', state: syncModal, targetBook: book, inReader };
    this.scheduleRender();

    let annSummary: AnnotationSyncSummary | null = null;
    let annErrorMsg: string | null = null;
    try {
      annSummary = await this.syncAnnotationsForBook(client, book, partialMd5, inReader);
    } catch (err) {
      if (err instanceof BookOrbitError && (err.statusCode === 401 || err.statusCode === 403)) {
        syncModal.phase = {
          kind: 'result',
          ok: false,
          title: '同步失败',
          detail: err.message,
        };
        this.scheduleRender();
        return;
      }
      annErrorMsg = err instanceof Error ? err.message : String(err);
    }

    if (annSummary?.unmatched) {
      syncModal.phase = {
        kind: 'result',
        ok: false,
        title: '未在 BookOrbit 中匹配到此书',
        detail: 'BookOrbit 中未匹配到此文件哈希（请确认已从 BookOrbit 下载或在网页端关联哈希）',
      };
      this.scheduleRender();
      return;
    }

    const annDetail = annErrorMsg
      ? `划线批注同步异常：${annErrorMsg}`
      : formatAnnotationSyncSummary(annSummary);
    if (this.modal?.kind === 'sync') {
      this.modal.annotationDetail = annDetail || undefined;
    }

    const localSnapshot = {
      partialMd5,
      percentage: inReader && this.readerState ? getCurrentPercentage(this.readerState) : book.progress.percentage,
      updatedAt: book.progress.updatedAt,
    };

    const result = await checkRemoteSync(client, localSnapshot);

    if (result.kind === 'unmatched' || result.kind === 'error') {
      syncModal.phase = {
        kind: 'result',
        ok: false,
        title: result.kind === 'unmatched' ? '未在 BookOrbit 中匹配到此书' : '同步失败',
        detail: [result.message, annDetail].filter(Boolean).join('\n'),
      };
      this.scheduleRender();
      return;
    }

    if (result.kind === 'remote_empty') {
      await this.executeManualPush(book, inReader, annDetail);
      return;
    }

    if (result.kind === 'in_sync') {
      this.stateStore.markSynced(book.partialMd5, result.remote.percentage);
      this.refreshLibraryList();
      syncModal.phase = {
        kind: 'result',
        ok: !annErrorMsg,
        title: `阅读进度与划线已同步 (${formatPercent(result.remote.percentage)})`,
        detail: ['本地与 BookOrbit 远端阅读位置一致。', annDetail].filter(Boolean).join('\n'),
      };
      this.scheduleRender();
      return;
    }

    syncModal.phase = {
      kind: 'conflict',
      bookTitle: book.title,
      localPercentage: localSnapshot.percentage,
      localUpdatedAt: localSnapshot.updatedAt,
      remote: result.remote,
      remoteIsAhead: result.remoteIsAhead,
      remoteIsNewer: result.remoteIsNewer,
      selectedOption: result.remoteIsAhead ? 0 : 1,
      ...(annDetail ? { annotationDetail: annDetail } : {}),
    };
    this.scheduleRender();
  }

  private async applyRemoteJump(
    book: LocalBookRecord,
    remote: RemoteProgress,
    inReader: boolean,
  ): Promise<void> {
    const preferredChapter = parseDocFragmentIndex(remote.progress);
    if (inReader && this.readerState) {
      const { rows, cols } = this.terminal.getSize();
      await jumpToPercentage(
        this.readerState,
        remote.percentage,
        rows,
        cols,
        this.imageCache,
        this.kitty,
        preferredChapter,
      );
      this.saveCurrentReaderProgress();
    } else {
      this.stateStore.updateProgress(book.partialMd5, {
        chapterIndex: preferredChapter ?? book.progress.chapterIndex,
        charOffset: 0,
        percentage: remote.percentage,
        updatedAt: remote.timestamp ?? Math.floor(Date.now() / 1000),
      });
    }
    this.stateStore.markSynced(book.partialMd5, remote.percentage);
    this.refreshLibraryList();
    this.modal = null;
    this.showToast(`${ICONS.check} 已跳转到 BookOrbit 远端进度 ${formatPercent(remote.percentage)}`);
  }

  private async executeManualPush(
    book: LocalBookRecord,
    inReader: boolean,
    annotationDetail?: string,
  ): Promise<void> {
    const client = this.createBookOrbitClient();
    if (!client) return;
    if (this.modal?.kind === 'sync') {
      this.modal.state.phase = { kind: 'pushing' };
      this.scheduleRender();
    }

    const pct =
      inReader && this.readerState ? getCurrentPercentage(this.readerState) : book.progress.percentage;
    const res = await pushProgressToBookOrbit(client, {
      partialMd5: book.partialMd5,
      percentage: pct,
      updatedAt: Math.floor(Date.now() / 1000),
    });

    if (this.modal?.kind === 'sync') {
      if (res.ok) {
        this.stateStore.markSynced(book.partialMd5, pct);
        this.refreshLibraryList();
        this.modal.state.phase = {
          kind: 'result',
          ok: true,
          title: `已推送进度 ${formatPercent(pct)} 到 BookOrbit`,
          detail: [
            '其他设备（Web 端 / KOReader）现在可以拉取到此阅读位置。',
            annotationDetail,
          ]
            .filter(Boolean)
            .join('\n'),
        };
      } else {
        this.modal.state.phase = {
          kind: 'result',
          ok: false,
          title: res.unmatched ? 'BookOrbit 未匹配到此文件' : '推送失败',
          detail: [res.message, annotationDetail].filter(Boolean).join('\n'),
        };
      }
      this.scheduleRender();
    }
  }

  private async testSettingsConnection(state: SettingsModalState): Promise<void> {
    const fieldMap = Object.fromEntries(state.fields.map((f) => [f.key, f.value.trim()])) as Record<
      string,
      string
    >;
    const normalized = normalizeServerUrl(fieldMap.serverUrl || '');
    if (!normalized) {
      state.statusOk = false;
      state.statusMessage = `${ICONS.cross} 服务器地址格式无效，请输入 http:// 或 https:// 地址`;
      this.scheduleRender();
      return;
    }

    const rawProxy = fieldMap.proxyUrl || '';
    if (rawProxy && !normalizeProxyUrl(rawProxy)) {
      state.statusOk = false;
      state.statusMessage = `${ICONS.cross} 代理地址格式无效（支持 http://、https://、socks5:// 或 host:port）`;
      this.scheduleRender();
      return;
    }

    const currentCfg = this.configStore.get();
    const passwordMd5 = fieldMap.password
      ? hashPasswordMd5(fieldMap.password)
      : currentCfg.bookorbit.passwordMd5;
    if (!fieldMap.username || !passwordMd5) {
      state.statusOk = false;
      state.statusMessage = `${ICONS.warning} 请输入 KOReader 用户名与密码`;
      this.scheduleRender();
      return;
    }

    state.testing = true;
    state.statusOk = undefined;
    state.statusMessage = `${ICONS.sync} 正在连接 ${normalized}${rawProxy ? ` (经由代理 ${rawProxy})` : ''} …`;
    this.scheduleRender();

    try {
      const client = new BookOrbitClient({
        serverUrl: normalized,
        username: fieldMap.username,
        passwordMd5,
        deviceId: currentCfg.bookorbit.deviceId,
        deviceName: fieldMap.deviceName || 'TUIReader',
        proxyUrl: rawProxy || undefined,
      });
      const auth = await client.testAuth();
      state.statusOk = true;
      state.statusMessage = `${ICONS.check} 连接成功！已认证用户: ${auth.username}`;
    } catch (err) {
      state.statusOk = false;
      state.statusMessage = `${ICONS.cross} ${err instanceof Error ? err.message : '连接失败'}`;
    } finally {
      state.testing = false;
      this.scheduleRender();
    }
  }

  private saveSettingsModal(state: SettingsModalState): void {
    const fieldMap = Object.fromEntries(state.fields.map((f) => [f.key, f.value.trim()])) as Record<
      string,
      string
    >;

    if (fieldMap.serverUrl && !normalizeServerUrl(fieldMap.serverUrl)) {
      state.statusOk = false;
      state.statusMessage = `${ICONS.cross} 服务器地址格式无效，无法保存`;
      this.scheduleRender();
      return;
    }
    if (fieldMap.proxyUrl && !normalizeProxyUrl(fieldMap.proxyUrl)) {
      state.statusOk = false;
      state.statusMessage = `${ICONS.cross} 代理地址格式无效，无法保存`;
      this.scheduleRender();
      return;
    }

    this.configStore.update((cfg) => {
      cfg.bookorbit.serverUrl = fieldMap.serverUrl || '';
      cfg.bookorbit.username = fieldMap.username || '';
      if (fieldMap.password) {
        cfg.bookorbit.passwordMd5 = hashPasswordMd5(fieldMap.password);
      }
      cfg.bookorbit.proxyUrl = fieldMap.proxyUrl ? normalizeProxyUrl(fieldMap.proxyUrl) || '' : '';
      cfg.bookorbit.deviceName = fieldMap.deviceName || 'TUIReader';
      if (fieldMap.downloadDir) {
        cfg.downloadDir = fieldMap.downloadDir.startsWith('~')
          ? path.join(process.env.HOME || '', fieldMap.downloadDir.slice(1))
          : path.resolve(fieldMap.downloadDir);
      }
      return cfg;
    });

    this.modal = null;
    this.showToast(`${ICONS.check} BookOrbit 设置已保存`);
    if (this.activeView === 'catalog') {
      void this.loadCatalogPage();
    }
  }
}
