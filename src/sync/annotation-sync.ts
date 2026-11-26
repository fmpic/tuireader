/**
 * Two-way highlight and note exchange with BookOrbit, ported directly from
 * `bookorbit.koplugin/bookorbit_annotations.lua` and `bookorbit_sidecar.lua`.
 */

import crypto from 'node:crypto';
import type { ParsedBook } from '../formats/types.js';
import {
  buildAnnotationKey,
  formatDeviceDatetime,
  normalizeHighlightNote,
  type BookAnnotationSyncState,
  type BookHighlight,
  type HighlightDrawer,
} from '../storage/state-store.js';
import {
  BookOrbitClient,
  BookOrbitError,
  type ExchangeAckAppliedItem,
  type ExchangeAckDeletedItem,
  type ExchangeAddEntry,
  type ExchangeDeleteEntry,
  type ExchangeEditEntry,
  type KoreaderWireAnnotation,
} from './bookorbit-client.js';
import {
  chapterHighlightToXPointer,
  normalizeAnnotationText,
  resolveXPointerInBook,
} from './xpointer.js';

const MAX_KEYS_PER_BOOK = 5000;
const MAX_PULL_ROUNDS = 10;
const UPLOAD_CHUNK = 50;
const ALLOWED_DRAWERS = new Set<HighlightDrawer>([
  'lighten',
  'underscore',
  'strikeout',
  'invert',
]);

export interface AnnotationSyncSummary {
  uploaded: number;
  applied: number;
  deleted: number;
  failed: number;
  legacyUploadOnly?: boolean;
  positionIncompatible?: boolean;
  unmatched?: boolean;
}

function djb2Hash(text: string): number {
  let hash = 5381;
  const buf = Buffer.from(text, 'utf8');
  for (let i = 0; i < buf.length; i++) {
    hash = (hash * 33 + buf[i]!) >>> 0;
  }
  return hash;
}

function noteHashValue(note?: string): number {
  const norm = normalizeHighlightNote(note);
  return norm ? djb2Hash(norm) : 0;
}

function normalizePos(pos?: string | null): string {
  return (pos ?? '').trim();
}

function normalizeDrawer(drawer?: string | null): HighlightDrawer {
  if (drawer && ALLOWED_DRAWERS.has(drawer as HighlightDrawer)) {
    return drawer as HighlightDrawer;
  }
  return 'lighten';
}

function isDeviceDatetime(val?: string | null): val is string {
  return typeof val === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(val);
}

function readWatermark(syncState: BookAnnotationSyncState, deviceNow: string): string {
  const wm = syncState.watermark || '';
  if (wm > deviceNow) {
    syncState.watermark = '';
    return '';
  }
  return wm;
}

function advanceWatermark(
  syncState: BookAnnotationSyncState,
  maxDatetime: string,
  deviceNow: string,
): void {
  if (!maxDatetime) return;
  const capped = maxDatetime > deviceNow ? deviceNow : maxDatetime;
  if (capped > (syncState.watermark || '')) {
    syncState.watermark = capped;
  }
}

function pruneApplied(syncState: BookAnnotationSyncState): void {
  if (!syncState.applied) return;
  const wm = syncState.watermark || '';
  const next: Record<string, string> = {};
  let kept = 0;
  for (const [k, stamp] of Object.entries(syncState.applied)) {
    if (stamp > wm) {
      next[k] = stamp;
      kept++;
    }
  }
  syncState.applied = kept > 0 ? next : undefined;
}

function rememberApplied(
  syncState: BookAnnotationSyncState,
  stamps: { key: string; stamp: string }[],
): void {
  if (stamps.length === 0) return;
  const applied: Record<string, string> = { ...(syncState.applied ?? {}) };
  for (const entry of stamps) {
    applied[entry.key] = entry.stamp;
  }
  syncState.applied =
    Object.keys(applied).length <= MAX_KEYS_PER_BOOK ? applied : undefined;
  pruneApplied(syncState);
}

