// 司令塔が管理する共通仕様。CLI・デスクトップ・client 実装はこの型だけに依存する。変更が必要なら報告に書くこと。
import type { AiAddonResponse, CheckoutRequest, MeResponse, PaidPlanId, PlanId, RetentionDays, SyncPlanItem, UploadLimitScope, UploadOpsUsage, Verdict } from 'r2-vault-contracts';
import type { VaultVersionList } from 'r2-vault-core';

export type BackupDestination = { kind: 'cloud' } | { kind: 'disk'; path: string };
export type DestinationStatus = { kind: 'cloud' } | {
  kind: 'disk'; path: string; connected: boolean; freeBytes: number | null; sameVolume: boolean;
};

export interface RegisteredDiskVault {
  path: string;
  vaultId: string;
  account: string;
  connected: boolean;
  hasKey: boolean;
}

export function isDiskVaultId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36
    && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);
}

/** 保存先ディレクトリ配下のファイルに永続化される設定（秘密情報は含めない） */
export interface VaultConfig {
  /** API のベースURL（末尾スラッシュなし）。既定は https://r2-vault-api.sugertiger77.workers.dev */
  apiUrl: string;
  /** 変更・削除したファイルの旧版を残す日数。既定 0（最新版のみ） */
  retentionDays: RetentionDays;
  /** バックアップ対象のルート。'all' = 全ドライブ（Windows）/ ルート（macOS）。既定 'all' */
  roots: 'all' | string[];
  /** 利用者の除外/必ず保存 glob（UserRules） */
  exclude: string[];
  include: string[];
  schedule: ScheduleConfig;
  destination: BackupDestination;
}

export type ScheduleConfig =
  | { mode: 'off' }
  | { mode: 'hourly' }
  /** time は端末ローカルの "HH:MM" */
  | { mode: 'daily'; time: string }
  | { mode: 'weekly'; time: string; /** 0=日 … 6=土 */ weekday: number };

/** ログイン状態。トークンは KeyStore ではなく別ファイル（OS保護）に保存する */
export interface SessionInfo {
  userId: string;
  email: string;
}

export interface AccountInfo extends Omit<MeResponse, 'uploadOps' | 'manifestUploadOps'> {
  /** 上限導入前のサーバーでは省略される。 */
  uploadOps?: UploadOpsUsage;
  /** マニフェスト枠を公開する前のサーバーでは省略される。 */
  manifestUploadOps?: UploadOpsUsage;
  /** プラン改定前の応答に含まれる元のプラン名。料金は不明。 */
  legacyPlan?: PlanId | 'basic' | null;
}

export function hasReachedMonthlySyncLimit({ plan, limits }: Pick<AccountInfo, 'plan' | 'limits'>): boolean {
  const limit = limits.monthlySyncLimit;
  return plan === 'free' && limit !== null && limit > 0 && limits.syncsUsedThisMonth >= limit;
}

export type CheckoutOptions = Pick<CheckoutRequest, 'aiAddon'>;

/** IPC と直接呼び出しの両方で、明示された真偽値だけを課金オプションとして受け取る。 */
export function isCheckoutOptions(value: unknown): value is CheckoutOptions {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  if (Object.keys(value).some((key) => key !== 'aiAddon')) return false;
  return !('aiAddon' in value)
    || (Object.hasOwn(value, 'aiAddon') && (value.aiAddon === undefined || typeof value.aiAddon === 'boolean'));
}

export type BackupPhase = 'scan' | 'classify' | 'upload' | 'commit' | 'done';
export interface ProgressEvent {
  phase: BackupPhase;
  done: number;
  total: number;
  /** 直近に処理したパス（UI表示用。外部へは送らない） */
  path?: string;
}

/** dry-run の結果。UI/CLIが表示するための集計つき */
export interface PlanReport {
  items: SyncPlanItem[];
  summary: {
    scannedFiles: number;
    verdicts: Record<Verdict, number>;
    uploadFiles: number;
    uploadBytes: number;
    unchangedFiles: number;
    markMissingFiles: number;
    deleteExpiredFiles: number;
  };
  /** 保存しない(skip)と判定した主な理由の上位（reason コード→件数） */
  topSkipReasons: Array<{ reason: string; count: number }>;
  /** review（迷い→保存扱い）のうち大きいものの上位。利用者が後から除外できるように */
  largestReview: Array<{ path: string; size: number }>;
}

export interface BackupResult {
  startedAt: string; // ISO8601
  finishedAt: string;
  uploaded: number;
  failed: Array<{ path: string; error: string }>;
  retainedVersionBytes: number;
  warnings: string[];
  /** 月間アップロード上限により次回に持ち越したファイル数。 */
  deferredUploads?: number;
  limitScope?: UploadLimitScope;
  usage?: { bytesUsed: number; quotaBytes: number };
}

