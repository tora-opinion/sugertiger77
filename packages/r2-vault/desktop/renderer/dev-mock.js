/* 開発用モック。Electron の preload が window.r2vault を公開している本番では何もしない。
   ブラウザで画面だけ確認するための偽サービス（実際のバックアップには繋がらない）。 */
(() => {
  'use strict';
  if (window.r2vault) return;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let listeners = [];
  const emit = (ev) => listeners.forEach((l) => l(ev));
  let session = null;
  let hasKey = false;
  let pending = null;
  let running = null;
  let cancelled = false;
  let last = null;
  let usedBytes = 12.4 * 1024 ** 3;
  let aiOn = new URLSearchParams(location.search).get('ai') === '1';
  let config = { apiUrl: 'https://example.invalid', retentionDays: 0, roots: 'all', exclude: [], include: [], schedule: { mode: 'daily', time: '03:00' }, destination: { kind: 'cloud' } };
  // ?disk=1 で手元のディスクに保存中、?disk=same で同じディスク、?disk=gone でディスクが見つからない状態
  const diskQ = new URLSearchParams(location.search).get('disk');
  if (diskQ) config.destination = { kind: 'disk', path: 'E:\\r2-vault-backup' };
  const mockPlan = () => { const q = new URLSearchParams(location.search).get('plan'); return ['free', 'plus', 'pro', 'ultra'].includes(q) ? q : 'pro'; };
  const destStatus = () => config.destination.kind === 'cloud' ? { kind: 'cloud' }
    : { kind: 'disk', path: config.destination.path, connected: diskQ !== 'gone', freeBytes: diskQ === 'gone' ? null : 812.6 * 1024 ** 3, sameVolume: diskQ === 'same' };
  const words = 'abandon ability able about above absent absorb abstract absurd abuse access accident account accuse achieve acid acoustic acquire across act action actor actress actual'.split(' ');
  const err = (code, message) => Object.assign(new Error(message), { code });
  const status = () => ({ running, destination: destStatus(), ...(last ? { lastBackup: last } : {}), ...(config.schedule.mode !== 'off' ? { nextRunAt: new Date(Date.now() + 6 * 3600e3).toISOString() } : {}) });
  async function simulate(operation, steps) {
    if (running) throw err('busy', 'already running');
    running = operation; cancelled = false; emit({ type: 'status', status: status() });
    try {
      for (let i = 0; i <= steps; i++) {
        if (cancelled) throw err('cancelled', 'cancelled');
        const phase = i < steps * 0.2 ? 'scan' : i < steps * 0.4 ? 'classify' : 'upload';
        emit({ type: 'progress', operation, progress: { phase, done: i, total: steps, path: `C:\\Users\\~\\Documents\\project-${i}\\notes.txt` } });
        await wait(120);
      }
    } finally { running = null; emit({ type: 'status', status: status() }); }
  }
  window.r2vault = {
    getConfig: async () => structuredClone(config),
    updateConfig: async (p) => {
      if (p.destination && p.destination.kind === 'disk' && mockPlan() === 'free') throw err('plan_not_allowed', 'ディスクへのバックアップには、有効な Plus・Pro・Ultra の確認が必要です。');
      await wait(200); config = { ...config, ...p }; return structuredClone(config);
    },
    getSession: async () => session,
    hasKey: async () => hasKey,
    signUp: async ({ email }) => { await wait(300); session = { userId: 'u1', email }; return session; },
    signIn: async ({ email, password }) => { await wait(300); if (password === 'wrong') throw err('bad_credentials', 'bad'); session = { userId: 'u1', email }; hasKey = localStorage.getItem('mockKey') === '1'; return session; },
    signOut: async () => { session = null; },
    beginKeySetup: async () => { pending = Array.from({ length: 24 }, (_, i) => words[i % words.length]).join(' '); return { recoveryPhrase: pending }; },
    confirmRecoveryPhrase: async (p) => { if (p.trim().split(/\s+/).join(' ') !== pending) throw err('invalid_input', 'フレーズが一致しません。もう一度確認してください。'); hasKey = true; localStorage.setItem('mockKey', '1'); },
    restoreKeyFromPhrase: async (p) => { if (p.trim().split(/\s+/).length !== 24) throw err('invalid_input', '24個の英単語を入力してください。'); hasKey = true; localStorage.setItem('mockKey', '1'); },
    // ?ai=1 で AI オプション契約中の状態から始める
    // ?plan=free|plus|pro|ultra で表示プランを切り替え、&syncs=1 で Free の今月同期を使い切った状態、&portal=1 で Free でも管理ポータルが使える状態にできる
    // &ops=full で今月のアップロード回数を使い切った状態にできる
    getAccount: async () => {
      const q = new URLSearchParams(location.search);
      const plan = ['free', 'plus', 'pro', 'ultra'].includes(q.get('plan')) ? q.get('plan') : 'pro';
      const G = 1024 ** 3;
      const quota = { free: 5 * G, plus: 100 * G, pro: 500 * G, ultra: 2048 * G }[plan];
      const opsLimit = { free: 20000, plus: 150000, pro: 600000, ultra: 3000000 }[plan];
      const now = new Date();
      const resetsAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
      const uploadOps = { used: q.get('ops') === 'full' ? opsLimit : 1240, limit: opsLimit, resetsAt };
      // ?mops=full でバックアップ回数（マニフェスト枠）を使い切った状態、?mops=near で8割を超えた状態
      const manifestUploadOps = { used: { full: 10000, near: 8400 }[q.get('mops')] ?? 312, limit: 10000, resetsAt };
      return { userId: 'u1', email: session.email, plan, subscriptionStatus: 'active', uploadOps, manifestUploadOps, usage: { bytesUsed: Math.min(usedBytes, quota), quotaBytes: quota },
        limits: { monthlySyncLimit: plan === 'free' ? 1 : null, syncsUsedThisMonth: Number(q.get('syncs') || 0), aiAddon: plan !== 'free' && aiOn, llmEnabled: plan !== 'free' && aiOn }, billing: { portalAvailable: q.get('portal') === '1' || plan !== 'free' } };
    },
    setAiAddon: async (enabled) => { await new Promise((r) => setTimeout(r, 300)); aiOn = !!enabled; return { aiAddon: aiOn }; },
    getBillingUrl: async () => 'https://example.invalid/pay',
    deleteAccount: async () => { session = null; hasKey = false; localStorage.removeItem('mockKey'); },
    plan: async () => { await simulate('plan', 15); return {
      items: [], summary: { scannedFiles: 184203, verdicts: { keep: 31842, skip: 150310, review: 2051 }, uploadFiles: 412, uploadBytes: 1.8 * 1024 ** 3, unchangedFiles: 31430, markMissingFiles: 3, deleteExpiredFiles: 0 },
      topSkipReasons: [{ reason: 'heuristic', count: 121004 }, { reason: 'rule-db', count: 22310 }, { reason: 'llm', count: 6996 }],
      largestReview: [{ path: 'D:\\Videos\\capture\\raw-2024-11.mkv', size: 9.2 * 1024 ** 3 }, { path: 'C:\\Users\\~\\AppData\\Local\\Unknown\\cache.db', size: 640 * 1024 ** 2 }, { path: 'D:\\old\\backup.zip', size: 310 * 1024 ** 2 }] }; },
    backup: async () => { await simulate('backup', 30); usedBytes += 1.8 * 1024 ** 3; const opsFull = new URLSearchParams(location.search).get('ops') === 'full'; last = { startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), uploaded: 412, failed: [{ path: 'C:\\Users\\~\\Documents\\locked.docx', error: '別のプログラムが使用中です' }], retainedVersionBytes: 0, warnings: opsFull ? ['今月のアップロード回数の上限に達しました。残りのファイルは来月のバックアップで保存します。（持ち越し 37 件）'] : [], ...(opsFull ? { deferredUploads: 37 } : {}) }; emit({ type: 'backup-finished', result: last, trigger: 'manual' }); return last; },
    restore: async () => { await simulate('restore', 12); return { restored: 1280, errors: [], skipped: [{ path: 'C:\\Users\\~\\Documents\\a.txt', reason: 'conflict' }] }; },
    getStatus: async () => status(),
    // ?vaults=1 でこの端末に登録済みの保管庫がある状態（ログイン画面から取り出せる）
    listDiskVaults: async () => (new URLSearchParams(location.search).get('vaults') ? [
      { path: 'E:\\r2-vault-backup', vaultId: 'v1', account: 'preview@example.test', connected: true, hasKey: true },
      { path: 'F:\\old-backup', vaultId: 'v2', account: 'old@example.test', connected: false, hasKey: true },
    ] : []),
    listVersions: async () => [],
    cancel: async () => { cancelled = true; },
    onEvent: (l) => { listeners.push(l); return () => { listeners = listeners.filter((x) => x !== l); }; },
    pickDirectory: async () => (location.hash.includes('settings') ? 'E:\\r2-vault-backup' : 'D:\\restore'),
    openExternal: async () => undefined,
    getAppInfo: async () => ({ version: '0.1.0-dev', platform: 'win32', launchAtLogin: false, knownFolders: [
      { id: 'documents', path: 'C:\\Users\\~\\Documents' }, { id: 'pictures', path: 'C:\\Users\\~\\Pictures' },
      { id: 'desktop', path: 'C:\\Users\\~\\Desktop' }, { id: 'videos', path: 'C:\\Users\\~\\Videos' }, { id: 'music', path: 'C:\\Users\\~\\Music' },
    ] }),
    setLaunchAtLogin: async () => undefined,
  };
})();
