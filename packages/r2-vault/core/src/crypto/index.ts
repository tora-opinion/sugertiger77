// 担当B: 暗号化層。このファイルとサブディレクトリ crypto/ 配下だけ編集してよい。
import type { CryptoApi } from 'r2-vault-contracts';

/** CryptoApi の実装（node:crypto のみ使用。暗号は自作せず標準のAES-256-GCM/HKDF/HMACを組み合わせる） */
export declare const vaultCrypto: CryptoApi;
