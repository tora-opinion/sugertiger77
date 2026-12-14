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
  /** 拡張子（小文字、先頭ドット付き。無ければ空文字） */
  ext: string;
  size: number;
  /**
   * フォルダーパスのみ。**ファイル名(basename)は絶対に送らない**。
   * ホームディレクトリ配下は `~` に置換し、ホーム外でもユーザー名の区間（Users/<name>, home/<name> 等）は `~` に置換して送る。
   * （実装は C 側 ApiClient で担保。サーバーも絶対パスのユーザー名らしき区間・長すぎる値を拒否する）
   */
  parentDir: string;
}
export interface LlmClassifyRequest {
  items: LlmClassifyItem[]; // 1リクエスト最大 100 件
}
export interface LlmClassifyResult {
  /** リクエスト `items` の添字（0始まり）。パスでは対応づけない */
  index: number;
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
  /**
   * encryptStream が出力する暗号文の総バイト数を、平文サイズだけから厳密に計算する（I/Oなし）。
   * 単発PUTの Content-Length、マルチパートのパート数・パートサイズ決定に使う。
   * 実際の encryptStream 出力長と必ず一致すること（テストで保証）。
   */
  ciphertextSize(plaintextSize: number): number;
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
  /** ローカルから消えたファイルの削除猶予の起点。未検証の間は経過時間を0として扱う。 */
  missingSince?: string; // ISO8601
  /** 記録時にサーバー時刻を取得できなかった印。取得できる次の同期で missingSince を付け直す。 */
  missingSinceUnverified?: true;
  /**
   * 過去版を新しい順に並べる。各版は不変の objectKey（版ごとにランダム生成）で保存する。
   * 検証済みの `supersededAt` から保持期間（最低24時間）が過ぎた版は、削除待ちに移す。
   */
  versions?: ManifestVersion[];
}

/** 世代保持の設定（日）。0 = 置き換えた版を24時間保持（既定）。7 = 置き換えた版を7日間保持（オプション）。 */
export const RETENTION_DAYS_OPTIONS = [0, 7] as const;
export type RetentionDays = (typeof RETENTION_DAYS_OPTIONS)[number];

export interface ManifestVersion {
  objectKey: string;
  size: number;
  mtimeMs: number;
  /** 平文のsha256(hex)。復元時の照合用 */
  sha256: string;
  uploadedAt: string; //   ISO8601
  /** この版を置き換えた時刻。検証済みの場合に保持期限の起点として使う。 */
  supersededAt: string; // ISO8601
  /** 記録時にサーバー時刻を取得できなかった印。取得できる次の同期で supersededAt を付け直す。 */
  supersededAtUnverified?: true;
}

export interface PendingDelete {
  key: string;
  /** v1/v2 から移行したキーではパスと内容が不明。 */
  path?: string;
  sha256?: string;
  enqueuedAt: string; // ISO8601
  /** 時刻を信頼できなかった印。信頼できる次の同期で起点を付け直す。 */
  enqueuedAtUnverified?: true;
}

export interface Manifest {
  /** 暗号化マニフェストの形式。1〜4 を読み込み、書き込みは 4 を使う。 */
  version: 1 | 2 | 3 | 4;
  generatedAt: string; // ISO8601
  /** 端末間で共有する世代保持の設定。省略時は 0（置き換えた版は24時間保持）。 */
  retentionDays?: RetentionDays;
  entries: Record<string, ManifestEntry>; // key = path
  /**
   * 参照を外す CAS と同時に記録し、救済猶予の後で物理削除する。
   * v1/v2 の文字列配列は読み込み時にこの形式へ正規化する。
   * 削除成功を確認したキーは、次のマニフェスト公開で外す。
   */
  pendingDeleted?: PendingDelete[];
}

/** マニフェストはこのオブジェクトキーに暗号化(encryptJson)して保存する */
export const MANIFEST_OBJECT_KEY = 'manifest.enc';

/**
 * マニフェストの入れ替え（ステージング→CAS採用）に限り、プランの容量を超えていても許す追加枠。
 * 容量が満杯のときに「期限切れの旧版を外したマニフェスト」すら保存できず、永久に空きが作れなくなるのを防ぐ。
 * 採用後の使用量は「新実体 − 旧実体」で更新する。枠を超えるマニフェストは通常どおり容量判定する。
 */
