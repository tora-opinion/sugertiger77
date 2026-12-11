// 世代保持（7日間オプション）の純粋関数群。I/Oなし・副作用なし。
// 署名は司令塔が固定済み（J4=同期エンジンがこの署名に依存している）。署名を変えず、中身だけ実装すること。
import type { Manifest, ManifestEntry, ManifestVersion, RetentionDays } from 'r2-vault-contracts';

/** UI/復元向けの1版の表示。current=true が現行版（supersededAt は null）。 */
export interface VersionListing {
  objectKey: string;
  size: number;
  mtimeMs: number;
  sha256: string;
  uploadedAt: string; // ISO8601
  supersededAt: string | null; // ISO8601
  current: boolean;
}

export interface NewVersionInput {
  objectKey: string;
  size: number;
  mtimeMs: number;
  sha256: string;
  uploadedAt: string; // ISO8601
}

/** 版ごとに一意の不変objectKey。32バイトの乱数を base64url（43文字、パディング無し）にしたもの。objectKey規則 `^[A-Za-z0-9_-]{1,128}(\.enc)?$` に合う。`random` はテスト用の注入。 */
export function newVersionObjectKey(random?: (bytes: number) => Uint8Array): string {
  void random;
  throw new Error('not implemented');
}

/** 現行版 + versions を新しい順に並べる（現行が先頭）。入力を変更しない。 */
export function listVersions(entry: ManifestEntry): VersionListing[] {
  void entry;
  throw new Error('not implemented');
}

/**
 * 更新: 現行版を `versions` の先頭（新しい順）へ移し（supersededAt = now）、`replacement` を現行にした新しいエントリを返す。
 * `missingSince` は外す。入力を変更しない。replacement.objectKey が既存の現行/過去版のkeyと同じなら例外（不変性の違反）。
 */
export function supersedeCurrent(entry: ManifestEntry, replacement: NewVersionInput, now: Date): ManifestEntry {
  void entry; void replacement; void now;
  throw new Error('not implemented');
}

/** `asOf` 時点で最新だった版（uploadedAt <= asOf の中で最新）。無ければ null。現行版も候補。 */
export function selectVersionAsOf(entry: ManifestEntry, asOf: Date): VersionListing | null {
  void entry; void asOf;
  throw new Error('not implemented');
}

/**
 * 期限切れの過去版を取り除く。`now - supersededAt > retentionDays日` を期限切れとする（ちょうど境界は期限内）。
 * retentionDays が 0 のときは過去版を**全部**期限切れ扱い。現行版は対象外。入力を変更しない。
 * `versions` が空になったら、結果のエントリから `versions` プロパティ自体を外す。
 */
export function pruneExpiredVersions(
  entry: ManifestEntry,
  retentionDays: RetentionDays,
  now: Date,
): { entry: ManifestEntry; removed: ManifestVersion[] } {
  void entry; void retentionDays; void now;
  throw new Error('not implemented');
}

/** マニフェスト全体で、保持中の過去版（現行版を除く）の合計サイズ(バイト)。 */
export function retainedVersionBytes(manifest: Manifest): number {
  void manifest;
  throw new Error('not implemented');
}
