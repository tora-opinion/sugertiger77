import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { FileEntry, LlmClassifyRequest, LlmClassifyResponse } from 'r2-vault-contracts';
import { describe, expect, it, vi } from 'vitest';
import { createClassifier, globMatch } from '../../src/classify/index.js';

function entry(path: string, size = 7): FileEntry {
  return { path, size, mtimeMs: 1, isSymlink: false };
}

describe('classifier', () => {
  it('applies user include before exclude and matches platform-neutral globs', async () => {
    const classifier = createClassifier({
      platform: 'win32',
      homeDir: 'C:\\Users\\me',
      userRules: {
        include: ['C:\\Users\\*\\Downloads\\keep?.pdf'],
        exclude: ['**\\Downloads\\*.pdf'],
      },
    });
    const results = await classifier.classify([
      entry('C:\\Users\\me\\Downloads\\keep1.pdf'),
      entry('C:\\Users\\me\\Downloads\\other.pdf'),
    ]);
    expect(results.map((result) => [result.verdict, result.reason])).toEqual([
      ['keep', 'user-rule'], ['skip', 'user-rule'],
    ]);
    expect(globMatch('/Users/me/Documents/a.txt', '/Users/**/Documents/*.txt', 'darwin')).toBe(true);
  });

  it('keeps secrets as sensitive and recognizes personal folders and common file types', async () => {
    const classifier = createClassifier({ platform: 'win32', homeDir: 'C:\\Users\\me' });
    const results = await classifier.classify([
      entry('C:\\Users\\me\\work\\.env.production'),
      entry('D:\\keys\\client.p12'),
      entry('C:\\Users\\me\\Desktop\\extensionless'),
      entry('D:\\photo-library\\image.heic'),
      entry('D:\\backup\\.ssh\\known_hosts'),
      entry('D:\\backup\\.aws\\credentials'),
    ]);
    expect(results.map((result) => result.verdict)).toEqual(['keep', 'keep', 'keep', 'keep', 'keep', 'keep']);
    expect(results[0]?.reason).toBe('secret');
    expect(results[1]?.sensitive).toBe(true);
    expect(results[2]?.reason).toBe('personal-file');
    expect(results[3]?.reason).toBe('personal-file');
    expect(results[4]?.sensitive).toBe(true);
    expect(results[5]?.reason).toBe('secret');
  });

  it('keeps source code in repositories marked by a .git entry and skips generated output', async () => {
    const classifier = createClassifier({ platform: 'win32', homeDir: 'C:\\Users\\me' });
    const results = await classifier.classify([
      entry('D:\\work\\repo\\.git'),
      entry('D:\\work\\repo\\src\\main.ts'),
      entry('D:\\work\\repo\\dist\\bundle.js'),
    ]);
    expect(results[1]?.verdict).toBe('keep');
    expect(results[1]?.reason).toBe('personal-file');
    expect(results[2]?.verdict).toBe('skip');
    expect(results[2]?.reason).toBe('heuristic');

    const macResults = await createClassifier({ platform: 'darwin', homeDir: '/Users/me' }).classify([
      entry('/Volumes/work/repo/.git/config'),
      entry('/Volumes/work/repo/Sources/main.swift'),
    ]);
    expect(macResults[1]).toMatchObject({ verdict: 'keep', reason: 'personal-file' });
  });

  it('does not treat ancestor build directories as generated output inside a repository', async () => {
    const classifier = createClassifier({ platform: 'win32', homeDir: 'C:\\Users\\me' });
    const results = await classifier.classify([
      entry('D:\\dev\\build\\repo\\.git\\HEAD'),
      entry('D:\\dev\\build\\repo\\src\\main.ts'),
      entry('D:\\dev\\build\\repo\\img\\logo.png'),
      entry('D:\\dev\\build\\repo\\dist\\bundle.js'),
    ]);

    expect(results[1]).toMatchObject({ verdict: 'keep', reason: 'personal-file' });
    expect(results[2]).toMatchObject({ verdict: 'keep', reason: 'personal-file' });
    expect(results[3]).toMatchObject({ verdict: 'skip', reason: 'heuristic' });

    const macResults = await createClassifier({ platform: 'darwin', homeDir: '/Users/me' }).classify([
      entry('/Users/me/bin/.git/config'),
      entry('/Users/me/bin/tool.sh'),
    ]);
    expect(macResults[1]).toMatchObject({ verdict: 'keep', reason: 'personal-file' });
  });

  it('reviews ambiguous repository build directories instead of skipping possible hand-written files', async () => {
    const classifier = createClassifier({ platform: 'win32', homeDir: 'C:\\Users\\me' });
    const results = await classifier.classify([
      entry('D:\\work\\repo\\.git\\HEAD'),
      entry('D:\\work\\repo\\bin\\cli.js'),
      entry('D:\\work\\repo\\build\\webpack.config.js'),
      entry('D:\\work\\repo\\build\\icon.png'),
      entry('D:\\work\\repo\\dist\\bundle.js'),
      entry('D:\\work\\repo\\target\\release\\app.bin'),
    ]);

    expect(results[1]).toMatchObject({ verdict: 'review', reason: 'low-confidence' });
    expect(results[2]).toMatchObject({ verdict: 'review', reason: 'low-confidence' });
    expect(results[3]).toMatchObject({ verdict: 'review', reason: 'low-confidence' });
    expect(results[4]).toMatchObject({ verdict: 'skip', reason: 'heuristic' });
    expect(results[5]).toMatchObject({ verdict: 'skip', reason: 'heuristic' });
  });

  it('detects a repository root from the filesystem when no .git entry is in the batch', async () => {
    if (process.platform !== 'win32' && process.platform !== 'darwin') return;
    const platform = process.platform;
    const directory = await mkdtemp(join(process.cwd(), 'test/classify/.repo-fs-'));
    try {
      const repo = join(directory, 'repo');
      await mkdir(join(repo, '.git'), { recursive: true });
      const results = await createClassifier({ platform, homeDir: directory }).classify([
        entry(join(repo, 'src', 'main.ts')),
        entry(join(repo, 'dist', 'bundle.js')),
        entry(join(repo, 'bin', 'cli.js')),
      ]);

      expect(results[0]).toMatchObject({ verdict: 'keep', reason: 'personal-file' });
      expect(results[1]).toMatchObject({ verdict: 'skip', reason: 'heuristic' });
      expect(results[2]).toMatchObject({ verdict: 'review', reason: 'low-confidence' });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps game saves and skips game install bodies, including generic install paths', async () => {
    const winClassifier = createClassifier({ platform: 'win32', homeDir: 'C:\\Users\\me' });
    const windows = await winClassifier.classify([
      entry('D:\\Saved Games\\Example Game\\slot.dat'),
      entry('D:\\Users\\other\\AppData\\LocalLow\\Example Studio\\Example Game\\slot.sav'),
      entry('C:\\Program Files (x86)\\Steam\\steamapps\\common\\Example Game\\readme.pdf'),
      entry('C:\\Users\\me\\Documents\\My Games\\Example Game\\save.sav'),
      entry('C:\\Program Files (x86)\\Steam\\userdata\\123\\456\\remote\\save.dat'),
      entry('C:\\Users\\me\\AppData\\Local\\EpicGamesLauncher\\Saved\\Config\\game.ini'),
    ]);
    expect(windows[0]?.verdict).toBe('keep');
    expect(windows[0]?.reason).toBe('rule-db');
    expect(windows[1]).toMatchObject({ verdict: 'keep', reason: 'rule-db' });
    expect(windows[2]?.verdict).toBe('skip');
    expect(windows[2]?.reason).toBe('rule-db');
    expect(windows[3]?.verdict).toBe('keep');
    expect(windows[3]?.reason).toBe('personal-file');
    expect(windows[4]?.verdict).toBe('keep');
    expect(windows[4]?.reason).toBe('rule-db');
    expect(windows[5]?.detail).toContain('ランチャー');

    const macClassifier = createClassifier({ platform: 'darwin', homeDir: '/Users/me' });
    const mac = await macClassifier.classify([
      entry('/Users/me/Library/Application Support/Example Game/save.dat'),
      entry('/Applications/Example Game/Contents/Resources/readme.pdf'),
      entry('/Users/me/Library/Preferences/com.example.game.plist'),
      entry('/Users/me/Library/Application Support/EpicGamesLauncher/Saved/Config/game.ini'),
    ]);
    expect(mac[0]?.reason).toBe('rule-db');
    expect(mac[0]?.verdict).toBe('keep');
    expect(mac[1]?.reason).toBe('rule-db');
    expect(mac[1]?.verdict).toBe('skip');
    expect(mac[2]).toMatchObject({ verdict: 'keep', reason: 'rule-db' });
    expect(mac[3]).toMatchObject({ verdict: 'keep', reason: 'rule-db' });
  });

  it('lets install-body rules override personal folders while keeping user rules and secrets first', async () => {
    const paths = [
      'C:\\Users\\me\\Documents\\SteamLibrary\\steamapps\\common\\Game\\x.dll',
      'C:\\Users\\me\\Documents\\Epic Games\\Game\\cover.png',
      'C:\\Users\\me\\Documents\\GOG Galaxy\\Games\\Game\\readme.pdf',
      'C:\\Users\\me\\Documents\\Riot Games\\Game\\x.dll',
      'C:\\Users\\me\\Documents\\Battle.net\\Game\\x.dll',
      'C:\\Users\\me\\Documents\\Program Files\\Game\\x.dll',
    ];
    const classifier = createClassifier({ platform: 'win32', homeDir: 'C:\\Users\\me' });
    const results = await classifier.classify(paths.map(entry));
    expect(results.map(({ verdict, reason }) => [verdict, reason])).toEqual(
      Array.from({ length: paths.length }, () => ['skip', 'rule-db']),
    );

    const precedence = await createClassifier({
      platform: 'win32',
      homeDir: 'C:\\Users\\me',
      userRules: {
        include: ['C:\\Users\\me\\Documents\\SteamLibrary\\steamapps\\common\\Game\\user.dll'],
        exclude: [],
      },
    }).classify([
      entry('C:\\Users\\me\\Documents\\SteamLibrary\\steamapps\\common\\Game\\user.dll'),
      entry('C:\\Users\\me\\Documents\\SteamLibrary\\steamapps\\common\\Game\\secret.pem'),
    ]);
    expect(precedence[0]).toMatchObject({ verdict: 'keep', reason: 'user-rule' });
    expect(precedence[1]).toMatchObject({ verdict: 'keep', reason: 'secret', sensitive: true });
  });

  it('reviews save-like files embedded in game install directories instead of skipping them', async () => {
    const results = await createClassifier({ platform: 'win32', homeDir: 'C:\\Users\\me' }).classify([
      entry('C:\\Program Files (x86)\\Steam\\steamapps\\common\\Game\\saves\\slot1.sav'),
      entry('C:\\Program Files (x86)\\Steam\\steamapps\\common\\Game\\game.ini'),
      entry('C:\\Program Files (x86)\\Steam\\steamapps\\common\\Game\\bin\\engine.dll'),
    ]);

    expect(results[0]).toMatchObject({ verdict: 'review', reason: 'low-confidence' });
    expect(results[1]).toMatchObject({ verdict: 'review', reason: 'low-confidence' });
    expect(results[2]).toMatchObject({ verdict: 'skip', reason: 'rule-db' });
  });

  it('detects browser password databases only in browser profile paths', async () => {
    const classifier = createClassifier({ platform: 'darwin', homeDir: '/Users/me' });
    const results = await classifier.classify([
      entry('/Users/me/Library/Application Support/Google/Chrome/User Data/Default/Login Data'),
      entry('/Users/me/Library/Application Support/Google/Chrome/Default/Login Data'),
      entry('/Users/me/Library/Application Support/Firefox/Profiles/abc.default/logins.json'),
      entry('/Users/me/Library/Application Support/Google/Chrome/User Data/Default/Cache/cache.bin'),
      entry('/Users/me/Downloads/notes/key4.db'),
    ]);
    expect(results[0]?.reason).toBe('secret');
    expect(results[0]?.sensitive).toBe(true);
    expect(results[1]).toMatchObject({ verdict: 'keep', reason: 'secret', sensitive: true });
    expect(results[2]).toMatchObject({ verdict: 'keep', reason: 'secret', sensitive: true });
    expect(results[3]).toMatchObject({ verdict: 'skip', reason: 'heuristic' });
    expect(results[4]?.reason).toBe('low-confidence');
  });

  it('detects additional credential stores as sensitive secrets', async () => {
    const results = await createClassifier({ platform: 'win32', homeDir: 'C:\\Users\\me' }).classify([
      entry('C:\\Users\\me\\.npmrc'),
      entry('C:\\Users\\me\\.netrc'),
      entry('C:\\Users\\me\\.git-credentials'),
      entry('C:\\Users\\me\\.kube\\config'),
      entry('C:\\Users\\me\\.docker\\config.json'),
      entry('C:\\Users\\me\\.gnupg\\pubring.gpg'),
      entry('D:\\keys\\client.ppk'),
      entry('D:\\app\\credentials.json'),
      entry('C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Cookies'),
    ]);

    expect(results).toHaveLength(9);
    for (const result of results) expect(result).toMatchObject({ verdict: 'keep', reason: 'secret', sensitive: true });
  });

  it('uses heuristics for caches, temporary files, installers, and build outputs', async () => {
    const classifier = createClassifier({ platform: 'win32', homeDir: 'C:\\Users\\me' });
    const results = await classifier.classify([
      entry('D:\\workspace\\project\\node_modules\\pkg\\index.js'),
      entry('C:\\Users\\me\\.gradle\\caches\\module\\data.bin'),
      entry('C:\\Users\\me\\.m2\\repository\\group\\artifact\\data.jar'),
      entry('C:\\Users\\me\\Downloads\\setup.exe'),
      entry('D:\\temp\\scratch.tmp'),
    ]);
    expect(results.map((result) => [result.verdict, result.reason])).toEqual([
      ['skip', 'heuristic'], ['skip', 'heuristic'], ['skip', 'heuristic'], ['skip', 'heuristic'], ['skip', 'heuristic'],
    ]);
  });

  it('limits generic cache and temp skips to known disposable locations', async () => {
    const results = await createClassifier({ platform: 'win32', homeDir: 'C:\\Users\\me' }).classify([
      entry('D:\\data\\temp\\important.txt'),
      entry('D:\\data\\cache\\notes.md'),
      entry('C:\\Users\\me\\AppData\\Local\\Temp\\scratch.dat'),
      entry('D:\\Temp\\scratch.dat'),
      entry('C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Cache\\cache.bin'),
      entry('C:\\Users\\me\\Documents\\scratch.tmp'),
      entry('C:\\Program Files\\Tool\\scratch.tmp'),
      entry('D:\\workspace\\project\\node_modules\\pkg\\scratch.tmp'),
      entry('E:\\Games\\IndieGame\\slot.tmp'),
      entry('C:\\Users\\you\\AppData\\Local\\Temp\\x.tmp'),
      entry('E:\\Games\\IndieGame\\slot.temp'),
    ]);

    expect(results[0]).toMatchObject({ verdict: 'review', reason: 'low-confidence' });
    expect(results[1]).toMatchObject({ verdict: 'review', reason: 'low-confidence' });
    expect(results[2]).toMatchObject({ verdict: 'skip', reason: 'heuristic' });
    expect(results[3]).toMatchObject({ verdict: 'skip', reason: 'heuristic' });
    expect(results[4]).toMatchObject({ verdict: 'skip', reason: 'heuristic' });
    expect(results[5]).toMatchObject({ verdict: 'review', reason: 'low-confidence' });
    expect(results[6]).toMatchObject({ verdict: 'review', reason: 'low-confidence' });
    expect(results[7]).toMatchObject({ verdict: 'skip', reason: 'heuristic' });
    expect(results[8]).toMatchObject({ verdict: 'review', reason: 'low-confidence' });
    expect(results[9]).toMatchObject({ verdict: 'skip', reason: 'heuristic' });
    expect(results[10]).toMatchObject({ verdict: 'review', reason: 'low-confidence' });
  });

  it('reviews editor recovery files instead of confidently skipping them', async () => {
    const results = await createClassifier({ platform: 'win32', homeDir: 'C:\\Users\\me' }).classify([
      entry('C:\\Users\\me\\Documents\\notes.swp'),
      entry('C:\\Users\\me\\Documents\\notes.swo'),
      entry('C:\\Users\\me\\Documents\\notes.txt~'),
      entry('C:\\Users\\me\\Documents\\.#notes.txt'),
      entry('C:\\Users\\me\\Documents\\notes.txt.bak'),
      entry('C:\\Users\\me\\Documents\\notes.txt.bak1'),
    ]);

    expect(results).toHaveLength(6);
    expect(results.map(({ verdict, reason }) => [verdict, reason])).toEqual(
      Array.from({ length: 6 }, () => ['review', 'low-confidence']),
    );
  });

  it('returns low-confidence review when nothing matches and no LLM is configured', async () => {
    const results = await createClassifier({ platform: 'darwin', homeDir: '/Users/me' })
      .classify([entry('/Volumes/Archive/unknown.bin')]);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ verdict: 'review', reason: 'low-confidence', sensitive: false });
    expect(results[0]?.detail.length).toBeGreaterThan(0);
    expect(results[0]?.confidence).toBeGreaterThanOrEqual(0);
    expect(results[0]?.confidence).toBeLessThanOrEqual(1);
  });

  it('batches 250 unique extension and parent groups as 100, 100, 50 with metadata only', async () => {
    const batches: LlmClassifyRequest[] = [];
    const llm = {
      async classify(request: LlmClassifyRequest): Promise<LlmClassifyResponse> {
        batches.push(request);
        return { results: request.items.map((_, index) => ({ index, verdict: 'keep', confidence: 0.9 })) };
      },
    };
    const entries = Array.from({ length: 250 }, (_, index) => entry(`D:\\unknown\\folder-${index}\\file.${index}`, index));
    const results = await createClassifier({ platform: 'win32', homeDir: 'C:\\Users\\me', llm }).classify(entries);
    expect(batches.map((batch) => batch.items.length)).toEqual([100, 100, 50]);
    expect(batches[0]?.items[0]?.parentDir).toBe('unknown/folder-0');
    expect(results).toHaveLength(250);
    for (const batch of batches) {
      for (const item of batch.items) expect(Object.keys(item).sort()).toEqual(['ext', 'parentDir', 'size']);
      expect(JSON.stringify(batch)).not.toContain('file.');
    }
  });

  it('reuses one LLM result for identical extension and parent groups', async () => {
    const batches: LlmClassifyRequest[] = [];
    const llm = {
      async classify(request: LlmClassifyRequest): Promise<LlmClassifyResponse> {
        batches.push(request);
        return { results: [{ index: 0, verdict: 'skip', confidence: 0.8 }] };
      },
    };
    const results = await createClassifier({ platform: 'darwin', homeDir: '/Users/me', llm }).classify([
      entry('/Volumes/Data/Folder/a.unknown'), entry('/Volumes/Data/Folder/b.unknown'),
    ]);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.items).toHaveLength(1);
    expect(batches[0]?.items[0]?.parentDir).toBe('Volumes/Data/Folder');
    expect(results.map((result) => result.verdict)).toEqual(['skip', 'skip']);
    expect(results.map((result) => result.reason)).toEqual(['llm', 'llm']);
  });

  it('sends only anonymized parent metadata to injected LLM clients', async () => {
    const batches: LlmClassifyRequest[] = [];
    const filenames = ['alice-secret.zzz', 'bob-secret.zzz', 'carol-secret.zzz', 'dave-secret.zzz', 'erin-secret.zzz', 'game-secret.zzz', 'frank-secret.zzz', 'coincidental-secret.zzz'];
    const paths = [
      `C:\\Users\\Alice\\work\\${filenames[0]}`,
      `D:\\Users\\Bob\\x\\${filenames[1]}`,
      `C:\\Documents and Settings\\Carol\\Desktop\\${filenames[2]}`,
      `/Users/dave/Library/${filenames[3]}`,
      `/home/erin/.config/${filenames[4]}`,
      `E:\\Games\\IndieGame\\saves\\${filenames[5]}`,
      `\\\\NAS\\share\\Users\\Frank\\docs\\${filenames[6]}`,
      `D:\\Users\\Bob\\Documents\\AliceData\\${filenames[7]}`,
    ];
    const llm = {
      async classify(request: LlmClassifyRequest): Promise<LlmClassifyResponse> {
        batches.push(request);
        return { results: request.items.map((_, index) => ({ index, verdict: 'keep', confidence: 0.9 })) };
      },
    };

    await createClassifier({ platform: 'win32', homeDir: 'C:\\Users\\Alice', llm })
      .classify(paths.map((filePath) => entry(filePath)));

    const serialized = JSON.stringify(batches);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.items.map(({ parentDir }) => parentDir)).toEqual([
      '~/work',
      'Users/~/x',
      'Documents and Settings/~/Desktop',
      'Users/~/Library',
      'home/~/.config',
      'Games/IndieGame/saves',
      'Users/~/docs',
      'Users/~/Documents/AliceData',
    ]);
    for (const value of ['Bob', 'Carol', 'dave', 'erin', 'Frank', 'NAS', 'share', ...filenames]) {
      expect(serialized).not.toContain(value);
    }
    expect(serialized).not.toMatch(/(?:^|[\/"])Alice(?:[\/"]|$)/);
    expect(serialized).not.toMatch(/[A-Za-z]:/);
    expect(serialized).toContain('AliceData');
    for (const item of batches[0]?.items ?? []) expect(Object.keys(item).sort()).toEqual(['ext', 'parentDir', 'size']);
  });

  it('maps LLM results by index and reviews duplicate, missing, and out-of-range indices', async () => {
    const classifier = createClassifier({
      platform: 'darwin',
      homeDir: '/Users/me',
      llm: {
        async classify() {
          return {
            results: [
              { index: 0, verdict: 'keep', confidence: 0.95 },
              { index: 1, verdict: 'skip', confidence: 0.95 },
              { index: 1, verdict: 'skip', confidence: 0.95 },
              { index: 99, verdict: 'keep', confidence: 0.99 },
            ],
          };
        },
      },
    });
    const results = await classifier.classify([
      entry('/Volumes/a/first.alpha'),
      entry('/Volumes/b/second.beta'),
      entry('/Volumes/c/third.gamma'),
    ]);

    expect(results.map(({ verdict, reason }) => [verdict, reason])).toEqual([
      ['keep', 'llm'],
      ['review', 'low-confidence'],
      ['review', 'low-confidence'],
    ]);
  });

  it('uses review for LLM failures, invalid or missing results, and low confidence', async () => {
    const failing = createClassifier({
      platform: 'darwin', homeDir: '/Users/me', llm: { classify: async () => { throw new Error('offline'); } },
    });
    const failed = await failing.classify([entry('/Volumes/data/failure.mystery')]);
    expect(failed[0]).toMatchObject({ verdict: 'review', reason: 'low-confidence' });

    const low = createClassifier({
      platform: 'darwin', homeDir: '/Users/me',
      llm: { classify: async () => ({ results: [{ index: 0, verdict: 'keep', confidence: 0.69 }] }) },
    });
    const lowResult = await low.classify([entry('/Volumes/data/low.mystery')]);
    expect(lowResult[0]).toMatchObject({ verdict: 'review', reason: 'low-confidence' });

    const invalid = createClassifier({
      platform: 'darwin', homeDir: '/Users/me',
      llm: { classify: async () => ({ results: [{ index: 0, verdict: 'keep', confidence: Number.NaN }] }) },
    });
    const invalidResult = await invalid.classify([entry('/Volumes/data/nan.mystery')]);
    expect(invalidResult[0]).toMatchObject({ verdict: 'review', reason: 'low-confidence' });

    const missing = createClassifier({
      platform: 'darwin', homeDir: '/Users/me', llm: { classify: async () => ({ results: [] }) },
    });
    const missingResult = await missing.classify([entry('/Volumes/data/missing.mystery')]);
    expect(missingResult[0]).toMatchObject({ verdict: 'review', reason: 'low-confidence' });

    const unknown = createClassifier({
      platform: 'darwin', homeDir: '/Users/me',
      llm: { classify: async () => ({ results: [{ index: 8, verdict: 'keep', confidence: 0.99 }] }) },
    });
    const unknownResult = await unknown.classify([entry('/Volumes/data/unknown.mystery')]);
    expect(unknownResult[0]).toMatchObject({ verdict: 'review', reason: 'low-confidence' });

    const badVerdict = createClassifier({
      platform: 'darwin', homeDir: '/Users/me',
      llm: { classify: async (request) => ({
        results: [{ index: 0, verdict: 'maybe', confidence: 0.99 }],
      } as unknown as LlmClassifyResponse) },
    });
    const badVerdictResult = await badVerdict.classify([entry('/Volumes/data/bad-verdict.mystery')]);
    expect(badVerdictResult[0]).toMatchObject({ verdict: 'review', reason: 'low-confidence' });
  });

  it('falls back to review when an LLM request times out', async () => {
    vi.useFakeTimers();
    try {
      const classifier = createClassifier({
        platform: 'darwin', homeDir: '/Users/me',
        llm: { classify: async () => new Promise<LlmClassifyResponse>(() => undefined) },
      });
      const pending = classifier.classify([entry('/Volumes/data/timeout.mystery')]);
      await vi.advanceTimersByTimeAsync(30_001);
      const result = await pending;
      expect(result[0]).toMatchObject({ verdict: 'review', reason: 'low-confidence' });
    } finally {
      vi.useRealTimers();
    }
  });
});
