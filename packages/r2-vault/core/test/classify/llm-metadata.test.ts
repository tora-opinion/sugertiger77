import { describe, expect, it } from 'vitest';
import {
  batchLlmItems,
  isSafeLlmClassifyRequest,
  llmParentPath,
  projectLlmClassifyRequest,
  sanitizeLlmExtension,
  sanitizeLlmParentDir,
} from '../../src/classify/llm-metadata.js';
import { fileExtension, isWindowsPath, parentPath } from '../../src/classify/paths.js';

describe('LLM metadata privacy projection', () => {
  it('redacts home and marker usernames while preserving the other folder segments', () => {
    const home = 'C:\\Users\\Alice';
    const examples: Array<[string, string, string]> = [
      ['C:\\Users\\Alice\\Documents\\病院', home, '~/Documents/病院'],
      ['D:\\Users\\Bob\\x', home, 'Users/~/x'],
      ['C:\\Documents and Settings\\Carol\\Desktop', home, 'Documents and Settings/~/Desktop'],
      ['/Users/dave/Library', home, 'Users/~/Library'],
      ['/home/erin/.config', home, 'home/~/.config'],
      ['E:\\Games\\IndieGame\\saves', home, 'Games/IndieGame/saves'],
      ['D:\\Users\\Bob\\Documents\\AliceData', home, 'Users/~/Documents/AliceData'],
      ['\\\\NAS\\share\\bob\\docs', '\\\\NAS\\share\\bob', '~/docs'],
      ['\\\\NAS\\share\\bob\\docs', home, '~/docs'],
      ['\\\\?\\UNC\\NAS\\share\\bob\\docs', home, '~/docs'],
      ['\\\\?\\UNC\\NAS\\share\\Users\\Frank\\docs', home, '~/docs'],
      ['\\\\?\\C:\\Users\\Alice\\Documents', home, '~/Documents'],
      ['C:\\Users\\Alice\\Documents\\Users\\Bob', home, '~/Documents/Users/~'],
      ['D:\\Alice\\work', home, '~/work'],
      ['\\\\server\\Users\\Alice\\docs', home, '~/docs'],
      ['\\\\server\\Documents and Settings\\Carol\\Desktop', home, '~/Desktop'],
      ['\\\\?\\UNC\\server\\home\\erin\\.config', home, '~/.config'],
    ];

    for (const [parentDir, homeDir, expected] of examples) {
      expect(sanitizeLlmParentDir(parentDir, homeDir, 'win32')).toBe(expected);
    }
  });

  it.each([
    ['\\\\NAS\\share\\ren\\Project', '~/Project'],
    ['//NAS/share/ren/Project', '~/Project'],
    ['//NAS/share', '~'],
    ['\\\\NAS\\share', '~'],
    ['\\\\nas\\\\CustomerShare\\Alice\\Project', '~/Project'],
    ['/\\nas\\CustomerShare\\Alice\\Project', '~/Project'],
    ['\\/nas/CustomerShare/Alice/Project', '~/Project'],
    ['//nas///CustomerShare\\Alice/Project', '~/Project'],
    ['/\\nas', '.'],
    ['\\/nas/../Alice/Project', '.'],
    ['/home/Alice/Some\\Folder', 'home/~/Some_Folder'],
    ['/external/Documents and Settings/ren/Project', 'external/Documents and Settings/~/Project'],
  ])('masks private share and user segments in %j', (input, expected) => {
    expect(sanitizeLlmParentDir(input, 'C:\\Users\\example', 'win32')).toBe(expected);
  });

  it.each(['darwin', 'linux'] as const)('keeps POSIX roots and literal backslashes on %s', (platform) => {
    const home = '/Users/alice';
    for (const input of ['/Users/alice/Notes', '//Users/alice/Notes']) {
      expect(sanitizeLlmParentDir(input, home, platform)).toBe('~/Notes');
    }
    expect(sanitizeLlmParentDir('//server/share/Notes', home, platform)).toBe('server/share/Notes');
    expect(sanitizeLlmParentDir('\\\\server\\share', home, platform)).toBe('__server_share');
    const folder = '\\'.repeat(3) + 'server\\share';
    expect(llmParentPath(folder + '\\file.txt', platform)).toBe('.');
    expect(llmParentPath(folder + '/file.txt', platform)).toBe(folder);
    expect(sanitizeLlmParentDir(folder, home, platform)).toBe('___server_share');
  });

  it('normalizes extensions and maps invalid values to the empty extension', () => {
    expect(sanitizeLlmExtension('.PDF')).toBe('.pdf');
    expect(sanitizeLlmExtension('.X9')).toBe('.x9');
    expect(sanitizeLlmExtension('.abcdefghijklmnop')).toBe('.abcdefghijklmnop');
    expect(sanitizeLlmExtension('')).toBe('');
    for (const value of ['pdf', '.abcdefghijklmnopq', '.contains-hyphen', '.has_underscore', '.longextensionname123', '.病院', '.x+']) {
      expect(sanitizeLlmExtension(value)).toBe('');
    }
  });

  it.each([
    ['\\\\nas\\share\\Users', '\\Alice\\Notes'],
    ['\\\\nas\\share\\Documents and Settings', '\\Alice\\Notes'],
    ['C:\\Users', '\\Alice\\Notes'],
    ['C:\\Documents and Settings', '\\Alice\\Notes'],
    ['/home', '/Alice/Notes'],
  ])('masks the username when home ends at a user-directory marker (%s)', (home, suffix) => {
    const parentDir = sanitizeLlmParentDir(home + suffix, home, 'win32');
    expect(parentDir).toBe('~/~/Notes');
    expect(isSafeLlmClassifyRequest({ items: [{ ext: '.txt', size: 1, parentDir }] })).toBe(true);
  });

  it('batches exact-limit items without producing empty batches', () => {
    const metadata = (parentDir: string) => ({ parentDir, ext: '.txt', size: 1 });
    const exactLimit = 'x'.repeat(59_996);
    expect([...batchLlmItems([], metadata)]).toEqual([]);
    expect([...batchLlmItems([exactLimit, 'next'], metadata)]).toEqual([[exactLimit], ['next']]);
  });

  it('rejects an oversized item before yielding any batch for it', () => {
    const metadata = (parentDir: string) => ({ parentDir, ext: '', size: 1 });
    const [oversized] = ['x'.repeat(60_001)];
    const batches = batchLlmItems([oversized], metadata)[Symbol.iterator]();
    expect(() => batches.next()).toThrow('LLM metadata item exceeds the batch character limit');
  });

  it('truncates from the leading side, preserves the home marker, and stays within 1024 characters', () => {
    const longParent = `C:\\Users\\Alice\\${'leading'.repeat(150)}\\kept\\tail`;
    const result = sanitizeLlmParentDir(longParent, 'C:\\Users\\Alice', 'win32');
    expect(result.length).toBeLessThanOrEqual(1024);
    expect(result.startsWith('~/')).toBe(true);
    expect(result.endsWith('/kept/tail')).toBe(true);
  });

  it('is idempotent, removes control characters, and uses a dot for an empty path', () => {
    const cases = [
      'C:\\Users\\Alice\\Documents\\Notes',
      'D:\\Users\\Bob\\Documents\\AliceData',
      '/home/erin/.config',
      `C:\\Users\\Alice\\${'long'.repeat(300)}\\tail`,
    ];
    for (const value of cases) {
      const once = sanitizeLlmParentDir(value, 'C:\\Users\\Alice', 'win32');
      expect(sanitizeLlmParentDir(once, 'C:\\Users\\Alice', 'win32')).toBe(once);
    }
    expect(sanitizeLlmParentDir('\u0000/\u007f\u0085', 'C:\\Users\\Alice', 'win32')).toBe('.');
    expect(sanitizeLlmParentDir('safe\u0085/folder', 'C:\\Users\\Alice', 'win32')).toBe('safe/folder');
  });

  it.each([
    ['/home/bob/a\\\u0000b', '~/a_b'],
    ['~/a\\b', '~/a_b'],
    ['\\leading/a\\b', '_leading/a_b'],
    ['//archive/share\\name/a', '~/a'],
    ['/C:\\folder/sub', './C:_folder/sub'],
    ['~\\folder/sub', './~_folder/sub'],
    ['/home/bo\\b/folder', 'home/~/folder'],
    ['\\\\.\\C:\\outside\\a', 'outside/a'],
  ])('projects %j idempotently with slash separators on Windows', (parentDir, expected) => {
    const home = '/home/bob';
    const output = sanitizeLlmParentDir(parentDir, home, 'win32');
    expect(output).toBe(expected);
    expect(sanitizeLlmParentDir(output, home, 'win32')).toBe(output);
    expect(isSafeLlmClassifyRequest({ items: [{ parentDir: output, size: 1, ext: '' }] })).toBe(true);
    expect(isSafeLlmClassifyRequest({ items: [{ parentDir, size: 1, ext: '' }] })).toBe(false);
  });

  it('projects only the parent and extension from a macOS Documents path with literal backslashes', () => {
    const path = '/Users/alice/Documents/report\\final\\v2.txt';
    const parent = parentPath(path);
    const ext = fileExtension(path);
    expect(parent).toBe('/Users/alice/Documents');
    expect(ext).toBe('.txt');
    expect(sanitizeLlmParentDir(parent, '/Users/alice', 'darwin')).toBe('~/Documents');

    const request = projectLlmClassifyRequest([{ parentDir: parent, ext, size: 7 }], '/Users/alice', 'darwin');
    expect(request.items).toEqual([{ parentDir: '~/Documents', ext: '.txt', size: 7 }]);
    const serialized = JSON.stringify(request);
    for (const fragment of ['report', 'final', 'v2']) expect(serialized).not.toContain(fragment);
  });

  it.each([
    ['\\'.repeat(3) + 'report\\part\\final\\v2.private\\', '.private\\'],
    ['\\\\server', ''],
    ['\\\\server.zzz', '.zzz'],
    ['\\\\server\\', ''],
  ])('extracts the POSIX parent and extension from %j', (path, ext) => {
    expect(isWindowsPath(path)).toBe(false);
    expect(parentPath(path)).toBe('.');
    expect(fileExtension(path)).toBe(ext);
  });

  it('masks usernames after nested markers using the original segments', () => {
    const parentDir = sanitizeLlmParentDir('/external/home/home/alice', '/home/bob', 'linux');
    expect(parentDir).toBe('external/home/~/~');
    expect(isSafeLlmClassifyRequest({ items: [{ parentDir, size: 1, ext: '' }] })).toBe(true);
  });

  it('projects only safe, relative metadata and rejects unprojected absolute paths', () => {
    const request = projectLlmClassifyRequest([
      { ext: '.PDF', size: 2, parentDir: 'C:\\Users\\Alice\\Documents' },
    ], 'C:\\Users\\Alice', 'win32');
    expect(request).toEqual({ items: [{ ext: '.pdf', size: 2, parentDir: '~/Documents' }] });
    expect(isSafeLlmClassifyRequest(request)).toBe(true);
    expect(isSafeLlmClassifyRequest({ items: [{ ext: '.pdf', size: 2, parentDir: 'C:/Users/Alice' }] })).toBe(false);
  });
});
