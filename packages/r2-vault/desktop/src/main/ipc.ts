import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep, win32, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCheckoutOptions, isDiskVaultId, VaultServiceError } from 'r2-vault-client';
import { PAID_PLAN_IDS, type PaidPlanId, type UploadLimitScope } from 'r2-vault-contracts';
import type {
  BackupResult,
  DesktopEvent,
  ProgressEvent,
  RestoreRequest,
  RunStatus,
  VaultConfig,
  VaultErrorCode,
  VaultService,
} from 'r2-vault-client';

export const IPC_EVENT_CHANNEL = 'r2-vault:event';
const IPC_CHANNEL_PREFIX = 'r2-vault:invoke:';

const ERROR_CODES = new Set<VaultErrorCode>([
  'not_signed_in', 'no_key', 'bad_credentials', 'subscription_inactive', 'quota_exceeded',
  'destination_full', 'destination_unavailable', 'destination_state_corrupt',
  'sync_limit_exceeded', 'upload_limit_exceeded', 'plan_not_allowed', 'billing_unavailable', 'payment_method_required', 'ai_addon_period_ending',
  'network', 'cancelled', 'busy', 'invalid_input', 'internal',
]);

export interface IpcMainAdapter {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => Promise<unknown>): void;
  removeHandler?(channel: string): void;
}

export interface IpcWebContentsAdapter {
  mainFrame: unknown;
  send(channel: string, event: DesktopEvent): void;
}

export interface IpcWindowAdapter {
  webContents: IpcWebContentsAdapter;
}

export interface IpcDialogAdapter {
  showOpenDialog(options: { properties: Array<'openDirectory'> }): Promise<{ canceled: boolean; filePaths: string[] }>;
}

export type KnownFolderId = 'documents' | 'pictures' | 'desktop' | 'videos' | 'music';
const KNOWN_FOLDER_IDS: readonly KnownFolderId[] = ['documents', 'pictures', 'desktop', 'videos', 'music'];

export interface IpcAppAdapter {
  getVersion(): string;
  /** OS の既定フォルダー（初回設定のおすすめ範囲に使う）。無いときは例外 */
  getPath?(name: KnownFolderId): string;
  getLoginItemSettings(): { openAtLogin: boolean };
  setLoginItemSettings(options: { openAtLogin: boolean; args: string[] }): void;
}

export interface RegisterIpcDeps {
  ipcMain: IpcMainAdapter;
  getWindow(): IpcWindowAdapter | null;
  rendererDir: string;
  dialog: IpcDialogAdapter;
  shell: { openExternal(url: string): Promise<void> };
  app: IpcAppAdapter;
  platform?: NodeJS.Platform;
  onEvent?: (event: DesktopEvent) => void;
  onConfigUpdated?: (config: VaultConfig) => Promise<void> | void;
}

interface IpcError {
  name: 'VaultServiceError';
  limitScope?: UploadLimitScope;
  code: VaultErrorCode;
  message: string;
}

type IpcEnvelope = { ok: true; value: unknown } | { ok: false; error: IpcError };
type HeavyOperation = 'plan' | 'backup' | 'restore';

function invalidInput(): VaultServiceError {
  return new VaultServiceError('invalid_input', 'Invalid request.');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function failIf(condition: boolean): void {
  if (condition) throw invalidInput();
}

function requireRecord(value: unknown): Record<string, unknown> {
  failIf(!isRecord(value));
  return value as Record<string, unknown>;
}

function requireArgs(args: unknown[], count: number): void {
  failIf(args.length !== count);
}

function requireString(value: unknown, maxLength: number, minLength = 0): string {
  failIf(typeof value !== 'string' || value.length < minLength || value.length > maxLength || value.includes('\0'));
  return value as string;
}

function requireArray(value: unknown, maxLength: number): unknown[] {
  failIf(!Array.isArray(value) || value.length > maxLength);
  return value as unknown[];
}

function isAbsoluteFsPath(value: string): boolean {
  return isAbsolute(value) || win32.isAbsolute(value) || posix.isAbsolute(value);
}

function requireAbsolutePath(value: unknown, maxLength = 32_768): string {
  const result = requireString(value, maxLength, 1);
  failIf(!isAbsoluteFsPath(result));
  return result;
}

function validateSchedule(value: unknown): void {
  const schedule = requireRecord(value);
  if (schedule.mode === 'off' || schedule.mode === 'hourly') {
    failIf(Object.keys(schedule).some((key) => key !== 'mode'));
    return;
  }
  failIf(schedule.mode !== 'daily' && schedule.mode !== 'weekly');
  const allowed = schedule.mode === 'weekly' ? new Set(['mode', 'time', 'weekday']) : new Set(['mode', 'time']);
  failIf(Object.keys(schedule).some((key) => !allowed.has(key)));
  const time = requireString(schedule.time, 5, 5);
  failIf(!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time));
  if (schedule.mode === 'weekly') {
    failIf(!Number.isInteger(schedule.weekday) || (schedule.weekday as number) < 0 || (schedule.weekday as number) > 6);
  }
}

