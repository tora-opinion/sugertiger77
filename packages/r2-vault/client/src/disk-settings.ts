import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join, posix, win32 } from 'node:path';
import { DiskDestinationError, isDiskBackupPath, isDiskIdentity, type DiskIdentity } from 'r2-vault-core';
import type { SecretStore } from './key-store.js';
import { VaultServiceError, type BackupDestination } from './types.js';

const GRACE_MS = 7 * 24 * 60 * 60_000;

export function validateDiskPath(value: unknown, platform: 'win32' | 'darwin'): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 32_768 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new VaultServiceError('invalid_input', '保存先のフォルダーを確認してください。');
  }
  const path = platform === 'win32' ? win32.normalize(value) : posix.normalize(value);
  const absolute = platform === 'win32'
    ? /^[a-z]:\\/iu.test(path) || /^\\\\[^.?!\\][^\\]*\\[^\\]+/u.test(path)
    : posix.isAbsolute(path);
  if (!absolute || isDiskBackupPath(path, platform)) {
    throw new VaultServiceError('invalid_input', '保存先のフォルダーを確認してください。');
  }
  return path;
}

export function validateDestination(value: unknown, platform: 'win32' | 'darwin'): BackupDestination {
  if (value === undefined) return { kind: 'cloud' };
  if (isRecord(value) && value.kind === 'cloud' && Object.keys(value).length === 1) return { kind: 'cloud' };
  if (isRecord(value) && value.kind === 'disk' && Object.keys(value).length === 2) {
    return { kind: 'disk', path: validateDiskPath(value.path, platform) };
  }
  throw new VaultServiceError('invalid_input', '保存先を確認してください。');
}

