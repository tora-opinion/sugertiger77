import type { CryptoApi } from 'r2-vault-contracts';
import {
  VaultCryptoError,
  ciphertextSizeInternal,
  decryptJsonInternal,
  decryptStreamInternal,
  encryptJsonInternal,
  encryptStreamInternal,
  generateRecoveryPhraseInternal,
  isValidRecoveryPhraseInternal,
  masterKeyFromPhraseInternal,
  objectKeyForPathInternal,
} from './internal.js';

export { VaultCryptoError } from './internal.js';

/** CryptoApi implementation using only node:crypto standard primitives. */
export const vaultCrypto: CryptoApi = {
  generateRecoveryPhrase: generateRecoveryPhraseInternal,
  isValidRecoveryPhrase: isValidRecoveryPhraseInternal,
  masterKeyFromPhrase: masterKeyFromPhraseInternal,
  encryptStream: encryptStreamInternal,
  decryptStream: decryptStreamInternal,
  encryptJson: encryptJsonInternal,
  decryptJson: decryptJsonInternal,
  objectKeyForPath: objectKeyForPathInternal,
  ciphertextSize: ciphertextSizeInternal,
};
