import type { Platform } from 'r2-vault-contracts';

/** Convert either platform's separators to a stable slash-separated form. */
export function normalizeClassifierPath(value: string, _platform?: Platform): string {
  const input = value.replace(/\\/g, '/');
  const drive = /^([A-Za-z]:)(?:\/|$)/.exec(input)?.[1]?.toLowerCase();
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
  const normalized = trimTrailingSlash(path);
  const slash = normalized.lastIndexOf('/');
  if (slash < 0) return '.';
  if (slash === 0) return '/';
  if (slash === 2 && /^[a-z]:/.test(normalized)) return `${normalized.slice(0, 2)}/`;
  return normalized.slice(0, slash);
}

export function fileExtension(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot).toLowerCase();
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
