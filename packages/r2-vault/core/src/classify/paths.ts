import { posix, win32 } from 'node:path';
import type { Platform } from 'r2-vault-contracts';

export function isWindowsPath(path: string): boolean {
  if (/^\\\\[?.][\\/]/.test(path) || /^[A-Za-z]:/.test(path)) return true;
  const unc = /^\\\\([^\\/]+)[\\/]([^\\/]+)(?=[\\/]|$)/.exec(path);
  if (unc === null) return false;
  const [, server, share] = unc;
  return server !== '.' && server !== '..' && !/[\p{Cc}\s[\]:|<>?"+*,;=]/u.test(server) &&
    share !== '.' && share !== '..' && !/[\p{Cc}[\]:|<>+=;,*?"]/u.test(share);
}

export function pathSyntax(path: string): typeof posix {
  return isWindowsPath(path) ? win32 : posix;
}

/** Convert either platform's separators to a stable slash-separated form. */
export function normalizeClassifierPath(value: string, _platform?: Platform): string {
  const windows = isWindowsPath(value);
  const input = windows ? value.replace(/\\/g, '/') : value;
  const drive = windows ? /^([A-Za-z]:)/.exec(input)?.[1]?.toLowerCase() : undefined;
  const absolute = input.startsWith('/') || drive !== undefined;
  const tail = drive === undefined ? input : input.slice(drive.length);
  const parts: string[] = [];
  for (const part of tail.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length > 0 && parts.at(-1) !== '..') parts.pop();
      else if (!absolute) parts.push(part);
      continue;
    }
    parts.push(part.toLowerCase());
  }
  const joined = parts.join('/');
  if (drive !== undefined) return `${drive}/${joined}`.replace(/\/$/, '/') || `${drive}/`;
  if (absolute) return `/${joined}` || '/';
  return joined || '.';
}

export function pathSegments(path: string): string[] {
  return path.split('/').filter(Boolean);
}

export function isPathWithin(path: string, root: string): boolean {
  const normalizedPath = trimTrailingSlash(path);
  const normalizedRoot = trimTrailingSlash(root);
  return normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}/`);
}

export function parentPath(path: string): string {
  return pathSyntax(path).dirname(path);
}

export function fileExtension(path: string, platform?: NodeJS.Platform): string {
  const syntax = platform === undefined || platform === 'win32' ? pathSyntax(path) : posix;
  const ext = syntax.extname(path);
  return ext === '.' ? '' : ext;
}

export function* parentDirectories(path: string): Iterable<string> {
  const syntax = pathSyntax(path);
  let directory = syntax.dirname(path);
  while (directory !== '.' && directory !== path) {
    yield directory;
    path = directory;
    directory = syntax.dirname(directory);
  }
}

export function globMatch(path: string, pattern: string, platform: Platform = 'darwin'): boolean {
  return globMatchNormalizedPath(normalizeClassifierPath(path, platform), pattern, platform);
}

/** Match a path that has already been through normalizeClassifierPath. */
export function globMatchNormalizedPath(path: string, pattern: string, platform: Platform): boolean {
  const normalizedPattern = normalizeGlob(pattern, platform);
  try {
    return cachedGlobToRegExp(normalizedPattern).test(path);
  } catch {
    return false;
  }
}

export function matchesAnyGlob(path: string, patterns: readonly string[], platform: Platform): boolean {
  return patterns.some((pattern) => globMatch(path, pattern, platform));
}

function normalizeGlob(pattern: string, _platform: Platform): string {
  const normalized = pattern.replace(/\\/g, '/').replace(/\/{2,}/g, '/').toLowerCase();
  const segments = normalized.split('/');
  const compacted = segments.filter((segment, index) => segment !== '**' || segments[index - 1] !== '**');
  return compacted.join('/');
}

const globRegExpCache = new Map<string, RegExp>();
const GLOB_REGEXP_CACHE_LIMIT = 1024;

function cachedGlobToRegExp(pattern: string): RegExp {
  const cached = globRegExpCache.get(pattern);
  if (cached !== undefined) return cached;
  if (globRegExpCache.size >= GLOB_REGEXP_CACHE_LIMIT) globRegExpCache.clear();
  const compiled = globToRegExp(pattern);
  globRegExpCache.set(pattern, compiled);
  return compiled;
}

function globToRegExp(pattern: string): RegExp {
  let output = '^';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        index += 1;
        if (pattern[index + 1] === '/') {
          index += 1;
          output += '(?:.*/)?';
        } else {
          output += '.*';
        }
      } else {
        output += '[^/]*';
      }
    } else if (char === '?') {
      output += '[^/]';
    } else {
      output += char.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
    }
  }
  output += '$';
  return new RegExp(output);
}

function trimTrailingSlash(value: string): string {
  if (value === '/' || /^[a-z]:\/$/.test(value)) return value;
  return value.replace(/\/+$/, '');
}
