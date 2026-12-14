import { lstat, access, readdir, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, posix } from 'node:path';
import type { FileEntry, Platform } from 'r2-vault-contracts';
import type { ScanOptions } from './index.js';
import { normalizeClassifierPath } from './paths.js';
import { DISK_BACKUP_DIRECTORY } from '../sync/disk-files.js';

interface ScanRootFileSystem {
  access(path: string, mode?: number): Promise<void>;
  readdir(path: string, options: { withFileTypes: true }): Promise<Array<{ name: string }>>;
  lstat(path: string): Promise<unknown>;
  realpath(path: string): Promise<string>;
}

interface ScanStat {
  size: number;
  mtimeMs: number;
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
}

interface ScanFileSystem {
  access(path: string, mode?: number): Promise<void>;
  readdir(path: string, options: { withFileTypes: true }): Promise<Array<{ name: string; isSymbolicLink(): boolean }>>;
  lstat(path: string): Promise<ScanStat>;
}

type SkipReason = 'symlink' | 'pruned';
type ScanOptionsWithSkip = ScanOptions & { onSkip?: (path: string, reason: SkipReason) => void };

declare module './index.js' {
  interface ScanOptions {
    onSkip?: (path: string, reason: 'symlink' | 'pruned') => void;
  }
}

const defaultScanRootFileSystem: ScanRootFileSystem = {
  access: (path, mode) => access(path, mode),
  readdir: (path, options) => readdir(path, options),
  lstat: (path) => lstat(path),
  realpath: (path) => realpath(path),
};

const defaultScanFileSystem: ScanFileSystem = {
  access: (path, mode) => access(path, mode),
  readdir: (path, options) => readdir(path, options),
  lstat: (path) => lstat(path),
};

export const PRUNED_DIRECTORY_NAMES = [
  '$Recycle.Bin',
  'System Volume Information',
  'node_modules',
] as const;

/** Absolute or root-relative trees that are safe to omit from backup scanning. */
export const PRUNED_PATH_PATTERNS = [
  '/System/**',
  '/private/var/vm/**',
  '**/.npm/**',
  '**/.cargo/registry/**',
  '**/.gradle/caches/**',
  '**/.m2/repository/**',
] as const;

export function isDiskBackupPath(path: string, platform: Platform): boolean {
  return normalizeClassifierPath(path, platform).split('/').includes(DISK_BACKUP_DIRECTORY);
}

export function shouldPruneDirectory(path: string, platform: Platform): boolean {
  const normalized = normalizeClassifierPath(path, platform);
  const segments = normalized.split('/').filter(Boolean);
  const basename = segments.at(-1) ?? '';
  if (PRUNED_DIRECTORY_NAMES.some((name) => basename === name.toLowerCase())) return true;
  if (platform === 'win32' && basename === 'windows' && /^[a-z]:$/.test(segments[0] ?? '') && segments.length === 2) {
    return true;
  }
  if (platform === 'darwin' && (normalized === '/system' || normalized.startsWith('/system/'))) return true;
  if (platform === 'darwin' && (normalized === '/private/var/vm' || normalized.startsWith('/private/var/vm/'))) {
    return true;
  }
  return PRUNED_PATH_PATTERNS.some((pattern) => {
    // The directory is itself considered a match even where the pattern ends in /**.
    const basePattern = pattern.endsWith('/**') ? pattern.slice(0, -3) : pattern;
    return simplePathPatternMatch(normalized, basePattern, platform);
  });
}

function simplePathPatternMatch(path: string, pattern: string, platform: Platform): boolean {
  const normalizedPattern = normalizeClassifierPath(pattern, platform);
  if (normalizedPattern.includes('*')) {
    const escaped = normalizedPattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '\u0000')
      .replace(/\*/g, '[^/]*')
      .replace(/\u0000/g, '.*');
    return new RegExp(`^${escaped}(?:/.*)?$`).test(path);
  }
  return path === normalizedPattern || path.startsWith(`${normalizedPattern}/`);
}

export function isDarwinSystemVolumeRealpath(path: string): boolean {
  return normalizeClassifierPath(path, 'darwin') === '/';
}

