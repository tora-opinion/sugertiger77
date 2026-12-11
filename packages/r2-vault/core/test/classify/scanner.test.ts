import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { scan, shouldPruneDirectory, PRUNED_DIRECTORY_NAMES, PRUNED_PATH_PATTERNS } from '../../src/classify/index.js';
import { isDarwinSystemVolumeRealpath, listScanRootsImpl, scanImpl } from '../../src/classify/scanner.js';

async function withTempDir(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'r2-vault-classify-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function collect(iterable: AsyncIterable<{ path: string }>): Promise<Array<{ path: string }>> {
  const entries: Array<{ path: string }> = [];
  for await (const entry of iterable) entries.push(entry);
  return entries;
}

describe('scanner', () => {
  it('keeps Windows drives when access fails for reasons other than nonexistence', async () => {
    const fileSystem = {
      async access(path: string) {
        if (path === 'C:\\') return;
        const code = path === 'D:\\' ? 'EACCES' : path === 'E:\\' ? 'ENOENT' :
          path === 'F:\\' ? 'ENOTDIR' : path === 'G:\\' ? 'EBUSY' : 'ENOENT';
        throw Object.assign(new Error(code), { code });
      },
      async readdir() { return []; },
      async lstat() { return {}; },
      async realpath(path: string) { return path; },
    };

    await expect(listScanRootsImpl('win32', fileSystem)).resolves.toEqual(['C:\\', 'D:\\', 'G:\\']);
  });

  it('excludes only volumes that resolve to the system root and keeps unreadable volumes', async () => {
    const volumeNames = [
      'Macintosh HD', 'External Macintosh HD', 'Archive', 'Unknown', 'Unreadable', 'UnreadableSystemAlias',
    ];
    const fileSystem = {
      async access() {},
      async readdir(path: string) {
        if (path !== '/Volumes') throw new Error('unexpected directory');
        return volumeNames.map((name) => ({ name }));
      },
      async lstat(path: string) {
        if (path.endsWith('Unreadable') || path.endsWith('UnreadableSystemAlias')) throw new Error('EACCES');
        return {};
      },
      async realpath(path: string) {
        if (path.endsWith('Macintosh HD') && !path.endsWith('External Macintosh HD')) return '/';
        if (path.endsWith('UnreadableSystemAlias')) return '/';
        if (path.endsWith('Unknown')) throw new Error('EACCES');
        return path;
      },
    };

    expect(isDarwinSystemVolumeRealpath('/')).toBe(true);
    expect(isDarwinSystemVolumeRealpath('/Volumes/Macintosh HD')).toBe(false);
    await expect(listScanRootsImpl('darwin', fileSystem)).resolves.toEqual([
      '/Users',
      posix.join('/Volumes', 'External Macintosh HD'),
      posix.join('/Volumes', 'Archive'),
      posix.join('/Volumes', 'Unknown'),
      posix.join('/Volumes', 'Unreadable'),
    ]);
  });

  it('returns only /Users when /Volumes cannot be read', async () => {
    const fileSystem = {
      async access() {},
      async readdir() { throw new Error('EACCES'); },
      async lstat() { return {}; },
      async realpath(path: string) { return path; },
    };

    await expect(listScanRootsImpl('darwin', fileSystem)).resolves.toEqual(['/Users']);
  });

  it('walks files without following a symbolic link to a directory', async () => {
    await withTempDir(async (directory) => {
      const root = join(directory, 'root');
      const external = join(directory, 'external');
      await mkdir(root);
      await mkdir(external);
      await writeFile(join(root, 'ordinary.txt'), 'ok');
      await writeFile(join(external, 'outside.txt'), 'outside');
      let linked = false;
      try {
        const { symlink } = await import('node:fs/promises');
        await symlink(external, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
        linked = true;
      } catch {
        // Windows may reject symlink creation without Developer Mode or elevated rights.
      }

      const entries = await collect(scan([root], { platform: process.platform === 'win32' ? 'win32' : 'darwin' }));
      expect(entries.map((entry) => entry.path)).toContain(join(root, 'ordinary.txt'));
      if (linked) expect(entries.some((entry) => entry.path.includes(join('linked', 'outside.txt')))).toBe(false);
    });
  });

  it('reports skipped symlinks and pruned directories when a callback is provided', async () => {
    const root = join(tmpdir(), 'r2-vault-virtual-scan');
    const skipped: Array<{ path: string; reason: 'symlink' | 'pruned' }> = [];
    const fileSystem = {
      async lstat(path: string) {
        if (path !== root) throw new Error('unexpected file lookup');
        return {
          size: 0,
          mtimeMs: 0,
          isSymbolicLink: () => false,
          isDirectory: () => true,
          isFile: () => false,
        };
      },
      async readdir(path: string) {
        if (path !== root) throw new Error('unexpected directory lookup');
        return [
          { name: 'linked-folder', isSymbolicLink: () => true },
          { name: 'node_modules', isSymbolicLink: () => false },
        ];
      },
      async access() {
        throw new Error('unexpected file access');
      },
    };
    const entries = await collect(scanImpl([root], {
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      onSkip: (path, reason) => skipped.push({ path, reason }),
    }, fileSystem));

    expect(entries).toEqual([]);
    expect(skipped).toEqual([
      { path: join(root, 'linked-folder'), reason: 'symlink' },
      { path: join(root, 'node_modules'), reason: 'pruned' },
    ]);
  });

  it('reports unreadable or missing roots and continues without throwing', async () => {
    await withTempDir(async (directory) => {
      const missing = join(directory, 'does-not-exist');
      const errors: string[] = [];
      const entries = await collect(scan([missing], {
        platform: process.platform === 'win32' ? 'win32' : 'darwin',
        onError: (path) => errors.push(path),
      }));
      expect(entries).toEqual([]);
      expect(errors).toEqual([missing]);

      if (process.platform !== 'win32') {
        const unreadable = join(directory, 'unreadable');
        await mkdir(unreadable);
        await chmod(unreadable, 0o000);
        try {
          // Permission checks may be bypassed by privileged test users; the missing-root case above is deterministic.
          await collect(scan([unreadable], {
            platform: 'darwin',
            onError: (path) => errors.push(path),
          }));
        } finally {
          await chmod(unreadable, 0o700);
        }
      }
    });
  });

  it('stops promptly after AbortSignal cancellation', async () => {
    await withTempDir(async (directory) => {
      for (let index = 0; index < 20; index += 1) {
        await writeFile(join(directory, `file-${index}.txt`), 'x');
      }
      const controller = new AbortController();
      const iterator = scan([directory], {
        platform: process.platform === 'win32' ? 'win32' : 'darwin',
        signal: controller.signal,
      })[Symbol.asyncIterator]();
      const first = await iterator.next();
      expect(first.done).toBe(false);
      controller.abort();
      expect(await iterator.next()).toEqual({ value: undefined, done: true });
    });
  });

  it('prunes the required high-volume trees', () => {
    expect(PRUNED_DIRECTORY_NAMES).toContain('node_modules');
    expect(PRUNED_PATH_PATTERNS).toContain('/System/**');
    expect(shouldPruneDirectory('C:\\$Recycle.Bin', 'win32')).toBe(true);
    expect(shouldPruneDirectory('C:\\System Volume Information', 'win32')).toBe(true);
    expect(shouldPruneDirectory('C:\\Windows', 'win32')).toBe(true);
    expect(shouldPruneDirectory('C:\\Users\\me\\project\\node_modules', 'win32')).toBe(true);
    expect(shouldPruneDirectory('C:\\Users\\me\\.npm\\_cacache', 'win32')).toBe(true);
    expect(shouldPruneDirectory('C:\\Users\\me\\.m2\\repository', 'win32')).toBe(true);
    expect(shouldPruneDirectory('/System/Library', 'darwin')).toBe(true);
    expect(shouldPruneDirectory('/private/var/vm', 'darwin')).toBe(true);
    expect(shouldPruneDirectory('/Users/me/Documents', 'darwin')).toBe(false);
  });

  it('is lazy and can be closed after consuming only the first entry', async () => {
    await withTempDir(async (directory) => {
      for (let index = 0; index < 100; index += 1) {
        await writeFile(join(directory, `file-${index}.txt`), 'x');
      }
      const iterator = scan([directory], { platform: process.platform === 'win32' ? 'win32' : 'darwin' })[Symbol.asyncIterator]();
      const first = await iterator.next();
      expect(first.done).toBe(false);
      await iterator.return?.();
      expect((await iterator.next()).done).toBe(true);
    });
  });

  it('does not report scan errors before the iterable is consumed', async () => {
    await withTempDir(async (directory) => {
      const missing = join(directory, 'missing');
      const errors: string[] = [];
      const iterable = scan([missing], {
        platform: process.platform === 'win32' ? 'win32' : 'darwin',
        onError: (path) => errors.push(path),
      });
      expect(errors).toEqual([]);
      const iterator = iterable[Symbol.asyncIterator]();
      await iterator.next();
      expect(errors).toEqual([missing]);
    });
  });
});