function isAppliedCopy(
  syncState: BookAnnotationSyncState,
  key: string,
  effective: string,
): boolean {
  return Boolean(syncState.applied && syncState.applied[key] === effective);
}

function rememberNotes(
  syncState: BookAnnotationSyncState,
  items: KoreaderWireAnnotation[],
  nowStr: string,
): void {
  if (items.length > MAX_KEYS_PER_BOOK) {
    syncState.noteHashes = undefined;
    syncState.notesAt = undefined;
    return;
  }
  const hashes: Record<string, number> = {};
  for (const item of items) {
    const k = buildAnnotationKey(item.datetime, item.pos0);
    hashes[k] = noteHashValue(item.note);
  }
  syncState.noteHashes = hashes;
  syncState.notesAt = nowStr;
}

function noteEditedSince(
  syncState: BookAnnotationSyncState,
  item: KoreaderWireAnnotation,
): boolean {
  if (!syncState.noteHashes) return false;
  const key = buildAnnotationKey(item.datetime, item.pos0);
  const remembered = syncState.noteHashes[key];
  return remembered !== undefined && remembered !== noteHashValue(item.note);
}

/**
 * Ensures every local `BookHighlight` has valid `datetime`, `pos0`, and `pos1`,
 * then converts them into BookOrbit's wire payload format.
 */
export function prepareWireAnnotations(
  highlights: BookHighlight[],
  book: ParsedBook,
): {
  hydratedHighlights: BookHighlight[];
  wireItems: KoreaderWireAnnotation[];
  maxDatetime: string;
  signature: string;
} {
  const hydratedHighlights: BookHighlight[] = [];
  const wireItems: KoreaderWireAnnotation[] = [];
  let maxDatetime = '';
  let sum = 0;
  let mix = 0;

  for (const raw of highlights) {
    const chapter = book.chapters[raw.chapterIndex];
    if (!chapter) continue;

    const datetime = isDeviceDatetime(raw.datetime)
      ? raw.datetime
      : formatDeviceDatetime(new Date((raw.createdAt || Math.floor(Date.now() / 1000)) * 1000));
    const datetimeUpdated = isDeviceDatetime(raw.datetimeUpdated) ? raw.datetimeUpdated : undefined;
    const note = normalizeHighlightNote(raw.note);
    const drawer = normalizeDrawer(raw.drawer);
    const color = (raw.color || 'yellow').slice(0, 30);

    let pos0 = raw.pos0;
    let pos1 = raw.pos1;
    if (!pos0 || !pos1) {
      const generated = chapterHighlightToXPointer(
        chapter,
        raw.startOffset,
        raw.endOffset,
        raw.text,
      );
      pos0 = generated.pos0;
      pos1 = generated.pos1;
    }

    const hydrated: BookHighlight = {
      ...raw,
      chapterTitle: raw.chapterTitle || chapter.title,
      datetime,
      ...(datetimeUpdated ? { datetimeUpdated } : {}),
      ...(note ? { note } : {}),
      drawer,
      color,
      pos0,
      pos1,
    };
    if (!note) delete hydrated.note;
    hydratedHighlights.push(hydrated);

    const wire: KoreaderWireAnnotation = {
      datetime,
      ...(datetimeUpdated ? { datetimeUpdated } : {}),
      drawer,
      color,
      text: raw.text.slice(0, 10000),
      ...(note ? { note: note.slice(0, 5000) } : {}),
      chapter: (raw.chapterTitle || chapter.title).slice(0, 500),
      ...(typeof raw.pageno === 'number' && raw.pageno >= 0
        ? { pageno: Math.floor(raw.pageno) }
        : {}),
      posFormat: 'xpointer',
      pos0: pos0.slice(0, 4000),
      pos1: pos1.slice(0, 4000),
    };
    wireItems.push(wire);

    const effective = wire.datetimeUpdated || wire.datetime;
    if (effective > maxDatetime) maxDatetime = effective;

    const sigInput = `${wire.datetime}|${wire.pos0.length}|${wire.pos0.slice(0, 24)}|${wire.pos0.slice(-24)}|${wire.datetimeUpdated || ''}|${wire.note || ''}`;
    const h = djb2Hash(sigInput);
    sum = (sum + h) >>> 0;
    mix = (mix + Math.imul(h, (h % 8191) + 1)) >>> 0;
  }

  return {
    hydratedHighlights,
    wireItems,
    maxDatetime,
    signature: `${wireItems.length}:${maxDatetime}:${sum}:${mix}`,
  };
}

