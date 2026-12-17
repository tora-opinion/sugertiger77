import { describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { AI_ADDON_PRICE_JPY } from 'r2-vault-contracts';
import { DiskPlanNotAllowedError, VaultServiceError, type AccountInfo, type BackupResult, type PlanReport, type RunStatus, type VaultConfig, type VaultService } from 'r2-vault-client';
import { getDefaultDataDir, resolveDataDir } from '../src/args.js';
import { runCli } from '../src/cli.js';
import type { Output, Prompter } from '../src/io.js';

const phrase = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray';

const defaultConfig: VaultConfig = {
  destination: { kind: 'cloud' },
  apiUrl: 'https://api.example.test',
  retentionDays: 0,
  roots: 'all',
  exclude: [],
  include: [],
  schedule: { mode: 'off' },
};

const planReport: PlanReport = {
  items: [],
  summary: {
    scannedFiles: 2,
    verdicts: { keep: 1, skip: 1, review: 0 },
    uploadFiles: 1,
    uploadBytes: 2048,
    unchangedFiles: 0,
    markMissingFiles: 0,
    deleteExpiredFiles: 0,
  },
  topSkipReasons: [{ reason: 'heuristic', count: 1 }],
  largestReview: [],
};

const backupResult: BackupResult = {
  startedAt: '2026-12-12T00:00:00.000Z',
  finishedAt: '2026-12-12T00:01:00.000Z',
  uploaded: 1,
  failed: [],
  retainedVersionBytes: 0,
  warnings: [],
  usage: { bytesUsed: 1024, quotaBytes: 100 * 1024 ** 3 },
};

const status: RunStatus = { running: null, lastBackup: backupResult, destination: { kind: 'cloud' } };

function makeService(overrides: Partial<VaultService> = {}) {
  let config = structuredClone(defaultConfig);
  const methods = {
    getConfig: vi.fn(async () => structuredClone(config)),
    updateConfig: vi.fn(async (patch: Partial<VaultConfig>) => {
      config = { ...config, ...patch };
      return structuredClone(config);
    }),
    getSession: vi.fn(async () => ({ userId: 'user-1', email: 'person@example.test' })),
    hasKey: vi.fn(async () => true),
    signUp: vi.fn(async () => ({ userId: 'user-1', email: 'person@example.test' })),
    signIn: vi.fn(async () => ({ userId: 'user-1', email: 'person@example.test' })),
    signOut: vi.fn(async () => undefined),
    beginKeySetup: vi.fn(async () => ({ recoveryPhrase: phrase })),
    confirmRecoveryPhrase: vi.fn(async () => undefined),
    restoreKeyFromPhrase: vi.fn(async () => undefined),
    getAccount: vi.fn(async () => ({
      userId: 'user-1',
      email: 'person@example.test',
      plan: 'plus' as const,
      subscriptionStatus: 'active' as const,
      usage: { bytesUsed: 1024, quotaBytes: 100 * 1024 ** 3 },
      limits: { monthlySyncLimit: null, syncsUsedThisMonth: 3, aiAddon: false, llmEnabled: false },
    })),
    getBillingUrl: vi.fn(async () => 'https://billing.example.test/session'),
    setAiAddon: vi.fn(async (enabled: boolean) => ({ aiAddon: enabled })),
    deleteAccount: vi.fn(async () => undefined),
    plan: vi.fn(async () => structuredClone(planReport)),
    backup: vi.fn(async () => structuredClone(backupResult)),
    restore: vi.fn(async () => ({ restored: 1, errors: [], skipped: [] })),
    getStatus: vi.fn(async () => structuredClone(status)),
    listDiskVaults: vi.fn(async () => []),
    listVersions: vi.fn(async () => []),
  };
  const service = { ...methods, ...overrides } as VaultService;
  return { service, methods };
}

function makeHarness(service: VaultService | undefined = makeService().service, answers: string[] = [], tty = false) {
  let stdoutText = '';
  let stderrText = '';
  const output: Output = {
    stdout: { isTTY: tty, write: (chunk) => { stdoutText += chunk; } },
    stderr: { isTTY: tty, write: (chunk) => { stderrText += chunk; } },
  };
  const prompts: string[] = [];
  const queue = [...answers];
  const prompter: Prompter = {
    ask: vi.fn(async (prompt: string) => {
      prompts.push(prompt);
      const next = queue.shift();
      if (next === undefined) throw new Error('No fake answer remains');
      return next;
    }),
    askHidden: vi.fn(async (prompt: string) => {
      prompts.push(prompt);
      const next = queue.shift();
      if (next === undefined) throw new Error('No fake answer remains');
      return next;
    }),
    confirm: vi.fn(async () => true),
  };
  return {
    service,
    prompter,
    prompts,
    output,
    get stdout() { return stdoutText; },
    get stderr() { return stderrText; },
  };
}

describe('r2vault commands', () => {
  it('shows help without creating a VaultService', async () => {
    const harness = makeHarness(undefined);
    await expect(runCli(['--help'], harness)).resolves.toBe(0);
    expect(harness.stdout).toContain('signup');
  });

  it('retries the recovery phrase, shows it on stderr, and confirms only after exact re-entry', async () => {
    const { service, methods } = makeService();
    const harness = makeHarness(service, ['person@example.test', 'private-pass', 'private-pass', 'wrong words', phrase]);
    await expect(runCli(['signup'], harness)).resolves.toBe(0);
    expect(methods.signUp).toHaveBeenCalledWith({ email: 'person@example.test', password: 'private-pass' });
    expect(methods.confirmRecoveryPhrase).toHaveBeenCalledTimes(1);
    expect(methods.confirmRecoveryPhrase).toHaveBeenCalledWith(phrase);
    expect(harness.stderr).toContain(phrase);
    expect(harness.stdout).not.toContain(phrase);
    expect(harness.stderr).toContain('サービス側でも復元できません');
    expect(harness.stdout).not.toContain('private-pass');
  });

  it('never includes recovery phrase words in signup JSON stdout', async () => {
    const harness = makeHarness(undefined, ['person@example.test', 'private-pass', 'private-pass', phrase]);
    await expect(runCli(['signup', '--json'], harness)).resolves.toBe(0);
    expect(harness.stdout).not.toContain(phrase);
    for (const word of phrase.split(' ')) expect(harness.stdout).not.toContain(word);
    expect(harness.stderr).toContain(phrase);
    expect(JSON.parse(harness.stdout)).toMatchObject({ ok: true, userId: 'user-1', email: 'person@example.test' });
  });

  it('does not confirm a recovery phrase after three mismatches', async () => {
    const { service, methods } = makeService();
    const harness = makeHarness(service, ['person@example.test', 'pw', 'pw', 'wrong', 'wrong', 'wrong']);
    await expect(runCli(['signup'], harness)).resolves.toBe(2);
    expect(methods.confirmRecoveryPhrase).not.toHaveBeenCalled();
  });

  it('restores the key during login when this device has no key', async () => {
    const { service, methods } = makeService({ hasKey: vi.fn(async () => false) });
    const harness = makeHarness(service, ['person@example.test', 'pw', phrase]);
    await expect(runCli(['login'], harness)).resolves.toBe(0);
    expect(methods.signIn).toHaveBeenCalledWith({ email: 'person@example.test', password: 'pw' });
    expect(methods.restoreKeyFromPhrase).toHaveBeenCalledWith(phrase);
  });

  it('prints whoami in Japanese and returns JSON with the contract fields', async () => {
    const harness = makeHarness();
    await expect(runCli(['whoami'], harness)).resolves.toBe(0);
    expect(harness.stdout).toContain('person@example.test');
    expect(harness.stdout).toContain('プラン: プラス');
    expect(harness.stdout).toContain('月額: 500 円');
    expect(harness.stdout).toContain('容量: 100.0 GiB');
    expect(harness.stdout).toContain('今月の同期: 3 回（上限なし）');
    const jsonHarness = makeHarness();
    await expect(runCli(['--json', 'whoami'], jsonHarness)).resolves.toBe(0);
    expect(JSON.parse(jsonHarness.stdout)).toMatchObject({
      email: 'person@example.test',
      usage: { bytesUsed: 1024 },
      planSummary: { planName: 'プラス', monthlyPriceJpy: 500, quotaBytes: 100 * 1024 ** 3, syncsUsedThisMonth: 3 },
    });
  });

  it('shows current upload operations and the UTC reset in status JSON', async () => {
    const { service } = makeService();
    const uploadOps = { used: 74, limit: 200_000, resetsAt: '2027-01-01T00:00:00.000Z' };
    const manifestUploadOps = { used: 10_000, limit: 10_000, resetsAt: uploadOps.resetsAt };
    const account = await service.getAccount();
    const withUsage = { ...service, getAccount: async () => ({ ...account, uploadOps, manifestUploadOps }) };
    const human = makeHarness(withUsage);
    await expect(runCli(['status'], human)).resolves.toBe(0);
    expect(human.stdout).toContain('今月のアップロード回数: 74 / 200,000 回');
    expect(human.stdout).toContain('今月のマニフェスト書き込み回数: 10,000 / 10,000 回');
    expect(human.stdout).toContain(manifestUploadOps.resetsAt);
    const json = makeHarness(withUsage);
    await expect(runCli(['status', '--json'], json)).resolves.toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({ planSummary: { uploadOps, manifestUploadOps } });
  });

  it('guides manifest cap warnings and errors to the manifest reset', async () => {
    const { service } = makeService({
      backup: async () => ({ ...backupResult, deferredUploads: 2, limitScope: 'manifest', warnings: ['持ち越し 2 件'] }),
    });
    const warning = makeHarness(service);
    await expect(runCli(['backup'], warning)).resolves.toBe(4);
    expect(warning.stdout).toContain('マニフェスト枠の更新後');
    expect(warning.stdout).not.toContain('上位プラン');

    const failing = { ...service, backup: async () => { throw new VaultServiceError('upload_limit_exceeded', 'limit', 'manifest'); } };
    const error = makeHarness(failing);
    await expect(runCli(['backup'], error)).resolves.toBe(4);
    expect(error.stderr).toContain('今月のマニフェスト書き込み回数の上限に達しました');
    expect(error.stderr).toContain('マニフェスト枠の更新後');
    expect(error.stderr).not.toContain('上位プラン');

    const json = makeHarness(failing);
    await expect(runCli(['backup', '--json'], json)).resolves.toBe(4);
    expect(JSON.parse(json.stderr)).toMatchObject({ error: { code: 'upload_limit_exceeded', limitScope: 'manifest' } });
  });

  it('reports a partial backup and returns the same exit code as a direct upload cap error', async () => {
    const { service } = makeService({
      backup: async () => ({ ...backupResult, deferredUploads: 2, warnings: ['持ち越し 2 件'] }),
    });
    const human = makeHarness(service);
    await expect(runCli(['backup'], human)).resolves.toBe(4);
    expect(human.stdout).toContain('バックアップ完了: 1 件を保存');
    expect(human.stdout).toContain('持ち越し 2 件');
    expect(human.stdout).toContain('来月1日');
    expect(human.stdout).toContain('上位プランでは上限が増えます');
    const json = makeHarness(service);
    await expect(runCli(['backup', '--json'], json)).resolves.toBe(4);
    expect(JSON.parse(json.stdout)).toMatchObject({ uploaded: 1, failed: [], deferredUploads: 2 });

    const error = makeHarness({ ...service, backup: async () => { throw new VaultServiceError('upload_limit_exceeded', 'limit'); } });
    await expect(runCli(['backup'], error)).resolves.toBe(4);
    expect(error.stderr).toContain('今月のアップロード回数の上限に達しました');
    expect(error.stderr).toContain('来月1日');
  });

  it.each(['whoami', 'status'])('uses the server quota and omits the unknown price for legacy Plus in %s', async (command) => {
    const { service } = makeService();
    const quotaBytes = 500 * 1024 ** 3;
    const current = await service.getAccount();
    const account: AccountInfo = {
      ...current, plan: 'pro', legacyPlan: 'plus', usage: { ...current.usage, quotaBytes },
    };
    const legacy = { ...service, getAccount: async () => account };
    const human = makeHarness(legacy);
    await expect(runCli([command], human)).resolves.toBe(0);
    expect(human.stdout).toContain('プラン: プラス');
    expect(human.stdout).toContain('容量: 500.0 GiB');
    expect(human.stdout).not.toContain('月額:');

    const json = makeHarness(legacy);
    await expect(runCli(['--json', command], json)).resolves.toBe(0);
    const summary = JSON.parse(json.stdout).planSummary;
    expect(summary).toMatchObject({ plan: 'plus', quotaBytes });
    expect(summary).not.toHaveProperty('monthlyPriceJpy');
  });

  it.each(['whoami', 'status'])('shows the AI subscription separately from availability in %s', async (command) => {
    const { service } = makeService();
    const current = await service.getAccount();
    const account: AccountInfo = {
      ...current, subscriptionStatus: 'past_due', limits: { ...current.limits, aiAddon: true, llmEnabled: false },
    };
    const pastDue = { ...service, getAccount: async () => account };
    const human = makeHarness(pastDue);
    await expect(runCli([command], human)).resolves.toBe(0);
    expect(human.stdout).toContain(`AI 分類オプション: 契約中（月 ¥${AI_ADDON_PRICE_JPY}・税込）`);
    const json = makeHarness(pastDue);
    await expect(runCli(['--json', command], json)).resolves.toBe(0);
    expect(JSON.parse(json.stdout).planSummary).toMatchObject({
      aiAddon: true, aiAddonPriceJpy: AI_ADDON_PRICE_JPY, llmEnabled: false, monthlyPriceJpy: 500,
    });
  });

  it.each([
    ['free', 'フリー', '0 円', '5.0 GiB', '0 / 1 回', 5 * 1024 ** 3, 1, 0],
    ['plus', 'プラス', '500 円', '100.0 GiB', '3 回（上限なし）', 100 * 1024 ** 3, null, 3],
    ['pro', 'プロ', '2,480 円', '500.0 GiB', '3 回（上限なし）', 500 * 1024 ** 3, null, 3],
    ['ultra', 'ウルトラ', '9,800 円', '2.0 TiB', '3 回（上限なし）', 2 * 1024 ** 4, null, 3],
  ] as const)('shows %s plan values from the contract', async (plan, name, price, quota, syncUsage, quotaBytes, monthlySyncLimit, syncsUsedThisMonth) => {
    const { service } = makeService();
    const current = await service.getAccount();
    const account: AccountInfo = {
      ...current,
      plan,
      usage: { ...current.usage, quotaBytes },
      limits: { monthlySyncLimit, syncsUsedThisMonth, aiAddon: false, llmEnabled: false },
    };
    const planService = { ...service, getAccount: vi.fn(async () => account) } as VaultService;
    const harness = makeHarness(planService);

    await expect(runCli(['whoami'], harness)).resolves.toBe(0);
    expect(harness.stdout).toContain(`プラン: ${name}`);
    expect(harness.stdout).toContain(`月額: ${price}`);
    expect(harness.stdout).toContain(`容量: ${quota}`);
    expect(harness.stdout).toContain(`今月の同期: ${syncUsage}`);
    expect(harness.stdout).toContain(`AI 分類オプション: 未契約（月 ¥${AI_ADDON_PRICE_JPY}・税込）`);
  });

  it('logs out through the service', async () => {
    const { service, methods } = makeService();
    const harness = makeHarness(service);
    await expect(runCli(['logout'], harness)).resolves.toBe(0);
    expect(methods.signOut).toHaveBeenCalledOnce();
    expect(harness.stdout).toContain('ログアウトしました');
  });

  it('prints plan summary and full PlanReport JSON', async () => {
    const harness = makeHarness();
    await expect(runCli(['plan'], harness)).resolves.toBe(0);
    expect(harness.stdout).toContain('保存する: 1 件');
    expect(harness.stdout).toContain('heuristic: 1 件');
    const jsonHarness = makeHarness();
    await expect(runCli(['plan', '--json'], jsonHarness)).resolves.toBe(0);
    expect(JSON.parse(jsonHarness.stdout)).toEqual(planReport);
  });

  it('passes the abort signal to plan and returns 130 with the standard cancellation message', async () => {
    const controller = new AbortController();
    const plan = vi.fn(async (opts?: { signal?: AbortSignal }) => {
      expect(opts?.signal).toBe(controller.signal);
      expect(opts?.signal?.aborted).toBe(true);
      throw new VaultServiceError('cancelled', 'safe');
    });
    const service = makeService({ plan: plan as VaultService['plan'] }).service;
    const harness = makeHarness(service);
    controller.abort();

    await expect(runCli(['plan'], { ...harness, abortSignal: controller.signal })).resolves.toBe(130);
    expect(plan).toHaveBeenCalledOnce();
    expect(harness.stderr).toContain('処理を中断しました');
  });

  it('passes an AbortSignal to backup and emits progress on stderr', async () => {
    const controller = new AbortController();
    const backup = vi.fn(async (opts?: { signal?: AbortSignal; onProgress?: (event: { phase: 'upload'; done: number; total: number }) => void }) => {
      expect(opts?.signal).toBe(controller.signal);
      opts?.onProgress?.({ phase: 'upload', done: 1, total: 1 });
      return backupResult;
    });
    const service = makeService({ backup: backup as VaultService['backup'] }).service;
    const harness = makeHarness(service);
    await expect(runCli(['backup'], { ...harness, abortSignal: controller.signal })).resolves.toBe(0);
    expect(harness.stderr).toContain('アップロード 1/1');
    expect(harness.stdout).toContain('バックアップ完了: 1 件');
  });

  it('returns 130 when backup is cancelled', async () => {
    const service = makeService({ backup: vi.fn(async () => { throw new VaultServiceError('cancelled', 'safe'); }) }).service;
    const harness = makeHarness(service);
    await expect(runCli(['backup'], harness)).resolves.toBe(130);
    expect(harness.stderr).toContain('処理を中断しました');
  });

  it('converts relative restore dates and normalizes the path prefix', async () => {
    const { service, methods } = makeService();
    const harness = makeHarness(service);
    await expect(runCli(['restore', 'D:\\restored', '--as-of', '3d', '--prefix', 'save\\game'], {
      ...harness,
      now: () => new Date('2026-12-10T12:00:00.000Z'),
    })).resolves.toBe(0);
    expect(methods.restore).toHaveBeenCalledWith(
      { destDir: 'D:\\restored', asOf: '2026-12-07T12:00:00.000Z', pathPrefix: 'save/game' },
      expect.objectContaining({ signal: undefined }),
    );
  });

  it('reports restore errors and skipped files with exit code 1', async () => {
    const restore = vi.fn(async () => ({
      restored: 1,
      errors: [{ path: 'save/a.dat', error: 'unavailable' }],
      skipped: [{ path: 'save/b.dat', reason: 'not in backup' }],
    }));
    const service = makeService({ restore }).service;
    const harness = makeHarness(service);
    await expect(runCli(['restore', 'dest'], harness)).resolves.toBe(1);
    expect(harness.stdout).toContain('スキップ: save/b.dat');
    expect(harness.stdout).toContain('失敗: save/a.dat');
  });

  it('signals an incomplete restore when an existing file was protected from overwrite', async () => {
    const restore = vi.fn(async () => ({
      restored: 1,
      errors: [],
      skipped: [{ path: 'save/existing.dat', reason: 'conflict' }],
    }));
    const service = makeService({ restore }).service;
    const harness = makeHarness(service);
    await expect(runCli(['restore', 'dest'], harness)).resolves.toBe(1);
    expect(harness.stdout).toContain('復元: 1 件');
    expect(harness.stdout).toContain('未復元: save/existing.dat');
    expect(harness.stdout).toContain('上書きしていません');

    const jsonHarness = makeHarness(service);
    await expect(runCli(['restore', 'dest', '--json'], jsonHarness)).resolves.toBe(1);
    expect(JSON.parse(jsonHarness.stdout)).toEqual({
      restored: 1,
      errors: [],
      skipped: [{ path: 'save/existing.dat', reason: 'conflict' }],
    });
  });

  it('keeps a historical restore successful when a file did not exist at that time', async () => {
    const restore = vi.fn(async () => ({
      restored: 1,
      errors: [],
      skipped: [{ path: 'save/later.dat', reason: 'before-history' }],
    }));
    const harness = makeHarness(makeService({ restore }).service);
    await expect(runCli(['restore', 'dest', '--as-of', '3d'], harness)).resolves.toBe(0);
    expect(harness.stdout).toContain('スキップ: save/later.dat');
  });

  it('reports a partially completed restore cancellation and returns exit code 130', async () => {
    const service = makeService({ restore: vi.fn(async () => ({ restored: 2, errors: [], skipped: [], cancelled: true })) }).service;
    const harness = makeHarness(service);
    await expect(runCli(['restore', 'dest'], harness)).resolves.toBe(130);
    expect(harness.stdout).toContain('復元を中断しました（2 件を復元済み）');

    const jsonHarness = makeHarness(service);
    await expect(runCli(['restore', 'dest', '--json'], jsonHarness)).resolves.toBe(130);
    expect(JSON.parse(jsonHarness.stdout)).toMatchObject({ restored: 2, cancelled: true });
  });

  it('supports config get, retention, roots and glob add/remove', async () => {
    const { service, methods } = makeService();
    const first = makeHarness(service);
    await expect(runCli(['config', 'set', 'exclude', 'add', '**/cache/**'], first)).resolves.toBe(0);
    expect(methods.updateConfig).toHaveBeenCalledWith({ exclude: ['**/cache/**'] });
    const second = makeHarness(service);
    await expect(runCli(['config', 'set', 'exclude', '--remove', '**/cache/**'], second)).resolves.toBe(0);
    expect(methods.updateConfig).toHaveBeenLastCalledWith({ exclude: [] });
    const third = makeHarness(service);
    await expect(runCli(['config', 'set', 'retention', '7'], third)).resolves.toBe(0);
    expect(methods.updateConfig).toHaveBeenLastCalledWith({ retentionDays: 7 });
    const root = makeHarness(service);
    await expect(runCli(['config', 'set', 'roots', process.cwd()], root)).resolves.toBe(0);
    expect(methods.updateConfig).toHaveBeenLastCalledWith({ roots: [process.cwd()] });
  });

  it.each([
    ['--api-url', ['--api-url', 'https://new.example.test', '--json', 'status'], undefined],
    ['R2VAULT_API_URL', ['--json', 'status'], 'https://new.example.test'],
  ] as const)('applies explicit API URL overrides from %s to existing config and clears only the session', async (_source, argv, apiUrlOverride) => {
    let signedIn = true;
    const sequence: string[] = [];
    const session = { userId: 'user-1', email: 'person@example.test' };
    const getSession = vi.fn(async () => signedIn ? session : null);
    const { service: baseService, methods } = makeService({
      getSession,
      signOut: vi.fn(async () => {
        sequence.push('signOut');
        signedIn = false;
      }),
    });
    const updateConfig = vi.fn(async (patch: Partial<VaultConfig>) => {
      sequence.push('updateConfig');
      return methods.updateConfig(patch);
    });
    const service = { ...baseService, updateConfig } as VaultService;
    const harness = makeHarness(service);

    await expect(runCli([...argv], { ...harness, apiUrlOverride, allowApiUrlOverride: true })).resolves.toBe(0);

    expect(await service.getConfig()).toMatchObject({ apiUrl: 'https://new.example.test' });
    expect(getSession).toHaveBeenCalledOnce();
    expect(await service.getSession()).toBeNull();
    expect(getSession).toHaveBeenCalledTimes(2);
    expect(await service.hasKey()).toBe(true);
    expect(sequence).toEqual(['signOut', 'updateConfig']);
    expect(updateConfig).toHaveBeenCalledWith({ apiUrl: 'https://new.example.test' });
    expect(harness.stderr).toBe('API URL を切り替えました。\n');
    expect(() => JSON.parse(harness.stdout)).not.toThrow();
  });

  it('rejects URL flags and config writes and ignores the environment override outside development', async () => {
    const { service, methods } = makeService();
    const harness = makeHarness(service);
    const deps = { ...harness, apiUrlOverride: 'https://new.example.test' };
    await expect(runCli(['--api-url', 'https://new.example.test', 'status'], deps)).resolves.toBe(2);
    await expect(runCli(['config', 'set', 'api-url', 'https://new.example.test'], deps)).resolves.toBe(2);
    await expect(runCli(['config', 'get', 'api-url'], deps)).resolves.toBe(0);
    expect(harness.stdout).toContain(defaultConfig.apiUrl);
    expect(methods.signOut).not.toHaveBeenCalled();
    expect(methods.updateConfig).not.toHaveBeenCalled();
  });

  it.each([
    ['restore destination is required', ['restore']],
    ['restore date must be valid', ['restore', 'out', '--as-of', 'yesterday']],
    ['config values must be valid', ['config', 'set', 'retention', '30']],
    ['billing plan must be known', ['billing', 'checkout', 'unknown']],
    ['basic checkout is retired', ['billing', 'checkout', 'basic']],
    ['free checkout bypasses Stripe', ['billing', 'checkout', 'free']],
    ['free cannot add AI at checkout', ['billing', 'checkout', 'free', '--ai']],
    ['AI state is required', ['billing', 'ai']],
    ['AI state is on or off', ['billing', 'ai', 'true']],
    ['AI state is unambiguous', ['billing', 'ai', 'on', 'off']],
    ['--open is not valid for AI changes', ['billing', 'ai', 'on', '--open']],
    ['--ai is not valid for AI changes', ['billing', 'ai', 'off', '--ai']],
    ['--ai is not valid for the portal', ['billing', 'portal', '--ai']],
    ['--ai is not valid for other commands', ['backup', '--ai']],
    ['account subcommand must be known', ['account', 'remove']],
    ['commands reject extra positionals', ['status', 'extra']],
    ['commands reject unknown options', ['restore', 'out', '--unknown']],
  ] as const)('validates %s before applying an API URL override', async (_case, commandArgs) => {
    const { service, methods } = makeService();
    const harness = makeHarness(service);

    await expect(runCli(['--api-url', 'https://new.example.test', ...commandArgs], { ...harness, allowApiUrlOverride: true })).resolves.toBe(2);

    expect(methods.getConfig).not.toHaveBeenCalled();
    expect(methods.signOut).not.toHaveBeenCalled();
    expect(methods.updateConfig).not.toHaveBeenCalled();
    expect(methods.getBillingUrl).not.toHaveBeenCalled();
    expect(methods.setAiAddon).not.toHaveBeenCalled();
  });

  it('leaves an existing API URL and session unchanged when no override was explicit', async () => {
    const { service, methods } = makeService();
    const harness = makeHarness(service);

    await expect(runCli(['--json', 'status'], harness)).resolves.toBe(0);

    expect(methods.getConfig).not.toHaveBeenCalled();
    expect(methods.getSession).toHaveBeenCalledOnce();
    expect(methods.signOut).not.toHaveBeenCalled();
    expect(methods.updateConfig).not.toHaveBeenCalled();
    expect(harness.stderr).toBe('');
  });

  it('lists config values as JSON', async () => {
    const harness = makeHarness();
    await expect(runCli(['config', 'get', 'include', '--json'], harness)).resolves.toBe(0);
    expect(JSON.parse(harness.stdout)).toEqual({ key: 'include', value: [] });
  });

  it('requires email confirmation even with --yes before account deletion', async () => {
    const { service, methods } = makeService();
    const harness = makeHarness(service, ['private-pass', 'person@example.test']);
    await expect(runCli(['account', 'delete', '--yes'], harness)).resolves.toBe(0);
    expect(methods.deleteAccount).toHaveBeenCalledWith('private-pass');
    expect(harness.prompts).toContain('パスワードで再認証: ');
    expect(harness.prompter.confirm).not.toHaveBeenCalled();
  });

  it('does not delete the account when the email confirmation does not match', async () => {
    const { service, methods } = makeService();
    const harness = makeHarness(service, ['private-pass', 'another@example.test']);
    await expect(runCli(['account', 'delete', '--yes'], harness)).resolves.toBe(2);
    expect(methods.deleteAccount).not.toHaveBeenCalled();
  });

  it('returns billing URLs and opens only HTTPS links on explicit request', async () => {
    const openExternal = vi.fn(async () => undefined);
    const harness = makeHarness();
    await expect(runCli(['billing', 'checkout', 'plus', '--open'], { ...harness, openExternal })).resolves.toBe(0);
    expect(openExternal).toHaveBeenCalledWith('https://billing.example.test/session');
    const insecureService = makeService({ getBillingUrl: vi.fn(async () => 'http://billing.example.test/session') }).service;
    const insecureHarness = makeHarness(insecureService);
    await expect(runCli(['billing', 'portal', '--open'], { ...insecureHarness, openExternal })).resolves.toBe(2);
    expect(openExternal).toHaveBeenCalledTimes(1);
  });

  it('returns the billing portal URL without opening a browser by default', async () => {
    const { service, methods } = makeService();
    const harness = makeHarness(service);
    await expect(runCli(['billing', 'portal', '--json'], harness)).resolves.toBe(0);
    expect(methods.getBillingUrl).toHaveBeenCalledWith('portal', undefined);
    expect(JSON.parse(harness.stdout)).toEqual({ url: 'https://billing.example.test/session' });
  });

  it.each(['plus', 'pro', 'ultra'])('includes AI in %s checkout only when requested', async (plan) => {
    const { service, methods } = makeService();
    const openExternal = vi.fn(async () => undefined);
    await expect(runCli(['billing', 'checkout', plan], makeHarness(service))).resolves.toBe(0);
    expect(methods.getBillingUrl).toHaveBeenCalledWith('checkout', plan);
    const harness = makeHarness(service);
    await expect(runCli(['billing', 'checkout', plan, '--ai', '--open'], { ...harness, openExternal })).resolves.toBe(0);
    expect(methods.getBillingUrl).toHaveBeenLastCalledWith('checkout', plan, { aiAddon: true });
    expect(openExternal).toHaveBeenCalledWith('https://billing.example.test/session');
    expect(methods.setAiAddon).not.toHaveBeenCalled();
  });

  it.each([
    ['on', true, '契約中'], ['off', false, '未契約'],
  ] as const)('changes AI to %s once and reports the subscription state', async (action, enabled, label) => {
    const { service, methods } = makeService();
    const harness = makeHarness(service);
    await expect(runCli(['billing', 'ai', action], harness)).resolves.toBe(0);
    expect(methods.setAiAddon).toHaveBeenCalledExactlyOnceWith(enabled);
    expect(methods.getBillingUrl).not.toHaveBeenCalled();
    expect(harness.stdout).toContain(`AI 分類オプション: ${label}`);
  });

  it('prints only the AI change response in JSON mode', async () => {
    const harness = makeHarness();
    await expect(runCli(['billing', 'ai', 'off', '--json'], harness)).resolves.toBe(0);
    expect(JSON.parse(harness.stdout)).toEqual({ aiAddon: false });
    expect(harness.stderr).toBe('');
  });

  it.each([
    ['plan_not_allowed', 4, 'r2vault billing ai on'],
    ['subscription_inactive', 4, 'サブスクリプション'],
    ['network', 5, 'r2vault whoami'],
    ['internal', 1, 'r2vault whoami'],
  ] as const)('does not resend AI changes after %s', async (code, exit, advice) => {
    const setAiAddon = vi.fn(async () => { throw new VaultServiceError(code, 'must not be shown'); });
    const harness = makeHarness(makeService({ setAiAddon }).service);
    await expect(runCli(['billing', 'ai', 'on'], harness)).resolves.toBe(exit);
    expect(setAiAddon).toHaveBeenCalledOnce();
    expect(harness.stdout).toBe('');
    expect(harness.stderr).toContain(advice);
    expect(harness.stderr).not.toContain('must not be shown');
    expect(harness.stderr).not.toContain('再実行');
  });

  it.each([
    ['not_signed_in', 3, 'r2vault login'],
    ['no_key', 3, 'リカバリーフレーズ'],
    ['subscription_inactive', 4, 'billing checkout'],
    ['quota_exceeded', 4, '容量'],
    ['network', 5, 'ネットワーク'],
  ] as const)('maps %s to exit code %i and a next step', async (code, expected, message) => {
    const service = makeService({ plan: vi.fn(async () => { throw new VaultServiceError(code, 'must not be shown'); }) }).service;
    const harness = makeHarness(service);
    await expect(runCli(['plan'], harness)).resolves.toBe(expected);
    expect(harness.stderr).toContain(message);
    expect(harness.stderr).not.toContain('must not be shown');
  });

  it('returns argument exit code 2 for invalid options and invalid as-of dates', async () => {
    const harness = makeHarness();
    await expect(runCli(['plan', '--prefix', 'x'], harness)).resolves.toBe(2);
    const restoreHarness = makeHarness();
    await expect(runCli(['restore', 'out', '--as-of', 'yesterday'], restoreHarness)).resolves.toBe(2);
    const noServiceHarness = makeHarness(undefined);
    await expect(runCli(['unrecognized-command'], noServiceHarness)).resolves.toBe(2);
  });

  it('prints the last backup status', async () => {
    const harness = makeHarness();
    await expect(runCli(['status'], harness)).resolves.toBe(0);
    expect(harness.stdout).toContain('最後のバックアップ');
    expect(harness.stdout).toContain('2026-12-12');
    expect(harness.stdout).toContain('プラン: プラス');
    expect(harness.stdout).toContain('月額: 500 円');
    expect(harness.stdout).toContain('容量: 100.0 GiB');
    expect(harness.stdout).toContain('今月の同期: 3 回（上限なし）');
    expect(harness.stdout).toContain(`AI 分類オプション: 未契約（月 ¥${AI_ADDON_PRICE_JPY}・税込）`);
  });

  it.each(['getSession', 'getAccount'] as const)('prints local status when %s fails offline', async (method) => {
    const offline = vi.fn(async () => { throw new VaultServiceError('network', 'offline'); });
    const { service } = makeService({ [method]: offline });
    const human = makeHarness(service);
    await expect(runCli(['status'], human)).resolves.toBe(0);
    expect(human.stdout).toContain('最後のバックアップ');
    expect(human.stdout).toContain('2026-12-12');
    expect(human.stderr).toBe('');

    const json = makeHarness(service);
    await expect(runCli(['--json', 'status'], json)).resolves.toBe(0);
    expect(JSON.parse(json.stdout)).toEqual(status);
    expect(offline).toHaveBeenCalledTimes(2);
  });

  it('accepts Ultra checkout and shows the new paid plan list in help', async () => {
    const harness = makeHarness();
    await expect(runCli(['billing', 'checkout', 'ultra'], harness)).resolves.toBe(0);
    expect(harness.service?.getBillingUrl).toHaveBeenCalledWith('checkout', 'ultra');

    const helpHarness = makeHarness();
    await expect(runCli(['--help'], helpHarness)).resolves.toBe(0);
    expect(helpHarness.stdout).toContain('billing checkout <plus|pro|ultra> [--ai]');
    expect(helpHarness.stdout).toContain('billing ai on|off');
    expect(helpHarness.stdout).toContain(`AI 分類は別オプション（月 ¥${AI_ADDON_PRICE_JPY}、Plus 以上で追加可）。`);
  });

  it.each(['basic', 'free'])('prints checkout usage when %s is not a paid plan', async (plan) => {
    const harness = makeHarness();
    await expect(runCli(['billing', 'checkout', plan], harness)).resolves.toBe(2);
    expect(harness.stderr).toContain('r2vault billing checkout <plus|pro|ultra>');
  });

  it.each([
    ['sync_limit_exceeded', 4, 'Free は月1回まで。プランを上げるか来月まで待ってください。 r2vault billing checkout plus'],
    ['plan_not_allowed', 4, `AI 分類は別オプション（月 ¥${AI_ADDON_PRICE_JPY}、Plus 以上で追加可）。`],
  ] as const)('maps %s to the plan guidance and exit code %i', async (code, expected, message) => {
    const service = makeService({ plan: vi.fn(async () => { throw new VaultServiceError(code, 'must not be shown'); }) }).service;
    const harness = makeHarness(service);
    await expect(runCli(['plan'], harness)).resolves.toBe(expected);
    expect(harness.stderr).toContain(message);
    expect(harness.stderr).not.toContain('must not be shown');
  });
});

describe('CLI disk destination', () => {
  const diskPath = resolve('external backup');

  it('sets disk and cloud, shows the disk warning, and reads status without an account request', async () => {
    const disk = { kind: 'disk', path: diskPath, connected: true, freeBytes: 10 * 1024 ** 3, sameVolume: true } as const;
    const getStatus = vi.fn(async (): Promise<RunStatus> => ({ running: null, destination: disk }));
    const { service, methods } = makeService({ getStatus });
    const harness = makeHarness(service);
    await expect(runCli(['config', 'set', 'destination', 'disk', diskPath], harness)).resolves.toBe(0);
    expect(methods.updateConfig).toHaveBeenCalledWith({ destination: { kind: 'disk', path: diskPath } });
    expect(harness.stdout).toContain('同じディスク');
    const json = makeHarness(service);
    await expect(runCli(['status', '--json'], json)).resolves.toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({ destination: disk });
    expect(methods.getSession).not.toHaveBeenCalled();
    getStatus.mockResolvedValue({ running: null, destination: { kind: 'cloud' } });
    await expect(runCli(['config', 'set', 'destination', 'cloud'], harness)).resolves.toBe(0);
    expect(methods.updateConfig).toHaveBeenLastCalledWith({ destination: { kind: 'cloud' } });
    await expect(runCli(['config', 'set', 'destination', 'disk', 'relative'], harness)).resolves.toBe(2);
  });

  it('reads an explicitly selected disk for restore and versions', async () => {
    const { service, methods } = makeService();
    const harness = makeHarness(service);
    await expect(runCli(['versions', '--disk-path', diskPath, '--json'], harness)).resolves.toBe(0);
    expect(methods.listVersions).toHaveBeenCalledWith(diskPath);
    const destDir = resolve('restored files');
    await expect(runCli(['restore', destDir, '--disk-path', diskPath], harness)).resolves.toBe(0);
    expect(methods.restore).toHaveBeenCalledWith({ destDir, diskPath }, expect.any(Object));
  });

  it('lists registered disks and passes a vault selection through without a session', async () => {
    const vaultId = '01020304-1020-3040-5060-010203040506';
    const disk = { path: diskPath, vaultId, account: 'vault@example.invalid', connected: true, hasKey: true };
    const { service, methods } = makeService({ listDiskVaults: vi.fn(async () => [disk]) });
    const list = makeHarness(service);
    await expect(runCli(['disk-vaults', '--json'], list)).resolves.toBe(0);
    expect(JSON.parse(list.stdout)).toEqual([disk]);
    const harness = makeHarness(service);
    const options = ['--disk-path', diskPath, '--vault-id', vaultId];
    await expect(runCli(['versions', ...options], harness)).resolves.toBe(0);
    expect(methods.listVersions).toHaveBeenCalledWith(diskPath, vaultId);
    const destDir = resolve('restored files');
    await expect(runCli(['restore', destDir, ...options], harness)).resolves.toBe(0);
    expect(methods.restore).toHaveBeenCalledWith({ destDir, diskPath, vaultId }, expect.any(Object));
    await expect(runCli(['versions', '--vault-id', vaultId], harness)).resolves.toBe(2);
    expect(methods.getSession).not.toHaveBeenCalled();
  });

  it.each([
    [new VaultServiceError('destination_full', ''), 4, '1 GiB'],
    [new VaultServiceError('destination_unavailable', ''), 6, '選んだディスク'],
    [new DiskPlanNotAllowedError(), 4, 'Plus・Pro・Ultra'],
  ] as const)('reports %j with the disk exit code %i', async (error, exitCode, message) => {
    const harness = makeHarness(makeService({ backup: vi.fn().mockRejectedValue(error) }).service);
    await expect(runCli(['backup', '--json'], harness)).resolves.toBe(exitCode);
    expect(JSON.parse(harness.stderr)).toMatchObject({ error: { code: error.code } });
    expect(harness.stderr).toContain(message);
  });
});

describe('CLI platform defaults', () => {
  it('uses APPDATA on Windows and Application Support on macOS', () => {
    expect(getDefaultDataDir('win32', { APPDATA: 'C:\\Users\\test\\AppData\\Roaming' }, 'C:\\Users\\test')).toBe('C:\\Users\\test\\AppData\\Roaming\\r2-vault');
    expect(getDefaultDataDir('darwin', {}, '/Users/test')).toBe('/Users/test/Library/Application Support/r2-vault');
    expect(resolveDataDir({ apiUrl: undefined, dataDir: undefined, json: false, yes: false, help: false, version: false, verbose: false, open: false, ai: false, remove: false }, { R2VAULT_HOME: 'D:\\vault' }, 'win32', 'C:\\Users\\test')).toBe('D:\\vault');
  });
});
