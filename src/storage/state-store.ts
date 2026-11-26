import fs from 'node:fs';
import path from 'node:path';
import { getStateFilePath } from '../config/paths.js';

export interface ReadingProgressState {
  chapterIndex: number;
  charOffset: number;
  percentage: number; // 0..1
  updatedAt: number; // unix seconds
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
    };
    this.state.books[record.partialMd5] = merged;
    this.save();
    return merged;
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