function sameRangeAndText(
  local: BookHighlight,
  entry: { text?: string | null; pos0?: string | null; pos1?: string | null },
): boolean {
  const entryText = normalizeAnnotationText(entry.text ?? '');
  const entryPos0 = normalizePos(entry.pos0);
  if (!entryText || !entryPos0) return false;
  if (normalizeAnnotationText(local.text) !== entryText) return false;
  if (normalizePos(local.pos0) !== entryPos0) return false;
  const entryPos1 = normalizePos(entry.pos1);
  if (entryPos1 && normalizePos(local.pos1) !== entryPos1) return false;
  return true;
}

function findMatchingHighlightIndex(
  highlights: BookHighlight[],
  claimedIds: Set<string>,
  entry: {
    key?: string | null;
    datetime?: string | null;
    text?: string | null;
    pos0?: string | null;
    pos1?: string | null;
  },
): number {
  // 1. Exact external key match (`md5(datetime|pos0)`) when server provides `key` (edit / delete)
  if (entry.key) {
    const keyHits: number[] = [];
    for (let i = 0; i < highlights.length; i++) {
      const h = highlights[i]!;
      if (claimedIds.has(h.id) || !h.pos0) continue;
      if (buildAnnotationKey(h.datetime, h.pos0) === entry.key) {
        keyHits.push(i);
      }
    }
    if (keyHits.length === 1) return keyHits[0]!;
  }

  // 2. Unique `datetime` match (matching `IdentityIndex:find` in `bookorbit_annotations.lua`)
  if (entry.datetime) {
    const dtHits: number[] = [];
    for (let i = 0; i < highlights.length; i++) {
      const h = highlights[i]!;
      if (claimedIds.has(h.id)) continue;
      if (h.datetime === entry.datetime) {
        dtHits.push(i);
      }
    }
    if (dtHits.length === 1) return dtHits[0]!;
  }

  // 3. Normalized range + text match
  for (let i = 0; i < highlights.length; i++) {
    const h = highlights[i]!;
    if (claimedIds.has(h.id)) continue;
    if (sameRangeAndText(h, entry)) {
      return i;
    }
  }

  return -1;
}