function validateStringList(value: unknown, maxItems: number): string[] {
  const items = requireArray(value, maxItems);
  for (const item of items) requireString(item, 1_024);
  return items as string[];
}

function validateConfigPatch(value: unknown): Partial<VaultConfig> {
  const patch = requireRecord(value);
  const allowedKeys = new Set(['apiUrl', 'retentionDays', 'roots', 'exclude', 'include', 'schedule', 'destination']);
  failIf(Object.keys(patch).some((key) => !allowedKeys.has(key)));
  if (patch.apiUrl !== undefined) {
    const apiUrl = requireString(patch.apiUrl, 2_048, 1);
    try {
      const parsed = new URL(apiUrl);
      failIf(parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '');
    } catch {
      throw invalidInput();
    }
  }
  if (patch.retentionDays !== undefined) failIf(patch.retentionDays !== 0 && patch.retentionDays !== 7);
  if (patch.roots !== undefined && patch.roots !== 'all') {
    const roots = requireArray(patch.roots, 1_000);
    for (const root of roots) requireAbsolutePath(root);
  }
  if (patch.exclude !== undefined) validateStringList(patch.exclude, 1_000);
  if (patch.include !== undefined) validateStringList(patch.include, 1_000);
  if (patch.schedule !== undefined) validateSchedule(patch.schedule);
  if (patch.destination !== undefined) {
    const destination = requireRecord(patch.destination);
    if (destination.kind === 'cloud') failIf(Object.keys(destination).length !== 1);
    else {
      failIf(destination.kind !== 'disk' || Object.keys(destination).length !== 2);
      requireAbsolutePath(destination.path);
    }
  }
  return patch as Partial<VaultConfig>;
}

function validateRestoreRequest(value: unknown): RestoreRequest {
  const request = requireRecord(value);
  const allowedKeys = new Set(['destDir', 'asOf', 'pathPrefix', 'diskPath', 'vaultId']);
  failIf(Object.keys(request).some((key) => !allowedKeys.has(key)));
  const destDir = requireAbsolutePath(request.destDir);
  let asOf: string | undefined;
  let pathPrefix: string | undefined;
  if (request.asOf !== undefined) {
    asOf = requireString(request.asOf, 64, 1);
    failIf(!Number.isFinite(Date.parse(asOf)));
  }
  if (request.pathPrefix !== undefined) {
    pathPrefix = requireAbsolutePath(request.pathPrefix);
    failIf(pathPrefix.split(/[\\/]/).some((part) => part === '..' || part === '.'));
  }
  return {
    destDir, ...(asOf !== undefined ? { asOf } : {}), ...(pathPrefix !== undefined ? { pathPrefix } : {}),
    ...(request.diskPath !== undefined ? { diskPath: requireAbsolutePath(request.diskPath) } : {}),
    ...(request.vaultId !== undefined ? { vaultId: requireVaultId(request.diskPath, request.vaultId) } : {}),
  };
}

function requireVaultId(path: unknown, value: unknown): string {
  if (path === undefined || !isDiskVaultId(value)) throw invalidInput();
  return value;
}

