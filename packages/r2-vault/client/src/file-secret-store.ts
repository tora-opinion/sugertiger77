import { isAbsolute, resolve } from 'node:path';
import type { SecretStore } from './key-store.js';
import {
  createMacKeychainAdapter,
  createPermissionRestrictedFileAdapter,
  createWindowsDpapiAdapter,
  type SecretStoreAdapter,
} from './secret-store-adapters.js';

const NAME_PATTERN = /^[a-z0-9-]{1,64}$/;
const MAX_SECRET_BYTES = 64 * 1024;

export interface FileSecretStoreOptions {
  /** Linux/CI のファイル保管へフォールバックするとき、一度だけ呼ばれる */
  onWarning?: (message: string) => void;
}

function validateName(name: string): void {
  if (typeof name !== 'string' || !NAME_PATTERN.test(name)) throw new TypeError('Invalid secret name');
}

/** Thin adapter seam for deterministic tests; production callers use createFileSecretStore. */
export function createFileSecretStoreWithAdapter(dir: string, adapter: SecretStoreAdapter): SecretStore {
  if (typeof dir !== 'string' || dir.length === 0 || !isAbsolute(dir)) throw new TypeError('Secret store directory must be absolute');
  return {
    async get(name) {
      validateName(name);
      try {
        const value = await adapter.get(name);
        if (value !== null && !(value instanceof Uint8Array)) throw new Error('invalid value');
        if (value !== null && value.byteLength > MAX_SECRET_BYTES) throw new Error('invalid value');
        return value === null ? null : new Uint8Array(value);
      } catch {
        throw new Error('Secret storage operation failed');
      }
    },
    async set(name, value) {
      validateName(name);
      if (!(value instanceof Uint8Array) || value.byteLength > MAX_SECRET_BYTES) throw new TypeError('Invalid secret value');
      try {
        await adapter.set(name, new Uint8Array(value));
      } catch {
        throw new Error('Secret storage operation failed');
      }
    },
    async delete(name) {
      validateName(name);
      try {
        await adapter.delete(name);
      } catch {
        throw new Error('Secret storage operation failed');
      }
    },
  };
}

/** CLI 用: Windows DPAPI(CurrentUser) / macOS Keychain / それ以外は 0600 のファイル。 */
export function createFileSecretStore(dir: string, options: FileSecretStoreOptions = {}): SecretStore {
  if (typeof dir !== 'string' || dir.length === 0 || !isAbsolute(dir)) throw new TypeError('Secret store directory must be absolute');
  let adapter: SecretStoreAdapter;
  if (process.platform === 'win32') {
    adapter = createWindowsDpapiAdapter(resolve(dir));
  } else if (process.platform === 'darwin') {
    adapter = createMacKeychainAdapter(resolve(dir));
  } else {
    try {
      options.onWarning?.('OS secret storage is unavailable; secrets will use a permission-restricted local file.');
    } catch {
      // Warning hooks are advisory and must not break CLI startup.
    }
    adapter = createPermissionRestrictedFileAdapter(resolve(dir));
  }
  return createFileSecretStoreWithAdapter(resolve(dir), adapter);
}
