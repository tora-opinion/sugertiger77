/**
 * r2-vault 共通コントラクト（型のみ・ランタイム依存ゼロ）
 *
 * 5つの並列タスク（A〜E）はこのファイルだけを共通の約束事として参照する。
 * このファイルの変更は司令塔（Claude Code）のみが行う。必要な変更があれば
 * 勝手に書き換えず、報告に「契約変更の提案」として書くこと。
 */

// ───────────────────────── A: スキャン & 選別 ─────────────────────────

export type Platform = 'win32' | 'darwin';

/** スキャナが返す1ファイル。path は絶対パス（OSネイティブ区切り） */
export interface FileEntry {
  path: string;
  size: number;
  mtimeMs: number;
  isSymlink: boolean;
}

export type Verdict = 'keep' | 'skip' | 'review';

export type ReasonCode =
  | 'personal-file' //   写真・動画・書類・自作コード・設定など → keep
  | 'secret' //          .env・秘密鍵・認証情報 → keep（sensitive=true）
  | 'rule-db' //         自前ルールDB（セーブ場所=keep / インストール先=skip）
  | 'heuristic' //       Steam/Epic配下・node_modules 等 → skip
  | 'llm' //             LLM判定
  | 'low-confidence' //  確信度不足 → review（=保存扱い）
  | 'user-rule'; //      ユーザー指定の除外/包含

export interface Classification {
  path: string;
  verdict: Verdict;
  reason: ReasonCode;
  /** 人間が読める理由（UIのレビュー画面にそのまま出す） */
  detail: string;
  /** 0..1 */
  confidence: number;
  /** 機密ファイル。keep のときも必ず暗号化対象（全ファイル暗号化だが、UIで強調表示する） */
  sensitive: boolean;
}

/** LLMに送ってよいのは「メタ情報のみ」。ファイルの中身は絶対に送らない */
export interface LlmClassifyItem {
  path: string; //     ホームディレクトリ以下は相対化してから送る（実装は C 側 ApiClient で担保）
  ext: string;
  size: number;
  parentDir: string;
}
export interface LlmClassifyRequest {
  items: LlmClassifyItem[]; // 1リクエスト最大 100 件
}
export interface LlmClassifyResult {
  path: string;
  verdict: 'keep' | 'skip';
  confidence: number; // 0..1
}
export interface LlmClassifyResponse {
  results: LlmClassifyResult[];
}
/** A が受け取り、C(ApiClient) が実装する。A は HTTP を一切知らない */
export interface LlmClient {
  classify(req: LlmClassifyRequest): Promise<LlmClassifyResponse>;
}

export interface UserRules {
  /** glob。一致したら必ず除外 / 必ず保存（includeが優先） */
  exclude: string[];
  include: string[];
}

// ───────────────────────── B: 暗号化 ─────────────────────────

/** マスター鍵は32バイト。リカバリーフレーズ(BIP39英語24語)から決定論的に導出される */
export type MasterKey = Uint8Array;

/**
 * B が実装する（core/src/crypto/index.ts から export）
 * - ファイル本体: チャンク分割 AES-256-GCM（チャンクごとに認証タグ、ノンスはカウンタ由来）。
 *   ファイルごとにランダムなDEKを生成し、マスター鍵由来の鍵でラップしてヘッダに格納。
 * - 改ざん/鍵違いは必ず例外（部分的に平文を返さない。先頭チャンク検証前に出力しない）
 */
