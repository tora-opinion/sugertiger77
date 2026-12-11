import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const DPAPI_HEADER = Buffer.from('R2VAULT-DPAPI-1\n', 'ascii');
const MAX_SECRET_BYTES = 64 * 1024;
const MAX_PROCESS_OUTPUT_BYTES = 1024 * 1024;

export interface SecretStoreAdapter {
  get(name: string): Promise<Uint8Array | null>;
  set(name: string, value: Uint8Array): Promise<void>;
  delete(name: string): Promise<void>;
}

interface ProcessResult {
  code: number;
  stdout: Buffer;
}

function genericSecretError(): Error {
  return new Error('Secret storage operation failed');
}

function runProcess(command: string, args: string[], stdin?: Uint8Array): Promise<ProcessResult> {
  return new Promise((resolveProcess, rejectProcess) => {
    let child;
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch {
      rejectProcess(genericSecretError());
      return;
    }
    const output: Buffer[] = [];
    let outputBytes = 0;
    let failed = false;
    child.stdout.on('data', (chunk: Buffer | string) => {
      if (failed) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      outputBytes += bytes.byteLength;
      if (outputBytes > MAX_PROCESS_OUTPUT_BYTES) {
        failed = true;
        child.kill();
        return;
      }
      output.push(bytes);
    });
    child.once('error', () => {
      failed = true;
      rejectProcess(genericSecretError());
    });
    child.stdin.on('error', () => {
      failed = true;
    });
    child.once('close', (code) => {
      if (failed) {
        rejectProcess(genericSecretError());
        return;
      }
      resolveProcess({ code: code ?? -1, stdout: Buffer.concat(output) });
    });
    if (stdin === undefined) child.stdin.end();
    else child.stdin.end(Buffer.from(stdin));
  });
}

function powershellExecutable(): string {
  const root = process.env.SystemRoot;
  if (root && isAbsolute(root)) return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return 'powershell.exe';
}

function powershellScript(action: 'protect' | 'unprotect'): string {
  const transform = action === 'protect'
    ? '[Security.Cryptography.ProtectedData]::Protect($data, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)'
    : '[Security.Cryptography.ProtectedData]::Unprotect($data, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)';
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    'Add-Type -AssemblyName System.Security',
    '$inputText = [Console]::In.ReadLine()',
    'if ($null -eq $inputText) { throw \'missing input\' }',
    '$data = [Convert]::FromBase64String($inputText)',
    `$result = ${transform}`,
    '[Console]::Out.Write([Convert]::ToBase64String($result))',
  ].join('; ');
}

async function transformWithDpapi(value: Uint8Array, action: 'protect' | 'unprotect'): Promise<Buffer> {
  const encodedScript = Buffer.from(powershellScript(action), 'utf16le').toString('base64');
  const input = Buffer.from(`${Buffer.from(value).toString('base64')}\n`, 'ascii');
  const result = await runProcess(powershellExecutable(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedScript], input);
  const output = result.stdout.toString('ascii').trim();
  if (result.code !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(output)) {
    throw genericSecretError();
  }
  return Buffer.from(output, 'base64');
}

async function atomicWrite(filePath: string, contents: Uint8Array): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temporaryPath, 'wx', 0o600);
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporaryPath, filePath);
  } catch {
    await handle?.close().catch(() => undefined);
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw genericSecretError();
  }
}

async function readRegularFile(filePath: string): Promise<Buffer | null> {
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile()) throw genericSecretError();
    return await readFile(filePath);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return null;
    throw genericSecretError();
  }
}

async function ensurePrivateDirectory(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir).catch(() => { throw genericSecretError(); });
  if (info.isSymbolicLink() || !info.isDirectory()) throw genericSecretError();
  if (process.platform !== 'win32') {
    try {
      await chmod(dir, 0o700);
    } catch {
      throw genericSecretError();
    }
  }
}

function validBase64(value: string): boolean {
  return /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value);
}

export function createPermissionRestrictedFileAdapter(dir: string): SecretStoreAdapter {
  return {
    async get(name) {
      const data = await readRegularFile(join(dir, name));
      return data === null ? null : new Uint8Array(data);
    },
    async set(name, value) {
      await ensurePrivateDirectory(dir);
      await atomicWrite(join(dir, name), value);
    },
    async delete(name) {
      await rm(join(dir, name), { force: true }).catch(() => { throw genericSecretError(); });
    },
  };
}

export function createWindowsDpapiAdapter(dir: string): SecretStoreAdapter {
  return {
    async get(name) {
      const stored = await readRegularFile(join(dir, name));
      if (stored === null) return null;
      if (stored.byteLength <= DPAPI_HEADER.byteLength || !stored.subarray(0, DPAPI_HEADER.byteLength).equals(DPAPI_HEADER)) {
        throw genericSecretError();
      }
      const plaintext = await transformWithDpapi(stored.subarray(DPAPI_HEADER.byteLength), 'unprotect');
      if (plaintext.byteLength > MAX_SECRET_BYTES) throw genericSecretError();
      return new Uint8Array(plaintext);
    },
    async set(name, value) {
      const protectedValue = await transformWithDpapi(value, 'protect');
      await atomicWrite(join(dir, name), Buffer.concat([DPAPI_HEADER, protectedValue]));
    },
    async delete(name) {
      await rm(join(dir, name), { force: true }).catch(() => { throw genericSecretError(); });
    },
  };
}

function securityInteractive(command: string): Promise<ProcessResult> {
  // `security -i` reads the command from stdin, keeping secret data out of argv and process listings.
  return runProcess('/usr/bin/security', ['-i'], Buffer.from(`${command}\n`, 'utf8'));
}

function securityArgs(args: string[]): Promise<ProcessResult> {
  return runProcess('/usr/bin/security', args);
}

export function createMacKeychainAdapter(dir: string): SecretStoreAdapter {
  const directoryHash = createHash('sha256').update(resolve(dir), 'utf8').digest('hex').slice(0, 16);
  const service = `r2-vault-${directoryHash}`;
  return {
    async get(name) {
      const result = await securityArgs(['find-generic-password', '-s', service, '-a', name, '-w']);
      if (result.code === 44) return null;
      if (result.code !== 0) throw genericSecretError();
      const encoded = result.stdout.toString('ascii').trim();
      if (!validBase64(encoded)) throw genericSecretError();
      return new Uint8Array(Buffer.from(encoded, 'base64'));
    },
    async set(name, value) {
      // Base64 has no spaces or quoting characters; `security -i` parses this stdin line itself.
      const encoded = Buffer.from(value).toString('base64');
      const result = await securityInteractive(`add-generic-password -U -s ${service} -a ${name} -w ${encoded}`);
      if (result.code !== 0) throw genericSecretError();
    },
    async delete(name) {
      const result = await securityArgs(['delete-generic-password', '-s', service, '-a', name]);
      if (result.code !== 0 && result.code !== 44) throw genericSecretError();
    },
  };
}