export function applyServerChangesToBook(
  book: ParsedBook,
  highlights: BookHighlight[],
  toApply: {
    add?: ExchangeAddEntry[];
    edit?: ExchangeEditEntry[];
    delete?: ExchangeDeleteEntry[];
  },
): {
  nextHighlights: BookHighlight[];
  applied: ExchangeAckAppliedItem[];
  deleted: ExchangeAckDeletedItem[];
  appliedCount: number;
  deletedCount: number;
  failedCount: number;
  stamps: { key: string; stamp: string }[];
} {
  const list = highlights.map((h) => ({ ...h }));
  const claimedIds = new Set<string>();
  const applied: ExchangeAckAppliedItem[] = [];
  const deleted: ExchangeAckDeletedItem[] = [];
  const stamps: { key: string; stamp: string }[] = [];
  let appliedCount = 0;
  let deletedCount = 0;
  let failedCount = 0;

  const recordStamp = (h: BookHighlight) => {
    if (!h.pos0 || !h.datetime) return;
    stamps.push({
      key: buildAnnotationKey(h.datetime, h.pos0),
      stamp: h.datetimeUpdated || h.datetime,
    });
  };

  for (const entry of toApply.add ?? []) {
    const existingIdx = findMatchingHighlightIndex(list, claimedIds, entry);
    if (existingIdx >= 0) {
      const existing = list[existingIdx]!;
      claimedIds.add(existing.id);
      const resolved = resolveXPointerInBook(book, {
        pos0: entry.pos0 || existing.pos0,
        pos1: entry.pos1 || existing.pos1,
        text: entry.text || existing.text,
      });
      if (!resolved.ok) {
        applied.push({ serverId: entry.serverId, version: entry.version, status: 'failed' });
        failedCount++;
        continue;
      }

      existing.chapterIndex = resolved.chapterIndex;
      existing.chapterTitle =
        entry.chapter || book.chapters[resolved.chapterIndex]?.title || existing.chapterTitle;
      existing.startOffset = resolved.startOffset;
      existing.endOffset = resolved.endOffset;
      existing.text = entry.text || resolved.text;
      existing.pos0 = resolved.pos0;
      existing.pos1 = resolved.pos1;
      if (isDeviceDatetime(entry.datetime)) existing.datetime = entry.datetime;
      if (isDeviceDatetime(entry.datetimeUpdated)) existing.datetimeUpdated = entry.datetimeUpdated;
      existing.drawer = normalizeDrawer(entry.drawer || existing.drawer);
      existing.color = entry.color || existing.color || 'yellow';
      const normNote = normalizeHighlightNote(entry.note);
      if (normNote) existing.note = normNote;
      else delete existing.note;

      recordStamp(existing);
      appliedCount++;
      applied.push({
        serverId: entry.serverId,
        version: entry.version,
        status: 'applied',
        verified: true,
        corrected: resolved.corrected,
        pos0: existing.pos0,
        pos1: existing.pos1,
        ...(typeof existing.pageno === 'number' ? { pageno: existing.pageno } : {}),
        ...(isDeviceDatetime(entry.datetimeUpdated)
          ? { datetimeUpdated: entry.datetimeUpdated }
          : {}),
      });
      continue;
    }

    if (entry.posFormat !== 'xpointer') {
      applied.push({ serverId: entry.serverId, version: entry.version, status: 'failed' });
      failedCount++;
      continue;
    }

    const resolved = resolveXPointerInBook(book, entry);
    if (!resolved.ok) {
      applied.push({ serverId: entry.serverId, version: entry.version, status: 'failed' });
      failedCount++;
      continue;
    }

    const normNote = normalizeHighlightNote(entry.note);
    const created: BookHighlight = {
      id: crypto.randomUUID(),
      chapterIndex: resolved.chapterIndex,
      chapterTitle: entry.chapter || book.chapters[resolved.chapterIndex]?.title,
      startOffset: resolved.startOffset,
      endOffset: resolved.endOffset,
      text: entry.text || resolved.text,
      ...(normNote ? { note: normNote } : {}),
      color: entry.color || 'yellow',
      drawer: normalizeDrawer(entry.drawer),
      datetime: isDeviceDatetime(entry.datetime)
        ? entry.datetime
        : formatDeviceDatetime(new Date()),
      ...(isDeviceDatetime(entry.datetimeUpdated)
        ? { datetimeUpdated: entry.datetimeUpdated }
        : {}),
      pos0: resolved.pos0,
      pos1: resolved.pos1,
      ...(typeof entry.pageno === 'number' && entry.pageno >= 0 ? { pageno: entry.pageno } : {}),
      createdAt: Math.floor(Date.now() / 1000),
    };
    list.push(created);
    claimedIds.add(created.id);
    recordStamp(created);
    appliedCount++;
    applied.push({
      serverId: entry.serverId,
      version: entry.version,
      status: 'applied',
      verified: true,
      corrected: resolved.corrected,
      pos0: created.pos0,
      pos1: created.pos1,
      ...(typeof created.pageno === 'number' ? { pageno: created.pageno } : {}),
      ...(isDeviceDatetime(entry.datetimeUpdated)
        ? { datetimeUpdated: entry.datetimeUpdated }
        : {}),
    });
  }

  for (const entry of toApply.edit ?? []) {
    const idx = findMatchingHighlightIndex(list, claimedIds, entry);
    if (idx < 0) {
      applied.push({ serverId: entry.serverId, version: entry.version, status: 'failed' });
      failedCount++;
      continue;
    }
    const existing = list[idx]!;
    claimedIds.add(existing.id);

    let corrected = false;
    if (entry.pos0 || entry.pos1) {
      const resolved = resolveXPointerInBook(book, {
        pos0: entry.pos0 || existing.pos0,
        pos1: entry.pos1 ?? existing.pos1,
        text: entry.text || existing.text,
      });
      if (!resolved.ok) {
        applied.push({ serverId: entry.serverId, version: entry.version, status: 'failed' });
        failedCount++;
        continue;
      }
      existing.chapterIndex = resolved.chapterIndex;
      existing.startOffset = resolved.startOffset;
      existing.endOffset = resolved.endOffset;
      existing.pos0 = resolved.pos0;
      existing.pos1 = resolved.pos1;
      corrected = resolved.corrected;
    }

    if (entry.text && entry.text.trim()) existing.text = entry.text;
    if (entry.chapter) existing.chapterTitle = entry.chapter;
    existing.drawer = normalizeDrawer(entry.drawer || existing.drawer);
    existing.color = entry.color || existing.color || 'yellow';
    if (isDeviceDatetime(entry.datetimeUpdated)) {
      existing.datetimeUpdated = entry.datetimeUpdated;
    }
    const normNote = normalizeHighlightNote(entry.note);
    if (normNote) existing.note = normNote;
    else delete existing.note;

    recordStamp(existing);
    appliedCount++;
    applied.push({
      serverId: entry.serverId,
      version: entry.version,
      status: 'applied',
      verified: true,
      corrected,
      pos0: existing.pos0,
      pos1: existing.pos1,
      ...(typeof existing.pageno === 'number' ? { pageno: existing.pageno } : {}),
      ...(isDeviceDatetime(entry.datetimeUpdated)
        ? { datetimeUpdated: entry.datetimeUpdated }
        : {}),
    });
  }

  for (const entry of toApply.delete ?? []) {
    const idx = findMatchingHighlightIndex(list, claimedIds, entry);
    if (idx >= 0) {
      list.splice(idx, 1);
      deletedCount++;
    }
    deleted.push({ serverId: entry.serverId, status: 'applied' });
  }

  list.sort(
    (a, b) =>
      a.chapterIndex - b.chapterIndex ||
      a.startOffset - b.startOffset ||
      a.createdAt - b.createdAt,
  );

  return {
    nextHighlights: list,
    applied,
    deleted,
    appliedCount,
    deletedCount,
    failedCount,
    stamps,
  };
}