export const MANIFEST_QUOTA_ALLOWANCE_BYTES = 64 * 1024 * 1024;

export interface SyncPlanItem {
  path: string;
  action: 'upload' | 'unchanged' | 'mark-missing' | 'delete-expired';
  size: number;
}

// ───────────────────────── API（D / E がサーバー側、C がクライアント側） ─────────────────────────

export const API_PREFIX = '/v1';

export type PlanId = 'free' | 'plus' | 'pro' | 'ultra';
export const PLAN_IDS: readonly PlanId[] = ['free', 'plus', 'pro', 'ultra'];
/** Stripe 課金が必要な有料プラン（free は Stripe を通さない） */
export type PaidPlanId = Exclude<PlanId, 'free'>;
export const PAID_PLAN_IDS: readonly PaidPlanId[] = ['plus', 'pro', 'ultra'];

const GIB = 1024 ** 3;
const TIB = 1024 ** 4;

/** 各プランの含まれる容量（暗号文バイト数）。これを超えるアップロードは quota_exceeded（現段階は全プランでハードキャップ） */
export const PLAN_QUOTA_BYTES: Record<PlanId, number> = {
  free: 5 * GIB,
  plus: 100 * GIB,
  pro: 500 * GIB,
  ultra: 2 * TIB,
};

/** 月額（税込・円）。free は 0。表示用の単一ソース。Stripe 側の Price と一致させること */
export const PLAN_PRICE_JPY: Record<PlanId, number> = {
  free: 0,
  plus: 500,
  pro: 2480,
  ultra: 9800,
};

/** Free は同期（commit）を月に1回まで。有料プランは無制限。サーバー側で強制する（UTC の暦月） */
export const PLAN_MONTHLY_SYNC_LIMIT: Record<PlanId, number | null> = {
  free: 1,
  plus: null,
  pro: null,
  ultra: null,
};

/** データアップロードに使える R2 Class A 操作数（UTC 暦月）。 */
export const PLAN_MONTHLY_UPLOAD_OPS: Record<PlanId, number> = {
  free: 20_000,
  plus: 150_000,
  pro: 600_000,
  ultra: 3_000_000,
};

/**
 * プランに**含まれる** LLM（AI分類）の月間予算（1 microUSD = 1e-6 USD）。AI は有料プランに含めず、
 * 別オプション（下の AI_ADDON_*）にしたので、全プラン 0。
 * 容量満杯＋AI枠満額でも赤字にならないことは api/test/pricing-economics.test.ts が検証する。
 */
export const PLAN_LLM_MONTHLY_BUDGET_MICROUSD: Record<PlanId, number> = {
  free: 0,
  plus: 0,
  pro: 0,
  ultra: 0,
};

/**
 * AI 分類オプション（アドオン）。有料プラン（Plus/Pro/Ultra）の契約者だけが、月額で追加できる。
 * Stripe では本体プランとは別の Price（env: STRIPE_PRICE_AI）を、同じ Subscription の追加アイテムとして持つ。
 * 月間予算は gpt-6-luna の最悪コスト上限（約1,300回の分類呼び出し分）。
 */
export const AI_ADDON_PRICE_JPY = 300; // 税込・月額
export const AI_ADDON_MONTHLY_BUDGET_MICROUSD = 1_000_000; // $1（1課金期間に付与する上限。実際の付与は支払済み円額に比例）
export const AI_ADDON_ELIGIBLE_PLANS: readonly PlanId[] = ['plus', 'pro', 'ultra'];

/** サーバーがコスト計算できる LLM モデルの単価表（USD / 1M tokens）。表にないモデルでは AI 分類を動かさない */
export const DEFAULT_LLM_MODEL = 'gpt-6-luna';
export const LLM_MODEL_PRICE_USD_PER_MILLION_TOKENS: Readonly<Record<string, { input: number; output: number }>> = {
  [DEFAULT_LLM_MODEL]: { input: 0.1, output: 0.5 },
};

export function effectiveLlmModel(value: unknown): string {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : DEFAULT_LLM_MODEL;
}

