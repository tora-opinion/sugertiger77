import { posix, win32 } from 'node:path';
import type { LlmClassifyItem, LlmClassifyRequest } from 'r2-vault-contracts';
import { isWindowsPath, parentPath } from './paths.js';

export const MAX_LLM_PARENT_DIR_LENGTH = 1024;

const MAX_LLM_BATCH_CHARACTERS = 60_000;
const MAX_LLM_BATCH_ITEMS = 100;

export function* batchLlmItems<T>(items: readonly T[], metadata: (item: T) => LlmClassifyItem): Iterable<T[]> {
  let batch: T[] = [];
  let characters = 0;
  for (const item of items) {
    const { parentDir, ext } = metadata(item);
    const length = parentDir.length + ext.length;
    if (length > MAX_LLM_BATCH_CHARACTERS) throw new RangeError('LLM metadata item exceeds the batch character limit');
    if (batch.length > 0 && (batch.length === MAX_LLM_BATCH_ITEMS || characters + length > MAX_LLM_BATCH_CHARACTERS)) {
      yield batch;
      batch = [];
      characters = 0;
    }
    batch.push(item);
    characters += length;
  }
  if (batch.length > 0) yield batch;
}

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/gu;
const USER_DIRECTORY_MARKERS = new Set(['users', 'home', 'documents and settings']);

interface ParsedFolderPath {
  absolute: boolean;
  root: string;
  segments: string[];
  unc: boolean;
}

/** Produce the only metadata projection permitted at the LLM boundary. */
export function projectLlmClassifyRequest(
  items: readonly LlmClassifyItem[],
  homeDir: string,
  platform: NodeJS.Platform,
): LlmClassifyRequest {
  return { items: items.map((item) => projectLlmClassifyItem(item, homeDir, platform)) };
}

export function projectLlmClassifyItem(item: LlmClassifyItem, homeDir: string, platform: NodeJS.Platform): LlmClassifyItem {
  return {
    ext: sanitizeLlmExtension(item.ext),
    size: item.size,
    parentDir: sanitizeLlmParentDir(item.parentDir, homeDir, platform),
  };
}

export function sanitizeLlmExtension(value: string): string {
  const normalized = value.replace(/[A-Z]/g, (character) => character.toLowerCase());
  return normalized === '' || /^\.[a-z0-9]{1,16}$/.test(normalized) ? normalized : '';
}

export function sanitizeLlmParentDir(value: string, homeDir: string, platform: NodeJS.Platform): string {
  const folder = parseFolderPath(value, platform);
  const home = parseFolderPath(homeDir, platform);
  const homeUserName = home.segments.at(-1)?.replaceAll('\\', '_').toLowerCase();
  const segments = redactUserSegments(folder.segments, homeUserName);
  let sanitized: string;

  if (isWithinHome(folder, home) && (!folder.unc || home.segments.length > 0)) {
    const suffix = segments.slice(home.segments.length);
    sanitized = suffix.length === 0 ? '~' : `~/${suffix.join('/')}`;
  } else {
    if (folder.unc) {
      segments[0] = '~';
      if (segments[1] === '~' && USER_DIRECTORY_MARKERS.has(folder.segments[0]?.toLowerCase() ?? '')) segments.shift();
    }
    sanitized = segments.join('/') || '.';
  }

  let truncated = truncateLeadingPath(sanitized, MAX_LLM_PARENT_DIR_LENGTH);
  if (needsRelativePrefix(truncated)) {
    truncated = truncateLeadingPath(truncated, MAX_LLM_PARENT_DIR_LENGTH - 2);
    if (needsRelativePrefix(truncated)) return './' + truncated;
  }
  return truncated;
}

function needsRelativePrefix(path: string): boolean {
  return isWindowsPath(path) || (path.startsWith('~') && path !== '~' && !path.startsWith('~/'));
}

function redactUserSegments(segments: readonly string[], homeUserName?: string): string[] {
  return segments.map((segment, index) => {
    const safeSegment = segment.replaceAll('\\', '_');
    const previous = segments[index - 1]?.toLowerCase() ?? '';
    return safeSegment.toLowerCase() === homeUserName || USER_DIRECTORY_MARKERS.has(previous) ? '~' : safeSegment;
  });
}

