import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getConfigFilePath, getDefaultBooksDir } from '../config/paths.js';

export interface BookOrbitConfig {
  serverUrl: string;
  username: string;
  passwordMd5: string;
  deviceId: string;
  deviceName: string;
  proxyUrl: string;
}

export interface ReaderPreferences {
  maxWidth: number;
  showImages: boolean;
}

export interface AppConfig {
  bookorbit: BookOrbitConfig;
  downloadDir: string;
  reader: ReaderPreferences;
}

export function hashPasswordMd5(plaintext: string): string {
  return crypto.createHash('md5').update(plaintext, 'utf8').digest('hex');
}

export function generateDeviceId(): string {
  return `tuireader-${crypto.randomBytes(6).toString('hex')}`;
}

export function createDefaultConfig(): AppConfig {
  return {
    bookorbit: {
      serverUrl: '',
      username: '',
      passwordMd5: '',
      deviceId: generateDeviceId(),
      deviceName: 'TUIReader',
      proxyUrl: '',
    },
    downloadDir: getDefaultBooksDir(),
    reader: {
      maxWidth: 84,
      showImages: true,
    },
  };
}

export function isBookOrbitConfigured(config: AppConfig): boolean {
  const bo = config.bookorbit;
  return Boolean(bo.serverUrl.trim() && bo.username.trim() && bo.passwordMd5.trim());
}

export class ConfigStore {
  private readonly filePath: string;
  private config: AppConfig;

  constructor(filePath = getConfigFilePath()) {
    this.filePath = filePath;
    this.config = this.loadFromDisk();
  }

  private loadFromDisk(): AppConfig {
    const defaults = createDefaultConfig();
    try {
      if (!fs.existsSync(this.filePath)) {
        return defaults;
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<AppConfig>;
      const merged: AppConfig = {
        bookorbit: {
          serverUrl: parsed.bookorbit?.serverUrl ?? defaults.bookorbit.serverUrl,
          username: parsed.bookorbit?.username ?? defaults.bookorbit.username,
          passwordMd5: parsed.bookorbit?.passwordMd5 ?? defaults.bookorbit.passwordMd5,
          deviceId:
            parsed.bookorbit?.deviceId && /^[A-Za-z0-9-]+$/.test(parsed.bookorbit.deviceId)
              ? parsed.bookorbit.deviceId
              : defaults.bookorbit.deviceId,
          deviceName: parsed.bookorbit?.deviceName ?? defaults.bookorbit.deviceName,
          proxyUrl: parsed.bookorbit?.proxyUrl ?? defaults.bookorbit.proxyUrl,
        },
        downloadDir: parsed.downloadDir || defaults.downloadDir,
        reader: {
          maxWidth:
            typeof parsed.reader?.maxWidth === 'number' && parsed.reader.maxWidth >= 40 && parsed.reader.maxWidth <= 200
              ? parsed.reader.maxWidth
              : defaults.reader.maxWidth,
          showImages:
            typeof parsed.reader?.showImages === 'boolean'
              ? parsed.reader.showImages
              : defaults.reader.showImages,
        },
      };
      return merged;
    } catch {
      return defaults;
    }
  }

  get(): AppConfig {
    return this.config;
  }

  update(updater: (current: AppConfig) => AppConfig): AppConfig {
    this.config = updater(structuredClone(this.config));
    this.save();
    return this.config;
  }

  save(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.config, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmpPath, this.filePath);
  }
}
