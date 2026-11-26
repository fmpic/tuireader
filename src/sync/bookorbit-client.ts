import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { computePartialMd5 } from './partial-md5.js';

export type CatalogSort =
  | 'recently_added'
  | 'recently_read'
  | 'title'
  | 'author'
  | 'published'
  | 'recently_updated'
  | 'series';

export interface CatalogBookListItem {
  id: number;
  title: string;
  authors: string[];
  seriesId: number | null;
  seriesName: string | null;
  seriesIndex: number | string | null;
  progressPercentage: number | null;
  lastReadAt: string | null;
  readStatus: string | null;
  formats: string[];
  hasCover: boolean;
  thumbnailUrl: string | null;
  detailUrl: string;
  addedAt: string;
  updatedAt: string;
}

export interface CatalogFile {
  id: number;
  format: string;
  role: string;
  downloadVariant: 'original' | 'audioless_epub' | string;
  sizeBytes: number | null;
  sourceSizeBytes?: number | null;
  fileHash?: string | null;
  selection?: string;
  downloadUrl: string;
  devicePath: string;
}

export interface CatalogBookDetail extends CatalogBookListItem {
  subtitle: string | null;
  description: string | null;
  publisher: string | null;
  publishedYear: number | null;
  language: string | null;
  libraryName: string;
  rating: number | null;
  files: CatalogFile[];
}

export interface CatalogPage<T> {
  items: T[];
  total: number;
  page: number;
  size: number;
  hasNext: boolean;
  hasPrevious: boolean;
}

export interface ListBooksParams {
  page?: number;
  size?: number;
  sort?: CatalogSort;
  order?: 'asc' | 'desc';
  q?: string;
  format?: string;
  readStatus?: 'unread' | 'reading' | 'finished';
}

export interface RemoteProgress {
  document: string;
  percentage: number; // 0..1
  progress?: string | null;
  device?: string;
  device_id?: string;
  device_name?: string;
  timestamp?: number;
}

export interface UpdateProgressPayload {
  document: string;
  percentage: number; // 0..1
  progress?: string;
  device?: string;
  device_id?: string;
  timestamp?: number;
}

export interface DownloadResult {
  filePath: string;
  bytes: number;
  partialMd5: string;
  serverHash?: string;
}

export class BookOrbitError extends Error {
  readonly statusCode?: number;
  readonly code: string;

