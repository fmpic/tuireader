import { BookOrbitClient, BookOrbitError, type RemoteProgress } from './bookorbit-client.js';

export interface LocalProgressSnapshot {
  partialMd5: string;
  percentage: number; // 0..1
  updatedAt: number; // unix seconds
  chapterTitle?: string;
}

export type SyncCheckResult =
  | { kind: 'remote_empty' }
  | { kind: 'in_sync'; remote: RemoteProgress }
  | {
      kind: 'conflict';
      remote: RemoteProgress;
      remoteIsAhead: boolean;
      remoteIsNewer: boolean;
    }
  | { kind: 'unmatched'; message: string }
  | { kind: 'error'; message: string };

export const SAME_PLACE_EPSILON = 0.005; // 0.5%

export function roundPercentage(pct: number): number {
  return Math.round(Math.max(0, Math.min(1, pct)) * 10000) / 10000;
}

/**
 * Extracts 0-based spine/chapter index from a KOReader CREngine XPointer such as
 * `/body/DocFragment[5]/body/p[12]/text().0`, matching BookOrbit's KoreaderChapterService.
 */
export function parseDocFragmentIndex(progress?: string | null): number | null {
  if (!progress) return null;
  const match = progress.match(/DocFragment\[(\d+)\]/);
  if (!match?.[1]) return null;
  const idx = Number.parseInt(match[1], 10) - 1;
  return Number.isInteger(idx) && idx >= 0 ? idx : null;
}

export function formatDeviceLabel(remote: Pick<RemoteProgress, 'device' | 'device_name'>): string {
  if (remote.device_name && remote.device_name.trim()) return remote.device_name.trim();
  if (remote.device && remote.device.trim()) return remote.device.trim();
  return 'BookOrbit';
}

export async function checkRemoteSync(
  client: BookOrbitClient,
  local: LocalProgressSnapshot,
): Promise<SyncCheckResult> {
  try {
    const remote = await client.getProgress(local.partialMd5);
    if (!remote) {
      return { kind: 'remote_empty' };
    }

    const localPct = roundPercentage(local.percentage);
    const remotePct = roundPercentage(remote.percentage);

    if (Math.abs(remotePct - localPct) <= SAME_PLACE_EPSILON) {
      return { kind: 'in_sync', remote };
    }

    const remoteIsAhead = remotePct > localPct;
    const remoteIsNewer =
      typeof remote.timestamp === 'number' && local.updatedAt > 0
        ? remote.timestamp > local.updatedAt
        : remoteIsAhead;

    return {
      kind: 'conflict',
      remote,
      remoteIsAhead,
      remoteIsNewer,
    };
  } catch (err) {
    if (err instanceof BookOrbitError) {
      if (err.statusCode === 404) {
        return {
          kind: 'unmatched',
          message: 'BookOrbit 中未匹配到此文件哈希（请确认已从 BookOrbit 下载或在网页端关联哈希）',
        };
      }
      return { kind: 'error', message: err.message };
    }
    return { kind: 'error', message: err instanceof Error ? err.message : String(err) };
  }
}

export async function pushProgressToBookOrbit(
  client: BookOrbitClient,
  local: LocalProgressSnapshot,
): Promise<{ ok: true; timestamp: number } | { ok: false; unmatched?: boolean; message: string }> {
  try {
    const res = await client.updateProgress({
      document: local.partialMd5,
      percentage: roundPercentage(local.percentage),
      timestamp: local.updatedAt || Math.floor(Date.now() / 1000),
    });
    return { ok: true, timestamp: res.timestamp };
  } catch (err) {
    if (err instanceof BookOrbitError) {
      return {
        ok: false,
        unmatched: err.statusCode === 404,
        message:
          err.statusCode === 404
            ? 'BookOrbit 中未找到对应书籍（Partial MD5 未匹配），请在 BookOrbit 网页端关联或重新下载'
            : err.message,
      };
    }
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}
