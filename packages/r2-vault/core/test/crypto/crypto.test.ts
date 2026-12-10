import { describe, expect, it } from 'vitest';
import { VaultCryptoError, vaultCrypto } from '../../src/crypto/index.js';
import {
  encryptJsonWithTestNonce,
  encryptStreamWithTestOptions,
} from '../../src/crypto/internal.js';

const ZERO_PHRASE = `${Array.from({ length: 23 }, () => 'abandon').join(' ')} art`;
const BIP39_24_WORD_VECTORS: ReadonlyArray<readonly [entropyHex: string, phrase: string]> = [
  ['00'.repeat(32), ZERO_PHRASE],
  [
    '7f'.repeat(32),
    'legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title',
  ],
  [
    '80'.repeat(32),
    'letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic bless',
  ],
  ['ff'.repeat(32), `${Array.from({ length: 23 }, () => 'zoo').join(' ')} vote`],
];
const CHUNK_SIZE = 8;
const DEFAULT_CHUNK_SIZE = 1024 * 1024;

function fixedOptions(chunkSize = CHUNK_SIZE) {
  return {
    chunkSize,
    fileDek: Uint8Array.from({ length: 32 }, (_, index) => index + 1),
    wrapNonce: Uint8Array.from({ length: 12 }, (_, index) => 0x10 + index),
    noncePrefix: Uint8Array.from([0x12, 0x34, 0x56, 0x78]),
  };
}

async function* fromBytes(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  yield bytes;
}

async function* oneByteAtATime(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  for (let index = 0; index < bytes.byteLength; index += 1) {
    yield bytes.subarray(index, index + 1);
  }
}

async function collect(source: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  let total = 0;
  for await (const part of source) {
    const copy = Buffer.from(part);
    parts.push(copy);
    total += copy.byteLength;
  }
  return Buffer.concat(parts, total);
}

async function encryptFixed(
  key: Uint8Array,
  plaintext: Uint8Array,
  chunkSize = CHUNK_SIZE,
): Promise<Buffer> {
  return collect(encryptStreamWithTestOptions(key, fromBytes(plaintext), fixedOptions(chunkSize)));
}

async function expectCryptoFailure(source: AsyncIterable<Uint8Array>): Promise<void> {
  await expect(collect(source)).rejects.toBeInstanceOf(VaultCryptoError);
}

describe('recovery phrase', () => {
  it('validates official BIP39 256-bit vectors and returns their entropy', () => {
    for (const [entropyHex, phrase] of BIP39_24_WORD_VECTORS) {
      expect(vaultCrypto.isValidRecoveryPhrase(phrase)).toBe(true);
      expect(Buffer.from(vaultCrypto.masterKeyFromPhrase(phrase)).toString('hex')).toBe(entropyHex);
    }
    expect(vaultCrypto.isValidRecoveryPhrase(`${ZERO_PHRASE.slice(0, -3)} abandon`)).toBe(false);
    expect(() => vaultCrypto.masterKeyFromPhrase('not a valid recovery phrase')).toThrow(VaultCryptoError);
  });

  it('normalizes surrounding and repeated whitespace plus ASCII case', () => {
    const normalized = `  ${ZERO_PHRASE.toUpperCase().replaceAll(' ', '\t  ')}  `;
    expect(vaultCrypto.isValidRecoveryPhrase(normalized)).toBe(true);
    expect(Array.from(vaultCrypto.masterKeyFromPhrase(normalized))).toEqual(Array(32).fill(0));
  });

  it('generates a valid lowercase 24-word phrase', () => {
    const phrase = vaultCrypto.generateRecoveryPhrase();
    expect(phrase.split(' ')).toHaveLength(24);
    expect(phrase).toBe(phrase.toLowerCase());
    expect(vaultCrypto.isValidRecoveryPhrase(phrase)).toBe(true);
  });
});

