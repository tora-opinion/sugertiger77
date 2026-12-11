import type { AppUpdater } from 'electron-updater';

export type UpdateState =
  | { state: 'checking' }
  | { state: 'available'; version?: string }
  | { state: 'downloaded'; version?: string }
  | { state: 'none'; version?: string }
  | { state: 'error'; message: string; code?: string };

type UpdateTimer = ReturnType<typeof setTimeout>;
type UpdateInterval = ReturnType<typeof setInterval>;

export interface UpdaterDependencies {
  autoUpdater: Pick<
    AppUpdater,
    | 'allowDowngrade'
    | 'allowPrerelease'
    | 'autoDownload'
    | 'autoInstallOnAppQuit'
    | 'checkForUpdates'
    | 'on'
    | 'quitAndInstall'
    | 'removeListener'
  >;
  app: { readonly isPackaged: boolean };
  log: (message: string) => void;
  onStatus: (status: UpdateState) => void;
  setTimeout: typeof setTimeout;
  setInterval: typeof setInterval;
  clearTimeout: typeof clearTimeout;
  clearInterval: typeof clearInterval;
}

export interface UpdaterController {
  /** Returns false while a backup is active or before an update has been downloaded. */
  installUpdateNow(isBackupRunning: () => boolean): boolean;
  dispose(): void;
}

const INITIAL_CHECK_DELAY_MS = 30_000;
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1_000;
const SAFE_ERROR_MESSAGE = 'アップデート処理に失敗しました。';

function safeVersion(info: unknown): string | undefined {
  if (typeof info !== 'object' || info === null || !('version' in info)) return undefined;
  const version = info.version;
  return typeof version === 'string' && /^[0-9A-Za-z.+_-]{1,64}$/.test(version) ? version : undefined;
}

function safeErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = error.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : undefined;
}

export function setupAutoUpdate(deps: UpdaterDependencies): UpdaterController {
  if (!deps.app.isPackaged) {
    return {
      installUpdateNow: () => false,
      dispose: () => undefined,
    };
  }

  const updater = deps.autoUpdater;
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  updater.allowPrerelease = false;
  updater.allowDowngrade = false;

  let active = true;
  let downloaded = false;
  let checking = false;
  let initialCheckTimer: UpdateTimer | undefined;
  let periodicCheckTimer: UpdateInterval | undefined;

  const report = (status: UpdateState): void => {
    deps.log(`Auto update state: ${status.state}`);
    deps.onStatus(status);
  };

  const reportError = (error: unknown): void => {
    downloaded = false;
    const code = safeErrorCode(error);
    report(code ? { state: 'error', message: SAFE_ERROR_MESSAGE, code } : { state: 'error', message: SAFE_ERROR_MESSAGE });
  };

  const checkForUpdates = (): void => {
    if (!active || checking) return;
    checking = true;
    try {
      void updater.checkForUpdates().catch((error: unknown) => {
        if (active) reportError(error);
      }).finally(() => {
        checking = false;
      });
    } catch (error) {
      checking = false;
      if (active) reportError(error);
    }
  };

  const onChecking = (): void => {
    report({ state: 'checking' });
  };
  const onAvailable = (info: unknown): void => {
    downloaded = false;
    const version = safeVersion(info);
    report(version ? { state: 'available', version } : { state: 'available' });
  };
  const onUnavailable = (info: unknown): void => {
    downloaded = false;
    const version = safeVersion(info);
    report(version ? { state: 'none', version } : { state: 'none' });
  };
  const onDownloaded = (info: unknown): void => {
    downloaded = true;
    const version = safeVersion(info);
    report(version ? { state: 'downloaded', version } : { state: 'downloaded' });
  };
  const onError = (error: Error): void => {
    reportError(error);
  };

  updater.on('checking-for-update', onChecking);
  updater.on('update-available', onAvailable);
  updater.on('update-not-available', onUnavailable);
  updater.on('update-downloaded', onDownloaded);
  updater.on('error', onError);

  initialCheckTimer = deps.setTimeout(() => {
    initialCheckTimer = undefined;
    if (!active) return;
    checkForUpdates();
    periodicCheckTimer = deps.setInterval(checkForUpdates, UPDATE_CHECK_INTERVAL_MS);
  }, INITIAL_CHECK_DELAY_MS);

  return {
    installUpdateNow(isBackupRunning): boolean {
      if (!active || !downloaded || isBackupRunning()) return false;
      updater.quitAndInstall();
      return true;
    },
    dispose(): void {
      if (!active) return;
      active = false;
      if (initialCheckTimer !== undefined) deps.clearTimeout(initialCheckTimer);
      if (periodicCheckTimer !== undefined) deps.clearInterval(periodicCheckTimer);
      updater.removeListener('checking-for-update', onChecking);
      updater.removeListener('update-available', onAvailable);
      updater.removeListener('update-not-available', onUnavailable);
      updater.removeListener('update-downloaded', onDownloaded);
      updater.removeListener('error', onError);
    },
  };
}