export function diskErrorToService(error: DiskDestinationError): VaultServiceError {
  switch (error.code) {
    case 'destination_full': return new VaultServiceError(error.code, '保存先ディスクの空き容量が不足しています（1 GiB の空きを残します）。');
    case 'destination_unavailable': return new VaultServiceError(error.code, '保存先ディスクにアクセスできません。選んだディスクとフォルダーを確認してください。');
    case 'destination_state_corrupt': return new VaultServiceError(error.code, '保管庫の状態を確認できません。保管庫を保全し、復旧手順を確認してください。');
    case 'busy': return new VaultServiceError(error.code, '別の処理が保存先ディスクを使用しています。');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function readJson(path: string): Promise<unknown> {
  return readFile(path, 'utf8').then((raw) => JSON.parse(raw) as unknown).catch(() => undefined);
}

interface DiskRegistration extends DiskIdentity {
  path?: string;
}

export function createDiskSettings(
  dataDir: string, platform: 'win32' | 'darwin', secrets: SecretStore, atomicWrite: (path: string, value: string) => Promise<void>,
) {
  const directory = join(dataDir, 'disk-destinations');
  function owner(apiUrl: string, userId: string) {
    return { userId, accountId: digest(JSON.stringify([apiUrl, userId])) };
  }
  function pathId(apiUrl: string, path: string): string {
    const normalized = platform === 'win32' ? path.toLowerCase().replace(/\\+$/u, '') : path.replace(/\/+$/u, '');
    return digest(JSON.stringify([apiUrl, normalized]));
  }
  const grantName = (accountId: string) => `disk-grant-${accountId.slice(0, 53)}`;
  const labelName = (accountId: string) => `disk-label-${accountId.slice(0, 53)}`;
  function belongsToApi(value: unknown, apiUrl: string): value is DiskIdentity {
    return isDiskIdentity(value) && value.accountId === owner(apiUrl, value.userId).accountId;
  }

  async function registrations(apiUrl: string, knownPath?: string): Promise<DiskRegistration[]> {
    const knownId = knownPath === undefined ? undefined : pathId(apiUrl, knownPath);
    const names = await readdir(directory).catch((error: unknown) => {
      if (isRecord(error) && error.code === 'ENOENT') return [];
      throw new VaultServiceError('internal', '登録済みの保管庫を読み取れません。');
    });
    const result = new Map<string, DiskRegistration>();
    for (const name of names) {
      const match = /^binding-([a-f0-9]{64})(?:-([a-f0-9]{64}))?\.json$/u.exec(name);
      if (!match) continue;
      const value = await readJson(join(directory, name));
      if (!belongsToApi(value, apiUrl) || !isRecord(value)) continue;
      const identity = { userId: value.userId, accountId: value.accountId, vaultId: value.vaultId };
      let path: string | undefined;
      if (match[2] === undefined) {
        if (knownId === match[1]) path = knownPath;
      } else {
        if (match[2] !== value.accountId) continue;
        try {
          path = validateDiskPath(value.path, platform);
        } catch {
          continue;
        }
        if (match[1] !== pathId(apiUrl, path)) continue;
      }
      const id = `${match[1]}-${identity.vaultId}`;
      if (!result.has(id) || match[2] !== undefined) result.set(id, { ...identity, path });
    }
    return [...result.values()];
  }

  async function readGrant(accountId: string, token: string) {
    const grant: unknown = await secrets.get(grantName(accountId))
      .then((stored) => stored && JSON.parse(Buffer.from(stored).toString('utf8')) as unknown).catch(() => undefined);
    if (!isRecord(grant) || grant.accountId !== accountId || grant.login !== digest(token)
      || typeof grant.checkedAt !== 'number' || !Number.isSafeInteger(grant.checkedAt)) return undefined;
    return { allowed: grant.allowed === true, checkedAt: grant.checkedAt };
  }

  return {
    owner,
    registrations,
    samePath: (apiUrl: string, left: string, right: string) => pathId(apiUrl, left) === pathId(apiUrl, right),
    async saveBinding(apiUrl: string, path: string, identity: DiskIdentity, account: string): Promise<void> {
      const file = join(directory, `binding-${pathId(apiUrl, path)}-${identity.accountId}.json`);
      try {
        await secrets.set(labelName(identity.accountId), Buffer.from(account));
      } catch {
        throw new VaultServiceError('internal', 'ディスク保管庫のアカウント情報を端末に保存できません。');
      }
      const { accountId, userId, vaultId } = identity;
      await atomicWrite(file, JSON.stringify({ accountId, userId, vaultId, path }));
    },
    async accountLabel(accountId: string): Promise<string | undefined> {
      const stored = await secrets.get(labelName(accountId)).catch(() => null);
      const label = stored ? Buffer.from(stored).toString('utf8') : '';
      if (label.length > 0 && label.length <= 254 && !/[\u0000-\u001f\u007f]/u.test(label)) return label;
    },
    async clearAccount(accountId: string): Promise<void> {
      await Promise.all([secrets.delete(grantName(accountId)), secrets.delete(labelName(accountId))]);
    },
    async confirm(accountId: string, token: string, allowed: boolean): Promise<void> {
      try {
        await secrets.set(grantName(accountId), Buffer.from(JSON.stringify({
          accountId, login: digest(token), checkedAt: Date.now(), allowed,
        })));
      } catch {
        throw new VaultServiceError('internal', 'ディスク保存の契約確認を端末に保存できません。');
      }
    },
    async revokeLogin(accountId: string, token: string): Promise<void> {
      if (!(await readGrant(accountId, token))?.allowed) return;
      try {
        await secrets.delete(grantName(accountId));
      } catch {
        throw new VaultServiceError('internal', 'ディスク保存の契約確認を取り消せません。');
      }
    },
    async allowedOffline(accountId: string, token: string): Promise<boolean> {
      const grant = await readGrant(accountId, token);
      if (!grant?.allowed) return false;
      const age = Date.now() - grant.checkedAt;
      return age >= 0 && age <= GRACE_MS;
    },
    statusPath: (vaultId: string) => join(directory, `status-${vaultId}.json`),
  };
}
