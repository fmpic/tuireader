import os from 'node:os';
import path from 'node:path';

const APP_NAME = 'tuireader';

export function getConfigDir(): string {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, APP_NAME);
}

export function getDataDir(): string {
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(base, APP_NAME);
}

export function getCacheDir(): string {
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(base, APP_NAME);
}

export function getConfigFilePath(): string {
  return path.join(getConfigDir(), 'config.json');
}

export function getStateFilePath(): string {
  return path.join(getDataDir(), 'state.json');
}

export function getDefaultBooksDir(): string {
  return path.join(getDataDir(), 'books');
}

export function getCoverCacheDir(): string {
  return path.join(getCacheDir(), 'covers');
}