export interface CryptoApi {
  generateRecoveryPhrase(): string;
  isValidRecoveryPhrase(phrase: string): boolean;
  masterKeyFromPhrase(phrase: string): MasterKey;
  /** 平文ストリーム → 暗号文ストリーム（Node Readable 互換のAsyncIterable<Uint8Array>） */
  encryptStream(key: MasterKey, plaintext: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array>;
  decryptStream(key: MasterKey, ciphertext: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array>;
  /** マニフェスト等の小さなJSON用 */
  encryptJson(key: MasterKey, value: unknown): Promise<Uint8Array>;
  decryptJson<T>(key: MasterKey, data: Uint8Array): Promise<T>;
  /**
   * パスから決定論的なR2オブジェクトキーを作る（HMAC-SHA256 → base64url、43文字）。
   * 同じパスなら常に同じキー（差分同期のため）。パス自体はR2に現れない。
   */
  objectKeyForPath(key: MasterKey, path: string): string;
}

// ───────────────────────── C: 同期 ─────────────────────────

export interface ManifestEntry {
  path: string;
  objectKey: string;
  size: number;
  mtimeMs: number;
  /** 平文のsha256(hex)。差分検出用（マニフェスト自体が暗号化されるので平文ハッシュを持ってよい） */
  sha256: string;
  uploadedAt: string; // ISO8601
  /** ローカルから消えたファイルの猶予期間マーカー。猶予(N日)を過ぎたらR2から削除 */
  missingSince?: string; // ISO8601
}

export interface Manifest {
  version: 1;
  generatedAt: string; // ISO8601
  entries: Record<string, ManifestEntry>; // key = path
}

/** マニフェストはこのオブジェクトキーに暗号化(encryptJson)して保存する */
export const MANIFEST_OBJECT_KEY = 'manifest.enc';

export interface SyncPlanItem {
  path: string;
  action: 'upload' | 'unchanged' | 'mark-missing' | 'delete-expired';
  size: number;
}

// ───────────────────────── API（D / E がサーバー側、C がクライアント側） ─────────────────────────

export const API_PREFIX = '/v1';

export type PlanId = 'basic' | 'plus' | 'pro';
/** 価格・容量は仮置き（事業側で未決）。変更しやすいよう定数化 */
export const PLAN_QUOTA_BYTES: Record<PlanId, number> = {
  basic: 100 * 1024 ** 3,
  plus: 500 * 1024 ** 3,
  pro: 2 * 1024 ** 4,
};

export type SubscriptionStatus =
  | 'none'
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'canceled';

/** active / trialing のときだけアップロードとLLMが使える。それ以外は既存データの読み出し・削除のみ */
export function isSubscriptionUsable(s: SubscriptionStatus): boolean {
  return s === 'active' || s === 'trialing';
}

export type ApiErrorCode =
  | 'unauthorized'
  | 'invalid_request'
  | 'subscription_inactive'
  | 'quota_exceeded'
  | 'rate_limited'
  | 'llm_budget_exceeded'
  | 'not_found'
  | 'internal';

export interface ApiError {
  error: { code: ApiErrorCode; message: string };
}

// --- auth（D） ---
export interface AuthRequest {
  email: string;
  password: string;
}
export interface AuthResponse {
  token: string; // Bearer
  userId: string;
}

// GET /v1/me（D）
export interface MeResponse {
  userId: string;
  email: string;
  plan: PlanId | null;
  subscriptionStatus: SubscriptionStatus;
  usage: { bytesUsed: number; quotaBytes: number };
}

// --- storage（D） ---
/** objectKey は ^[A-Za-z0-9_-]{1,128}(\.enc)?$ のみ許可。サーバー側のR2キーは `u/{userId}/{objectKey}` */
export interface UploadUrlsRequest {
  objects: Array<{ objectKey: string; size: number }>;
}
export interface UploadUrlsResponse {
  urls: Array<{ objectKey: string; url: string; expiresAt: string }>;
}
export interface DownloadUrlsRequest {
  objectKeys: string[];
}
export interface DownloadUrlsResponse {
  urls: Array<{ objectKey: string; url: string; expiresAt: string }>;
}
/** アップロード完了/削除の確定。サーバーはR2にHEADして実サイズで使用量を更新する（クライアント申告を信用しない） */
export interface CommitRequest {
  uploaded: string[]; // objectKey
  deleted: string[]; //  objectKey
}
export interface CommitResponse {
  usage: { bytesUsed: number; quotaBytes: number };
}
/** DELETE /v1/account : 全データ削除 + アカウント削除（退会） */

// --- billing（E） ---
export interface CheckoutRequest {
  plan: PlanId;
}
export interface UrlResponse {
  url: string;
}
// POST /v1/billing/checkout → UrlResponse
// POST /v1/billing/portal   → UrlResponse
// POST /v1/billing/webhook  （Stripe署名検証。認証ヘッダなし）

// --- llm（E） --- POST /v1/llm/classify : LlmClassifyRequest → LlmClassifyResponse

// ───────────────────────── D ↔ E の境界（ストア・インターフェース） ─────────────────────────
// D が D1 で実装し、E は DI で受け取る（E のテストはメモリ実装を使う）

export interface SubscriptionRecord {
  userId: string;
  plan: PlanId | null;
  status: SubscriptionStatus;
  stripeCustomerId: string | null;
  currentPeriodEnd: string | null; // ISO8601
}

export interface SubscriptionStore {
  get(userId: string): Promise<SubscriptionRecord | null>;
  findByStripeCustomerId(customerId: string): Promise<SubscriptionRecord | null>;
  /** 部分更新。存在しない userId は例外 */
  update(userId: string, patch: Partial<Omit<SubscriptionRecord, 'userId'>>): Promise<void>;
  getEmail(userId: string): Promise<string | null>;
}

export interface AuthedUser {
  userId: string;
}