export function llmModelPriceUsdPerMillionTokens(model: string): { input: number; output: number } | null {
  return LLM_MODEL_PRICE_USD_PER_MILLION_TOKENS[model] ?? null;
}

/** そのプラン・オプション状態での LLM 月間予算（microUSD）。0 なら AI 分類は使えない */
export function llmMonthlyBudgetMicroUsd(plan: PlanId | null, aiAddon: boolean): number {
  if (plan === null) return 0;
  const included = PLAN_LLM_MONTHLY_BUDGET_MICROUSD[plan] ?? 0;
  return included + (aiAddon && AI_ADDON_ELIGIBLE_PLANS.includes(plan) ? AI_ADDON_MONTHLY_BUDGET_MICROUSD : 0);
}

/**
 * 超過従量課金（将来用・現段階では未使用）。Stripe のメーター課金が入るまでは全プランでハードキャップ。
 * 単価は円/GB・月。上限（ceiling）は含まれる容量との合計の最大値。
 */
export const PLAN_OVERAGE: Record<PlanId, { jpyPerGb: number; maxTotalBytes: number } | null> = {
  free: null,
  plus: null,
  pro: { jpyPerGb: 5, maxTotalBytes: 1 * TIB },
  ultra: { jpyPerGb: 5, maxTotalBytes: 4 * TIB },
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
  | 'sync_limit_exceeded' // Free の月間同期回数（1回）を超えた
  | 'upload_limit_exceeded'
  | 'plan_not_allowed' // 現在のプランでは使えない機能（例: AI 分類（別オプション））
  | 'rate_limited'
  | 'llm_budget_exceeded'
  | 'billing_unavailable' // 課金の設定（Stripe の Price など）が整っておらず、申込み・変更を受け付けられない
  | 'payment_method_required' // 登録済みの支払い方法では即時決済できず、利用者が管理ポータルで確認する必要がある
  | 'ai_addon_period_ending' // 課金期間の終了が近く、AI オプションを追加すると最小利用分の予算も付かない
  | 'not_found'
  | 'internal';

export interface ApiError {
  error: { code: ApiErrorCode; message: string };
  limitScope?: UploadLimitScope;
  uploadOps?: UploadOpsUsage;
  manifestUploadOps?: UploadOpsUsage;
}

export type UploadLimitScope = 'data' | 'manifest';

export interface UploadOpsUsage {
  used: number;
  limit: number;
  /** 次の UTC 暦月の開始時刻（ISO 8601）。 */
  resetsAt: string;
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
  uploadOps: UploadOpsUsage;
  manifestUploadOps: UploadOpsUsage;
  /** Stripe の顧客情報があり、管理ポータルを開けるか。古いサーバー応答では省略される */
  billing?: { portalAvailable: boolean };
  /** 現在のプランの制限と今月の消費（UTC暦月）。UI の表示用 */
  limits: {
    /** 月間同期（commit）回数の上限。null は無制限 */
    monthlySyncLimit: number | null;
    syncsUsedThisMonth: number;
    /** AI 分類オプションを契約しているか */
    aiAddon: boolean;
    /** 今 AI 分類が使えるか（オプション契約中かつ購読が有効） */
    llmEnabled: boolean;
  };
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
  /**
   * `objectKeys` に MANIFEST_OBJECT_KEY を含めると、サーバーは「現在のマニフェスト実体」のURLをその名前で返す
   * （実体は版ごとの別オブジェクト。クライアントは名前の違いを意識しない）。マニフェスト未作成なら urls に含めない。
   */
  urls: Array<{ objectKey: string; url: string; expiresAt: string }>;
  /** 現在のマニフェスト版数。未作成は 0。マニフェストを更新するときは「読んだ時点のこの値」を commit の baseVersion に使う */
  manifestVersion: number;
  /** スナップショット取得時点の削除世代。古いサーバーでは省略される */
  manifestDeletionEpoch?: number;
  /** サーバーが応答を生成した時刻（ISO8601）。クライアントは保持期限の判定基準に使う。古いサーバーでは省略される */
  serverTime?: string;
}
/** アップロード完了/削除の確定。サーバーはR2にHEADして実サイズで使用量を更新する（クライアント申告を信用しない） */
export interface CommitRequest {
  /** データオブジェクトの objectKey。**マニフェストはここに入れず `manifest` で渡す**（500件上限は各配列ごと） */
  uploaded: string[];
  /** 削除する objectKey。**冪等**（存在しない/未確定/既に削除済みでも成功扱い）。現行マニフェストの実体は指定できない */
  deleted: string[];
  /**
   * マニフェスト更新（任意）。クライアントは `manifest-<ランダム16〜64文字>.enc`（objectKey規則に合う名前）で
   * 先に暗号化マニフェストをアップロードしておき、ここで採用を申請する。
   * サーバーは baseVersion が現在の版数と一致したときだけ原子的に採用し、版数を+1する（古い実体は削除）。
   * 不一致なら採用せず、アップロード済みのステージング実体を削除して `manifest.status:'conflict'` を返す。
   * データオブジェクトの commit は、マニフェストの成否と無関係に常に処理される。
   */
  manifest?: { stagingKey: string; baseVersion: number };
}
export interface CommitResponse {
  usage: { bytesUsed: number; quotaBytes: number };
  /** 容量超過で拒否されて削除されたキー（F1。無ければ空配列または省略） */
  rejectedObjectKeys?: string[];
  /**
   * `uploaded` のうち、**R2に実体が無い（予約が期限切れで回収された等）ため確定できなかったキー**。
   * クライアントはこのキーをマニフェストに載せず、次回の同期で再アップロードする。無ければ空配列または省略。
   */
  missingObjectKeys?: string[];
  /** `request.manifest` を送ったときだけ入る */
  manifest?: { status: 'applied' | 'conflict'; version: number };
}
/** DELETE /v1/account : 全データ削除 + アカウント削除（退会）。トークン漏洩での破壊を防ぐため、パスワードでの再認証が必須（不一致は 401 `unauthorized`） */
export interface DeleteAccountRequest {
  password: string;
}

// --- storage / multipart（大容量ファイル。D がサーバー側、C がクライアント側） ---
//
// 流れ: create → part-urls(必要分ずつ) → 各URLへPUT(ETag控え) → complete → 既存の commit
// - 暗号文サイズが MULTIPART_THRESHOLD_BYTES 以下なら従来の単発PUT、超えたらマルチパート。
// - size はすべて「暗号文のバイト数」（CryptoApi.ciphertextSize で計算）。
// - サーバーは R2 バインディング(createMultipartUpload / resumeMultipartUpload)で
//   create/complete/abort を行う。署名URLでの UploadPart は R2 公式ドキュメントに明記が無いため
//   当面は使わず、パートは Worker 経由(プロキシ)で R2 に書く。URLの実体はサーバーが決めるので、
//   将来R2直の署名URLに切り替えてもクライアントは変更不要。
// - パートURLは自己完結（短寿命トークン入り）。クライアントは URL に PUT するだけ。
//   Content-Length 必須。パート本体は partSize ちょうど（最後のパートのみ端数）。
//   サーバーはパートの実バイト数が期待値と一致しなければ 400 `invalid_request` で拒否する（容量超過対策）。
//   レスポンスヘッダ `ETag` をクライアントが記録して complete に渡す。
// - 同じ partNumber への再PUTは上書き（リトライ可）。
// - 未完了のアップロードは R2 側で7日後に自動破棄される（既定）。クライアントは失敗時に abort を呼ぶ。

const MIB = 1024 * 1024;
/** 暗号文がこれ以下なら単発PUT。超えたらマルチパート */
export const MULTIPART_THRESHOLD_BYTES = 64 * MIB;
/** 単発PUTの絶対上限（R2: 5GiB − 5MiB） */
export const SINGLE_PUT_MAX_BYTES = 5 * 1024 ** 3 - 5 * MIB;
/** R2の制約: パートは最後以外すべて同サイズ・5MiB〜5GiB・最大10,000パート */
export const MULTIPART_MIN_PART_BYTES = 5 * MIB;
export const MULTIPART_MAX_PARTS = 10_000;
export const MULTIPART_DEFAULT_PART_BYTES = 64 * MIB;
/** パートは Worker 経由で送るため、Workerのリクエスト本文上限(100MB)未満に抑える */
export const MULTIPART_MAX_PART_BYTES = 90 * MIB;
/** マルチパートで扱える暗号文の最大サイズ（約879GiB。署名URL直送に切り替えれば約4.99TiBまで拡張可能） */
export const MULTIPART_MAX_OBJECT_BYTES = MULTIPART_MAX_PARTS * MULTIPART_MAX_PART_BYTES;

/**
 * 暗号文サイズからパートサイズを決める。サーバーとクライアントが同じ関数を使う（決定論的）。
 * 通常は既定の64MiB。パート数が10,000を超える場合だけMiB単位で切り上げて大きくする。
 * MULTIPART_MAX_OBJECT_BYTES を超える場合は例外。
 */
export function multipartPartSize(ciphertextBytes: number): number {
  if (!Number.isSafeInteger(ciphertextBytes) || ciphertextBytes < 1) {
    throw new RangeError('invalid size');
  }
  if (ciphertextBytes > MULTIPART_MAX_OBJECT_BYTES) {
    throw new RangeError('object too large for multipart');
  }
  if (Math.ceil(ciphertextBytes / MULTIPART_DEFAULT_PART_BYTES) <= MULTIPART_MAX_PARTS) {
    return MULTIPART_DEFAULT_PART_BYTES;
  }
  return Math.ceil(ciphertextBytes / MULTIPART_MAX_PARTS / MIB) * MIB;
}
export function multipartPartCount(ciphertextBytes: number): number {
  return Math.ceil(ciphertextBytes / multipartPartSize(ciphertextBytes));
}

// POST /v1/storage/multipart/create
export interface MultipartCreateRequest {
  objectKey: string;
  size: number; // 暗号文バイト数
}
export interface MultipartCreateResponse {
  uploadId: string;
  partSize: number; //  multipartPartSize(size) と一致
  partCount: number; // multipartPartCount(size) と一致
}

// POST /v1/storage/multipart/part-urls（1リクエスト最大500パート。partNumber は 1 始まり）
export interface MultipartPartUrlsRequest {
  objectKey: string;
  uploadId: string;
  partNumbers: number[];
}
export interface MultipartPartUrlsResponse {
  urls: Array<{ partNumber: number; url: string; expiresAt: string }>;
}

// POST /v1/storage/multipart/complete（parts は partNumber 昇順・全パート分）
export interface MultipartCompleteRequest {
  objectKey: string;
  uploadId: string;
  parts: Array<{ partNumber: number; etag: string }>;
}
export interface MultipartCompleteResponse {
  size: number; // R2上の実サイズ（暗号文バイト数）。使用量の確定は従来どおり commit で行う
}

// POST /v1/storage/multipart/abort
export interface MultipartAbortRequest {
  objectKey: string;
  uploadId: string;
}

// --- billing（E） ---
export interface CheckoutRequest {
  plan: PaidPlanId;
  /** true なら AI 分類オプションも一緒に申し込む（既定 false） */
  aiAddon?: boolean;
}
export interface AiAddonRequest {
  enabled: boolean;
}
export interface AiAddonResponse {
  aiAddon: boolean;
}
export interface UrlResponse {
  url: string;
}
// POST /v1/billing/checkout → UrlResponse
// POST /v1/billing/portal   → UrlResponse
// POST /v1/billing/ai-addon → AiAddonRequest → AiAddonResponse
//   有効な有料プラン契約者が、既存の Subscription に AI オプションのアイテムを追加/削除する。
//   Free・購読が有効でない人は 402 subscription_inactive（Free は 403 plan_not_allowed）。
// POST /v1/billing/webhook  （Stripe署名検証。認証ヘッダなし）

// --- llm（E） --- POST /v1/llm/classify : LlmClassifyRequest → LlmClassifyResponse

// ───────────────────────── D ↔ E の境界（ストア・インターフェース） ─────────────────────────
// D が D1 で実装し、E は DI で受け取る（E のテストはメモリ実装を使う）

export interface SubscriptionRecord {
  userId: string;
  plan: PlanId | null;
  /** AI 分類オプション（AI_ADDON_*）を契約中か。有料プランの契約者だけ true になりうる */
  aiAddon: boolean;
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
