import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import type { CryptoApi, MasterKey } from 'r2-vault-contracts';
import { BIP39_ENGLISH_WORDS } from './wordlist.js';

/**
 * Stable file format, version 1:
 *
 * Header (73 bytes): magic "R2VF" (4), version (1), chunk size (uint32 BE, 1..64 MiB),
 * wrap nonce (12), wrapped DEK ciphertext (32) + GCM tag (16), random nonce prefix (4).
 * The DEK is wrapped with AES-256-GCM under HKDF-SHA256(master, "r2v/wrap/v1").
 * Its AAD is the first 9 header bytes (magic, version, chunk size).
 *
 * Body: zero or more full-size non-final chunks followed by exactly one final chunk.
 * Each chunk is ciphertext followed by its 16-byte GCM tag; no extra frame bytes are
 * stored. Its nonce is noncePrefix || uint64BE(chunk index), starting at zero. Its AAD
 * is the full 73-byte header || uint64BE(chunk index) || final flag (0 or 1). The final
 * flag plus the per-index nonce/AAD detects truncation, reordering, and duplication.
 * At least one final chunk is emitted, including for an empty file. A full chunk is
 * kept pending until EOF or the first byte of the next chunk establishes its status.
 *
 * Stable JSON format, version 1: magic "R2VJ" (4), version (1), random GCM nonce (12),
 * ciphertext, and 16-byte tag. The 17-byte header is the GCM AAD. The key is derived
 * with HKDF-SHA256(master, "r2v/json/v1").
 */

export class VaultCryptoError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'VaultCryptoError';
  }
}

const BIP39_INDEX = new Map<string, number>(BIP39_ENGLISH_WORDS.map((word, index) => [word, index]));
const FILE_MAGIC = Buffer.from('R2VF', 'ascii');
const JSON_MAGIC = Buffer.from('R2VJ', 'ascii');
const FORMAT_VERSION = 1;
const FILE_HEADER_SIZE = 73;
const JSON_HEADER_SIZE = 17;
const GCM_TAG_SIZE = 16;
const DEFAULT_CHUNK_SIZE = 1024 * 1024;
const MAX_CHUNK_SIZE = 64 * 1024 * 1024;
const MAX_UINT64 = 0xffff_ffff_ffff_ffffn;
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

type FileCryptoOptions = {
  chunkSize?: number;
  fileDek?: Uint8Array;
  wrapNonce?: Uint8Array;
  noncePrefix?: Uint8Array;
};

function cryptoError(error: unknown, message: string): VaultCryptoError {
  return error instanceof VaultCryptoError ? error : new VaultCryptoError(message, { cause: error });
}

function assertUint8Array(value: unknown, message: string): asserts value is Uint8Array {
  if (!(value instanceof Uint8Array)) {
    throw new VaultCryptoError(message);
  }
}

function assertMasterKey(key: MasterKey): void {
  assertUint8Array(key, 'Master key must be a Uint8Array');
  if (key.byteLength !== 32) {
    throw new VaultCryptoError('Master key must be exactly 32 bytes');
  }
}

function deriveKey(masterKey: MasterKey, info: string): Buffer {
  assertMasterKey(masterKey);
  const input = Buffer.from(masterKey);
  try {
    return Buffer.from(hkdfSync('sha256', input, Buffer.alloc(0), Buffer.from(info, 'utf8'), 32));
  } finally {
    input.fill(0);
  }
}