function validateSender(event: unknown, deps: RegisterIpcDeps): boolean {
  if (!isRecord(event)) return false;
  const frame = event.senderFrame;
  const sender = event.sender;
  const window = deps.getWindow();
  if (!window || sender !== window.webContents || !isRecord(frame) || frame !== window.webContents.mainFrame) return false;
  try {
    const isDestroyed = frame.isDestroyed;
    if (typeof isDestroyed !== 'function' || isDestroyed.call(frame) || frame.detached === true || typeof frame.url !== 'string') {
      return false;
    }
    const url = new URL(frame.url);
    url.search = '';
    url.hash = '';
    if (url.protocol !== 'file:') return false;
    const actualPath = resolve(fileURLToPath(url));
    const basePath = resolve(deps.rendererDir);
    let inside: string;
    let pathSeparator: string;
    let isAbsolutePath: (path: string) => boolean;
    if (process.platform === 'win32') {
      inside = win32.relative(basePath, actualPath);
      pathSeparator = win32.sep;
      isAbsolutePath = win32.isAbsolute;
    } else {
      inside = posix.relative(basePath, actualPath);
      pathSeparator = posix.sep;
      isAbsolutePath = posix.isAbsolute;
    }
    if (inside === '' || inside === '..' || inside.startsWith(`..${pathSeparator}`) || isAbsolutePath(inside)) return false;
    return true;
  } catch {
    return false;
  }
}

function serializedError(error: unknown): IpcError {
  if (error instanceof VaultServiceError && ERROR_CODES.has(error.code)) {
    return {
      name: 'VaultServiceError', code: error.code, message: error.message.slice(0, 1_000) || 'Request failed.',
      ...(error.limitScope ? { limitScope: error.limitScope } : {}),
    };
  }
  return { name: 'VaultServiceError', code: 'internal', message: 'An internal error occurred.' };
}

export interface RegisteredIpc {
  dispose(): void;
  emit(event: DesktopEvent): void;
  isBusy(): boolean;
  cancelActive(): void;
  runManualBackup(): Promise<BackupResult>;
  runScheduledBackup(onStart: () => Promise<void>): Promise<BackupResult>;
  setNextRunAtProvider(provider: () => Date | null): void;
}

