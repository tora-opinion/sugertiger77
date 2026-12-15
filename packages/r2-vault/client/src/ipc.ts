// 司令塔が管理。デスクトップの preload が window.r2vault として公開し、レンダラー（UI）が使う。
import type { BackupResult, ProgressEvent, RunStatus, VaultService } from './types.js';
import type { UploadLimitScope } from 'r2-vault-contracts';

/** メインプロセスからレンダラーへ push されるイベント */
export type DesktopEvent =
  | { type: 'progress'; operation: 'plan' | 'backup' | 'restore'; progress: ProgressEvent }
  | { type: 'backup-finished'; result: BackupResult; trigger: 'manual' | 'schedule' }
  | { type: 'backup-failed'; message: string; code: string; trigger: 'manual' | 'schedule'; limitScope?: UploadLimitScope }
  | { type: 'status'; status: RunStatus };

/**
 * レンダラーに見える API 全体。VaultService の各メソッドは IPC 越しに呼べる形に写像する:
 * - getBillingUrl のオプションと setAiAddon は VaultService の型をそのまま使う。
 * - signal / onProgress は渡せないため、進捗は onEvent、中断は cancel() で行う。
 * - 戻り値・引数は structured clone 可能な値のみ。
 */
export type RemoteVaultService = {
  [K in Exclude<keyof VaultService, 'plan' | 'backup' | 'restore'>]: VaultService[K];
} & {
  plan(): ReturnType<VaultService['plan']>;
  backup(): ReturnType<VaultService['backup']>;
  restore(req: Parameters<VaultService['restore']>[0]): ReturnType<VaultService['restore']>;
};

export interface DesktopBridge extends RemoteVaultService {
  /** 実行中の plan/backup/restore を中断する */
  cancel(): Promise<void>;
  onEvent(listener: (event: DesktopEvent) => void): () => void;
  /** OS のフォルダ選択ダイアログ。キャンセルは null */
  pickDirectory(): Promise<string | null>;
  /** 既定ブラウザで開く（https のみ許可） */
  openExternal(url: string): Promise<void>;
  /** アプリ情報 */
  getAppInfo(): Promise<{
    version: string;
    platform: 'win32' | 'darwin' | 'linux';
    launchAtLogin: boolean;
    /** OS の既定フォルダー（ドキュメント・写真など）。実在するものだけ。古いアプリでは無い */
    knownFolders?: Array<{ id: 'documents' | 'pictures' | 'desktop' | 'videos' | 'music'; path: string }>;
  }>;
  setLaunchAtLogin(enabled: boolean): Promise<void>;
}

declare global {
  interface Window {
    r2vault: DesktopBridge;
  }
}
