// 担当A: スキャナ + 選別エンジン。このファイルとサブディレクトリ classify/ 配下だけ編集してよい。
import type {
  Classification,
  FileEntry,
  LlmClient,
  Platform,
  UserRules,
} from 'r2-vault-contracts';

export interface ScanOptions {
  platform: Platform;
  /** 読めないディレクトリ・ファイルは例外にせず onError に流してスキップ */
  onError?: (path: string, err: unknown) => void;
  signal?: AbortSignal;
}

/** 全ドライブ(Windows)/ルート(macOS)を走査。シンボリックリンクは辿らない */
export declare function listScanRoots(platform: Platform): Promise<string[]>;
export declare function scan(roots: string[], opts: ScanOptions): AsyncIterable<FileEntry>;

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
export declare function createClassifier(opts: ClassifierOptions): Classifier;