/** Registers all privileged calls. Every handler applies the same frame and URL checks. */
export function registerIpc(service: VaultService, deps: RegisterIpcDeps): RegisteredIpc {
  let active: { operation: HeavyOperation; controller: AbortController } | null = null;
  let nextRunAtProvider: () => Date | null = () => null;
  const channels: string[] = [];

  function emit(event: DesktopEvent): void {
    const window = deps.getWindow();
    if (window) {
      try {
        window.webContents.send(IPC_EVENT_CHANNEL, event);
      } catch {
        // The renderer may be closing while a background operation completes.
      }
    }
    try {
      deps.onEvent?.(event);
    } catch {
      // Tray and notification failures must not interrupt the vault operation.
    }
  }

  async function currentStatus(): Promise<RunStatus> {
    const status = await service.getStatus();
    const next = nextRunAtProvider();
    return {
      ...status,
      running: active?.operation ?? status.running,
      ...(next ? { nextRunAt: next.toISOString() } : {}),
      ...(!next ? { nextRunAt: undefined } : {}),
    };
  }

  async function publishStatus(): Promise<void> {
    try {
      emit({ type: 'status', status: await currentStatus() });
    } catch {
      // Status is an advisory event; the service operation remains authoritative.
    }
  }

  async function runHeavy<T>(
    operation: HeavyOperation,
    work: (signal: AbortSignal) => Promise<T>,
    onStart?: () => Promise<void>,
  ): Promise<T> {
    if (active) throw new VaultServiceError('busy', 'Another operation is already running.');
    const controller = new AbortController();
    active = { operation, controller };
    await publishStatus();
    try {
      await onStart?.();
      return await work(controller.signal);
    } finally {
      active = null;
      await publishStatus();
    }
  }

  function progress(operation: HeavyOperation, value: ProgressEvent): void {
    emit({ type: 'progress', operation, progress: value });
  }

  async function executeBackup(
    trigger: 'manual' | 'schedule',
    reportFailure: boolean,
    onStart?: () => Promise<void>,
  ): Promise<BackupResult> {
    let started = false;
    try {
      const result = await runHeavy('backup', async (signal) => {
        started = true;
        const backup = await service.backup({ signal, onProgress: (event) => progress('backup', event) });
        emit({ type: 'backup-finished', result: backup, trigger });
        return backup;
      }, onStart);
      return result;
    } catch (error) {
      if (reportFailure && started) {
        const failure = serializedError(error);
        const { message, code, limitScope } = failure;
        emit({ type: 'backup-failed', message, code, trigger, ...(limitScope ? { limitScope } : {}) });
      }
      throw error;
    }
  }

  function register(name: string, handler: (args: unknown[]) => Promise<unknown> | unknown): void {
    const channel = `${IPC_CHANNEL_PREFIX}${name}`;
    channels.push(channel);
    deps.ipcMain.handle(channel, async (event, ...args) => {
      if (!validateSender(event, deps)) {
        return { ok: false, error: { name: 'VaultServiceError', code: 'invalid_input', message: 'IPC request rejected.' } } satisfies IpcEnvelope;
      }
      try {
        return { ok: true, value: await handler(args) } satisfies IpcEnvelope;
      } catch (error) {
        return { ok: false, error: serializedError(error) } satisfies IpcEnvelope;
      }
    });
  }

  register('getConfig', (args) => { requireArgs(args, 0); return service.getConfig(); });
  register('updateConfig', (args) => {
    requireArgs(args, 1);
    const patch = validateConfigPatch(args[0]);
    return service.updateConfig(patch).then(async (config) => {
      await deps.onConfigUpdated?.(config);
      await publishStatus();
      return config;
    });
  });
  register('getSession', (args) => { requireArgs(args, 0); return service.getSession(); });
  register('hasKey', (args) => { requireArgs(args, 0); return service.hasKey(); });
  register('signUp', (args) => {
    requireArgs(args, 1);
    const input = requireRecord(args[0]);
    const email = requireString(input.email, 254, 3);
    failIf(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
    const password = requireString(input.password, 1_024, 1);
    return service.signUp({ email, password });
  });
  register('signIn', (args) => {
    requireArgs(args, 1);
    const input = requireRecord(args[0]);
    const email = requireString(input.email, 254, 3);
    failIf(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
    return service.signIn({ email, password: requireString(input.password, 1_024, 1) });
  });
  register('signOut', (args) => { requireArgs(args, 0); return service.signOut(); });
  register('beginKeySetup', (args) => { requireArgs(args, 0); return service.beginKeySetup(); });
  register('confirmRecoveryPhrase', (args) => {
    requireArgs(args, 1);
    return service.confirmRecoveryPhrase(requireString(args[0], 2_048, 1));
  });
  register('restoreKeyFromPhrase', (args) => {
    requireArgs(args, 1);
    return service.restoreKeyFromPhrase(requireString(args[0], 2_048, 1));
  });
  register('getAccount', (args) => { requireArgs(args, 0); return service.getAccount(); });
  register('getBillingUrl', (args) => {
    failIf(args.length !== 2 && args.length !== 3);
    const kind = args[0];
    const plan = args[1] as PaidPlanId | undefined;
    if (kind !== 'checkout' && kind !== 'portal') throw invalidInput();
    failIf(plan === undefined ? kind === 'checkout' : !PAID_PLAN_IDS.includes(plan));
    const options = args[2];
    if (options === undefined) return service.getBillingUrl(kind, plan);
    if (kind !== 'checkout' || !isCheckoutOptions(options)) throw invalidInput();
    return service.getBillingUrl(kind, plan, options);
  });
  register('setAiAddon', (args) => {
    requireArgs(args, 1);
    const enabled = args[0];
    if (typeof enabled !== 'boolean') throw invalidInput();
    return service.setAiAddon(enabled);
  });
  register('deleteAccount', (args) => {
    requireArgs(args, 1);
    return service.deleteAccount(requireString(args[0], 1_024, 1));
  });
  register('plan', (args) => {
    requireArgs(args, 0);
    return runHeavy('plan', (signal) => service.plan({ signal, onProgress: (event) => progress('plan', event) }));
  });
  register('backup', (args) => {
    requireArgs(args, 0);
    return executeBackup('manual', true);
  });
  register('restore', (args) => {
    requireArgs(args, 1);
    const request = validateRestoreRequest(args[0]);
    return runHeavy('restore', (signal) => service.restore(request, { signal, onProgress: (event) => progress('restore', event) }));
  });
  register('listDiskVaults', (args) => { requireArgs(args, 0); return service.listDiskVaults(); });
  register('listVersions', (args) => {
    if (args.length === 0) return service.listVersions();
    const path = requireAbsolutePath(args[0]);
    if (args.length === 1) return service.listVersions(path);
    requireArgs(args, 2);
    return service.listVersions(path, requireVaultId(path, args[1]));
  });
  register('getStatus', async (args) => {
    requireArgs(args, 0);
    return currentStatus();
  });
  register('cancel', (args) => {
    requireArgs(args, 0);
    active?.controller.abort();
  });
  register('pickDirectory', async (args) => {
    requireArgs(args, 0);
    const result = await deps.dialog.showOpenDialog({ properties: ['openDirectory'] });
    if (result.canceled) return null;
    const selected = result.filePaths[0];
    return selected && isAbsoluteFsPath(selected) ? selected : null;
  });
  register('openExternal', async (args) => {
    requireArgs(args, 1);
    const rawUrl = requireString(args[0], 2_048, 1);
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw invalidInput();
    }
    failIf(url.protocol !== 'https:' || url.hostname === '' || url.username !== '' || url.password !== '');
    await deps.shell.openExternal(url.toString());
  });
  // 初回設定で「大事なフォルダー」として出す OS の既定フォルダー。実在するものだけ、重複は除く
  function knownFolders(): Array<{ id: KnownFolderId; path: string }> {
    const getPath = deps.app.getPath;
    const platform = deps.platform ?? process.platform;
    if (!getPath) return [];
    const seen = new Set<string>();
    const result: Array<{ id: KnownFolderId; path: string }> = [];
    for (const id of KNOWN_FOLDER_IDS) {
      let path: string;
      try {
        path = getPath.call(deps.app, id);
      } catch {
        continue;
      }
      if (typeof path !== 'string' || !isAbsoluteFsPath(path)) continue;
      // 既定フォルダーをリンクで別の場所へ移していると、走査はリンクをたどらないので、実体の場所を返す
      try {
        path = realpathSync.native(path);
        if (!statSync(path).isDirectory()) continue;
      } catch {
        continue;
      }
      const key = platform === 'win32' ? path.toLowerCase() : path;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ id, path });
    }
    return result;
  }

  register('getAppInfo', (args) => {
    requireArgs(args, 0);
    const platform = deps.platform ?? process.platform;
    return {
      version: deps.app.getVersion(),
      platform: platform === 'win32' ? 'win32' as const : platform === 'darwin' ? 'darwin' as const : 'linux' as const,
      launchAtLogin: deps.app.getLoginItemSettings().openAtLogin,
      knownFolders: knownFolders(),
    };
  });
  register('setLaunchAtLogin', (args) => {
    requireArgs(args, 1);
    failIf(typeof args[0] !== 'boolean');
    deps.app.setLoginItemSettings({ openAtLogin: args[0] as boolean, args: ['--hidden'] });
  });

  return {
    dispose() {
      for (const channel of channels) deps.ipcMain.removeHandler?.(channel);
      active?.controller.abort();
      active = null;
    },
    emit,
    isBusy: () => active !== null,
    cancelActive() {
      active?.controller.abort();
    },
    runManualBackup: () => executeBackup('manual', true),
    runScheduledBackup: (onStart) => executeBackup('schedule', false, onStart),
    setNextRunAtProvider(provider) {
      nextRunAtProvider = provider;
      void publishStatus();
    },
  };
}

export function isPathInsideDirectory(directory: string, filePath: string): boolean {
  const child = relative(resolve(directory), resolve(filePath));
  return child !== '' && child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}
