import { describe, expect, it } from 'vitest';
import {
  isSafeLlmClassifyRequest,
  projectLlmClassifyRequest,
  sanitizeLlmExtension,
  sanitizeLlmParentDir,
} from '../../src/classify/llm-metadata.js';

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
      ['\\\\NAS\\share\\bob\\docs', home, 'bob/docs'],
      ['\\\\?\\UNC\\NAS\\share\\bob\\docs', home, 'bob/docs'],
      ['\\\\?\\UNC\\NAS\\share\\Users\\Frank\\docs', home, 'Users/~/docs'],
      ['\\\\?\\C:\\Users\\Alice\\Documents', home, '~/Documents'],
      ['C:\\Users\\Alice\\Documents\\Users\\Bob', home, '~/Documents/Users/~'],
      ['D:\\Alice\\work', home, '~/work'],
      ['\\\\server\\Users\\Alice\\docs', home, '~/docs'],
      ['\\\\server\\Documents and Settings\\Carol\\Desktop', home, '~/Desktop'],
      ['\\\\?\\UNC\\server\\home\\erin\\.config', home, '~/.config'],
    ];

    for (const [parentDir, homeDir, expected] of examples) {
      expect(sanitizeLlmParentDir(parentDir, homeDir)).toBe(expected);
    }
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

  it('truncates from the leading side, preserves the home marker, and stays within 1024 characters', () => {
    const longParent = `C:\\Users\\Alice\\${'leading'.repeat(150)}\\kept\\tail`;
    const result = sanitizeLlmParentDir(longParent, 'C:\\Users\\Alice');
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
      const once = sanitizeLlmParentDir(value, 'C:\\Users\\Alice');
      expect(sanitizeLlmParentDir(once, 'C:\\Users\\Alice')).toBe(once);
    }
    expect(sanitizeLlmParentDir('\u0000/\u007f\u0085', 'C:\\Users\\Alice')).toBe('.');
    expect(sanitizeLlmParentDir('safe\u0085/folder', 'C:\\Users\\Alice')).toBe('safe/folder');
  });

  it('projects only safe, relative metadata and rejects unprojected absolute paths', () => {
    const request = projectLlmClassifyRequest([
      { ext: '.PDF', size: 2, parentDir: 'C:\\Users\\Alice\\Documents' },
    ], 'C:\\Users\\Alice');
    expect(request).toEqual({ items: [{ ext: '.pdf', size: 2, parentDir: '~/Documents' }] });
    expect(isSafeLlmClassifyRequest(request)).toBe(true);
    expect(isSafeLlmClassifyRequest({ items: [{ ext: '.pdf', size: 2, parentDir: 'C:/Users/Alice' }] })).toBe(false);
  });
});
