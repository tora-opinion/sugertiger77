import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VaultServiceError } from 'r2-vault-client';
import { createSafeStorageSecretStore } from '../src/main/safe-storage-store.js';

const tempDirs: string[] = [];

async function makeDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'r2-vault-secret-store-'));
  tempDirs.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('createSafeStorageSecretStore', () => {
  it('validates secret names before touching disk', async () => {
    const dataDir = await makeDirectory();
    const safeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: vi.fn((value: string) => Buffer.from(`encrypted:${value}`)),
      decryptString: vi.fn((value: Uint8Array) => Buffer.from(value).toString('utf8').slice('encrypted:'.length)),
    };
    const store = createSafeStorageSecretStore({ dataDir, safeStorage });
    await expect(store.get('../escape')).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(store.set('Master-Key', new Uint8Array([1, 2, 3]))).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(store.delete('with/slash')).rejects.toMatchObject({ code: 'invalid_input' });
    expect(safeStorage.encryptString).not.toHaveBeenCalled();
  });

  it('stores only safeStorage-encrypted bytes and restores the original byte sequence', async () => {
    const dataDir = await makeDirectory();
    const safeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: vi.fn((value: string) => Buffer.from(`encrypted:${value}`)),
      decryptString: vi.fn((value: Uint8Array) => {
        const encoded = Buffer.from(value).toString('utf8');
        if (!encoded.startsWith('encrypted:')) throw new Error('invalid mock payload');
        return encoded.slice('encrypted:'.length);
      }),
    };
    const store = createSafeStorageSecretStore({ dataDir, safeStorage });
    const payload = new Uint8Array([1, 2, 3, 254, 255]);
    await store.set('master-key', payload);
    const stored = await readFile(join(dataDir, 'secrets', 'master-key.bin'));
    expect(stored.toString('utf8')).not.toContain(Buffer.from(payload).toString('utf8'));
    expect([...((await store.get('master-key')) ?? [])]).toEqual([...payload]);
    await store.delete('master-key');
    expect(await store.get('master-key')).toBeNull();
  });

  it('refuses to save when OS encryption is unavailable', async () => {
    const dataDir = await makeDirectory();
    const safeStorage = {
      isEncryptionAvailable: () => false,
      encryptString: vi.fn(() => { throw new Error('must not encrypt'); }),
      decryptString: vi.fn(() => { throw new Error('must not decrypt'); }),
    };
    const store = createSafeStorageSecretStore({ dataDir, safeStorage });
    await expect(store.set('master-key', new Uint8Array([1]))).rejects.toMatchObject({
      name: 'VaultServiceError', code: 'internal',
    } satisfies Partial<VaultServiceError>);
    expect(safeStorage.encryptString).not.toHaveBeenCalled();
  });
});
