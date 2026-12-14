// 世代保持（7日間オプション）の純粋関数群。I/Oなし・副作用なし。
// 署名は司令塔が固定済み（J4=同期エンジンがこの署名に依存している）。署名を変えず、中身だけ実装すること。
import { randomBytes } from 'node:crypto';
import { RETENTION_DAYS_OPTIONS } from 'r2-vault-contracts';
import type { Manifest, ManifestEntry, ManifestVersion, RetentionDays } from 'r2-vault-contracts';

const VERSION_KEY_BYTES = 32;
const DAY_MS = 24 * 60 * 60 * 1000;
const ZERO_RETENTION_GRACE_MS = DAY_MS;
const MAX_DATE_TIME_MS = 8_640_000_000_000_000;
const OBJECT_KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}(\.enc)?$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const ISO8601_TIMESTAMP_PATTERN = /^(\d{4}|[+-]\d{6})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/;

/** A missing version keeps its original restore boundary when retention restarts. */
export type HistoricalVersion = ManifestVersion & { deletedAt?: string };

/** UI/復元向けの1版の表示。current=true が現行版（supersededAt は null）。 */
export interface VersionListing {
  objectKey: string;
  size: number;
  mtimeMs: number;
  sha256: string;
  uploadedAt: string; // ISO8601
  supersededAt: string | null; // ISO8601
  deletedAt?: string; // ISO8601
  current: boolean;
}

export interface NewVersionInput {
  objectKey: string;
  size: number;
  mtimeMs: number;
  sha256: string;
  uploadedAt: string; // ISO8601
}

function positiveModulo(value: number, divisor: number): number {
  return ((value % divisor) + divisor) % divisor;
}

function isLeapYear(year: number): boolean {
  return positiveModulo(year, 4) === 0 && (positiveModulo(year, 100) !== 0 || positiveModulo(year, 400) === 0);
}

export function iso8601TimestampMs(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = ISO8601_TIMESTAMP_PATTERN.exec(value);
  if (!match || match[0] !== value) return null;
  const year = Number(match[1]);
  if (match[1].startsWith('-') && year === 0) return null;
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fractionalSecond = match[7];
  const zone = match[8];
  const daysInMonth = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth[month - 1]!) return null;
  if (hour > 23 || minute > 59 || second > 59 || !zone) return null;

  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  let time = date.getTime();
  if (!Number.isFinite(time)) return null;

  if (zone !== 'Z') {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) return null;
    const sign = zone.startsWith('-') ? -1 : 1;
    time -= sign * (offsetHour * 60 + offsetMinute) * 60 * 1000;
  }
  if (fractionalSecond) time += Number(`0.${fractionalSecond}`) * 1000;
  if (!Number.isFinite(time) || Math.abs(time) > MAX_DATE_TIME_MS) return null;
  return time;
}

export function requireIso8601TimestampMs(value: string, field: string): number {
  const time = iso8601TimestampMs(value);
  if (time === null) throw new RangeError(`Invalid ${field}`);
  return time;
}

function requireDateMs(value: Date, field: string): number {
  const time = value instanceof Date ? value.getTime() : NaN;
  if (!Number.isFinite(time)) throw new RangeError(`Invalid ${field}`);
  return time;
}

function requireObjectKey(objectKey: unknown, field: string): void {
  if (typeof objectKey !== 'string' || !OBJECT_KEY_PATTERN.test(objectKey)) {
    throw new RangeError(`Invalid ${field}`);
  }
}

function requireVersionMetadata(version: NewVersionInput, field: string): void {
  if (typeof version !== 'object' || version === null) throw new RangeError(`Invalid ${field}`);
  requireObjectKey(version.objectKey, `${field}.objectKey`);
  if (!Number.isSafeInteger(version.size) || version.size < 0) {
    throw new RangeError(`Invalid ${field}.size`);
  }
  if (typeof version.mtimeMs !== 'number' || !Number.isFinite(version.mtimeMs)) {
    throw new RangeError(`Invalid ${field}.mtimeMs`);
  }
  if (typeof version.sha256 !== 'string' || !SHA256_HEX_PATTERN.test(version.sha256)) {
    throw new RangeError(`Invalid ${field}.sha256`);
  }
  requireIso8601TimestampMs(version.uploadedAt, `${field}.uploadedAt`);
}

function requireManifestVersion(version: HistoricalVersion, field: string): void {
  requireVersionMetadata(version, field);
  requireIso8601TimestampMs(version.supersededAt, `${field}.supersededAt`);
  if (version.deletedAt !== undefined) requireIso8601TimestampMs(version.deletedAt, `${field}.deletedAt`);
}

