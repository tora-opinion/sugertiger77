import { join } from 'node:path';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  powerMonitor,
  safeStorage,
  session,
  shell,
  Tray,
} from 'electron';
import { autoUpdater } from 'electron-updater';
import { allowsDevelopmentApiUrl, createVaultService } from 'r2-vault-client';
import type { BackupResult, DesktopEvent, VaultConfig, VaultService } from 'r2-vault-client';
import { registerIpc } from './ipc.js';
import { createSafeStorageSecretStore } from './safe-storage-store.js';
import { createScheduler } from './scheduler.js';
import { quitWhenIdle } from './shutdown.js';
import { setupAutoUpdate } from './updater.js';
import type { UpdaterController } from './updater.js';

const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; frame-ancestors 'none'";
const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  let mainWindow: BrowserWindow | null = null;
  let tray: Tray | null = null;
  let service: VaultService | null = null;
  let scheduler: ReturnType<typeof createScheduler> | null = null;
  let updater: UpdaterController | null = null;
  let registeredIpc: ReturnType<typeof registerIpc> | null = null;
  let isQuitting = false;
  let allowQuit = false;
  let quitInProgress = false;
  let osShutdown = false;
  let quitWaitController: AbortController | undefined;
  let pendingFocus = false;
  let lastBackupAt: string | undefined;
  let runningOperation: 'plan' | 'backup' | 'restore' | null = null;

  function showWindow(): void {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }

  function setTrayMenu(): void {
    if (!tray) return;
    const lastBackupLabel = lastBackupAt && Number.isFinite(Date.parse(lastBackupAt))
      ? `最後のバックアップ: ${new Date(lastBackupAt).toLocaleString()}`
      : '最後のバックアップ: まだありません';
    const backupItem = runningOperation === 'backup'
      ? { label: 'バックアップ中… キャンセル', click: () => { void cancelActiveOperation(); } }
      : { label: '今すぐバックアップ', click: () => { void triggerManualBackup(); } };
    const menu = Menu.buildFromTemplate([
      { label: lastBackupLabel, enabled: false },
      { type: 'separator' },
      backupItem,
      { label: 'ウィンドウを開く', click: showWindow },
      { type: 'separator' },
      { label: '終了', click: () => { isQuitting = true; app.quit(); } },
    ]);
    tray.setContextMenu(menu);
  }

  async function cancelActiveOperation(): Promise<void> {
    // Cancellation is routed through the same registered IPC controller as the renderer.
    if (registeredIpc?.isBusy()) {
      registeredIpc.cancelActive();
    }
  }

  async function triggerManualBackup(): Promise<void> {
    try {
      await registeredIpc?.runManualBackup();
    } catch {
      // A tray action has no renderer request to receive an error response.
    }
  }

  function showNotification(title: string, body: string): void {
    if (!Notification.isSupported()) return;
    try {
      new Notification({ title, body, silent: true }).show();
    } catch {
      // Notifications are a best-effort convenience.
    }
  }

  function showNotificationForResult(result: BackupResult): void {
    if (result.failed.length > 0) {
      showNotification('バックアップに失敗しました', `${result.failed.length} 件のファイルを保存できませんでした。`);
      return;
    }
    showNotification('バックアップ完了', `${result.uploaded} 件を保存しました。`);
  }

  function handleDesktopEvent(event: DesktopEvent): void {
    if (event.type === 'progress') {
      runningOperation = event.operation;
      setTrayMenu();
      return;
    }
    if (event.type === 'status') {
      runningOperation = event.status.running;
      if (event.status.lastBackup?.finishedAt) lastBackupAt = event.status.lastBackup.finishedAt;
      setTrayMenu();
      return;
    }
    if (event.type === 'backup-finished') {
      lastBackupAt = event.result.finishedAt;
      scheduler?.noteBackupFinished(event.result.finishedAt);
      runningOperation = null;
      setTrayMenu();
      showNotificationForResult(event.result);
      return;
    }
    if (event.type === 'backup-failed') {
      runningOperation = null;
      setTrayMenu();
      showNotification('バックアップに失敗しました', `エラーコード: ${event.code}`);
    }
  }

  function installSecurityHeaders(): void {
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [CSP],
        },
      });
    });
    session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  }

  async function createWindow(): Promise<BrowserWindow> {
    const appRoot = app.getAppPath();
    // 画面は白を基本にする。Windows / macOS がダークモードでも、タイトルバーやスクロールバーごと明るい見た目にそろえる
    nativeTheme.themeSource = 'light';
    const window = new BrowserWindow({
      backgroundColor: '#f2f6f9',
      width: 1_080,
      height: 760,
      minWidth: 720,
      minHeight: 520,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        preload: join(appRoot, 'dist', 'preload.cjs'),
      },
    });
    mainWindow = window;
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.once('ready-to-show', () => {
      if (pendingFocus || !process.argv.includes('--hidden')) window.show();
      pendingFocus = false;
    });
    window.on('close', (event) => {
      if (!isQuitting) {
        event.preventDefault();
        window.hide();
      }
    });
    await window.loadFile(join(appRoot, 'renderer', 'index.html'));
    return window;
  }

  function createTray(): Tray {
    const appRoot = app.getAppPath();
    const isMac = process.platform === 'darwin';
    const iconName = isMac ? 'r2vaultTemplate.png' : 'r2vault@2x.png';
    const icon = nativeImage.createFromPath(join(appRoot, 'assets', iconName));
    if (isMac) icon.setTemplateImage(true);
    const nextTray = new Tray(icon);
    nextTray.setToolTip('r2-vault');
    nextTray.on('click', showWindow);
    tray = nextTray;
    setTrayMenu();
    return nextTray;
  }

  async function initialize(): Promise<void> {
    installSecurityHeaders();
    const dataDir = app.getPath('userData');
    try {
      // The only service construction site for the desktop application.
      const allowApiUrlOverride = allowsDevelopmentApiUrl(process.env.R2VAULT_DEV, app.isPackaged);
      service = createVaultService({
        dataDir,
        secrets: createSafeStorageSecretStore({ dataDir, safeStorage }),
        allowApiUrlOverride,
        defaultApiUrl: allowApiUrlOverride ? process.env.R2VAULT_API_URL : undefined,
        platform: process.platform === 'darwin' ? 'darwin' : 'win32',
      });
    } catch {
      dialog.showErrorBox('r2-vault', 'アプリを安全に初期化できませんでした。');
      app.quit();
      return;
    }

    const appRoot = app.getAppPath();
    const rendererDir = join(appRoot, 'renderer');
    registeredIpc = registerIpc(service, {
      ipcMain,
      getWindow: () => mainWindow,
      rendererDir,
      dialog,
      shell,
      app,
      platform: process.platform,
      onEvent: handleDesktopEvent,
      onConfigUpdated: async (config: VaultConfig) => scheduler?.updateSchedule(config.schedule),
    });
    scheduler = createScheduler({
      service,
      dataDir,
      isBusy: () => registeredIpc?.isBusy() ?? false,
      isOnBatteryPower: () => powerMonitor.isOnBatteryPower(),
      runScheduledBackup: (onStart) => {
        if (!registeredIpc) throw new Error('IPC is not ready.');
        return registeredIpc.runScheduledBackup(onStart);
      },
      emit: (event) => registeredIpc?.emit(event),
    });
    registeredIpc.setNextRunAtProvider(() => scheduler?.nextRunAt() ?? null);
    mainWindow = await createWindow();
    createTray();
    updater = setupAutoUpdate({
      autoUpdater,
      app,
      log: () => undefined,
      onStatus: (status) => {
        if (status.state === 'downloaded') {
          showNotification('アップデートがあります', 'アプリを終了すると新しいバージョンに更新されます。');
        }
      },
      setTimeout,
      setInterval,
      clearTimeout,
      clearInterval,
    });
    await scheduler.start();
    powerMonitor.on('resume', () => { void scheduler?.onResume().catch(() => undefined); });
    powerMonitor.on('on-ac', () => { void scheduler?.onResume().catch(() => undefined); });
  }

  function cleanupBeforeExit(): void {
    scheduler?.stop();
    updater?.dispose();
    registeredIpc?.dispose();
  }

  function waitForIdleThenQuit(): void {
    quitInProgress = true;
    const controller = new AbortController();
    quitWaitController = controller;
    scheduler?.stop();
    void quitWhenIdle({
      isBusy: () => registeredIpc?.isBusy() ?? false,
      abort: () => registeredIpc?.cancelActive(),
      signal: controller.signal,
      quit: () => {
        autoUpdater.autoInstallOnAppQuit = !osShutdown;
        allowQuit = true;
        app.quit();
      },
    }).finally(() => {
      quitInProgress = false;
      quitWaitController = undefined;
    });
  }

  app.on('second-instance', () => {
    if (mainWindow) showWindow();
    else pendingFocus = true;
  });
  app.on('before-quit', (event) => {
    isQuitting = true;
    if (allowQuit || osShutdown) {
      cleanupBeforeExit();
      return;
    }
    event.preventDefault();
    // electron-updater observes before-quit even when another listener prevents
    // it, so defer its auto-install flag until the grace period has ended.
    autoUpdater.autoInstallOnAppQuit = false;
    if (quitInProgress) return;
    waitForIdleThenQuit();
  });
  powerMonitor.on('shutdown', () => {
    osShutdown = true;
    autoUpdater.autoInstallOnAppQuit = false;
    registeredIpc?.cancelActive();
    quitWaitController?.abort();
  });
  app.on('activate', () => {
    if (mainWindow) showWindow();
  });
  app.whenReady().then(() => initialize()).catch(() => {
    dialog.showErrorBox('r2-vault', 'アプリを起動できませんでした。');
    app.quit();
  });
}