describe('file stream encryption', () => {
  const key = Buffer.alloc(32, 0x42);

  it.each([0, 1, CHUNK_SIZE - 1, CHUNK_SIZE, CHUNK_SIZE + 1, CHUNK_SIZE * 3 + 5])(
    'round trips %i bytes, including exact chunk boundaries',
    async (length) => {
      const plaintext = Uint8Array.from({ length }, (_, index) => index % 251);
      const encrypted = await encryptFixed(key, plaintext);
      const decrypted = await collect(vaultCrypto.decryptStream(key, fromBytes(encrypted)));
      expect(decrypted).toEqual(Buffer.from(plaintext));
    },
  );

  it('accepts one-byte and irregular input chunks without changing plaintext', async () => {
    const plaintext = Buffer.from('arbitrary source boundaries cross all small chunks');
    async function* fragmented(): AsyncIterable<Uint8Array> {
      yield Buffer.alloc(0);
      for (let offset = 0; offset < plaintext.byteLength;) {
        const size = Math.min((offset % 5) + 1, plaintext.byteLength - offset);
        yield plaintext.subarray(offset, offset + size);
        offset += size;
      }
    }
    const encrypted = await collect(encryptStreamWithTestOptions(key, fragmented(), fixedOptions(7)));
    const decrypted = await collect(vaultCrypto.decryptStream(key, oneByteAtATime(encrypted)));
    expect(decrypted).toEqual(plaintext);
  });

  it('round trips at the minimum chunk size of one byte', async () => {
    const plaintext = Buffer.from('minimum frames');
    const encrypted = await encryptFixed(key, plaintext, 1);
    const decrypted = await collect(vaultCrypto.decryptStream(key, oneByteAtATime(encrypted)));
    expect(decrypted).toEqual(plaintext);
  });

  it('rejects non-Uint8Array stream items', async () => {
    async function* malformed(): AsyncIterable<Uint8Array> {
      yield 'not bytes' as unknown as Uint8Array;
    }
    await expectCryptoFailure(vaultCrypto.encryptStream(key, malformed()));
    await expectCryptoFailure(vaultCrypto.decryptStream(key, malformed()));
  });

  it('rejects wrong keys, ciphertext tampering, header tampering, and truncation', async () => {
    const ciphertext = await encryptFixed(key, Buffer.from('several chunks make authenticated frames'));
    await expectCryptoFailure(vaultCrypto.decryptStream(Buffer.alloc(32, 0x43), fromBytes(ciphertext)));

    const bodyTampered = Buffer.from(ciphertext);
    bodyTampered[73] = bodyTampered[73]! ^ 1;
    await expectCryptoFailure(vaultCrypto.decryptStream(key, fromBytes(bodyTampered)));

    const headerTampered = Buffer.from(ciphertext);
    headerTampered[69] = headerTampered[69]! ^ 1;
    await expectCryptoFailure(vaultCrypto.decryptStream(key, fromBytes(headerTampered)));

    await expectCryptoFailure(vaultCrypto.decryptStream(key, fromBytes(ciphertext.subarray(0, -1))));
  });

  it('rejects reordered, duplicated, and missing chunks', async () => {
    const ciphertext = await encryptFixed(key, Buffer.from('0123456789abcdefghijklmn'));
    const header = ciphertext.subarray(0, 73);
    const frameSize = CHUNK_SIZE + 16;
    const first = ciphertext.subarray(73, 73 + frameSize);
    const second = ciphertext.subarray(73 + frameSize, 73 + frameSize * 2);
    const third = ciphertext.subarray(73 + frameSize * 2, 73 + frameSize * 3);

    const reordered = Buffer.concat([header, second, first, third]);
    await expectCryptoFailure(vaultCrypto.decryptStream(key, fromBytes(reordered)));

    const duplicated = Buffer.concat([header, first, first, third]);
    await expectCryptoFailure(vaultCrypto.decryptStream(key, fromBytes(duplicated)));

    await expectCryptoFailure(vaultCrypto.decryptStream(key, fromBytes(header)));

    const missingFinal = Buffer.concat([header, first, second]);
    await expectCryptoFailure(vaultCrypto.decryptStream(key, fromBytes(missingFinal)));

    const missingMiddle = Buffer.concat([header, first, third]);
    await expectCryptoFailure(vaultCrypto.decryptStream(key, fromBytes(missingMiddle)));
  });

  it('streams a 64 MiB source with bounded input backlog and memory', async () => {
    const chunkSize = 1024 * 1024;
    const chunkCount = 64;
    let producedInputChunks = 0;
    let emittedBodyChunks = 0;
    let maximumInputAhead = 0;
    let encryptedBytes = 0;
    const memoryUsage = () => process.memoryUsage().heapUsed + process.memoryUsage().external;
    const baselineMemory = memoryUsage();
    let peakMemory = baselineMemory;
    const sampleMemory = () => {
      peakMemory = Math.max(peakMemory, memoryUsage());
    };

    async function* largeSource(): AsyncIterable<Uint8Array> {
      for (let index = 0; index < chunkCount; index += 1) {
        producedInputChunks += 1;
        yield Buffer.alloc(chunkSize, index & 0xff);
      }
    }

    async function* countedCiphertext(): AsyncIterable<Uint8Array> {
      for await (const encryptedChunk of vaultCrypto.encryptStream(key, largeSource())) {
        encryptedBytes += encryptedChunk.byteLength;
        if (encryptedChunk.byteLength > 73) {
          emittedBodyChunks += 1;
        }
        sampleMemory();
        yield encryptedChunk;
      }
    }

    let decryptedBytes = 0;
    for await (const plaintextChunk of vaultCrypto.decryptStream(key, countedCiphertext())) {
      decryptedBytes += plaintextChunk.byteLength;
      maximumInputAhead = Math.max(maximumInputAhead, producedInputChunks - emittedBodyChunks);
      sampleMemory();
      await new Promise<void>((resolve) => setImmediate(resolve));
      sampleMemory();
    }

    expect(encryptedBytes).toBe(73 + (chunkSize + 16) * chunkCount);
    expect(decryptedBytes).toBe(chunkSize * chunkCount);
    expect(emittedBodyChunks).toBe(chunkCount);
    // Each source item is 1 MiB; the outstanding source backlog stays bounded to one item.
    expect(maximumInputAhead).toBeLessThanOrEqual(1);
    // Coarse peak check: even with GC timing noise, a streaming pipeline stays far below this bound.
    expect(peakMemory - baselineMemory).toBeLessThan(96 * 1024 * 1024);
    let checksum = 0;
    for (let index = 0; index < 100_000; index += 1) {
      const sample = { index, bytes: Buffer.alloc(16, index & 0xff) };
      checksum = (checksum + sample.index + sample.bytes[0]!) % 256;
    }
    expect(checksum).toBeGreaterThanOrEqual(0);

    const finalMemory = process.memoryUsage().heapUsed + process.memoryUsage().external;
    // Once collection pressure has run, streaming retains only a small constant amount of memory.
    expect(finalMemory - baselineMemory).toBeLessThan(24 * 1024 * 1024);
  });
});

