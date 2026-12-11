import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFileSecretStore, createFileSecretStoreWithAdapter } from '../src/file-secret-store.js';

const tempDirs: string[] = [];

async function tempDirectory(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'r2-vault-secret-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('createFileSecretStore', () => {
  it('rejects names outside the restricted alphabet before touching the OS store', async () => {
    let adapterCalls = 0;
    const store = createFileSecretStoreWithAdapter(join(tmpdir(), 'unused-r2-vault-secret-store'), {
      async get() { adapterCalls += 1; return null; },
      async set() { adapterCalls += 1; },
      async delete() { adapterCalls += 1; },
    });
    await expect(store.get('../session-token')).rejects.toThrow('Invalid secret name');
    await expect(store.get('..\\session-token')).rejects.toThrow('Invalid secret name');
    await expect(store.set('master/key', new Uint8Array())).rejects.toThrow('Invalid secret name');
    await expect(store.get('Uppercase')).rejects.toThrow('Invalid secret name');
    await expect(store.delete('x'.repeat(65))).rejects.toThrow('Invalid secret name');
    await expect(store.delete('')).rejects.toThrow('Invalid secret name');
    expect(adapterCalls).toBe(0);

    const productionFactory = createFileSecretStore(join(tmpdir(), 'unused-r2-vault-secret-store'));
    await expect(productionFactory.get('../session-token')).rejects.toThrow('Invalid secret name');
  });

  it('uses a fake native adapter for binary round trips', async () => {
    const values = new Map<string, Uint8Array>();
    const store = createFileSecretStoreWithAdapter(join(tmpdir(), 'fake-native-store'), {
      async get(name) {
        const value = values.get(name);
        return value === undefined ? null : new Uint8Array(value);
      },
      async set(name, value) {
        values.set(name, new Uint8Array(value));
      },
      async delete(name) {
        values.delete(name);
      },
    });
    const value = randomBytes(32);
    const maximumLengthName = 'a'.repeat(64);
    expect(await store.get(maximumLengthName)).toBe(null);
    await store.set('master-key', value);
    expect(Buffer.from((await store.get('master-key')) ?? []).equals(value)).toBe(true);
    await store.delete('master-key');
    await store.delete('master-key');
    expect(await store.get('master-key')).toBe(null);
  });

  it.skipIf(process.platform === 'win32' || process.platform === 'darwin')('uses an atomic mode-0600 file fallback with one warning', async () => {
    const dir = await tempDirectory();
    const warnings: string[] = [];
    const store = createFileSecretStore(dir, { onWarning: (message) => warnings.push(message) });
    const value = randomBytes(32);
    await store.set('master-key', value);
    const restored = await store.get('master-key');
    expect(Buffer.from(restored ?? []).equals(value)).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.includes(value.toString('base64'))).toBe(false);
    const file = await stat(join(dir, 'master-key'));
    expect(file.mode & 0o777).toBe(0o600);
    expect((await readFile(join(dir, 'master-key'))).equals(value)).toBe(true);
    await store.delete('master-key');
    expect(await store.get('master-key')).toBe(null);
  });
});