/**
 * Executes a full two-way highlight & note sync for one book with BookOrbit.
 */
export async function syncBookAnnotations(params: {
  client: BookOrbitClient;
  partialMd5: string;
  book: ParsedBook;
  highlights: BookHighlight[];
  syncState?: BookAnnotationSyncState;
  bookorbitFileId?: number;
}): Promise<{
  summary: AnnotationSyncSummary;
  highlights: BookHighlight[];
  syncState: BookAnnotationSyncState;
}> {
  const hash = params.partialMd5.toLowerCase();
  const syncState: BookAnnotationSyncState = structuredClone(params.syncState ?? {});
  const prepared = prepareWireAnnotations(params.highlights, params.book);
  let currentHighlights = prepared.hydratedHighlights;

  // Step 1: Ensure hash is matched on server if not recently verified
  const nowSec = Math.floor(Date.now() / 1000);
  if (!syncState.matchVerifiedAt || nowSec - syncState.matchVerifiedAt > 24 * 3600) {
    try {
      const matchRes = await params.client.matchCheck([hash], [
        {
          hash,
          title: params.book.metadata.title,
          authors: params.book.metadata.authors.join(', '),
          lastOpen: nowSec,
          source: 'current_file',
          bookFileId: params.bookorbitFileId,
        },
      ]);
      const matched = matchRes.matches.find((m) => m.hash.toLowerCase() === hash);
      if (matched) {
        syncState.matchVerifiedAt = nowSec;
        syncState.positionIncompatible = matched.positionCompatible === false || undefined;
      }
    } catch (err) {
      // Allow exchangeAnnotations itself to determine match/auth status if match-check is unavailable
      if (err instanceof BookOrbitError && (err.statusCode === 401 || err.statusCode === 403)) {
        throw err;
      }
    }
  }

  if (syncState.positionIncompatible) {
    return {
      summary: {
        uploaded: 0,
        applied: 0,
        deleted: 0,
        failed: 0,
        positionIncompatible: true,
      },
      highlights: currentHighlights,
      syncState,
    };
  }

  // Step 2: Determine sidecarState & complete key list (matching `BookOrbitSidecar.resolveExchangeState`)
  const rawSidecarState: 'known' | 'new' | undefined = syncState.exchangedAt
    ? 'known'
    : prepared.wireItems.length === 0
      ? 'new'
      : undefined;

  let sidecarState: 'known' | 'new' | undefined;
  let keysComplete = prepared.wireItems.length <= MAX_KEYS_PER_BOOK;
  if (rawSidecarState !== undefined) {
    const supportsSidecar = await params.client.supportsCapability('sidecarState');
    if (supportsSidecar === true) {
      sidecarState = rawSidecarState;
    } else if (rawSidecarState === 'new') {
      keysComplete = false;
    }
  }

  const keys = keysComplete
    ? prepared.wireItems.map((item) => ({
        k: buildAnnotationKey(item.datetime, item.pos0),
        dt: item.datetime,
      }))
    : [];

  // Step 3: Compute upload delta using watermark + echo suppression + note edit detection
  const deviceNow = formatDeviceDatetime(new Date());
  const watermark = readWatermark(syncState, deviceNow);
  const delta: KoreaderWireAnnotation[] = [];

  for (const item of prepared.wireItems) {
    const effective = item.datetimeUpdated || item.datetime;
    const key = buildAnnotationKey(item.datetime, item.pos0);
    if (noteEditedSince(syncState, item) && effective <= (syncState.notesAt || watermark)) {
      delta.push({ ...item, datetimeUpdated: deviceNow });
    } else if (effective > watermark && !isAppliedCopy(syncState, key, effective)) {
      delta.push(item);
    }
  }

  const summary: AnnotationSyncSummary = {
    uploaded: 0,
    applied: 0,
    deleted: 0,
    failed: 0,
  };

  // Step 4: Upload chunks via `/koreader/plugin/annotations/exchange` (with 404 fallback to legacy one-way upload)
  let cursor = 0;
  let firstRequest = true;
  let latestBookResult:
    | {
        toApply: {
          add: ExchangeAddEntry[];
          edit: ExchangeEditEntry[];
          delete: ExchangeDeleteEntry[];
        };
        more: boolean;
      }
    | undefined;

  try {
    do {
      const chunk = delta.slice(cursor, cursor + UPLOAD_CHUNK);
      cursor += chunk.length;

      const res = await params.client.exchangeAnnotations([
        {
          hash,
          keys: firstRequest ? keys : [],
          keysComplete: firstRequest ? keysComplete : false,
          ...(firstRequest && sidecarState ? { sidecarState } : {}),
          changes: chunk,
        },
      ]);

      if (res.unmatched?.some((h) => h.toLowerCase() === hash)) {
        return {
          summary: { ...summary, unmatched: true },
          highlights: currentHighlights,
          syncState,
        };
      }
      if (res.positionIncompatible?.some((h) => h.toLowerCase() === hash)) {
        syncState.positionIncompatible = true;
        return {
          summary: { ...summary, positionIncompatible: true },
          highlights: currentHighlights,
          syncState,
        };
      }

      latestBookResult = res.results?.[0];
      summary.uploaded += chunk.length;
      firstRequest = false;
    } while (cursor < delta.length);
  } catch (err) {
    // Pre-0.4 server fallback: one-way upload via `/koreader/plugin/annotations`
    if (err instanceof BookOrbitError && err.statusCode === 404) {
      let legacyCursor = 0;
      while (legacyCursor < delta.length) {
        const chunk = delta.slice(legacyCursor, legacyCursor + UPLOAD_CHUNK);
        legacyCursor += chunk.length;
        const legacyRes = await params.client.uploadAnnotationsLegacy([
          { hash, annotations: chunk },
        ]);
        if (legacyRes.unmatched?.some((h) => h.toLowerCase() === hash)) {
          return {
            summary: { ...summary, unmatched: true },
            highlights: currentHighlights,
            syncState,
          };
        }
        summary.uploaded += chunk.length;
      }
      advanceWatermark(syncState, prepared.maxDatetime, deviceNow);
      summary.legacyUploadOnly = true;
      return { summary, highlights: currentHighlights, syncState };
    }
    throw err;
  }

  advanceWatermark(syncState, prepared.maxDatetime, deviceNow);
  pruneApplied(syncState);
  rememberNotes(syncState, prepared.wireItems, deviceNow);

  // Step 5: Pull & apply server changes (`add` / `edit` / `delete`) and send `exchange-ack`
  let rounds = 0;
  let pullComplete = true;
  while (
    latestBookResult &&
    ((latestBookResult.toApply.add?.length ?? 0) > 0 ||
      (latestBookResult.toApply.edit?.length ?? 0) > 0 ||
      (latestBookResult.toApply.delete?.length ?? 0) > 0)
  ) {
    if (rounds >= MAX_PULL_ROUNDS) {
      pullComplete = false;
      break;
    }
    rounds += 1;

    const appliedBatch = applyServerChangesToBook(
      params.book,
      currentHighlights,
      latestBookResult.toApply,
    );
    currentHighlights = appliedBatch.nextHighlights;
    summary.applied += appliedBatch.appliedCount;
    summary.deleted += appliedBatch.deletedCount;
    summary.failed += appliedBatch.failedCount;

    await params.client.exchangeAnnotationsAck([
      {
        hash,
        applied: appliedBatch.applied,
        deleted: appliedBatch.deleted,
      },
    ]);
    rememberApplied(syncState, appliedBatch.stamps);

    if (!latestBookResult.more) break;
    const followUp = await params.client.exchangeAnnotations([
      { hash, keys: [], keysComplete: false, changes: [] },
    ]);
    latestBookResult = followUp.results?.[0];
  }

  if (summary.applied > 0 || summary.deleted > 0) {
    const refreshed = prepareWireAnnotations(currentHighlights, params.book);
    currentHighlights = refreshed.hydratedHighlights;
    rememberNotes(syncState, refreshed.wireItems, formatDeviceDatetime(new Date()));
    if (pullComplete && summary.failed === 0 && keysComplete) {
      syncState.exchangedAt = Math.floor(Date.now() / 1000);
      syncState.signature = refreshed.signature;
    }
  } else if (pullComplete && summary.failed === 0 && keysComplete) {
    syncState.exchangedAt = Math.floor(Date.now() / 1000);
    syncState.signature = prepared.signature;
  }

  return { summary, highlights: currentHighlights, syncState };
}

export function formatAnnotationSyncSummary(summary?: AnnotationSyncSummary | null): string {
  if (!summary) return '';
  if (summary.positionIncompatible) {
    return '本地文件与 BookOrbit 书库副本字节不一致，跳过划线批注位置同步。';
  }
  if (summary.legacyUploadOnly) {
    return `划线批注单向上传完成：已上传 ${summary.uploaded} 条（服务端版本较旧，暂不支持双向拉取）。`;
  }
  const parts: string[] = [
    `上传 ${summary.uploaded} 条`,
    `拉取更新 ${summary.applied} 条`,
    `删除 ${summary.deleted} 条`,
  ];
  if (summary.failed > 0) {
    parts.push(`未解析跳过 ${summary.failed} 条`);
  }
  return `划线批注同步：${parts.join(' · ')}`;
}
