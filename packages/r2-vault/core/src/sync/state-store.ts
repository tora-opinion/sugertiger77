// 端末ローカルの同期状態の保存先。他端末のファイルを「消えた」と誤認しないために、
// この端末が過去にアップロード/確認したことのあるパス(knownPaths)を覚えておく。
// 署名は司令塔が固定済み（J4=同期エンジンがこの署名に依存している）。署名を変えず、中身だけ実装すること。

export interface SyncState {
  version: 1;
  /** この端末が過去にアップロードまたは確認したパス（マニフェストのキーと同じ表記）。重複なし、辞書順。 */
  knownPaths: string[];
  updatedAt: string; // ISO8601
}

export interface SyncStateStore {
  /** 保存済みの状態。無い/壊れている場合は**空の状態**を返す（フェイルセーフ: knownPathsが空なら何も「消えた」扱いにならない）。 */
  load(): Promise<SyncState>;
  /** 原子的に保存する（途中で落ちても旧状態か新状態のどちらかが読める）。 */
  save(state: SyncState): Promise<void>;
}

export function emptySyncState(now?: Date): SyncState {
  void now;
  throw new Error('not implemented');
}

/** テスト/既定用のメモリ実装。load は保存された内容のコピーを返す（呼び出し側の変更が内部に影響しない）。 */
export function createMemoryStateStore(initial?: SyncState): SyncStateStore {
  void initial;
  throw new Error('not implemented');
}

/** JSONファイル実装。親ディレクトリが無ければ作る。一時ファイルに書いてから rename で原子的に置き換える。壊れたJSON・形式違いは空状態として扱う（例外にしない）。 */
export function createFileStateStore(filePath: string): SyncStateStore {
  void filePath;
  throw new Error('not implemented');
}