function bitAt(bytes: Uint8Array, bitIndex: number): number {
  return (bytes[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1;
}

function normalizedWords(phrase: string): string[] {
  const asciiLowercase = phrase.replace(/[A-Z]/g, (character) => character.toLowerCase());
  const trimmed = asciiLowercase.trim();
  return trimmed.length === 0 ? [] : trimmed.split(/\s+/);
}

function recoveryEntropy(phrase: string): Buffer | null {
  if (typeof phrase !== 'string') {
    return null;
  }
  const words = normalizedWords(phrase);
  if (words.length !== 24) {
    return null;
  }

  const entropy = Buffer.alloc(32);
  let suppliedChecksum = 0;
  let wordBitIndex = 0;
  for (const word of words) {
    const wordIndex = BIP39_INDEX.get(word);
    if (wordIndex === undefined) {
      entropy.fill(0);
      return null;
    }
    for (let bit = 10; bit >= 0; bit -= 1) {
      const value = (wordIndex >>> bit) & 1;
      if (wordBitIndex < 256) {
        if (value !== 0) {
          const byteIndex = wordBitIndex >>> 3;
          entropy[byteIndex] = entropy[byteIndex]! | (1 << (7 - (wordBitIndex & 7)));
        }
      } else {
        suppliedChecksum = (suppliedChecksum << 1) | value;
      }
      wordBitIndex += 1;
    }
  }

  const expectedChecksum = createHash('sha256').update(entropy).digest()[0]!;
  if (suppliedChecksum !== expectedChecksum) {
    entropy.fill(0);
    return null;
  }
  return entropy;
}

export function generateRecoveryPhraseInternal(): string {
  const entropy = randomBytes(32);
  const checksum = createHash('sha256').update(entropy).digest();
  try {
    const words: string[] = [];
    for (let wordNumber = 0; wordNumber < 24; wordNumber += 1) {
      let index = 0;
      for (let offset = 0; offset < 11; offset += 1) {
        const combinedBit = wordNumber * 11 + offset;
        const value = combinedBit < 256
          ? bitAt(entropy, combinedBit)
          : bitAt(checksum, combinedBit - 256);
        index = (index << 1) | value;
      }
      words.push(BIP39_ENGLISH_WORDS[index]!);
    }
    return words.join(' ');
  } finally {
    entropy.fill(0);
    checksum.fill(0);
  }
}

export function isValidRecoveryPhraseInternal(phrase: string): boolean {
  const entropy = recoveryEntropy(phrase);
  if (entropy === null) {
    return false;
  }
  entropy.fill(0);
  return true;
}

export function masterKeyFromPhraseInternal(phrase: string): MasterKey {
  const entropy = recoveryEntropy(phrase);
  if (entropy === null) {
    throw new VaultCryptoError('Invalid BIP39 English recovery phrase');
  }
  const masterKey = new Uint8Array(entropy);
  entropy.fill(0);
  return masterKey;
}

function copyFixedInput(value: Uint8Array | undefined, length: number, label: string): Buffer {
  if (value === undefined) {
    return randomBytes(length);
  }
  assertUint8Array(value, `${label} must be a Uint8Array`);
  if (value.byteLength !== length) {
    throw new VaultCryptoError(`${label} must be exactly ${length} bytes`);
  }
  return Buffer.from(value);
}

function chunkSizeFromOptions(options: FileCryptoOptions): number {
  const size = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  if (!Number.isInteger(size) || size < 1 || size > MAX_CHUNK_SIZE) {
    throw new VaultCryptoError(`Chunk size must be an integer from 1 to ${MAX_CHUNK_SIZE}`);
  }
  return size;
}

function chunkCountForPlaintextSize(plaintextSize: bigint, chunkSize: number): bigint {
  const chunkSizeBigInt = BigInt(chunkSize);
  return plaintextSize === 0n ? 1n : (plaintextSize + chunkSizeBigInt - 1n) / chunkSizeBigInt;
}

export function ciphertextSizeInternal(plaintextSize: number): number {
  if (!Number.isSafeInteger(plaintextSize) || plaintextSize < 0) {
    throw new RangeError('invalid plaintext size');
  }
  const size = BigInt(FILE_HEADER_SIZE) + BigInt(plaintextSize)
    + chunkCountForPlaintextSize(BigInt(plaintextSize), DEFAULT_CHUNK_SIZE) * BigInt(GCM_TAG_SIZE);
  if (size > MAX_SAFE_INTEGER_BIGINT) {
    throw new RangeError('ciphertext size exceeds the safe integer range');
  }
  return Number(size);
}

function makeFileHeader(masterKey: MasterKey, options: FileCryptoOptions): {
  header: Buffer;
  dek: Buffer;
} {
  const chunkSize = chunkSizeFromOptions(options);
  const dek = copyFixedInput(options.fileDek, 32, 'File DEK');
  const wrapNonce = copyFixedInput(options.wrapNonce, 12, 'Wrap nonce');
  const noncePrefix = copyFixedInput(options.noncePrefix, 4, 'Nonce prefix');
  let wrapKey: Buffer | undefined;
  try {
    wrapKey = deriveKey(masterKey, 'r2v/wrap/v1');
    const prefix = Buffer.alloc(9);
    FILE_MAGIC.copy(prefix, 0);
    prefix.writeUInt8(FORMAT_VERSION, 4);
    prefix.writeUInt32BE(chunkSize, 5);

    const cipher = createCipheriv('aes-256-gcm', wrapKey, wrapNonce);
    cipher.setAAD(prefix);
    const wrappedCiphertext = Buffer.concat([cipher.update(dek), cipher.final()]);
    const wrapped = Buffer.concat([wrappedCiphertext, cipher.getAuthTag()]);
    if (wrapped.byteLength !== 48) {
      throw new VaultCryptoError('Unexpected wrapped DEK length');
    }

    const header = Buffer.alloc(FILE_HEADER_SIZE);
    prefix.copy(header, 0);
    wrapNonce.copy(header, 9);
    wrapped.copy(header, 21);
    noncePrefix.copy(header, 69);
    return { header, dek };
  } catch (error) {
    dek.fill(0);
    throw cryptoError(error, 'Failed to create encrypted file header');
  } finally {
    wrapKey?.fill(0);
    wrapNonce.fill(0);
    noncePrefix.fill(0);
  }
}

function chunkNonce(noncePrefix: Uint8Array, index: bigint): Buffer {
  if (index < 0n || index > MAX_UINT64) {
    throw new VaultCryptoError('File contains too many chunks');
  }
  const nonce = Buffer.alloc(12);
  nonce.set(noncePrefix, 0);
  nonce.writeBigUInt64BE(index, 4);
  return nonce;
}

function chunkAad(header: Uint8Array, index: bigint, isFinal: boolean): Buffer {
  const aad = Buffer.alloc(FILE_HEADER_SIZE + 9);
  Buffer.from(header).copy(aad, 0);
  aad.writeBigUInt64BE(index, FILE_HEADER_SIZE);
  aad.writeUInt8(isFinal ? 1 : 0, FILE_HEADER_SIZE + 8);
  return aad;
}

function encryptChunk(
  dek: Buffer,
  header: Buffer,
  noncePrefix: Uint8Array,
  index: bigint,
  plaintext: Uint8Array,
  isFinal: boolean,
): Buffer {
  const nonce = chunkNonce(noncePrefix, index);
  try {
    const cipher = createCipheriv('aes-256-gcm', dek, nonce);
    cipher.setAAD(chunkAad(header, index, isFinal));
    return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  } finally {
    nonce.fill(0);
  }
}

async function* encryptStreamCore(
  key: MasterKey,
  plaintext: AsyncIterable<Uint8Array>,
  options: FileCryptoOptions,
): AsyncIterable<Uint8Array> {
  let dek: Buffer | undefined;
  let header: Buffer | undefined;
  let noncePrefix: Buffer | undefined;
  let chunkBuffer: Buffer | undefined;
  try {
    assertMasterKey(key);
    if (plaintext === null || plaintext === undefined || typeof plaintext[Symbol.asyncIterator] !== 'function') {
      throw new VaultCryptoError('Plaintext must be an AsyncIterable<Uint8Array>');
    }
    const fileHeader = makeFileHeader(key, options);
    const cryptoHeader = fileHeader.header;
    const cryptoDek = fileHeader.dek;
    header = cryptoHeader;
    dek = cryptoDek;
    const cryptoNoncePrefix = Buffer.from(cryptoHeader.subarray(69, 73));
    noncePrefix = cryptoNoncePrefix;
    const chunkSize = cryptoHeader.readUInt32BE(5);
    const cryptoChunkBuffer = Buffer.alloc(chunkSize);
    chunkBuffer = cryptoChunkBuffer;
    yield Buffer.from(cryptoHeader);

    let used = 0;
    let chunkIndex = 0n;
    let plaintextSize = 0n;
    for await (const incoming of plaintext) {
      assertUint8Array(incoming, 'Plaintext stream yielded a non-Uint8Array chunk');
      if (incoming.byteLength === 0) {
        continue;
      }
      plaintextSize += BigInt(incoming.byteLength);
      let offset = 0;
      while (offset < incoming.byteLength) {
        if (used === chunkSize) {
          yield encryptChunk(cryptoDek, cryptoHeader, cryptoNoncePrefix, chunkIndex, cryptoChunkBuffer.subarray(0, used), false);
          chunkIndex += 1n;
          cryptoChunkBuffer.fill(0);
          used = 0;
        }
        const copied = Math.min(chunkSize - used, incoming.byteLength - offset);
        cryptoChunkBuffer.set(incoming.subarray(offset, offset + copied), used);
        used += copied;
        offset += copied;
      }
    }

    if (chunkIndex + 1n !== chunkCountForPlaintextSize(plaintextSize, chunkSize)) {
      throw new VaultCryptoError('Unexpected encrypted file chunk count');
    }
    yield encryptChunk(cryptoDek, cryptoHeader, cryptoNoncePrefix, chunkIndex, cryptoChunkBuffer.subarray(0, used), true);
  } catch (error) {
    throw cryptoError(error, 'Failed to encrypt file stream');
  } finally {
    chunkBuffer?.fill(0);
    dek?.fill(0);
    noncePrefix?.fill(0);
    header?.fill(0);
  }
}

class AsyncByteReader {
  private readonly iterator: AsyncIterator<Uint8Array>;
  private current: Uint8Array | null = null;
  private currentOffset = 0;
  private pendingByte: number | null = null;
  private done = false;

  constructor(source: AsyncIterable<Uint8Array>) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  async readAtMost(maximum: number): Promise<Buffer> {
    const output = Buffer.allocUnsafe(maximum);
    let written = 0;
    while (written < maximum) {
      if (this.pendingByte !== null) {
        output[written] = this.pendingByte;
        this.pendingByte = null;
        written += 1;
        continue;
      }

      if (this.current !== null && this.currentOffset < this.current.byteLength) {
        const copied = Math.min(maximum - written, this.current.byteLength - this.currentOffset);
        output.set(this.current.subarray(this.currentOffset, this.currentOffset + copied), written);
        this.currentOffset += copied;
        written += copied;
        continue;
      }

      this.current = null;
      this.currentOffset = 0;
      if (this.done) {
        break;
      }
      const next = await this.iterator.next();
      if (next.done) {
        this.done = true;
        break;
      }
      assertUint8Array(next.value, 'Ciphertext stream yielded a non-Uint8Array chunk');
      this.current = next.value;
    }
    return output.subarray(0, written);
  }

  unreadByte(value: number): void {
    if (this.pendingByte !== null) {
      throw new VaultCryptoError('Invalid ciphertext reader state');
    }
    this.pendingByte = value;
  }

  async close(): Promise<void> {
    if (!this.done && this.iterator.return !== undefined) {
      await this.iterator.return();
      this.done = true;
    }
  }
}

function readUnwrappedDek(masterKey: MasterKey, header: Buffer): Buffer {
  const wrapNonce = header.subarray(9, 21);
  const wrapKey = deriveKey(masterKey, 'r2v/wrap/v1');
  try {
    const decipher = createDecipheriv('aes-256-gcm', wrapKey, wrapNonce);
    decipher.setAAD(header.subarray(0, 9));
    decipher.setAuthTag(header.subarray(53, 69));
    const dek = Buffer.concat([decipher.update(header.subarray(21, 53)), decipher.final()]);
    if (dek.byteLength !== 32) {
      dek.fill(0);
      throw new VaultCryptoError('Invalid wrapped DEK length');
    }
    return dek;
  } catch (error) {
    throw cryptoError(error, 'Unable to unwrap file key');
  } finally {
    wrapKey.fill(0);
  }
}

function decryptChunk(
  dek: Buffer,
  header: Buffer,
  noncePrefix: Uint8Array,
  index: bigint,
  frame: Buffer,
  isFinal: boolean,
): Buffer {
  const ciphertext = frame.subarray(0, frame.byteLength - GCM_TAG_SIZE);
  const tag = frame.subarray(frame.byteLength - GCM_TAG_SIZE);
  const nonce = chunkNonce(noncePrefix, index);
  try {
    const decipher = createDecipheriv('aes-256-gcm', dek, nonce);
    decipher.setAAD(chunkAad(header, index, isFinal));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } finally {
    nonce.fill(0);
  }
}

export async function* decryptStreamInternal(
  key: MasterKey,
  ciphertext: AsyncIterable<Uint8Array>,
): AsyncIterable<Uint8Array> {
  let reader: AsyncByteReader | undefined;
  let dek: Buffer | undefined;
  let header: Buffer | undefined;
  let noncePrefix: Buffer | undefined;
  try {
    assertMasterKey(key);
    if (ciphertext === null || ciphertext === undefined || typeof ciphertext[Symbol.asyncIterator] !== 'function') {
      throw new VaultCryptoError('Ciphertext must be an AsyncIterable<Uint8Array>');
    }
    const streamReader = new AsyncByteReader(ciphertext);
    reader = streamReader;
    const cryptoHeader = await streamReader.readAtMost(FILE_HEADER_SIZE);
    header = cryptoHeader;
    if (cryptoHeader.byteLength !== FILE_HEADER_SIZE) {
      throw new VaultCryptoError('Truncated encrypted file header');
    }
    if (!cryptoHeader.subarray(0, 4).equals(FILE_MAGIC) || cryptoHeader.readUInt8(4) !== FORMAT_VERSION) {
      throw new VaultCryptoError('Unsupported encrypted file format');
    }
    const chunkSize = cryptoHeader.readUInt32BE(5);
    if (chunkSize < 1 || chunkSize > MAX_CHUNK_SIZE) {
      throw new VaultCryptoError('Invalid encrypted file chunk size');
    }

    const cryptoDek = readUnwrappedDek(key, cryptoHeader);
    dek = cryptoDek;
    const cryptoNoncePrefix = Buffer.from(cryptoHeader.subarray(69, 73));
    noncePrefix = cryptoNoncePrefix;
    const frameSize = chunkSize + GCM_TAG_SIZE;
    let chunkIndex = 0n;

    while (true) {
      const frame = await streamReader.readAtMost(frameSize);
      if (frame.byteLength === 0) {
        throw new VaultCryptoError('Encrypted file is missing its final chunk');
      }
      if (frame.byteLength < GCM_TAG_SIZE) {
        throw new VaultCryptoError('Truncated encrypted file chunk');
      }

      let isFinal = frame.byteLength < frameSize;
      if (frame.byteLength === frameSize) {
        const lookahead = await streamReader.readAtMost(1);
        if (lookahead.byteLength === 0) {
          isFinal = true;
        } else {
          streamReader.unreadByte(lookahead[0]!);
          isFinal = false;
        }
      }
      if (!isFinal && frame.byteLength !== frameSize) {
        throw new VaultCryptoError('Invalid non-final encrypted file chunk length');
      }

      let plaintextChunk: Buffer;
      try {
        plaintextChunk = decryptChunk(cryptoDek, cryptoHeader, cryptoNoncePrefix, chunkIndex, frame, isFinal);
      } catch (error) {
        throw cryptoError(error, 'Encrypted file chunk authentication failed');
      }
      if (plaintextChunk.byteLength !== frame.byteLength - GCM_TAG_SIZE) {
        plaintextChunk.fill(0);
        throw new VaultCryptoError('Invalid decrypted file chunk length');
      }
      // Keep the yielded buffer stable after resuming; it is already authenticated.
      yield plaintextChunk;
      chunkIndex += 1n;
      if (isFinal) {
        break;
      }
    }
  } catch (error) {
    throw cryptoError(error, 'Failed to decrypt file stream');
  } finally {
    dek?.fill(0);
    noncePrefix?.fill(0);
    header?.fill(0);
    const cleanupReader = reader;
    if (cleanupReader !== undefined) {
      try {
        await cleanupReader.close();
      } catch (error) {
        throw cryptoError(error, 'Failed to close ciphertext stream');
      }
    }
  }
}

function encryptJsonCore(key: MasterKey, value: unknown, suppliedNonce?: Uint8Array): Uint8Array {
  assertMasterKey(key);
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new VaultCryptoError('Value cannot be represented as JSON');
  }
  const plaintext = Buffer.from(serialized, 'utf8');
  let nonce: Buffer | undefined;
  let jsonKey: Buffer | undefined;
  try {
    nonce = copyFixedInput(suppliedNonce, 12, 'JSON nonce');
    jsonKey = deriveKey(key, 'r2v/json/v1');
    const header = Buffer.alloc(JSON_HEADER_SIZE);
    JSON_MAGIC.copy(header, 0);
    header.writeUInt8(FORMAT_VERSION, 4);
    nonce.copy(header, 5);
    const cipher = createCipheriv('aes-256-gcm', jsonKey, nonce);
    cipher.setAAD(header);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    return Buffer.concat([header, encrypted]);
  } finally {
    plaintext.fill(0);
    jsonKey?.fill(0);
    nonce?.fill(0);
  }
}

function decryptJsonCore<T>(key: MasterKey, data: Uint8Array): T {
  assertMasterKey(key);
  assertUint8Array(data, 'Encrypted JSON must be a Uint8Array');
  if (data.byteLength < JSON_HEADER_SIZE + GCM_TAG_SIZE) {
    throw new VaultCryptoError('Truncated encrypted JSON');
  }
  const bytes = Buffer.from(data);
  const header = bytes.subarray(0, JSON_HEADER_SIZE);
  if (!header.subarray(0, 4).equals(JSON_MAGIC) || header.readUInt8(4) !== FORMAT_VERSION) {
    throw new VaultCryptoError('Unsupported encrypted JSON format');
  }
  const nonce = header.subarray(5, 17);
  const jsonKey = deriveKey(key, 'r2v/json/v1');
  let plaintext: Buffer | undefined;
  try {
    const encrypted = bytes.subarray(JSON_HEADER_SIZE);
    const ciphertext = encrypted.subarray(0, encrypted.byteLength - GCM_TAG_SIZE);
    const tag = encrypted.subarray(encrypted.byteLength - GCM_TAG_SIZE);
    const decipher = createDecipheriv('aes-256-gcm', jsonKey, nonce);
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const jsonText = new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
    return JSON.parse(jsonText) as T;
  } catch (error) {
    throw cryptoError(error, 'Encrypted JSON authentication or parsing failed');
  } finally {
    plaintext?.fill(0);
    jsonKey.fill(0);
    bytes.fill(0);
  }
}

export function encryptJsonInternal(key: MasterKey, value: unknown): Promise<Uint8Array> {
  try {
    return Promise.resolve(encryptJsonCore(key, value));
  } catch (error) {
    return Promise.reject(cryptoError(error, 'Failed to encrypt JSON'));
  }
}

export function decryptJsonInternal<T>(key: MasterKey, data: Uint8Array): Promise<T> {
  try {
    return Promise.resolve(decryptJsonCore<T>(key, data));
  } catch (error) {
    return Promise.reject(cryptoError(error, 'Failed to decrypt JSON'));
  }
}

export function objectKeyForPathInternal(key: MasterKey, path: string): string {
  assertMasterKey(key);
  if (typeof path !== 'string') {
    throw new VaultCryptoError('Path must be a string');
  }
  const objectKeyKey = deriveKey(key, 'r2v/objkey/v1');
  try {
    return createHmac('sha256', objectKeyKey).update(path, 'utf8').digest('base64url');
  } catch (error) {
    throw cryptoError(error, 'Failed to derive object key');
  } finally {
    objectKeyKey.fill(0);
  }
}

/** Internal-only deterministic vector helper. Not exported from crypto/index.ts. */
export function encryptStreamWithTestOptions(
  key: MasterKey,
  plaintext: AsyncIterable<Uint8Array>,
  options: Required<FileCryptoOptions>,
): AsyncIterable<Uint8Array> {
  return encryptStreamCore(key, plaintext, options);
}

/** Internal-only deterministic vector helper. Not exported from crypto/index.ts. */
export function encryptJsonWithTestNonce(key: MasterKey, value: unknown, nonce: Uint8Array): Uint8Array {
  try {
    return encryptJsonCore(key, value, nonce);
  } catch (error) {
    throw cryptoError(error, 'Failed to encrypt JSON');
  }
}

export const encryptStreamInternal: CryptoApi['encryptStream'] = (key, plaintext) =>
  encryptStreamCore(key, plaintext, {});
