import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { VaultServiceError } from 'r2-vault-client';
import type { SecretStore } from 'r2-vault-client';

const MAX_SECRET_BYTES = 1024 * 1024;
const SECRET_NAME_PATTERN = /^[a-z0-9-]{1,64}$/;

export interface SafeStorageApi {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Uint8Array;
  decryptString(value: Uint8Array): string;
}

function internalError(): VaultServiceError {
  return new VaultServiceError('internal', 'Secure secret storage is unavailable.');
}

function validateName(name: unknown): asserts name is string {
  if (typeof name !== 'string' || !SECRET_NAME_PATTERN.test(name)) {
    throw new VaultServiceError('invalid_input', 'Invalid secret name.');
  }
}

function validateSafeStorage(safeStorage: SafeStorageApi): void {
  if (!safeStorage.isEncryptionAvailable()) throw internalError();
}

function decodeBase64(value: string): Uint8Array {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw internalError();
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) throw internalError();
  return new Uint8Array(decoded);
}

/** Stores arbitrary bytes encrypted by Electron's OS-backed safeStorage implementation. */
export function createSafeStorageSecretStore(options: { dataDir: string; safeStorage: SafeStorageApi }): SecretStore {
  const secretsDir = join(options.dataDir, 'secrets');

  function secretPath(name: string): string {
    validateName(name);
    return join(secretsDir, `${name}.bin`);
  }

  return {
    async get(name) {
      const target = secretPath(name);
      validateSafeStorage(options.safeStorage);
      let encrypted: Buffer;
      try {
        const info = await lstat(target);
        if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_SECRET_BYTES * 2) throw internalError();
        encrypted = await readFile(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        if (error instanceof VaultServiceError) throw error;
        throw internalError();
      }
      try {
        const base64 = options.safeStorage.decryptString(encrypted);
        return decodeBase64(base64);
      } catch {
        throw internalError();
      }
    },
    async set(name, value) {
      const target = secretPath(name);
      if (!(value instanceof Uint8Array) || value.byteLength > MAX_SECRET_BYTES) {
        throw new VaultServiceError('invalid_input', 'Invalid secret value.');
      }
      validateSafeStorage(options.safeStorage);
      const encoded = Buffer.from(value).toString('base64');
      let encrypted: Uint8Array;
      try {
        encrypted = options.safeStorage.encryptString(encoded);
      } catch {
        throw internalError();
      }
      try {
        await mkdir(secretsDir, { recursive: true });
        const temporary = join(secretsDir, `.${name}-${randomUUID()}.tmp`);
        try {
          const file = await open(temporary, 'wx', 0o600);
          try {
            await file.writeFile(encrypted);
            await file.sync();
          } finally {
            await file.close();
          }
          await rename(temporary, target);
        } catch (error) {
          await rm(temporary, { force: true }).catch(() => undefined);
          throw error;
        }
      } catch {
        throw internalError();
      }
    },
    async delete(name) {
      const target = secretPath(name);
      try {
        await rm(target, { force: true });
      } catch {
        throw internalError();
      }
    },
  };
}