/** Final boundary check for a projected request; it never includes input values in diagnostics. */
export function isSafeLlmClassifyRequest(value: unknown, platform: NodeJS.Platform = process.platform): value is LlmClassifyRequest {
  if (!isRecord(value) || !hasOnlyKeys(value, ['items']) || !Array.isArray(value.items) || value.items.length > MAX_LLM_BATCH_ITEMS) return false;
  let characters = 0;
  return value.items.every((item) => {
    if (!isRecord(item) || !hasOnlyKeys(item, ['ext', 'size', 'parentDir'])) return false;
    if (typeof item.ext !== 'string' || sanitizeLlmExtension(item.ext) !== item.ext) return false;
    if (typeof item.size !== 'number' || !Number.isSafeInteger(item.size) || item.size < 0) return false;
    if (typeof item.parentDir !== 'string'
      || item.parentDir.length < 1
      || item.parentDir.length > MAX_LLM_PARENT_DIR_LENGTH
      || hasControlCharacters(item.parentDir)
      || item.parentDir.startsWith('/')
      || isWindowsPath(item.parentDir)
      || sanitizeLlmParentDir(item.parentDir, '', platform) !== item.parentDir) return false;
    characters += item.parentDir.length + item.ext.length;
    return characters <= MAX_LLM_BATCH_CHARACTERS;
  });
}

function normalizeUncCandidate(value: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32' || !/^[\\/]{2}/.test(value)) return undefined;
  return value.replace(/[\\/]+/g, (separators, offset) => offset === 0 ? '//' : '/');
}

export function llmParentPath(value: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return posix.dirname(value);
  const unc = normalizeUncCandidate(value.replace(CONTROL_CHARACTERS, ''), platform);
  return unc === undefined ? parentPath(value) : win32.dirname(unc);
}

function parseFolderPath(value: string, platform: NodeJS.Platform): ParsedFolderPath {
  const clean = value.replace(CONTROL_CHARACTERS, '');
  const network = normalizeUncCandidate(clean, platform);
  const windows = platform === 'win32' && (network !== undefined || isWindowsPath(clean));
  let normalized = network ?? clean;
  if (windows) normalized = normalized.replace(/\\/g, '/');
  const extendedPrefix = windows ? /^\/+[.?]\/+(.+)$/.exec(normalized) : null;
  if (extendedPrefix !== null) {
    const body = extendedPrefix[1] ?? '';
    if (/^unc\//i.test(body)) normalized = `//${body.slice(4)}`;
    else if (/^[A-Za-z]:(?:\/|$)/.test(body)) normalized = body;
  }
  const isUnc = windows && normalized.startsWith('//');
  const drive = windows ? /^([A-Za-z]:)\/?/.exec(normalized) : null;
  let root = 'relative';
  let absolute = false;
  let remainder = normalized;
  let unc = false;

  if (isUnc) {
    const parts = normalized.replace(/^\/+/, '').split('/').filter(Boolean);
    const server = parts.shift() ?? '';
    const share = parts.shift() ?? '';
    if (server === '.' || server === '?' || !isWindowsPath(`\\\\${server}\\${share}`)) {
      return { absolute: true, root: 'invalid-unc', segments: [], unc: false };
    }
    root = `unc:${server.toLowerCase()}/${share.toLowerCase()}`;
    absolute = true;
    unc = true;
    remainder = parts.join('/');
  } else if (drive !== null) {
    root = `drive:${(drive[1] ?? '').toLowerCase()}`;
    absolute = true;
    remainder = normalized.slice(drive[0].length);
  } else if (normalized.startsWith('/')) {
    root = 'posix';
    absolute = true;
    remainder = normalized.replace(/^\/+/, '');
  }

  const segments: string[] = [];
  for (const segment of remainder.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (segments.length > 0 && segments.at(-1) !== '..') segments.pop();
      else if (!absolute) segments.push(segment);
      continue;
    }
    segments.push(segment);
  }

  return { absolute, root, segments, unc };
}

function isWithinHome(folder: ParsedFolderPath, home: ParsedFolderPath): boolean {
  if (!folder.absolute || !home.absolute || folder.root !== home.root || folder.segments.length < home.segments.length) return false;
  return home.segments.every((segment, index) => segment.toLowerCase() === folder.segments[index]?.toLowerCase());
}

function truncateLeadingPath(value: string, maximum: number): string {
  if (value.length <= maximum) return value || '.';
  const prefix = value.startsWith('~/') ? '~/' : '';
  const body = prefix ? value.slice(prefix.length) : value;
  const available = maximum - prefix.length;
  const segments = body.split('/');
  while (segments.length > 1 && segments.join('/').length > available) segments.shift();
  let suffix = segments.join('/');
  if (suffix.length > available) suffix = suffix.slice(-available);
  return `${prefix}${suffix}` || '.';
}

function hasOnlyKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