export async function listScanRootsImpl(
  platform: Platform,
  fileSystem: ScanRootFileSystem = defaultScanRootFileSystem,
): Promise<string[]> {
  if (platform === 'win32') {
    const roots: string[] = [];
    for (let code = 65; code <= 90; code += 1) {
      const root = `${String.fromCharCode(code)}:\\`;
      try {
        await fileSystem.access(root, constants.F_OK);
        roots.push(root);
      } catch (error) {
        const errorCode = typeof error === 'object' && error !== null && 'code' in error
          ? (error as { code?: unknown }).code
          : undefined;
        if (errorCode !== 'ENOENT' && errorCode !== 'ENOTDIR') roots.push(root);
      }
    }
    return roots;
  }

  const roots = ['/Users'];
  try {
    const volumes = await fileSystem.readdir('/Volumes', { withFileTypes: true });
    for (const volume of volumes) {
      const volumePath = posix.join('/Volumes', volume.name);
      try {
        await fileSystem.lstat(volumePath);
      } catch {
        // Try realpath too; it may still verify that this is the system volume.
      }
      try {
        const resolved = await fileSystem.realpath(volumePath);
        if (!isDarwinSystemVolumeRealpath(resolved)) roots.push(volumePath);
      } catch {
        // Only a confirmed real path of / is safe to exclude.
        roots.push(volumePath);
      }
    }
  } catch {
    // /Volumes may not exist or may be unreadable; /Users remains a useful root.
  }
  return roots;
}

export async function* scanImpl(
  roots: string[],
  opts: ScanOptionsWithSkip,
  fileSystem: ScanFileSystem = defaultScanFileSystem,
): AsyncIterable<FileEntry> {
  if (opts.signal?.aborted) return;
  for (const root of roots) {
    if (opts.signal?.aborted) return;
    yield* walk(root, opts, fileSystem);
  }
}

async function* walk(path: string, opts: ScanOptionsWithSkip, fileSystem: ScanFileSystem): AsyncIterable<FileEntry> {
  if (opts.signal?.aborted) return;
  if (isDiskBackupPath(path, opts.platform) || shouldPruneDirectory(path, opts.platform)) {
    reportSkip(opts.onSkip, path, 'pruned');
    return;
  }
  const statResult = await settleIo(fileSystem.lstat(path), opts.signal);
  if (statResult.status === 'aborted') return;
  if (statResult.status === 'error') {
    if (!opts.signal?.aborted) reportError(opts.onError, path, statResult.error);
    return;
  }
  const info = statResult.value;
  if (opts.signal?.aborted) return;
  if (info.isSymbolicLink()) {
    reportSkip(opts.onSkip, path, 'symlink');
    return;
  }

  if (info.isDirectory()) {
    const readResult = await settleIo(fileSystem.readdir(path, { withFileTypes: true }), opts.signal);
    if (readResult.status === 'aborted') return;
    if (readResult.status === 'error') {
      if (!opts.signal?.aborted) reportError(opts.onError, path, readResult.error);
      return;
    }
    for (const child of readResult.value) {
      if (opts.signal?.aborted) return;
      const childPath = join(path, child.name);
      if (child.isSymbolicLink()) {
        reportSkip(opts.onSkip, childPath, 'symlink');
        continue;
      }
      yield* walk(childPath, opts, fileSystem);
    }
    return;
  }

  if (info.isFile()) {
    const accessResult = await settleIo(fileSystem.access(path, constants.R_OK), opts.signal);
    if (accessResult.status === 'aborted') return;
    if (accessResult.status === 'error') {
      if (!opts.signal?.aborted) reportError(opts.onError, path, accessResult.error);
      return;
    }
    if (opts.signal?.aborted) return;
    yield { path, size: info.size, mtimeMs: info.mtimeMs, isSymlink: false };
  }
}

function reportSkip(callback: ScanOptionsWithSkip['onSkip'], path: string, reason: SkipReason): void {
  try {
    callback?.(path, reason);
  } catch {
    // A skip notification must not change scanner behavior.
  }
}

type IoSettled<T> =
  | { status: 'ok'; value: T }
  | { status: 'error'; error: unknown }
  | { status: 'aborted' };

async function settleIo<T>(operation: Promise<T>, signal: AbortSignal | undefined): Promise<IoSettled<T>> {
  const settled: Promise<IoSettled<T>> = operation.then(
    (value) => ({ status: 'ok' as const, value }),
    (error) => ({ status: 'error' as const, error }),
  );
  if (signal === undefined) return settled;
  if (signal.aborted) return { status: 'aborted' };

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<IoSettled<T>>((resolve) => {
    onAbort = () => resolve({ status: 'aborted' });
    signal.addEventListener('abort', onAbort, { once: true });
  });
  const result = await Promise.race([settled, aborted]);
  if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
  return result;
}

function reportError(callback: ScanOptions['onError'], path: string, error: unknown): void {
  try {
    callback?.(path, error);
  } catch {
    // Reporting an I/O error must not make a scan fail.
  }
}
