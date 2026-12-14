import { contextBridge, ipcRenderer } from 'electron';
import type { BackupResult, DesktopBridge, DesktopEvent, ProgressEvent, RunStatus, VaultErrorCode } from 'r2-vault-client';
import type { UploadLimitScope } from 'r2-vault-contracts';

const CHANNEL_PREFIX = 'r2-vault:invoke:';
const IPC_EVENT_CHANNEL = 'r2-vault:event';
const ERROR_CODES = new Set([
  'not_signed_in', 'no_key', 'bad_credentials', 'subscription_inactive', 'quota_exceeded',
  'destination_full', 'destination_unavailable', 'destination_state_corrupt',
  'sync_limit_exceeded', 'upload_limit_exceeded', 'plan_not_allowed', 'billing_unavailable', 'payment_method_required', 'ai_addon_period_ending',
  'network', 'cancelled', 'busy', 'invalid_input', 'internal',
]);

interface IpcEnvelope {
  ok: boolean;
  value?: unknown;
  error?: { name?: unknown; code?: unknown; message?: unknown; limitScope?: unknown };
}

function bridgeError(code: VaultErrorCode, message: string, limitScope?: UploadLimitScope) {
  // Electron strips custom Error properties across contextBridge.
  return { name: 'VaultServiceError', code, message, ...(limitScope ? { limitScope } : {}) };
}

function isLimitScope(value: unknown): value is UploadLimitScope {
  return value === 'data' || value === 'manifest';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProgress(value: unknown): value is ProgressEvent {
  if (!isRecord(value) || typeof value.phase !== 'string'
    || !['scan', 'classify', 'upload', 'commit', 'done'].includes(value.phase)
    || typeof value.done !== 'number' || !Number.isFinite(value.done) || value.done < 0
    || typeof value.total !== 'number' || !Number.isFinite(value.total) || value.total < 0) return false;
  return value.path === undefined || (typeof value.path === 'string' && value.path.length <= 32_768);
}

function isBackupResult(value: unknown): value is BackupResult {
  return isRecord(value)
    && typeof value.startedAt === 'string'
    && typeof value.finishedAt === 'string'
    && Number.isSafeInteger(value.uploaded)
    && Array.isArray(value.failed)
    && Number.isSafeInteger(value.retainedVersionBytes)
    && (value.limitScope === undefined || isLimitScope(value.limitScope))
    && Array.isArray(value.warnings);
}

function isRunStatus(value: unknown): value is RunStatus {
  return isRecord(value)
    && (value.running === null || value.running === 'backup' || value.running === 'restore' || value.running === 'plan')
    && (value.nextRunAt === undefined || typeof value.nextRunAt === 'string');
}

function isDesktopEvent(value: unknown): value is DesktopEvent {
  if (!isRecord(value) || typeof value.type !== 'string') return false;
  if (value.type === 'progress') {
    return (value.operation === 'plan' || value.operation === 'backup' || value.operation === 'restore')
      && isProgress(value.progress);
  }
  if (value.type === 'backup-finished') {
    return (value.trigger === 'manual' || value.trigger === 'schedule') && isBackupResult(value.result);
  }
  if (value.type === 'backup-failed') {
    return typeof value.message === 'string' && value.message.length <= 1_000
      && typeof value.code === 'string' && value.code.length <= 64
      && (value.limitScope === undefined
        || (value.code === 'upload_limit_exceeded' && isLimitScope(value.limitScope)))
      && (value.trigger === 'manual' || value.trigger === 'schedule');
  }
  return value.type === 'status' && isRunStatus(value.status);
}

async function invoke<T>(method: string, ...args: unknown[]): Promise<T> {
  let response: unknown;
  try {
    response = await ipcRenderer.invoke(`${CHANNEL_PREFIX}${method}`, ...args);
  } catch {
    throw bridgeError('internal', 'Desktop request failed.');
  }
  if (!isRecord(response)) throw bridgeError('internal', 'Desktop returned an invalid response.');
  const envelope = response as unknown as IpcEnvelope;
  if (envelope.ok === true) return envelope.value as T;
  if (envelope.ok !== false || !isRecord(envelope.error)) {
    throw bridgeError('internal', 'Desktop returned an invalid response.');
  }
  const code = typeof envelope.error.code === 'string' && ERROR_CODES.has(envelope.error.code)
    ? envelope.error.code as VaultErrorCode
    : 'internal';
  const message = typeof envelope.error.message === 'string' && envelope.error.message.length <= 1_000
    ? envelope.error.message : 'Desktop request failed.';
  const scope = envelope.error.limitScope;
  throw bridgeError(code, message, code === 'upload_limit_exceeded' && isLimitScope(scope) ? scope : undefined);
}

const bridge: DesktopBridge = {
  getConfig: () => invoke('getConfig'),
  updateConfig: (patch) => invoke('updateConfig', patch),
  getSession: () => invoke('getSession'),
  hasKey: () => invoke('hasKey'),
  signUp: (input) => invoke('signUp', input),
  signIn: (input) => invoke('signIn', input),
  signOut: () => invoke('signOut'),
  beginKeySetup: () => invoke('beginKeySetup'),
  confirmRecoveryPhrase: (phrase) => invoke('confirmRecoveryPhrase', phrase),
  restoreKeyFromPhrase: (phrase) => invoke('restoreKeyFromPhrase', phrase),
  getAccount: () => invoke('getAccount'),
  getBillingUrl: (kind, plan, ...options) => invoke('getBillingUrl', kind, plan, ...options),
  setAiAddon: (...args) => invoke('setAiAddon', ...args),
  deleteAccount: (password) => invoke('deleteAccount', password),
  plan: () => invoke('plan'),
  backup: () => invoke('backup'),
  restore: (request) => invoke('restore', request),
  listDiskVaults: () => invoke('listDiskVaults'),
  listVersions: (...args) => invoke('listVersions', ...args),
  getStatus: () => invoke('getStatus'),
  cancel: () => invoke('cancel'),
  pickDirectory: () => invoke('pickDirectory'),
  openExternal: (url) => invoke('openExternal', url),
  getAppInfo: () => invoke('getAppInfo'),
  setLaunchAtLogin: (enabled) => invoke('setLaunchAtLogin', enabled),
  onEvent(listener) {
    if (typeof listener !== 'function') throw new TypeError('Event listener must be a function.');
    const wrapped = (_event: unknown, payload: unknown) => {
      if (isDesktopEvent(payload)) listener(payload);
    };
    ipcRenderer.on(IPC_EVENT_CHANNEL, wrapped);
    return () => ipcRenderer.removeListener(IPC_EVENT_CHANNEL, wrapped);
  },
};

contextBridge.exposeInMainWorld('r2vault', Object.freeze(bridge));