function requireManifestEntry(entry: ManifestEntry): void {
  requireVersionMetadata(entry, 'entry');
  if (entry.versions !== undefined && !Array.isArray(entry.versions)) {
    throw new RangeError('Invalid entry.versions');
  }
  const objectKeys = new Set<string>([entry.objectKey]);
  for (const [index, version] of (entry.versions ?? []).entries()) {
    requireManifestVersion(version, `entry.versions[${index}]`);
    if (objectKeys.has(version.objectKey)) throw new Error('Duplicate version object key');
    objectKeys.add(version.objectKey);
  }
}

function isUint8Array(value: unknown): value is Uint8Array {
  return Object.prototype.toString.call(value) === '[object Uint8Array]';
}

/** 版ごとに一意の不変objectKey。32バイトの乱数を base64url（43文字、パディング無し）にしたもの。objectKey規則 `^[A-Za-z0-9_-]{1,128}(\.enc)?$` に合う。`random` はテスト用の注入。 */
export function newVersionObjectKey(random?: (bytes: number) => Uint8Array): string {
  const bytes = (random ?? ((byteCount) => randomBytes(byteCount)))(VERSION_KEY_BYTES);
  if (!isUint8Array(bytes) || bytes.byteLength !== VERSION_KEY_BYTES) {
    throw new RangeError('Version object key requires 32 random bytes');
  }
  const keyBytes = Buffer.from(bytes);
  if (keyBytes.byteLength !== VERSION_KEY_BYTES) {
    throw new RangeError('Version object key requires 32 random bytes');
  }
  return keyBytes.toString('base64url');
}

/** 現行版 + versions を新しい順に並べる（現行が先頭）。入力を変更しない。 */
export function listVersions(entry: ManifestEntry): VersionListing[] {
  requireManifestEntry(entry);
  const { objectKey, size, mtimeMs, sha256, uploadedAt, versions = [] } = entry;
  const history = versions
    .map((version, index) => ({ version, index, uploadedAtMs: requireIso8601TimestampMs(version.uploadedAt, 'uploadedAt') }))
    .sort((left, right) => right.uploadedAtMs - left.uploadedAtMs || left.index - right.index)
    .map(({ version }) => ({ ...version, current: false }));
  return [
    { objectKey, size, mtimeMs, sha256, uploadedAt, supersededAt: null, current: true },
    ...history,
  ];
}

export function versionEndAt(uploadedAt: string, now: Date): string {
  const nowMs = requireDateMs(now, 'now');
  return nowMs < requireIso8601TimestampMs(uploadedAt, 'uploadedAt') ? uploadedAt : new Date(nowMs).toISOString();
}

/**
 * 現行版を `versions` の先頭へ移し、`replacement` を現行にした新しいエントリを返す。
 * 新しい現行版から missingSince を外し、既存の版と同じ objectKey への置き換えは拒否する。
 * 保持期間は置き換えた時刻から数える。時刻を信頼できない置き換えには未検証の印を付ける。
 */
export function supersedeCurrent(entry: ManifestEntry, replacement: NewVersionInput, now: Date, timeUnverified = false): ManifestEntry {
  requireManifestEntry(entry);
  requireVersionMetadata(replacement, 'replacement');
  const supersededAt = versionEndAt(entry.uploadedAt, now);
  const { versions: history = [], missingSince, missingSinceUnverified, ...currentEntry } = entry;
  const deletedAt = missingSince !== undefined
    && requireIso8601TimestampMs(missingSince, 'missingSince') >= requireIso8601TimestampMs(entry.uploadedAt, 'uploadedAt')
    ? missingSince : undefined;
  const { objectKey, size, mtimeMs, sha256, uploadedAt } = replacement;
  if (objectKey === entry.objectKey || history.some((version) => version.objectKey === objectKey)) {
    throw new Error('Version object key already in use');
  }

  const previous: HistoricalVersion = {
    objectKey: entry.objectKey,
    size: entry.size,
    mtimeMs: entry.mtimeMs,
    sha256: entry.sha256,
    uploadedAt: entry.uploadedAt,
    supersededAt,
    ...(deletedAt !== undefined ? { deletedAt } : {}),
    ...(timeUnverified ? { supersededAtUnverified: true } : {}),
  };
  return {
    ...currentEntry,
    objectKey,
    size,
    mtimeMs,
    sha256,
    uploadedAt,
    versions: [previous, ...history.map((version) => ({ ...version }))],
  };
}

