import { mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { contextBridge, ipcRenderer } from 'electron';
import { build } from 'esbuild';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { VaultServiceError } from 'r2-vault-client';
import type { AccountInfo, DesktopBridge, VaultConfig, VaultService } from 'r2-vault-client';
import { llmMonthlyBudgetMicroUsd, PAID_PLAN_IDS, PLAN_MONTHLY_SYNC_LIMIT, PLAN_QUOTA_BYTES, type PlanId } from 'r2-vault-contracts';
import { IPC_EVENT_CHANNEL, registerIpc } from '../src/main/ipc.js';
import type { IpcAppAdapter, KnownFolderId } from '../src/main/ipc.js';

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { invoke: vi.fn() },
}));

const tempDirs: string[] = [];
let bridge: DesktopBridge;

beforeAll(async () => {
  await import('../src/preload/preload.js');
  expect(contextBridge.exposeInMainWorld).toHaveBeenCalledExactlyOnceWith('r2vault', expect.any(Object));
  bridge = vi.mocked(contextBridge.exposeInMainWorld).mock.calls[0]![1] as DesktopBridge;
});

function accountForPlan(plan: PlanId, syncsUsedThisMonth: number, aiAddon = false): AccountInfo {
  return {
    userId: 'user',
    email: 'user@example.invalid',
    plan,
    subscriptionStatus: 'active',
    usage: { bytesUsed: 0, quotaBytes: PLAN_QUOTA_BYTES[plan] },
    limits: {
      monthlySyncLimit: PLAN_MONTHLY_SYNC_LIMIT[plan],
      syncsUsedThisMonth,
      aiAddon,
      llmEnabled: llmMonthlyBudgetMicroUsd(plan, aiAddon) > 0,
    },
  };
}

async function makeHarness(serviceOverrides: Partial<VaultService> = {}, appOverrides: Partial<IpcAppAdapter> = {}) {
  const base = await mkdtemp(join(tmpdir(), 'r2-vault-ipc-'));
  tempDirs.push(base);
  const rendererDir = join(base, 'renderer');
  const mainFrame = {
    url: pathToFileURL(join(rendererDir, 'index.html')).toString(),
    isDestroyed: () => false,
    detached: false,
  };
  const webContents = { mainFrame, send: vi.fn() };
  const window = { webContents };
  const defaultConfig = {
    destination: { kind: 'cloud' as const },
    apiUrl: 'https://example.invalid', retentionDays: 0 as const, roots: 'all' as const,
    exclude: [], include: [], schedule: { mode: 'off' as const },
  };
  const result = {
    startedAt: '2026-04-12T12:00:00.000Z', finishedAt: '2026-04-12T12:00:05.000Z',
    uploaded: 2, failed: [], retainedVersionBytes: 0, warnings: [],
  };
  const service = {
    getConfig: vi.fn(async () => defaultConfig),
    updateConfig: vi.fn(async (patch: Partial<VaultConfig>) => ({ ...defaultConfig, ...patch })),
    getSession: vi.fn(async () => null),
    hasKey: vi.fn(async () => false),
    signUp: vi.fn(async () => ({ userId: 'user', email: 'user@example.invalid' })),
    signIn: vi.fn(async () => ({ userId: 'user', email: 'user@example.invalid' })),
    signOut: vi.fn(async () => {}),
    beginKeySetup: vi.fn(async () => ({ recoveryPhrase: '' })),
    confirmRecoveryPhrase: vi.fn(async () => {}),
    restoreKeyFromPhrase: vi.fn(async () => {}),
    getAccount: vi.fn(async () => accountForPlan('free', 0)),
    getBillingUrl: vi.fn(async () => 'https://example.invalid/billing'),
    setAiAddon: vi.fn(async (enabled: boolean) => ({ aiAddon: enabled })),
    deleteAccount: vi.fn(async () => {}),
    plan: vi.fn(async (options?: Parameters<VaultService['plan']>[0]) => {
      options?.onProgress?.({ phase: 'scan', done: 1, total: 1 });
      return { items: [], summary: { scannedFiles: 0, verdicts: { keep: 0, skip: 0, review: 0 }, uploadFiles: 0, uploadBytes: 0, unchangedFiles: 0, markMissingFiles: 0, deleteExpiredFiles: 0 }, topSkipReasons: [], largestReview: [] };
    }),
    backup: vi.fn(async (options?: Parameters<VaultService['backup']>[0]) => {
      options?.onProgress?.({ phase: 'upload', done: 2, total: 2, path: 'C:\\example\\item.dat' });
      return result;
    }),
    restore: vi.fn(async () => ({ restored: 0, errors: [], skipped: [] })),
    getStatus: vi.fn(async () => ({ running: null, destination: { kind: 'cloud' as const } })),
    listDiskVaults: vi.fn(async () => []),
    listVersions: vi.fn(async () => []),
    ...serviceOverrides,
  } as unknown as VaultService;
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
  const ipcMain = {
    handle: vi.fn((channel: string, listener: (event: unknown, ...args: unknown[]) => Promise<unknown>) => handlers.set(channel, listener)),
    removeHandler: vi.fn((channel: string) => handlers.delete(channel)),
  };
  const shell = { openExternal: vi.fn(async () => {}) };
  const app = {
    getVersion: () => '0.1.0',
    getLoginItemSettings: () => ({ openAtLogin: false }),
    setLoginItemSettings: vi.fn(),
    ...appOverrides,
  };
  const dialog = { showOpenDialog: vi.fn(async (_options: { properties: Array<'openDirectory'> }) => ({ canceled: false, filePaths: [join(base, 'picked')] })) };
  const registered = registerIpc(service, {
    ipcMain,
    getWindow: () => window,
    rendererDir,
    dialog,
    shell,
    app,
    platform: 'win32',
  });
  const event = { sender: webContents, senderFrame: mainFrame };
  const invoke = async (method: string, ...args: unknown[]) => {
    const handler = handlers.get(`r2-vault:invoke:${method}`);
    if (!handler) throw new Error('Missing handler.');
    return handler(event, ...args);
  };
  return { base, mainFrame, webContents, service, handlers, ipcMain, shell, app, dialog, registered, event, invoke, result };
}

