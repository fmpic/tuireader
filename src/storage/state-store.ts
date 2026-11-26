import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getStateFilePath } from '../config/paths.js';

export interface ReadingProgressState {
  chapterIndex: number;
  charOffset: number;
  percentage: number; // 0..1
  updatedAt: number; // unix seconds
}

export type HighlightDrawer = 'lighten' | 'underscore' | 'strikeout' | 'invert';

export function formatDeviceDatetime(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

export function buildAnnotationKey(datetime: string, pos0: string): string {
  return crypto.createHash('md5').update(`${datetime}|${pos0}`, 'utf8').digest('hex');
}

export function normalizeHighlightNote(note: string | null | undefined): string | undefined {
  if (note === null || note === undefined) return undefined;
  return note.trim() !== '' ? note.slice(0, 5000) : undefined;
}

export interface BookHighlight {
  id: string;
  chapterIndex: number;
  chapterTitle?: string;
  startOffset: number;
  endOffset: number;
  text: string;
  note?: string;
  color?: string;
  drawer?: HighlightDrawer;
  datetime: string; // 'YYYY-MM-DD HH:mm:ss' (KOReader/BookOrbit identity)
  datetimeUpdated?: string; // 'YYYY-MM-DD HH:mm:ss'
  pos0?: string; // CREngine XPointer start
  pos1?: string; // CREngine XPointer end
  pageno?: number;
  createdAt: number; // unix seconds
}

export interface BookAnnotationSyncState {
  exchangedAt?: number; // unix seconds; marks sidecarState = 'known'
  watermark?: string; // 'YYYY-MM-DD HH:mm:ss'
  signature?: string;
  applied?: Record<string, string>; // md5(datetime|pos0) -> effective stamp
  noteHashes?: Record<string, number>; // md5(datetime|pos0) -> djb2(note)
  notesAt?: string; // 'YYYY-MM-DD HH:mm:ss'
  positionIncompatible?: boolean;
  matchVerifiedAt?: number;
}

export interface LocalBookRecord {
  partialMd5: string;
  filePath: string;
  format: 'epub' | 'mobi';
  title: string;
  authors: string[];
  bookorbitBookId?: number;
  bookorbitFileId?: number;
  readStatus?: string | null;
  progress: ReadingProgressState;
  highlights?: BookHighlight[];
  annotationSync?: BookAnnotationSyncState;
  lastSyncedAt?: number;
  lastSyncedPercentage?: number;
  addedAt: number;
  lastOpenedAt?: number;
}

interface PersistedState {
  version: 1;
  books: Record<string, LocalBookRecord>; // keyed by partialMd5
}

export class StateStore {
  private readonly filePath: string;
  private state: PersistedState;

  constructor(filePath = getStateFilePath()) {
    this.filePath = filePath;
    this.state = this.loadFromDisk();
  }

  private loadFromDisk(): PersistedState {
    try {
      if (!fs.existsSync(this.filePath)) {
        return { version: 1, books: {} };
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      if (parsed && typeof parsed.books === 'object' && parsed.books !== null) {
        return { version: 1, books: parsed.books };
      }
    } catch {
      // Ignore corrupt state file and start clean.
    }
    return { version: 1, books: {} };
  }

  save(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  listBooks(): LocalBookRecord[] {
    return Object.values(this.state.books).sort((a, b) => {
      const aTime = a.lastOpenedAt ?? a.addedAt;
      const bTime = b.lastOpenedAt ?? b.addedAt;
      return bTime - aTime;
    });
  }

  getByHash(partialMd5: string): LocalBookRecord | undefined {
    return this.state.books[partialMd5];
  }

  getByFilePath(filePath: string): LocalBookRecord | undefined {
    const resolved = path.resolve(filePath);
    return Object.values(this.state.books).find((b) => path.resolve(b.filePath) === resolved);
  }

  getByBookOrbitId(bookId: number): LocalBookRecord | undefined {
    return Object.values(this.state.books).find((b) => b.bookorbitBookId === bookId);
  }

  upsertBook(record: LocalBookRecord): LocalBookRecord {
    const existing = this.state.books[record.partialMd5];
    const merged: LocalBookRecord = {
      ...existing,
      ...record,
      filePath: path.resolve(record.filePath),
      progress: record.progress ?? existing?.progress ?? {
        chapterIndex: 0,
        charOffset: 0,
        percentage: 0,
        updatedAt: Math.floor(Date.now() / 1000),
      },
      highlights: record.highlights ?? existing?.highlights ?? [],
      annotationSync: record.annotationSync ?? existing?.annotationSync,
    };
    this.state.books[record.partialMd5] = merged;
    this.save();
    return merged;
  }

  listHighlights(partialMd5: string): BookHighlight[] {
    const existing = this.state.books[partialMd5];
    if (!existing?.highlights) return [];
    return existing.highlights
      .map((h) => ({
        ...h,
        datetime:
          h.datetime && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(h.datetime)
            ? h.datetime
            : formatDeviceDatetime(new Date((h.createdAt || Math.floor(Date.now() / 1000)) * 1000)),
      }))
      .sort(
        (a, b) =>
          a.chapterIndex - b.chapterIndex ||
          a.startOffset - b.startOffset ||
          a.createdAt - b.createdAt,
      );
  }

  saveHighlight(
    partialMd5: string,
    input: {
      chapterIndex: number;
      chapterTitle?: string;
      startOffset: number;
      endOffset: number;
      text: string;
      note?: string;
      color?: string;
      drawer?: HighlightDrawer;
      pos0?: string;
      pos1?: string;
    },
    resolveMergedText?: (startOffset: number, endOffset: number) => string,
    resolveMergedXPointer?: (
      startOffset: number,
      endOffset: number,
      text: string,
    ) => { pos0: string; pos1: string },
  ): BookHighlight | undefined {
    const existing = this.state.books[partialMd5];
    if (!existing || input.endOffset <= input.startOffset) return undefined;

    const nowDate = new Date();
    const nowStr = formatDeviceDatetime(nowDate);
    const nowSec = Math.floor(nowDate.getTime() / 1000);

    const current = this.listHighlights(partialMd5);
    let mergedStart = input.startOffset;
    let mergedEnd = input.endOffset;
    let reusedId: string | undefined;
    let reusedDatetime: string | undefined;
    let preservedNote = normalizeHighlightNote(input.note);
    let preservedColor = input.color;
    let preservedDrawer = input.drawer;
    let wasMerged = false;

    const remaining: BookHighlight[] = [];
    for (const h of current) {
      if (
        h.chapterIndex === input.chapterIndex &&
        h.startOffset <= mergedEnd &&
        h.endOffset >= mergedStart
      ) {
        wasMerged = true;
        mergedStart = Math.min(mergedStart, h.startOffset);
        mergedEnd = Math.max(mergedEnd, h.endOffset);
        if (!reusedId) reusedId = h.id;
        if (!reusedDatetime || h.datetime < reusedDatetime) {
          reusedDatetime = h.datetime;
        }
        if (!preservedNote && h.note) preservedNote = normalizeHighlightNote(h.note);
        if (!preservedColor && h.color) preservedColor = h.color;
        if (!preservedDrawer && h.drawer) preservedDrawer = h.drawer;
      } else {
        remaining.push(h);
      }
    }

    const finalText =
      (mergedStart !== input.startOffset || mergedEnd !== input.endOffset) && resolveMergedText
        ? resolveMergedText(mergedStart, mergedEnd) || input.text
        : input.text;

    let pos0 = input.pos0;
    let pos1 = input.pos1;
    if (resolveMergedXPointer && (!pos0 || !pos1 || mergedStart !== input.startOffset || mergedEnd !== input.endOffset)) {
      const xp = resolveMergedXPointer(mergedStart, mergedEnd, finalText);
      pos0 = xp.pos0;
      pos1 = xp.pos1;
    }

    const created: BookHighlight = {
      id: reusedId ?? crypto.randomUUID(),
      chapterIndex: input.chapterIndex,
      chapterTitle: input.chapterTitle,
      startOffset: mergedStart,
      endOffset: mergedEnd,
      text: finalText,
      ...(preservedNote ? { note: preservedNote } : {}),
      color: preservedColor || 'yellow',
      drawer: preservedDrawer || 'lighten',
      datetime: reusedDatetime ?? nowStr,
      ...(wasMerged ? { datetimeUpdated: nowStr } : {}),
      ...(pos0 ? { pos0 } : {}),
      ...(pos1 ? { pos1 } : {}),
      createdAt: nowSec,
    };

    remaining.push(created);
    remaining.sort(
      (a, b) =>
        a.chapterIndex - b.chapterIndex ||
        a.startOffset - b.startOffset ||
        a.createdAt - b.createdAt,
    );
    existing.highlights = remaining;
    this.save();
    return created;
  }

  updateHighlightNote(
    partialMd5: string,
    highlightId: string,
    note: string | null | undefined,
  ): BookHighlight | undefined {
    const existing = this.state.books[partialMd5];
    if (!existing?.highlights) return undefined;
    const list = this.listHighlights(partialMd5);
    const target = list.find((h) => h.id === highlightId);
    if (!target) return undefined;

    const normalized = normalizeHighlightNote(note);
    if (target.note === normalized) {
      return target;
    }

    if (normalized) {
      target.note = normalized;
    } else {
      delete target.note;
    }
    target.datetimeUpdated = formatDeviceDatetime(new Date());
    existing.highlights = list;
    this.save();
    return target;
  }

  setBookHighlightsAndSyncState(
    partialMd5: string,
    highlights: BookHighlight[],
    annotationSync: BookAnnotationSyncState,
  ): void {
    const existing = this.state.books[partialMd5];
    if (!existing) return;
    existing.highlights = [...highlights].sort(
      (a, b) =>
        a.chapterIndex - b.chapterIndex ||
        a.startOffset - b.startOffset ||
        a.createdAt - b.createdAt,
    );
    existing.annotationSync = annotationSync;
    this.save();
  }

  removeHighlight(partialMd5: string, highlightId: string): boolean {
    const existing = this.state.books[partialMd5];
    if (!existing?.highlights) return false;
    const before = existing.highlights.length;
    existing.highlights = existing.highlights.filter((h) => h.id !== highlightId);
    if (existing.highlights.length === before) return false;
    this.save();
    return true;
  }

  removeHighlightsInRange(
    partialMd5: string,
    chapterIndex: number,
    startOffset: number,
    endOffset: number,
  ): number {
    const existing = this.state.books[partialMd5];
    if (!existing?.highlights) return 0;
    const before = existing.highlights.length;
    existing.highlights = existing.highlights.filter(
      (h) =>
        !(
          h.chapterIndex === chapterIndex &&
          h.startOffset < endOffset &&
          h.endOffset > startOffset
        ),
    );
    const removed = before - existing.highlights.length;
    if (removed > 0) this.save();
    return removed;
  }

  updateProgress(partialMd5: string, progress: Partial<ReadingProgressState>): LocalBookRecord | undefined {
    const existing = this.state.books[partialMd5];
    if (!existing) return undefined;
    existing.progress = {
      ...existing.progress,
      ...progress,
      updatedAt: progress.updatedAt ?? Math.floor(Date.now() / 1000),
    };
    existing.lastOpenedAt = Math.floor(Date.now() / 1000);
    this.save();
    return existing;
  }

  markSynced(partialMd5: string, percentage: number): void {
    const existing = this.state.books[partialMd5];
    if (!existing) return;
    existing.lastSyncedAt = Math.floor(Date.now() / 1000);
    existing.lastSyncedPercentage = percentage;
    this.save();
  }

  removeBook(partialMd5: string): boolean {
    if (!(partialMd5 in this.state.books)) return false;
    delete this.state.books[partialMd5];
    this.save();
    return true;
  }
}
