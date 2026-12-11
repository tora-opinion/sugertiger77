// 司令塔が管理。マスター鍵(32バイト)・トークンなどの秘密を端末に保管する抽象。
/** 実装: CLI は OS 保護ファイル（Windows DPAPI / macOS Keychain / それ以外は 0600）、デスクトップは Electron safeStorage */
export interface SecretStore {
  /** name は英数字・ハイフンのみ（例: 'master-key', 'session-token'） */
  get(name: string): Promise<Uint8Array | null>;
  set(name: string, value: Uint8Array): Promise<void>;
  delete(name: string): Promise<void>;
}