export interface RestoreRequest {
  destDir: string;
  /** この端末で設定したディスクを、今のバックアップ先に関係なく読み取る。 */
  diskPath?: string;
  /** 同じフォルダーを複数のアカウントで使う場合の保管庫 ID。diskPath と一緒に指定する。 */
  vaultId?: string;
  /** 指定時は「その時点の状態」に戻す（7日保持が有効なときだけ意味がある） */
  asOf?: string;
  /** 指定時はこのパス接頭辞に一致するものだけ復元（正規化済みパス） */
  pathPrefix?: string;
}
export interface RestoreResult {
  /** 中断されたが一部は復元済みのとき true（何も復元できていない中断は VaultServiceError('cancelled') で reject する） */
  cancelled?: boolean;
  restored: number;
  errors: Array<{ path: string; error: string }>;
  skipped: Array<{ path: string; reason: string }>;
}

export interface RunStatus {
  running: null | 'backup' | 'restore' | 'plan';
  destination: DestinationStatus;
  lastBackup?: BackupResult;
  /** スケジュールが有効なときの次回実行予定（ISO8601） */
  nextRunAt?: string;
}

export type VaultErrorCode =
  | 'not_signed_in'
  | 'no_key'
  | 'bad_credentials'
  | 'subscription_inactive'
  | 'quota_exceeded'
  | 'destination_full'
  | 'destination_unavailable'
  | 'destination_state_corrupt'
  | 'sync_limit_exceeded'
  | 'upload_limit_exceeded'
  | 'plan_not_allowed'
  | 'billing_unavailable'
  | 'payment_method_required'
  | 'ai_addon_period_ending'
  | 'network'
  | 'cancelled'
  | 'busy'
  | 'invalid_input'
  | 'internal';

export class VaultServiceError extends Error {
  readonly code: VaultErrorCode;
  constructor(code: VaultErrorCode, message: string, readonly limitScope?: UploadLimitScope) {
    super(message);
    this.name = 'VaultServiceError';
    this.code = code;
  }
}

export class DiskPlanNotAllowedError extends VaultServiceError {
  constructor() {
    super('plan_not_allowed', 'ディスクへのバックアップには、有効な Plus・Pro・Ultra の確認が必要です。');
  }
}

/**
 * 全フロントエンド（CLI / デスクトップ）が使う唯一の入口。
 * 秘密（パスワード・リカバリーフレーズ・マスター鍵・トークン）は戻り値・ログ・エラーメッセージに含めない。
 * 実行系メソッドは AbortSignal で中断でき、中断時は VaultServiceError('cancelled') を投げる。
 * 同時に実行できる重い処理（plan/backup/restore）は1つだけ。実行中の再要求は VaultServiceError('busy') で reject する。
 */
export interface VaultService {
  // --- 設定 ---
  getConfig(): Promise<VaultConfig>;
  updateConfig(patch: Partial<VaultConfig>): Promise<VaultConfig>;

  // --- アカウント・鍵 ---
  /** 現在のログイン状態。未ログインは null */
  getSession(): Promise<SessionInfo | null>;
  /** 暗号鍵がこの端末に設定済みか */
  hasKey(): Promise<boolean>;
  /** サーバーにアカウント登録してログイン状態にする。鍵はまだ作らない */
  signUp(input: { email: string; password: string }): Promise<SessionInfo>;
  signIn(input: { email: string; password: string }): Promise<SessionInfo>;
  signOut(): Promise<void>;
  /**
   * 新しいリカバリーフレーズ（24語）を生成して返す。**この時点では鍵として確定しない**（メモリ上の保留）。
   * 画面に表示して控えさせ、confirmRecoveryPhrase で確定する。
   */
  beginKeySetup(): Promise<{ recoveryPhrase: string }>;
  /** 利用者が入力し直したフレーズが beginKeySetup の値と一致したら鍵を確定して KeyStore に保存する */
  confirmRecoveryPhrase(phrase: string): Promise<void>;
  /** 別端末など: 既存のフレーズから鍵を復元して保存する（妥当性チェックあり） */
  restoreKeyFromPhrase(phrase: string): Promise<void>;
  getAccount(): Promise<AccountInfo>;
  /** Stripe の URL を返す。AI 分類の同時申込は Checkout のみで、既定はオフ。 */
  getBillingUrl(kind: 'checkout' | 'portal', plan?: PaidPlanId, opts?: CheckoutOptions): Promise<string>;
  /** 既存の有料契約に AI 分類を追加・解除し、サーバーが返した契約状態を返す。 */
  setAiAddon(enabled: boolean): Promise<AiAddonResponse>;
  /** 退会: パスワードで再認証し、全データを削除する。成功したらローカルのログイン状態・鍵も消す */
  deleteAccount(password: string): Promise<void>;

  // --- バックアップ ---
  /** スキャン→選別→差分計算だけ行う。アップロードしない */
  plan(opts?: { signal?: AbortSignal; onProgress?: (e: ProgressEvent) => void }): Promise<PlanReport>;
  backup(opts?: { signal?: AbortSignal; onProgress?: (e: ProgressEvent) => void }): Promise<BackupResult>;
  restore(
    req: RestoreRequest,
    opts?: { signal?: AbortSignal; onProgress?: (e: ProgressEvent) => void },
  ): Promise<RestoreResult>;
  listDiskVaults(): Promise<RegisteredDiskVault[]>;
  listVersions(diskPath?: string, vaultId?: string): Promise<VaultVersionList>;
  getStatus(): Promise<RunStatus>;
}