  constructor(message: string, code: string, statusCode?: number) {
    super(message);
    this.name = 'BookOrbitError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Normalizes a user-supplied BookOrbit server address to `<origin>/api/v1`,
 * matching koreader-plugin/bookorbit.koplugin/bookorbit_api.lua.
 */
export function normalizeServerUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed || /[\s?#]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;

  let normalized = trimmed.replace(/\/+$/, '');
  normalized = normalized.replace(/\/api\/v1\/koreader$/i, '/api/v1');
  if (!/\/api\/v1$/i.test(normalized)) {
    normalized = `${normalized}/api/v1`;
  }
  return normalized;
}

export interface BookOrbitClientOptions {
  serverUrl: string;
  username: string;
  passwordMd5: string;
  deviceId: string;
  deviceName?: string;
  timeoutMs?: number;
}

export class BookOrbitClient {
  private readonly apiBase: string;
  private readonly username: string;
  private readonly passwordMd5: string;
  readonly deviceId: string;
  readonly deviceName: string;
  private readonly timeoutMs: number;

  constructor(opts: BookOrbitClientOptions) {
    const normalized = normalizeServerUrl(opts.serverUrl);
    if (!normalized) {
      throw new BookOrbitError('无效的 BookOrbit 服务器地址', 'invalid_url');
    }
    this.apiBase = normalized;
    this.username = opts.username.trim();
    this.passwordMd5 = opts.passwordMd5.trim().toLowerCase();
    this.deviceId = opts.deviceId;
    this.deviceName = opts.deviceName || 'TUIReader';
    this.timeoutMs = opts.timeoutMs ?? 20_000;
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Accept: 'application/json',
      'x-auth-user': this.username,
      'x-auth-key': this.passwordMd5,
      ...extra,
    };
  }

  private async requestJson<T>(
    method: 'GET' | 'PUT' | 'POST',
    endpoint: string,
    body?: unknown,
  ): Promise<T> {
    const url = `${this.apiBase}${endpoint}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const headers = this.authHeaders(
        body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      );
      const res = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      const text = await res.text();
      let parsed: unknown = {};
      if (text.trim().length > 0) {
        try {
          parsed = JSON.parse(text);
        } catch {
          if (res.ok) {
            throw new BookOrbitError('服务端返回了无效 JSON', 'invalid_json', res.status);
          }
        }
      }

      if (!res.ok) {
        const msg =
          (parsed && typeof parsed === 'object' && 'message' in parsed && typeof (parsed as { message: unknown }).message === 'string'
            ? (parsed as { message: string }).message
            : null) || `HTTP ${res.status}`;
        if (res.status === 401) {
          throw new BookOrbitError(`认证失败: ${msg}`, 'unauthorized', 401);
        }
        if (res.status === 403) {
          throw new BookOrbitError(`禁止访问: ${msg}`, 'forbidden', 403);
        }
        if (res.status === 404) {
          throw new BookOrbitError(msg, 'not_found', 404);
        }
        throw new BookOrbitError(`请求失败 (${res.status}): ${msg}`, 'http_error', res.status);
      }

      return parsed as T;
    } catch (err) {
      if (err instanceof BookOrbitError) throw err;
      if (err instanceof Error && err.name === 'AbortError') {
        throw new BookOrbitError('连接 BookOrbit 超时', 'timeout');
      }
      throw new BookOrbitError(
        `网络错误: ${err instanceof Error ? err.message : String(err)}`,
        'network_error',
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async testAuth(): Promise<{ authorized: string; username: string }> {
    return this.requestJson('GET', '/koreader/users/auth');
  }

  async listBooks(params: ListBooksParams = {}): Promise<CatalogPage<CatalogBookListItem>> {
    const query = new URLSearchParams();
    if (params.page) query.set('page', String(params.page));
    if (params.size) query.set('size', String(params.size));
    if (params.sort) query.set('sort', params.sort);
    if (params.order) query.set('order', params.order);
    if (params.q && params.q.trim()) query.set('q', params.q.trim());
    if (params.format && params.format.trim()) query.set('format', params.format.trim());
    if (params.readStatus) query.set('readStatus', params.readStatus);
    const qs = query.toString();
    return this.requestJson('GET', `/koreader/plugin/catalog/books${qs ? `?${qs}` : ''}`);
  }

  async getBookDetail(bookId: number): Promise<CatalogBookDetail> {
    const qs = new URLSearchParams({ deviceId: this.deviceId }).toString();
    return this.requestJson('GET', `/koreader/plugin/catalog/books/${bookId}?${qs}`);
  }

  async downloadFile(
    file: Pick<CatalogFile, 'id' | 'downloadVariant' | 'selection' | 'sizeBytes' | 'fileHash'>,
    destPath: string,
    onProgress?: (receivedBytes: number, totalBytes: number) => void,
  ): Promise<DownloadResult> {
    const query = new URLSearchParams();
    if (file.downloadVariant && file.downloadVariant !== 'original') {
      query.set('variant', file.downloadVariant);
    }
    if (file.selection) {
      query.set('selection', file.selection);
    }
    const qs = query.toString();
    const url = `${this.apiBase}/koreader/plugin/catalog/files/${file.id}/download${qs ? `?${qs}` : ''}`;

    const dir = path.dirname(destPath);
    await fsp.mkdir(dir, { recursive: true });
    const tempPath = `${destPath}.${process.pid}.${Date.now()}.part`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(this.timeoutMs, 120_000));

    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: this.authHeaders({ Accept: 'application/octet-stream' }),
        signal: controller.signal,
      });

      if (!res.ok) {
        throw new BookOrbitError(`下载失败 (HTTP ${res.status})`, 'download_failed', res.status);
      }
      if (!res.body) {
        throw new BookOrbitError('下载响应为空', 'empty_response', res.status);
      }

      const contentLengthHeader = res.headers.get('content-length');
      const totalBytes =
        (contentLengthHeader ? Number(contentLengthHeader) : 0) || file.sizeBytes || 0;
      const serverHash = res.headers.get('x-bookorbit-file-hash') || file.fileHash || undefined;

      const out = fs.createWriteStream(tempPath);
      let received = 0;

      try {
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            received += value.byteLength;
            if (!out.write(value)) {
              await new Promise<void>((resolve) => out.once('drain', resolve));
            }
            onProgress?.(received, totalBytes);
          }
        }
        await new Promise<void>((resolve, reject) => {
          out.end(() => resolve());
          out.on('error', reject);
        });
      } catch (err) {
        out.destroy();
        await fsp.rm(tempPath, { force: true }).catch(() => {});
        throw err;
      }

      if (received === 0) {
        await fsp.rm(tempPath, { force: true }).catch(() => {});
        throw new BookOrbitError('下载的文件为空', 'empty_response');
      }

      const partialMd5 = await computePartialMd5(tempPath);
      if (serverHash && serverHash.toLowerCase() !== partialMd5.toLowerCase()) {
        await fsp.rm(tempPath, { force: true }).catch(() => {});
        throw new BookOrbitError(
          `文件哈希校验失败 (期望 ${serverHash.slice(0, 8)}, 实际 ${partialMd5.slice(0, 8)})`,
          'hash_mismatch',
        );
      }

      await fsp.rename(tempPath, destPath);
      return {
        filePath: destPath,
        bytes: received,
        partialMd5,
        serverHash,
      };
    } catch (err) {
      await fsp.rm(tempPath, { force: true }).catch(() => {});
      if (err instanceof BookOrbitError) throw err;
      if (err instanceof Error && err.name === 'AbortError') {
        throw new BookOrbitError('下载超时', 'timeout');
      }
      throw new BookOrbitError(
        `下载出错: ${err instanceof Error ? err.message : String(err)}`,
        'download_error',
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async downloadThumbnail(bookId: number, destPath: string): Promise<string | null> {
    if (fs.existsSync(destPath)) return destPath;
    const url = `${this.apiBase}/koreader/plugin/catalog/books/${bookId}/thumbnail`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: this.authHeaders({ Accept: 'image/jpeg,image/png,image/webp,image/*' }),
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.toLowerCase().startsWith('image/')) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0) return null;
      await fsp.mkdir(path.dirname(destPath), { recursive: true });
      const tmp = `${destPath}.${process.pid}.tmp`;
      await fsp.writeFile(tmp, buf);
      await fsp.rename(tmp, destPath);
      return destPath;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async getProgress(documentHash: string): Promise<RemoteProgress | null> {
    const res = await this.requestJson<Partial<RemoteProgress>>(
      'GET',
      `/koreader/syncs/progress/${encodeURIComponent(documentHash)}`,
    );
    if (typeof res.percentage !== 'number' || Number.isNaN(res.percentage)) {
      return null;
    }
    return {
      document: res.document ?? documentHash,
      percentage: Math.max(0, Math.min(1, res.percentage)),
      progress: res.progress ?? null,
      device: res.device,
      device_id: res.device_id,
      device_name: res.device_name,
      timestamp: typeof res.timestamp === 'number' ? res.timestamp : undefined,
    };
  }

  async updateProgress(
    payload: UpdateProgressPayload,
  ): Promise<{ document: string; timestamp: number }> {
    const roundedPercentage = Math.round(Math.max(0, Math.min(1, payload.percentage)) * 10000) / 10000;
    return this.requestJson('PUT', '/koreader/syncs/progress', {
      document: payload.document,
      percentage: roundedPercentage,
      ...(payload.progress ? { progress: payload.progress } : {}),
      device: payload.device || this.deviceName,
      device_id: payload.device_id || this.deviceId,
      timestamp: payload.timestamp ?? Math.floor(Date.now() / 1000),
    });
  }
}

export function sanitizeDownloadFilename(rawName: string, fallbackExt: string): string {
  const base = path.basename(rawName || '').replace(/[\0/\\:*?"<>|]+/g, '_').trim();
  if (base && base !== '.' && base !== '..') {
    return base;
  }
  const ext = fallbackExt.startsWith('.') ? fallbackExt : `.${fallbackExt}`;
  return `book_${Date.now()}${ext}`;
}
