// 実サーバー（wrangler dev など）に対する通しの確認。環境変数 R2VAULT_LIVE_URL が無ければ丸ごとスキップ。
// 前提: LIVE_EMAIL のアカウントが登録済みで、容量のあるプラン（active）になっていること。
// 復元は R2 の署名URLを使うため、R2 API トークンが設定された実環境でのみ R2VAULT_LIVE_RESTORE=1 で検証する。
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createVaultService, type SecretStore } from '../src/index.js';

const url = process.env.R2VAULT_LIVE_URL;
const email = process.env.R2VAULT_LIVE_EMAIL ?? '';
const password = process.env.R2VAULT_LIVE_PASSWORD ?? '';

function memorySecrets(): SecretStore {
  const map = new Map<string, Uint8Array>();
  return {
    get: async (n) => map.get(n) ?? null,
    set: async (n, v) => { map.set(n, v); },
    delete: async (n) => { map.delete(n); },
  };
}

// サーバーはパートURLを常に https で組み立てる。ローカル開発（http）でだけ、宛先が loopback のとき http に戻す。
const liveFetch: typeof fetch = (input, init) => {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const fixed = /^https:\/\/(127\.0\.0\.1|localhost)(:|\/)/.test(raw) && url?.startsWith('http://') ? raw.replace(/^https:/, 'http:') : raw;
  return fetch(fixed, init);
};

describe.skipIf(!url)('live: sign in → key → plan → backup', () => {
  it('backs up a small tree including a multipart-sized file', { timeout: 300_000 }, async () => {
    // OS の一時フォルダー配下は「再生成できる場所」として正しく除外されるため、テスト用ファイルはホーム直下に作る
    const work = await mkdtemp(path.join(os.homedir(), 'r2vault-live-'));
    const src = path.join(work, 'src');
    await mkdir(path.join(src, 'docs'), { recursive: true });
    await writeFile(path.join(src, 'docs', 'notes.txt'), 'hello r2-vault\n'.repeat(100));
    await writeFile(path.join(src, 'docs', 'photo.jpg'), randomBytes(2 * 1024 * 1024));
    const big = randomBytes(70 * 1024 * 1024);
    await writeFile(path.join(src, 'docs', 'big-archive.bin'), big);
    try {
      const svc = createVaultService({
        dataDir: path.join(work, 'data'),
        secrets: memorySecrets(),
        defaultApiUrl: url,
        homeDir: work,
        platform: process.platform === 'darwin' ? 'darwin' : 'win32',
        fetch: liveFetch,
      });
      await svc.signIn({ email, password });
      expect(await svc.hasKey()).toBe(false);
      const { recoveryPhrase } = await svc.beginKeySetup();
      await svc.confirmRecoveryPhrase(recoveryPhrase);
      expect(await svc.hasKey()).toBe(true);
      await svc.updateConfig({ roots: [src] });

      const plan = await svc.plan();
      if (process.env.R2VAULT_LIVE_DEBUG) console.log(JSON.stringify({ summary: plan.summary, skip: plan.topSkipReasons, items: plan.items.map((i) => [path.basename(i.path), i.action]) }));
      expect(plan.summary.uploadFiles).toBeGreaterThanOrEqual(3);
      expect((await svc.getStatus()).running).toBeNull();

      const result = await svc.backup();
      expect(result.failed).toEqual([]);
      expect(result.uploaded).toBeGreaterThanOrEqual(3);
      const account = await svc.getAccount();
      expect(account.usage.bytesUsed).toBeGreaterThan(big.byteLength);

      if (process.env.R2VAULT_LIVE_RESTORE === '1') {
        const dest = path.join(work, 'restored');
        await mkdir(dest);
        const restored = await svc.restore({ destDir: dest });
        expect(restored.errors).toEqual([]);
        expect(restored.restored).toBeGreaterThanOrEqual(3);
        const sum = (b: Buffer) => createHash('sha256').update(b).digest('hex');
        const found = path.join(dest, ...src.replace(/^[A-Za-z]:/, (m) => m[0]).split(/[\\/]+/).filter(Boolean), 'docs', 'big-archive.bin');
        expect(sum(await readFile(found))).toBe(sum(big));
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });
});
