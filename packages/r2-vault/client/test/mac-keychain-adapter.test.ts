import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const processCalls = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; args: string[]; stdin: string }>,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { EventEmitter } = await import('node:events');
  const spawn = ((command: string, args: string[]) => {
    const child = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const chunks: Buffer[] = [];
    stdin.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    stdin.once('end', () => {
      processCalls.calls.push({ command, args: [...args], stdin: Buffer.concat(chunks).toString('utf8') });
      const output = args.includes('find-generic-password') ? 'AQIDBA==\n' : '';
      stdout.end(output, () => child.emit('close', 0));
    });
    Object.assign(child, { stdin, stdout, kill: () => true });
    return child;
  }) as typeof actual.spawn;
  return { ...actual, spawn };
});

import { createMacKeychainAdapter } from '../src/secret-store-adapters.js';

afterEach(() => {
  processCalls.calls.length = 0;
});

describe('createMacKeychainAdapter', () => {
  it('uses a normalized-directory-specific service and keeps secret bytes out of process arguments', async () => {
    const firstDir = join(tmpdir(), 'r2-vault-keychain-first', '..', 'vault-first', 'secrets');
    const secondDir = join(tmpdir(), 'vault-second', 'secrets');
    const firstService = `r2-vault-${createHash('sha256').update(resolve(firstDir), 'utf8').digest('hex').slice(0, 16)}`;
    const secondService = `r2-vault-${createHash('sha256').update(resolve(secondDir), 'utf8').digest('hex').slice(0, 16)}`;
    const sample = new Uint8Array([0x17, 0x23, 0x45, 0x68]);
    const first = createMacKeychainAdapter(firstDir);
    const second = createMacKeychainAdapter(secondDir);

    await first.set('session-token', sample);
    await second.set('session-token', sample);
    expect(await first.get('session-token')).toEqual(new Uint8Array([1, 2, 3, 4]));
    await second.delete('session-token');

    expect(firstService).not.toBe(secondService);
    expect(firstService).toMatch(/^r2-vault-[a-f0-9]{16}$/u);
    expect(secondService).toMatch(/^r2-vault-[a-f0-9]{16}$/u);
    expect(processCalls.calls[0]?.stdin).toContain(`-s ${firstService} -a session-token`);
    expect(processCalls.calls[1]?.stdin).toContain(`-s ${secondService} -a session-token`);
    expect(processCalls.calls[2]?.args).toEqual([
      'find-generic-password', '-s', firstService, '-a', 'session-token', '-w',
    ]);
    expect(processCalls.calls[3]?.args).toEqual([
      'delete-generic-password', '-s', secondService, '-a', 'session-token',
    ]);
    expect(processCalls.calls.every(({ args }) => !args.join(' ').includes(Buffer.from(sample).toString('base64')))).toBe(true);
  });
});
