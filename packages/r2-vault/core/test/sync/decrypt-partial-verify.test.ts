// 検証用（監査の指摘3）:
// (a) decryptStream は後続チャンクの欠損・改ざんを検出する前に先頭の平文を yield する（事実の確認）。
// (b) ただし唯一の呼び出し側である sync の restore は一時ファイルに書き、全チャンクの検証と
//     マニフェスト照合が済んでから確定するため、利用者の復元先に部分平文が残らないことの証明。
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CryptoApi, Manifest } from 'r2-vault-contracts';
import { createHash } from 'node:crypto';
import { vaultCrypto } from '../../src/crypto/index.js';
import { encryptStreamWithTestOptions } from '../../src/crypto/internal.js';
import { createSyncEngine, type VaultApiClient } from '../../src/sync/index.js';

const tempDirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'r2-vault-decrypt-verify-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const KEY = Buffer.alloc(32, 0x42);

async function collect(source: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of source) parts.push(Buffer.from(part));
  return Buffer.concat(parts);
}

async function* fromBytes(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  yield bytes;
}

function testOptions(chunkSize: number) {
  return {
    chunkSize,
    fileDek: Uint8Array.from({ length: 32 }, (_, index) => index + 1),
    wrapNonce: Uint8Array.from({ length: 12 }, (_, index) => 0x10 + index),
    noncePrefix: Uint8Array.from([0x12, 0x34, 0x56, 0x78]),
  };
}

