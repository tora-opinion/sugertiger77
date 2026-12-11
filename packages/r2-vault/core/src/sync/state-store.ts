import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { TextDecoder } from 'node:util';

// 端末ローカルの同期状態の保存先。他端末のファイルを「消えた」と誤認しないために、
// この端末が過去にアップロード/確認したことのあるパス(knownPaths)を覚えておく。
// 署名は司令塔が固定済み（J4=同期エンジンがこの署名に依存している）。署名を変えず、中身だけ実装すること。

export interface SyncState {
  version: 1;
  /** この端末が過去にアップロードまたは確認したパス（マニフェストのキーと同じ表記）。重複なし、辞書順。 */
  knownPaths: string[];
  updatedAt: string; // ISO8601
}

export interface SyncStateStore {
  /** 保存済みの状態。無い/壊れている場合は**空の状態**を返す（フェイルセーフ: knownPathsが空なら何も「消えた」扱いにならない）。 */
  load(): Promise<SyncState>;
  /** 原子的に保存する（途中で落ちても旧状態か新状態のどちらかが読める）。 */
  save(state: SyncState): Promise<void>;
}

export function emptySyncState(now?: Date): SyncState {
  return { version: 1, knownPaths: [], updatedAt: (now ?? new Date()).toISOString() };
}

const ISO_DATE_TIME_PATTERN = /^([+-]\d{6}|\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

function isValidIso8601DateTime(value: string): boolean {
  const match = ISO_DATE_TIME_PATTERN.exec(value);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return false;

  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthLengths = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day > monthLengths[month - 1]) return false;

  const timezone = match[7];
  if (timezone !== 'Z') {
    const offsetHour = Number(timezone.slice(1, 3));
    const offsetMinute = Number(timezone.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) return false;
  }
  return Number.isFinite(Date.parse(value));
}

function normalizeSyncState(state: unknown): SyncState {
  if (typeof state !== 'object' || state === null || Array.isArray(state)) {
    throw new TypeError('Invalid sync state');
  }

  const { version, knownPaths, updatedAt } = state as Partial<Record<keyof SyncState, unknown>>;
  if (version !== 1 || !Array.isArray(knownPaths)
    || typeof updatedAt !== 'string' || !isValidIso8601DateTime(updatedAt)) {
    throw new TypeError('Invalid sync state');
  }

  const paths = new Set<string>();
  for (const path of knownPaths as unknown[]) {
    if (typeof path !== 'string' || /\p{Cc}/u.test(path)) {
      throw new TypeError('Invalid path in sync state');
    }
    paths.add(path);
  }
  return { version, knownPaths: [...paths].sort(), updatedAt };
}

let saveQueue = Promise.resolve();

function enqueueSave(write: () => Promise<void>): Promise<void> {
  const result = saveQueue.then(write);
  saveQueue = result.catch(() => {});
  return result;
}

/** テスト/既定用のメモリ実装。load は保存された内容のコピーを返す（呼び出し側の変更が内部に影響しない）。 */
export function createMemoryStateStore(initial?: SyncState): SyncStateStore {
  let state = initial === undefined ? emptySyncState() : normalizeSyncState(initial);
  return {
    async load() {
      return { ...state, knownPaths: [...state.knownPaths] };
    },
    async save(input) {
      state = normalizeSyncState(input);
    },
  };
}

/** JSONファイル実装。親ディレクトリが無ければ作る。一時ファイルに書いてから rename で原子的に置き換える。壊れたJSON・形式違いは空状態として扱う（例外にしない）。 */
export function createFileStateStore(filePath: string): SyncStateStore {
  const targetPath = resolve(filePath);
  const targetDirectory = dirname(targetPath);
  const decoder = new TextDecoder('utf-8', { fatal: true });

  return {
    async load() {
      try {
        const contents = decoder.decode(await readFile(targetPath));
        return normalizeSyncState(JSON.parse(contents));
      } catch {
        return emptySyncState();
      }
    },
    async save(state) {
      const contents = JSON.stringify(normalizeSyncState(state));
      return enqueueSave(async () => {
        await mkdir(targetDirectory, { recursive: true });
        const temporaryPath = join(targetDirectory, `.sync-state-${randomUUID()}.tmp`);
        const file = await open(temporaryPath, 'wx', 0o600);
        try {
          try {
            await file.writeFile(contents, 'utf8');
          } finally {
            await file.close();
          }
          await rename(temporaryPath, targetPath);
        } catch (error) {
          await rm(temporaryPath, { force: true });
          throw error;
        }
      });
    },
  };
}
