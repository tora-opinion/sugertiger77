// 担当C: 同期エンジン + APIクライアント。このファイルとサブディレクトリ sync/ 配下だけ編集してよい。
import type {
  Classification,
  CryptoApi,
  FileEntry,
  LlmClient,
  MasterKey,
  Manifest,
  SyncPlanItem,
} from 'r2-vault-contracts';

/** サーバーAPI(D/E)のクライアント。LlmClient も実装する（A に注入するため） */
export interface VaultApiClient extends LlmClient {
  uploadUrls(objects: Array<{ objectKey: string; size: number }>): Promise<Map<string, string>>;
  downloadUrls(objectKeys: string[]): Promise<Map<string, string>>;
  commit(uploaded: string[], deleted: string[]): Promise<void>;
}
export declare function createApiClient(opts: {
  baseUrl: string;
  token: string;
  /** テスト用に差し替え可能 */
  fetch?: typeof fetch;
  /** ホームディレクトリ以下のパスは相対化してLLMに送る */
  homeDir: string;
}): VaultApiClient;

export interface SyncEngineOptions {
  api: VaultApiClient;
  crypto: CryptoApi;
  key: MasterKey;
  /** ローカル消失ファイルをR2から消すまでの猶予（日）。既定 30 */
  graceDays?: number;
  now?: () => Date;
}
export interface SyncEngine {
  /** dry-run: 何をするかだけ返す（アップロードしない） */
  plan(candidates: Array<{ entry: FileEntry; classification: Classification }>): Promise<SyncPlanItem[]>;
  /** 実行。途中失敗しても次回再開できる（マニフェストはアップロード済み分だけ更新） */
  run(
    candidates: Array<{ entry: FileEntry; classification: Classification }>,
    onProgress?: (done: number, total: number, path: string) => void,
  ): Promise<{ manifest: Manifest; uploaded: number; failed: Array<{ path: string; error: string }> }>;
  /** 復元。destDir 配下に元のパス構造（ドライブ文字は先頭ディレクトリ化）で書き出す */
  restore(destDir: string, filter?: (path: string) => boolean): Promise<{ restored: number }>;
}
export declare function createSyncEngine(opts: SyncEngineOptions): SyncEngine;
