import type {
  Classification,
  FileEntry,
  LlmClient,
  Platform,
  UserRules,
} from 'r2-vault-contracts';
import { createClassifierImpl } from './classifier.js';
import { listScanRootsImpl, scanImpl } from './scanner.js';

export interface ScanOptions {
  platform: Platform;
  /** 読めないディレクトリ・ファイルは例外にせず onError に流してスキップ */
  onError?: (path: string, err: unknown) => void;
  signal?: AbortSignal;
}

/** 全ドライブ(Windows)/ルート(macOS)を走査。シンボリックリンクは辿らない */
export function listScanRoots(platform: Platform): Promise<string[]> {
  return listScanRootsImpl(platform);
}
export function scan(roots: string[], opts: ScanOptions): AsyncIterable<FileEntry> {
  return scanImpl(roots, opts);
}

export interface ClassifierOptions {
  platform: Platform;
  homeDir: string;
  userRules?: UserRules;
  /** 省略時は LLM を使わない（未決は review になる） */
  llm?: LlmClient;
}
export interface Classifier {
  classify(entries: FileEntry[]): Promise<Classification[]>;
}
export function createClassifier(opts: ClassifierOptions): Classifier {
  return createClassifierImpl(opts);
}

export {
  PRUNED_DIRECTORY_NAMES,
  PRUNED_PATH_PATTERNS,
  isDiskBackupPath,
  shouldPruneDirectory,
} from './scanner.js';
export { globMatch, normalizeClassifierPath } from './paths.js';
