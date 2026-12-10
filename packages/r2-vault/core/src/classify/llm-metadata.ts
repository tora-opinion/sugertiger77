import type { LlmClassifyItem, LlmClassifyRequest } from 'r2-vault-contracts';

export const MAX_LLM_PARENT_DIR_LENGTH = 1024;

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/gu;
const USER_DIRECTORY_MARKERS = new Set(['users', 'home', 'documents and settings']);

interface ParsedFolderPath {
  absolute: boolean;
  root: string;
  segments: string[];
  uncUserShare: boolean;
}

/** Produce the only metadata projection permitted at the LLM boundary. */
export function projectLlmClassifyRequest(
  items: readonly LlmClassifyItem[],
  homeDir: string,
): LlmClassifyRequest {
  return {
    items: items.map((item) => ({
      ext: sanitizeLlmExtension(item.ext),
      size: item.size,
      parentDir: sanitizeLlmParentDir(item.parentDir, homeDir),
    })),
  };
}

export function sanitizeLlmExtension(value: string): string {
  const normalized = value.replace(/[A-Z]/g, (character) => character.toLowerCase());
  return normalized === '' || /^\.[a-z0-9]{1,16}$/.test(normalized) ? normalized : '';
}

export function sanitizeLlmParentDir(value: string, homeDir: string): string {
  const folder = parseFolderPath(value);
  const home = parseFolderPath(homeDir);
  const homeUserName = home.segments.at(-1)?.toLowerCase();
  let sanitized: string;

  if (isWithinHome(folder, home)) {
    const suffix = redactUserSegments(folder.segments.slice(home.segments.length), homeUserName);
    sanitized = suffix.length === 0 ? '~' : `~/${suffix.join('/')}`;
  } else {
    const segments = [...folder.segments];
    if (folder.uncUserShare && segments.length > 0) segments[0] = '~';
    sanitized = redactUserSegments(segments, homeUserName).join('/') || '.';
  }

  return truncateLeadingPath(sanitized, MAX_LLM_PARENT_DIR_LENGTH);
}

function redactUserSegments(segments: readonly string[], homeUserName?: string): string[] {
  const redacted = [...segments];
  for (let index = 0; index < redacted.length; index += 1) {
    if (homeUserName !== undefined && (redacted[index] ?? '').toLowerCase() === homeUserName) redacted[index] = '~';
  }
  for (let index = 0; index + 1 < redacted.length; index += 1) {
    if (USER_DIRECTORY_MARKERS.has((redacted[index] ?? '').toLowerCase())) redacted[index + 1] = '~';
  }
  return redacted;
}

/** Final boundary check for a projected request; it never includes input values in diagnostics. */
export function isSafeLlmClassifyRequest(value: unknown): value is LlmClassifyRequest {
  if (!isRecord(value) || !hasOnlyKeys(value, ['items']) || !Array.isArray(value.items) || value.items.length > 100) return false;
  return value.items.every((item) => {
    if (!isRecord(item) || !hasOnlyKeys(item, ['ext', 'size', 'parentDir'])) return false;
    if (typeof item.ext !== 'string' || sanitizeLlmExtension(item.ext) !== item.ext) return false;
    if (typeof item.size !== 'number' || !Number.isSafeInteger(item.size) || item.size < 0) return false;
    if (typeof item.parentDir !== 'string'
      || item.parentDir.length < 1
      || item.parentDir.length > MAX_LLM_PARENT_DIR_LENGTH
      || hasControlCharacters(item.parentDir)
      || isAbsoluteFolderPath(item.parentDir)
      || sanitizeLlmParentDir(item.parentDir, '') !== item.parentDir) return false;
    return true;
  });
}

function parseFolderPath(value: string): ParsedFolderPath {
  let normalized = value.replace(CONTROL_CHARACTERS, '').replace(/\\/g, '/');
  const extendedPrefix = /^\/+[.?]\/+(.+)$/.exec(normalized);
  if (extendedPrefix !== null) {
    const body = extendedPrefix[1] ?? '';
    if (/^unc\//i.test(body)) normalized = `//${body.slice(4)}`;
    else if (/^[A-Za-z]:(?:\/|$)/.test(body)) normalized = body;
  }
  const isUnc = /^\/{2,}[^/]/.test(normalized);
  const drive = /^\/?([A-Za-z]:)(?:\/|$)?/.exec(normalized);
  let root = 'relative';
  let absolute = false;
  let remainder = normalized;
  let uncUserShare = false;

  if (isUnc) {
    const parts = normalized.replace(/^\/+/, '').split('/').filter(Boolean);
    const server = parts.shift() ?? '';
    const share = parts.shift() ?? '';
    root = `unc:${server.toLowerCase()}/${share.toLowerCase()}`;
    absolute = true;
    uncUserShare = USER_DIRECTORY_MARKERS.has(share.toLowerCase());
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

  return { absolute, root, segments, uncUserShare };
}

function isWithinHome(folder: ParsedFolderPath, home: ParsedFolderPath): boolean {
  if (!folder.absolute || !home.absolute || folder.root !== home.root || folder.segments.length < home.segments.length) return false;
  return home.segments.every((segment, index) => segment.toLowerCase() === folder.segments[index]?.toLowerCase());
}

function isAbsoluteFolderPath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:/.test(value) || /^\\\\/.test(value);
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
