import type { VaultService } from './types.js';
import type { SecretStore } from './key-store.js';

export interface VaultServiceDeps {
  /** 設定・状態ファイルを置くディレクトリ（CLI: ~/.r2-vault 相当, デスクトップ: userData） */
  dataDir: string;
  /** 秘密の保管先。必須 */
  secrets: SecretStore;
  /** 既定の API URL を上書き（テスト用）*/
  defaultApiUrl?: string;
  homeDir?: string;
  platform?: 'win32' | 'darwin';
  fetch?: typeof fetch;
}

/** T1 が実装する。ひな形のため未実装。 */
export function createVaultService(_deps: VaultServiceDeps): VaultService {
  throw new Error('createVaultService is not implemented yet');
}