function connectPreload(harness: Awaited<ReturnType<typeof makeHarness>>): DesktopBridge {
  vi.mocked(ipcRenderer.invoke).mockImplementation(async (channel, ...args: unknown[]) => {
    const handler = harness.handlers.get(channel);
    if (!handler) throw new Error('Missing handler.');
    return structuredClone(await handler(harness.event, ...args));
  });
  return bridge;
}

afterEach(async () => {
  vi.mocked(ipcRenderer.invoke).mockReset();
  await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('registerIpc', () => {
  it('passes disk selection, status, restore and typed errors through the preload', async () => {
    const path = 'D:\\Backups';
    const destDir = 'C:\\Restored';
    const destination = { kind: 'disk', path } as const;
    const status = { ...destination, connected: true, freeBytes: 10 * 1024 ** 3, sameVolume: true };
    const vaultId = '01020304-1020-3040-5060-010203040506';
    const vaults = [{ path, vaultId, account: 'example@example.invalid', hasKey: true, connected: true }];
    const backup = vi.fn().mockRejectedValue(new VaultServiceError('destination_full', 'Disk is full'));
    const harness = await makeHarness({
      backup,
      getStatus: async () => ({ running: null, destination: status }),
      listDiskVaults: vi.fn(async () => vaults),
    });
    const preload = connectPreload(harness);
    expect(await preload.pickDirectory()).toBe(join(harness.base, 'picked'));
    expect(await preload.updateConfig({ destination })).toMatchObject({ destination });
    expect(await preload.getStatus()).toMatchObject({ destination: status });
    await preload.listVersions(path);
    expect(harness.service.listVersions).toHaveBeenCalledWith(path);
    expect(await preload.listDiskVaults()).toEqual(vaults);
    await preload.listVersions(path, vaultId);
    expect(harness.service.listVersions).toHaveBeenCalledWith(path, vaultId);
    await preload.restore({ destDir, diskPath: path });
    expect(harness.service.restore).toHaveBeenCalledWith({ destDir, diskPath: path }, expect.any(Object));
    await preload.restore({ destDir, diskPath: path, vaultId });
    expect(harness.service.restore).toHaveBeenCalledWith({ destDir, diskPath: path, vaultId }, expect.any(Object));
    for (const [method, ...args] of [
      ['listDiskVaults', path], ['listVersions', path, 'invalid-id'], ['restore', { destDir, vaultId }],
    ] as const) {
      await expect(harness.invoke(method, ...args)).resolves.toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    }
    expect(await harness.invoke('updateConfig', { destination: { kind: 'disk', path: 'relative' } }))
      .toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    await expect(preload.backup()).rejects.toMatchObject({ code: 'destination_full' });
    backup.mockRejectedValue(new VaultServiceError('destination_unavailable', 'Disk is disconnected'));
    await expect(preload.backup()).rejects.toMatchObject({ code: 'destination_unavailable' });
    backup.mockRejectedValue(new VaultServiceError('destination_state_corrupt', 'Disk state is corrupt'));
    await expect(preload.backup()).rejects.toMatchObject({ code: 'destination_state_corrupt' });
  });

  it('exposes the bundled preload bridge in a sandbox without Node globals', async () => {
    const desktopDir = fileURLToPath(new URL('..', import.meta.url));
    const { outputFiles } = await build({
      absWorkingDir: desktopDir,
      entryPoints: ['src/preload/preload.ts'],
      tsconfig: 'tsconfig.json',
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      external: ['electron', 'electron-updater'],
      write: false,
    });
    const exposeInMainWorld = vi.fn();
    runInNewContext(outputFiles[0]!.text, {
      require(moduleName: string) {
        expect(moduleName).toBe('electron');
        return { contextBridge: { exposeInMainWorld }, ipcRenderer: {} };
      },
    });
    expect(exposeInMainWorld).toHaveBeenCalledExactlyOnceWith('r2vault', expect.objectContaining({
      getAccount: expect.any(Function),
      getBillingUrl: expect.any(Function),
      setAiAddon: expect.any(Function),
    }));
  });

  it('allows the main frame with a hash route and query string without an isMainFrame property', async () => {
    const harness = await makeHarness();
    harness.mainFrame.url = `${harness.mainFrame.url}?view=settings#/settings`;
    const response = await harness.invoke('getConfig');
    expect(response).toMatchObject({ ok: true, value: { apiUrl: 'https://example.invalid' } });
    expect(harness.service.getConfig).toHaveBeenCalledTimes(1);
    harness.registered.dispose();
  });

  it('rejects foreign senders, subframes, destroyed frames, non-file URLs and files outside the renderer directory', async () => {
    const harness = await makeHarness();
    const handler = harness.handlers.get('r2-vault:invoke:getConfig');
    if (!handler) throw new Error('Missing handler.');
    const foreignSender = await handler({ sender: {}, senderFrame: harness.mainFrame });
    expect(foreignSender).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    const childFrame = await handler({ sender: harness.webContents, senderFrame: { ...harness.mainFrame } });
    expect(childFrame).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    const trustedUrl = harness.mainFrame.url;
    harness.mainFrame.url = 'file:///outside/index.html';
    const outside = await handler(harness.event);
    expect(outside).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    harness.mainFrame.url = 'https://example.invalid/';
    const webUrl = await handler(harness.event);
    expect(webUrl).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    harness.mainFrame.url = trustedUrl.replace('/renderer/index.html', '/renderer/../outside/index.html');
    const traversal = await handler(harness.event);
    expect(traversal).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    harness.mainFrame.url = trustedUrl;
    const destroyed = harness.mainFrame.isDestroyed;
    harness.mainFrame.isDestroyed = () => true;
    const destroyedFrame = await handler(harness.event);
    expect(destroyedFrame).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    harness.mainFrame.isDestroyed = destroyed;
    harness.mainFrame.detached = true;
    const detachedFrame = await handler(harness.event);
    expect(detachedFrame).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(harness.service.getConfig).not.toHaveBeenCalled();
    harness.registered.dispose();
  });

  it('validates path-bearing arguments before calling the service', async () => {
    const harness = await makeHarness();
    const response = await harness.invoke('updateConfig', { roots: ['relative\\folder'] });
    expect(response).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(harness.service.updateConfig).not.toHaveBeenCalled();
    const restoreResponse = await harness.invoke('restore', { destDir: '..\\outside' });
    expect(restoreResponse).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(harness.service.restore).not.toHaveBeenCalled();
    harness.registered.dispose();
  });

  it('serializes service errors without a stack and preserves the VaultServiceError code', async () => {
    const service = { getConfig: vi.fn(async () => { throw new VaultServiceError('network', 'Network unavailable.'); }) } as unknown as Partial<VaultService>;
    const harness = await makeHarness(service);
    const response = await harness.invoke('getConfig');
    expect(response).toEqual({ ok: false, error: { name: 'VaultServiceError', code: 'network', message: 'Network unavailable.' } });
    expect(JSON.stringify(response)).not.toContain('stack');
    harness.registered.dispose();
  });

  it('passes upload usage, deferred warnings and typed cap errors through main and preload', async () => {
    const uploadOps = { used: 20_000, limit: 20_000, resetsAt: '2027-01-01T00:00:00.000Z' };
    const message = '今月のアップロード回数の上限に達しました。残りのファイルは来月のバックアップで保存します。';
    const harness = await makeHarness({ getAccount: async () => ({ ...accountForPlan('free', 0), uploadOps }) });
    const preload = connectPreload(harness);
    await expect(preload.getAccount()).resolves.toMatchObject({ uploadOps });
    const backup = vi.mocked(harness.service.backup);
    backup.mockResolvedValueOnce({ ...harness.result, deferredUploads: 2, warnings: [`${message}（持ち越し 2 件）`] });
    await expect(preload.backup()).resolves.toMatchObject({ deferredUploads: 2, warnings: [expect.stringContaining('持ち越し 2 件')] });
    backup.mockRejectedValueOnce(new VaultServiceError('upload_limit_exceeded', message));
    await expect(preload.backup()).rejects.toMatchObject({ code: 'upload_limit_exceeded', message });
    harness.registered.dispose();
  });

  it('passes manifest usage and scope through backup results, errors and events', async () => {
    const manifestUploadOps = { used: 10_000, limit: 10_000, resetsAt: '2027-01-01T00:00:00.000Z' };
    const harness = await makeHarness({ getAccount: async () => ({ ...accountForPlan('plus', 0), manifestUploadOps }) });
    const preload = connectPreload(harness);
    await expect(preload.getAccount()).resolves.toMatchObject({ manifestUploadOps });
    const limitScope = 'manifest';
    const message = 'マニフェスト書き込み回数の上限に達しました。';
    const backup = vi.mocked(harness.service.backup);
    backup.mockResolvedValueOnce({ ...harness.result, deferredUploads: 2, limitScope, warnings: [message] });
    await expect(preload.backup()).resolves.toMatchObject({ deferredUploads: 2, limitScope, warnings: [message] });
    backup.mockRejectedValueOnce(new VaultServiceError('upload_limit_exceeded', message, limitScope));
    await expect(preload.backup()).rejects.toMatchObject({ code: 'upload_limit_exceeded', message, limitScope });
    expect(harness.webContents.send).toHaveBeenCalledWith(IPC_EVENT_CHANNEL, {
      type: 'backup-failed', code: 'upload_limit_exceeded', message, limitScope, trigger: 'manual',
    });
    harness.registered.dispose();
  });

  it.each(PAID_PLAN_IDS)('passes checkout for %s through preload to the service', async (plan) => {
    const harness = await makeHarness();
    const bridge = connectPreload(harness);
    await expect(bridge.getBillingUrl('checkout', plan)).resolves.toBe('https://example.invalid/billing');
    expect(harness.service.getBillingUrl).toHaveBeenCalledExactlyOnceWith('checkout', plan);
    harness.registered.dispose();
  });

  it.each([true, false])('passes checkout with aiAddon=%s through preload to the service', async (aiAddon) => {
    const harness = await makeHarness();
    await expect(connectPreload(harness).getBillingUrl('checkout', 'plus', { aiAddon }))
      .resolves.toBe('https://example.invalid/billing');
    expect(harness.service.getBillingUrl).toHaveBeenCalledExactlyOnceWith('checkout', 'plus', { aiAddon });
    harness.registered.dispose();
  });

  it('accepts checkout options without an AI selection', async () => {
    const harness = await makeHarness();
    await expect(connectPreload(harness).getBillingUrl('checkout', 'pro', {})).resolves.toBe('https://example.invalid/billing');
    expect(harness.service.getBillingUrl).toHaveBeenCalledExactlyOnceWith('checkout', 'pro', {});
    harness.registered.dispose();
  });

  it('rejects invalid checkout options and prevents adding AI through the portal', async () => {
    const harness = await makeHarness();
    const invalid = { ok: false, error: { code: 'invalid_input' } };
    for (const options of [null, true, [], new Date(), new Map(), { aiAddon: 'false' }, { aiAddon: null }, { aiAddon: true, plan: 'pro' }]) {
      await expect(harness.invoke('getBillingUrl', 'checkout', 'plus', options)).resolves.toMatchObject(invalid);
    }
    await expect(harness.invoke('getBillingUrl', 'checkout', 'free', { aiAddon: true })).resolves.toMatchObject(invalid);
    await expect(harness.invoke('getBillingUrl', 'checkout', 'plus', {}, true)).resolves.toMatchObject(invalid);
    await expect(harness.invoke('getBillingUrl', 'portal', undefined, { aiAddon: true })).resolves.toMatchObject(invalid);
    expect(harness.service.getBillingUrl).not.toHaveBeenCalled();
    harness.registered.dispose();
  });

  it.each(['free', 'basic', undefined, null, 'unknown'])('rejects checkout for %s at the IPC boundary', async (plan) => {
    const harness = await makeHarness();
    await expect(harness.invoke('getBillingUrl', 'checkout', plan)).resolves.toMatchObject({
      ok: false, error: { code: 'invalid_input' },
    });
    expect(harness.service.getBillingUrl).not.toHaveBeenCalled();
    harness.registered.dispose();
  });

  it('passes a portal request without a checkout plan', async () => {
    const harness = await makeHarness();
    await expect(connectPreload(harness).getBillingUrl('portal')).resolves.toBe('https://example.invalid/billing');
    expect(harness.service.getBillingUrl).toHaveBeenCalledExactlyOnceWith('portal', undefined);
    harness.registered.dispose();
  });

  it.each([true, false])('passes setAiAddon(%s) once and returns the subscription state through preload', async (enabled) => {
    const harness = await makeHarness();
    await expect(connectPreload(harness).setAiAddon(enabled)).resolves.toEqual({ aiAddon: enabled });
    expect(harness.service.setAiAddon).toHaveBeenCalledExactlyOnceWith(enabled);
    harness.registered.dispose();
    expect(harness.handlers.has('r2-vault:invoke:setAiAddon')).toBe(false);
  });

  it('rejects malformed arguments and foreign senders before changing the AI subscription', async () => {
    const harness = await makeHarness();
    const invalid = { ok: false, error: { code: 'invalid_input' } };
    for (const args of [[], [undefined], [null], [1], ['false'], [{ enabled: true }], [true, false]]) {
      await expect(harness.invoke('setAiAddon', ...args)).resolves.toMatchObject(invalid);
    }
    const handler = harness.handlers.get('r2-vault:invoke:setAiAddon')!;
    await expect(handler({ ...harness.event, sender: {} }, true)).resolves.toMatchObject(invalid);
    harness.mainFrame.detached = true;
    await expect(connectPreload(harness).setAiAddon(false)).rejects.toMatchObject({ code: 'invalid_input' });
    expect(harness.service.setAiAddon).not.toHaveBeenCalled();
    harness.registered.dispose();
  });

  it.each(['plan_not_allowed', 'subscription_inactive', 'billing_unavailable', 'payment_method_required', 'ai_addon_period_ending', 'network'] as const)('passes AI subscription error %s through preload once', async (code) => {
    const message = 'AI 分類オプションの変更に失敗しました。';
    const setAiAddon = vi.fn(async () => { throw new VaultServiceError(code, message); });
    const harness = await makeHarness({ setAiAddon });
    await expect(connectPreload(harness).setAiAddon(true)).rejects.toEqual({ name: 'VaultServiceError', code, message });
    expect(setAiAddon).toHaveBeenCalledExactlyOnceWith(true);
    harness.registered.dispose();
  });

  it.each([
    ['free', 0, 1, false],
    ['free', 1, 1, false],
    ['plus', 1, null, false],
    ['plus', 1, null, true],
    ['pro', 1, null, false],
    ['pro', 1, null, true],
    ['ultra', 1, null, false],
    ['ultra', 1, null, true],
  ] as const)('returns %s limits after %i syncs (limit %s, aiAddon=%s) through preload', async (plan, used, limit, aiAddon) => {
    const harness = await makeHarness({ getAccount: async () => accountForPlan(plan, used, aiAddon) });
    await expect(connectPreload(harness).getAccount()).resolves.toMatchObject({
      plan,
      limits: { monthlySyncLimit: limit, syncsUsedThisMonth: used, aiAddon, llmEnabled: aiAddon },
    });
    harness.registered.dispose();
  });

  it('keeps AI subscription and current availability distinct when payment is overdue', async () => {
    const account = accountForPlan('plus', 0, true);
    account.subscriptionStatus = 'past_due';
    account.limits.llmEnabled = false;
    const harness = await makeHarness({ getAccount: async () => account });
    await expect(connectPreload(harness).getAccount()).resolves.toMatchObject({
      limits: { aiAddon: true, llmEnabled: false },
    });
    harness.registered.dispose();
  });

  it('delivers the plan restriction message through preload', async () => {
    const code = 'plan_not_allowed';
    const message = 'この機能は現在のプランでは利用できません。';
    const harness = await makeHarness({ plan: async () => { throw new VaultServiceError(code, message); } });
    await expect(connectPreload(harness).plan()).rejects.toEqual({ name: 'VaultServiceError', code, message });
    harness.registered.dispose();
  });

  it('reports a Free commit race and rejects a concurrent local backup as busy', async () => {
    const code = 'sync_limit_exceeded';
    const message = '今月の同期上限に達しました。';
    let rejectCommit!: (error: VaultServiceError) => void;
    const commit = new Promise<never>((_resolve, reject) => { rejectCommit = reject; });
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
    const backup = vi.fn(async () => {
      notifyStarted();
      return commit;
    });
    const harness = await makeHarness({ backup });
    const bridge = connectPreload(harness);
    const result = expect(bridge.backup()).rejects.toEqual({ name: 'VaultServiceError', code, message });
    await started;
    await expect(bridge.backup()).rejects.toMatchObject({ code: 'busy' });
    rejectCommit(new VaultServiceError(code, message));
    await result;
    expect(backup).toHaveBeenCalledTimes(1);
    expect(harness.webContents.send).toHaveBeenCalledWith(IPC_EVENT_CHANNEL, {
      type: 'backup-failed', trigger: 'manual', code, message,
    });
    expect(harness.registered.isBusy()).toBe(false);
    harness.registered.dispose();
  });

  it('supports cancel through its AbortController', async () => {
    let started: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    const service = {
      backup: vi.fn(async (options: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
        started?.();
        options.signal?.addEventListener('abort', () => reject(new VaultServiceError('cancelled', 'Operation cancelled.')), { once: true });
      })),
    } as unknown as Partial<VaultService>;
    const harness = await makeHarness(service);
    const backupPromise = harness.invoke('backup');
    await startedPromise;
    expect(harness.registered.isBusy()).toBe(true);
    expect(harness.webContents.send).toHaveBeenCalledWith(IPC_EVENT_CHANNEL, expect.objectContaining({ type: 'status' }));
    await harness.invoke('cancel');
    const response = await backupPromise;
    expect(response).toMatchObject({ ok: false, error: { code: 'cancelled' } });
    expect(harness.registered.isBusy()).toBe(false);
    expect(harness.webContents.send).toHaveBeenCalledWith(IPC_EVENT_CHANNEL, expect.objectContaining({ type: 'backup-failed', trigger: 'manual' }));
    harness.registered.dispose();
  });

  it('pushes progress and backup completion to the renderer', async () => {
    const harness = await makeHarness();
    const response = await harness.invoke('backup');
    expect(response).toMatchObject({ ok: true, value: { uploaded: 2 } });
    expect(harness.webContents.send).toHaveBeenCalledWith(IPC_EVENT_CHANNEL, expect.objectContaining({
      type: 'progress', operation: 'backup', progress: expect.objectContaining({ phase: 'upload', done: 2, total: 2 }),
    }));
    expect(harness.webContents.send).toHaveBeenCalledWith(IPC_EVENT_CHANNEL, expect.objectContaining({
      type: 'backup-finished', trigger: 'manual',
    }));
    harness.registered.dispose();
  });

  it('reserves the heavy-operation slot before persisting a scheduled start', async () => {
    const harness = await makeHarness();
    const onStart = vi.fn(async () => {
      expect(harness.registered.isBusy()).toBe(true);
    });

    await harness.registered.runScheduledBackup(onStart);
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(harness.service.backup).toHaveBeenCalledTimes(1);
    expect(harness.registered.isBusy()).toBe(false);
    harness.registered.dispose();
  });

  it('restricts external URLs to https and passes --hidden to login-at-startup', async () => {
    const harness = await makeHarness();
    expect(await harness.invoke('openExternal', 'http://example.invalid')).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(harness.shell.openExternal).not.toHaveBeenCalled();
    expect(await harness.invoke('openExternal', 'https://example.invalid/path')).toEqual({ ok: true, value: undefined });
    expect(harness.shell.openExternal).toHaveBeenCalledWith('https://example.invalid/path');
    await harness.invoke('setLaunchAtLogin', true);
    expect(harness.app.setLoginItemSettings).toHaveBeenCalledWith({ openAtLogin: true, args: ['--hidden'] });
    harness.registered.dispose();
  });

  it('returns the selected absolute directory or null when the picker is canceled', async () => {
    const harness = await makeHarness();
    const response = await harness.invoke('pickDirectory');
    expect(response).toEqual({ ok: true, value: join(harness.base, 'picked') });
    harness.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    expect(await harness.invoke('pickDirectory')).toEqual({ ok: true, value: null });
    harness.registered.dispose();
  });

  it('returns only existing known folders in documents, pictures, desktop, videos, music order', async () => {
    const documents = realpathSync.native(mkdtempSync(join(tmpdir(), 'r2-vault-documents-')));
    const desktop = realpathSync.native(mkdtempSync(join(tmpdir(), 'r2-vault-desktop-')));
    const music = realpathSync.native(mkdtempSync(join(tmpdir(), 'r2-vault-music-')));
    tempDirs.push(documents, desktop, music);
    const missing = join(tmpdir(), 'r2-vault-missing-does-not-exist');
    const dirs: Record<KnownFolderId, string> = { documents, pictures: missing, desktop, videos: missing, music };
    const harness = await makeHarness({}, { getPath: (name) => dirs[name] });
    const response = await harness.invoke('getAppInfo');
    expect(response).toMatchObject({
      ok: true,
      value: {
        knownFolders: [
          { id: 'documents', path: documents },
          { id: 'desktop', path: desktop },
          { id: 'music', path: music },
        ],
      },
    });
    harness.registered.dispose();
  });

  it('skips known folder ids whose getPath throws', async () => {
    const documents = realpathSync.native(mkdtempSync(join(tmpdir(), 'r2-vault-documents-')));
    tempDirs.push(documents);
    const harness = await makeHarness({}, {
      getPath: (name) => {
        if (name === 'documents') return documents;
        throw new Error(`no path configured for ${name}`);
      },
    });
    const response = await harness.invoke('getAppInfo');
    expect(response).toMatchObject({ ok: true, value: { knownFolders: [{ id: 'documents', path: documents }] } });
    harness.registered.dispose();
  });

  it('dedupes known folders case-insensitively', async () => {
    const documents = realpathSync.native(mkdtempSync(join(tmpdir(), 'r2-vault-documents-')));
    tempDirs.push(documents);
    const harness = await makeHarness({}, {
      getPath: (name) => {
        if (name === 'documents') return documents;
        if (name === 'pictures') return documents.toUpperCase();
        throw new Error(`no path configured for ${name}`);
      },
    });
    const response = await harness.invoke('getAppInfo');
    expect(response).toMatchObject({ ok: true, value: { knownFolders: [{ id: 'documents', path: documents }] } });
    harness.registered.dispose();
  });

  it('resolves a linked known folder to its real location', async () => {
    const target = realpathSync.native(mkdtempSync(join(tmpdir(), 'r2-vault-moved-')));
    const holder = realpathSync.native(mkdtempSync(join(tmpdir(), 'r2-vault-link-')));
    tempDirs.push(target, holder);
    const link = join(holder, 'Documents');
    symlinkSync(target, link, 'junction');
    const harness = await makeHarness({}, {
      getPath: (name) => {
        if (name === 'documents') return link;
        throw new Error(`no path configured for ${name}`);
      },
    });
    const response = await harness.invoke('getAppInfo');
    expect(response).toMatchObject({ ok: true, value: { knownFolders: [{ id: 'documents', path: target }] } });
    harness.registered.dispose();
  });

  it('returns no known folders when the app adapter has no getPath', async () => {
    const harness = await makeHarness();
    const response = await harness.invoke('getAppInfo');
    expect(response).toMatchObject({ ok: true, value: { knownFolders: [] } });
    harness.registered.dispose();
  });
});