describe('decryptStream partial-yield behavior (audit fact check)', () => {
  it('yields leading plaintext before detecting a corrupted later chunk', async () => {
    const plaintext = Buffer.from('0123456789abcdefghij'); // 20 bytes, 8-byte chunks -> 3 chunks
    const ciphertext = await collect(encryptStreamWithTestOptions(KEY, fromBytes(plaintext), testOptions(8)));
    const corrupted = Buffer.from(ciphertext);
    corrupted[corrupted.byteLength - 1] = corrupted[corrupted.byteLength - 1]! ^ 1;

    let yieldedBeforeError = 0;
    let threw = false;
    try {
      for await (const chunk of vaultCrypto.decryptStream(KEY, fromBytes(corrupted))) {
        yieldedBeforeError += chunk.byteLength;
      }
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    // 監査指摘どおり、先頭チャンクは検証通過後すぐ yield されるため、後続の改ざん検出前に平文が出る。
    expect(yieldedBeforeError).toBeGreaterThan(0);
    expect(yieldedBeforeError).toBeLessThan(plaintext.byteLength);
  });

  it('yields no plaintext at all when the first chunk is corrupted or the key is wrong', async () => {
    const plaintext = Buffer.from('0123456789abcdefghij');
    const ciphertext = await collect(encryptStreamWithTestOptions(KEY, fromBytes(plaintext), testOptions(8)));
    const corrupted = Buffer.from(ciphertext);
    corrupted[73] = corrupted[73]! ^ 1; // first chunk body

    let yieldedBeforeError = 0;
    let threw = false;
    try {
      for await (const chunk of vaultCrypto.decryptStream(KEY, fromBytes(corrupted))) {
        yieldedBeforeError += chunk.byteLength;
      }
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(yieldedBeforeError).toBe(0);

    yieldedBeforeError = 0;
    threw = false;
    try {
      for await (const chunk of vaultCrypto.decryptStream(Buffer.alloc(32, 0x43), fromBytes(ciphertext))) {
        yieldedBeforeError += chunk.byteLength;
      }
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(yieldedBeforeError).toBe(0);
  });
});

describe('restore end-to-end integrity (real crypto)', () => {
  function fakeStorage(objects: Map<string, Buffer>) {
    const api: VaultApiClient = {
      downloadUrls: async (keys) => Object.assign(
        new Map(keys.filter((key) => objects.has(key)).map((key) => [key, `fake-download://${key}`])),
        { manifestVersion: 1, manifestDeletionEpoch: 0, serverTimeMs: Date.UTC(2026, 0, 1) },
      ) as never,
      uploadUrls: async () => { throw new Error('not used'); },
      commit: async () => { throw new Error('not used'); },
      multipartCreate: async () => { throw new Error('not used'); },
      multipartPartUrls: async () => { throw new Error('not used'); },
      multipartComplete: async () => { throw new Error('not used'); },
      multipartAbort: async () => { throw new Error('not used'); },
      classify: async () => ({ results: [] }),
    };
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.startsWith('fake-download://')) {
        const body = objects.get(url.slice('fake-download://'.length));
        return body ? new Response(body as unknown as BodyInit, { status: 200 }) : new Response(null, { status: 404 });
      }
      throw new Error(`unexpected url ${url}`);
    };
    return { api, fetchImpl };
  }

  async function setup(corrupt: 'none' | 'final-chunk' | 'truncate') {
    const dir = await makeTempDir();
    const destDir = path.join(dir, 'restore-out');
    const plaintext = Buffer.alloc(20, 0x61); // 3 chunks at chunkSize 8
    for (let index = 0; index < plaintext.byteLength; index += 1) plaintext[index] = 0x61 + (index % 20);
    const ciphertext = await collect(encryptStreamWithTestOptions(KEY, fromBytes(plaintext), testOptions(8)));
    let stored = ciphertext;
    if (corrupt === 'final-chunk') {
      stored = Buffer.from(ciphertext);
      stored[stored.byteLength - 1] = stored[stored.byteLength - 1]! ^ 1;
    } else if (corrupt === 'truncate') {
      stored = ciphertext.subarray(0, ciphertext.byteLength - 7); // 末尾チャンク途中で切る
    }
    const objectKey = 'a'.repeat(43);
    const sourcePath = path.join(dir, 'source.bin');
    const manifest: Manifest = {
      version: 4,
      generatedAt: '2026-01-01T00:00:00.000Z',
      entries: {
        [sourcePath]: {
          path: sourcePath,
          objectKey,
          size: plaintext.byteLength,
          mtimeMs: 1_000,
          sha256: createHash('sha256').update(plaintext).digest('hex'),
          uploadedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    };
    const objects = new Map<string, Buffer>();
    objects.set(objectKey, Buffer.from(stored));
    objects.set('manifest.enc', Buffer.from(await vaultCrypto.encryptJson(KEY, manifest)));
    const { api, fetchImpl } = fakeStorage(objects);
    const cryptoApi: CryptoApi = vaultCrypto;
    const engine = createSyncEngine({
      api,
      crypto: cryptoApi,
      key: KEY,
      fetch: fetchImpl,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      monotonicNow: () => 0,
    });
    return { engine, destDir, plaintext };
  }

  async function treeFiles(root: string): Promise<string[]> {
    try {
      const out: string[] = [];
      for (const entry of await readdir(root, { recursive: true })) {
        const full = path.join(root, entry);
        if ((await stat(full)).isFile()) out.push(entry);
      }
      return out;
    } catch {
      return [];
    }
  }

  it('restores the intact file as a positive control', async () => {
    const { engine, destDir, plaintext } = await setup('none');
    const result = await engine.restore(destDir);
    expect(result.restored).toBe(1);
    expect(result.errors ?? []).toEqual([]);
  });

  it.each(['final-chunk', 'truncate'] as const)(
    'produces NO file at the destination when the ciphertext is corrupted (%s)',
    async (corrupt) => {
      const { engine, destDir } = await setup(corrupt);
      const result = await engine.restore(destDir);
      expect(result.restored).toBe(0);
      expect((result.errors ?? []).length).toBe(1);
      // 復元先に部分平文・一時ファイルが残っていないこと（契約「部分的に平文を返さない」の実効確認）
      expect(await treeFiles(destDir)).toEqual([]);
    },
  );
});