export type VersionSelection =
  | { status: 'found'; version: VersionListing }
  | { status: 'deleted-at-that-time' | 'before-history' | 'outside-retention' };

/** Select the version whose half-open validity interval contains asOf. */
export function selectVersionAsOfDetailed(
  entry: ManifestEntry,
  asOf: Date | string,
  retention?: { days: RetentionDays; now: Date },
): VersionSelection {
  const cutoff = typeof asOf === 'string' ? requireIso8601TimestampMs(asOf, 'asOf') : requireDateMs(asOf, 'asOf');
  const missing = entry.missingSince === undefined
    ? Infinity : requireIso8601TimestampMs(entry.missingSince, 'missingSince');
  const versions = listVersions(entry);
  let latestTime = -Infinity;
  let latest: VersionListing | undefined;
  let endedHistory = false;
  // Without a monotonic server clock, skew can still distort interval boundaries.
  // For overlaps, use the latest upload and break ties by opaque key.
  for (const version of versions) {
    const start = requireIso8601TimestampMs(version.uploadedAt, 'uploadedAt');
    let end = version.supersededAt === null
      ? missing : requireIso8601TimestampMs(version.supersededAt, 'supersededAt');
    if (version.deletedAt !== undefined) {
      const deletedAt = requireIso8601TimestampMs(version.deletedAt, 'deletedAt');
      if (deletedAt >= start) end = deletedAt;
    }
    if (!version.current && start <= end && end <= cutoff) endedHistory = true;
    if (start <= cutoff && cutoff < end
      && (start > latestTime || (start === latestTime && latest && version.objectKey < latest.objectKey))) {
      latest = version;
      latestTime = start;
    }
  }
  if (latest) return { status: 'found', version: latest };
  const currentStart = requireIso8601TimestampMs(entry.uploadedAt, 'uploadedAt');
  if (cutoff >= missing || (endedHistory && cutoff < currentStart)) return { status: 'deleted-at-that-time' };
  if (retention && (retention.days === 0
    ? cutoff < currentStart
    : cutoff < requireDateMs(retention.now, 'now') - retention.days * DAY_MS)) {
    return { status: 'outside-retention' };
  }
  return { status: 'before-history' };
}

export function selectVersionAsOf(entry: ManifestEntry, asOf: Date): VersionListing | null {
  const result = selectVersionAsOfDetailed(entry, asOf);
  return result.status === 'found' ? result.version : null;
}

/**
 * 期限切れの過去版を取り除く。`now - supersededAt > retentionDays日` を期限切れとする（ちょうど境界は期限内）。
 * retentionDays が 0 のときも、置き換えられた版は最低24時間残す。未来の supersededAt は期限切れにしない。
 * 現行版は対象外。入力を変更しない。`versions` が空になったら、結果のエントリから `versions` プロパティ自体を外す。
 */
export function pruneExpiredVersions(
  entry: ManifestEntry,
  retentionDays: RetentionDays,
  now: Date,
): { entry: ManifestEntry; removed: ManifestVersion[] } {
  if (!RETENTION_DAYS_OPTIONS.includes(retentionDays)) {
    throw new RangeError('Invalid retentionDays');
  }
  const nowMs = requireDateMs(now, 'now');
  requireManifestEntry(entry);
  const { versions = [], ...current } = entry;
  const kept: ManifestVersion[] = [];
  const removed: ManifestVersion[] = [];
  const retentionMs = (retentionDays === 0 ? ZERO_RETENTION_GRACE_MS : retentionDays * DAY_MS);
  for (const version of versions) {
    const expired = !version.supersededAtUnverified
      && nowMs - requireIso8601TimestampMs(version.supersededAt, 'supersededAt') > retentionMs;
    (expired ? removed : kept).push({ ...version });
  }
  return { entry: kept.length > 0 ? { ...current, versions: kept } : current, removed };
}

/** マニフェスト全体で、保持中の過去版（現行版を除く）の合計サイズ(バイト)。 */
export function retainedVersionBytes(manifest: Manifest): number {
  let total = 0;
  for (const entry of Object.values(manifest.entries)) {
    for (const version of entry.versions ?? []) {
      if (!Number.isSafeInteger(version.size) || version.size < 0) {
        throw new RangeError('Invalid retained version size');
      }
      total += version.size;
    }
  }
  if (!Number.isSafeInteger(total)) throw new RangeError('Retained version total exceeds safe integer range');
  return total;
}
