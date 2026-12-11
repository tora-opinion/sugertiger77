import type { SecretStore } from './key-store.js';

/**
 * CLI 用の SecretStore。T1 が実装する（ひな形のため未実装）。
 * Windows: DPAPI(CurrentUser)で暗号化したファイル / macOS: Keychain / その他: 0600 のファイル。
 */
export function createFileSecretStore(_dir: string): SecretStore {
  throw new Error('createFileSecretStore is not implemented yet');
}