describe('ciphertext size', () => {
  const key = Buffer.alloc(32, 0x51);

  it.each([
    0,
    1,
    DEFAULT_CHUNK_SIZE - 1,
    DEFAULT_CHUNK_SIZE,
    DEFAULT_CHUNK_SIZE + 1,
    DEFAULT_CHUNK_SIZE * 3,
    DEFAULT_CHUNK_SIZE * 3 + 5,
    5 * DEFAULT_CHUNK_SIZE,
  ])('matches encryptStream output for %i bytes', async (length) => {
    const plaintext = Buffer.alloc(length, 0x37);
    const encrypted = await collect(vaultCrypto.encryptStream(key, fromBytes(plaintext)));
    expect(vaultCrypto.ciphertextSize(length)).toBe(encrypted.byteLength);
  });

  it('matches encryptStream output when input arrives one byte at a time across a chunk boundary', async () => {
    const plaintext = Buffer.alloc(DEFAULT_CHUNK_SIZE + 1, 0x37);
    const encrypted = await collect(vaultCrypto.encryptStream(key, oneByteAtATime(plaintext)));
    expect(vaultCrypto.ciphertextSize(plaintext.byteLength)).toBe(encrypted.byteLength);
  });

  it('matches encryptStream output for one huge input chunk', async () => {
    const plaintext = Buffer.alloc(5 * DEFAULT_CHUNK_SIZE, 0x37);
    const encrypted = await collect(vaultCrypto.encryptStream(key, fromBytes(plaintext)));
    expect(vaultCrypto.ciphertextSize(plaintext.byteLength)).toBe(encrypted.byteLength);
  });

  it('calculates large sizes with per-chunk tag overhead without encrypting them', () => {
    const gibibyte = 1024 ** 3;
    const fiveHundredGiB = 500 * gibibyte;
    const eightHundredGiB = 800 * gibibyte;
    const fiveHundredSize = vaultCrypto.ciphertextSize(fiveHundredGiB);
    const eightHundredSize = vaultCrypto.ciphertextSize(eightHundredGiB);

    expect(fiveHundredSize).toBeGreaterThan(fiveHundredGiB);
    expect(eightHundredSize).toBeGreaterThan(eightHundredGiB);
    expect(eightHundredSize - fiveHundredSize - (eightHundredGiB - fiveHundredGiB)).toBe(
      ((eightHundredGiB - fiveHundredGiB) / DEFAULT_CHUNK_SIZE) * 16,
    );
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid plaintext size %s',
    (size) => {
      expect(() => vaultCrypto.ciphertextSize(size)).toThrow(RangeError);
    },
  );

  it('rejects a ciphertext size outside the safe integer range', () => {
    expect(() => vaultCrypto.ciphertextSize(Number.MAX_SAFE_INTEGER)).toThrow(RangeError);
  });
});

describe('JSON encryption and object keys', () => {
  const key = Buffer.alloc(32, 0x24);

  it('round trips JSON and rejects a wrong key or a changed byte', async () => {
    const value = { version: 1, nested: ['ok', 42], enabled: true };
    const encrypted = await vaultCrypto.encryptJson(key, value);
    await expect(vaultCrypto.decryptJson<typeof value>(key, encrypted)).resolves.toEqual(value);
    await expect(vaultCrypto.decryptJson(Buffer.alloc(32, 0x25), encrypted)).rejects.toBeInstanceOf(VaultCryptoError);

    const tampered = Buffer.from(encrypted);
    tampered[tampered.byteLength - 1] = tampered[tampered.byteLength - 1]! ^ 1;
    await expect(vaultCrypto.decryptJson(key, tampered)).rejects.toBeInstanceOf(VaultCryptoError);
  });

  it('derives deterministic opaque object keys with the required shape', () => {
    const path = 'C:\\Users\\alex\\Documents\\budget.xlsx';
    const objectKey = vaultCrypto.objectKeyForPath(key, path);
    expect(vaultCrypto.objectKeyForPath(key, path)).toBe(objectKey);
    expect(objectKey).toHaveLength(43);
    expect(objectKey).toMatch(/^[A-Za-z0-9_-]{1,128}(\.enc)?$/);
    expect(objectKey).not.toContain('budget');
    expect(objectKey).not.toContain('Documents');
    expect(vaultCrypto.objectKeyForPath(key, path.toLowerCase())).not.toBe(objectKey);
    expect(vaultCrypto.objectKeyForPath(Buffer.alloc(32, 0x25), path)).not.toBe(objectKey);
  });
});

describe('stable version 1 test vectors', () => {
  it('produces exact file and JSON bytes for fixed keys and nonces', async () => {
    const key = vaultCrypto.masterKeyFromPhrase(ZERO_PHRASE);
    const plaintext = Buffer.from('hello world!');
    const fileBytes = await collect(
      encryptStreamWithTestOptions(key, fromBytes(plaintext), {
        chunkSize: 8,
        fileDek: Uint8Array.from({ length: 32 }, (_, index) => index + 1),
        wrapNonce: Uint8Array.from({ length: 12 }, (_, index) => 0x10 + index),
        noncePrefix: Uint8Array.from([0x12, 0x34, 0x56, 0x78]),
      }),
    );
    const jsonBytes = encryptJsonWithTestNonce(
      key,
      { hello: 'world', count: 7 },
      Uint8Array.from({ length: 12 }, (_, index) => 0xa0 + index),
    );

    expect(fileBytes.toString('hex')).toBe('523256460100000008101112131415161718191a1bf21b68f4c220180913fbcf21786254d885ffa2c26e03937dd07e7eb951c256b801fa62149aae158f7b9a4641b1e0055612345678d310c028b482556e43dd574589ca1b42fcaa9089733887eb85441347d62fcfa9426115631e93838222d7915d');
    expect(Buffer.from(jsonBytes).toString('hex')).toBe('5232564a01a0a1a2a3a4a5a6a7a8a9aaabb5063ecce56493f13a11419939020f0e6e64cc7e14286f898d94d9bbf2488b3282a00b30f74497b2b207e7');
  });
});
