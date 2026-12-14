import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, realpath, rename, rmdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  assertIdentity, connectDiskVault, directory, DISK_BACKUP_DIRECTORY, DiskDestinationError, diskIoError, errno,
  isRecord, MARKER, OBJECTS_DIRECTORY, PARTS_DIRECTORY, readJson, readMarker, regularFile, requireFreeSpace,
  STAGING_KEY, STATE_FILE, syncDirectory, unlinkIfPresent, validAccount, validDiskObjectKey, writeJson, type DiskIdentity,
} from './disk-files.js';

export interface StorageState {
  // Index + 1 is the adopted version. The keys also serve as adoption receipts.
  adopted: string[];
  deletionEpoch: number;
}

const SLOTS = ['manifest-state-a.json', 'manifest-state-b.json'] as const;
const LEGACY_ARCHIVE = 'manifest-state.legacy.json';
export const EVIDENCE_DIRECTORY = '.published-manifests';
const EVIDENCE = /^(\d+)-(\d+)-[a-f0-9]{64}-(?:empty|manifest-[A-Za-z0-9_-]{16,64}\.enc)$/u;

export function diskCounter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function sequence(state: StorageState): number {
  return state.adopted.length + state.deletionEpoch;
}

function stateValue(value: unknown): StorageState | undefined {
  if (!isRecord(value) || !diskCounter(value.deletionEpoch) || !Array.isArray(value.adopted)
    || !value.adopted.every((key: unknown) => validDiskObjectKey(key) && STAGING_KEY.test(key))
    || new Set(value.adopted.map((key: string) => key.toLowerCase())).size !== value.adopted.length) return undefined;
  const state = { adopted: value.adopted, deletionEpoch: value.deletionEpoch };
  return diskCounter(sequence(state)) ? state : undefined;
}

function checksum(state: StorageState): string {
  return createHash('sha256').update(JSON.stringify([sequence(state), state.adopted, state.deletionEpoch])).digest('hex');
}

function evidenceName(state: StorageState): string {
  return `${state.adopted.length}-${state.deletionEpoch}-${checksum(state)}-${state.adopted.at(-1) ?? 'empty'}`;
}

async function readSlot(path: string): Promise<StorageState | undefined> {
  const value = await readJson(path).catch((error: unknown) => {
    if (error instanceof SyntaxError || errno(error) === 'ENOENT') return undefined;
    throw error;
  });
  const state = stateValue(value);
  return state && isRecord(value) && value.sequence === sequence(state) && value.checksum === checksum(state)
    ? state : undefined;
}

function corrupt(): never {
  throw new DiskDestinationError('destination_state_corrupt');
}

type LoadedDiskState = {
  state: StorageState; legacy: boolean; witnessPending: boolean;
};

async function readDiskEvidence(objects: string): Promise<Set<string>> {
  const evidencePath = join(objects, EVIDENCE_DIRECTORY);
  const evidenceInfo = await directory(evidencePath).catch((error: unknown) => {
    if (errno(error) === 'ENOENT') return undefined;
    throw error;
  });
  return new Set(evidenceInfo ? (await readdir(evidencePath)).filter((name) => !name.startsWith('.tmp-')) : []);
}

export function isRetryableDiskStateRead(error: unknown): boolean {
  return errno(error) === 'ENOENT' || (error instanceof DiskDestinationError
    && ['busy', 'destination_state_corrupt', 'destination_unavailable'].includes(error.code));
}

export async function loadDiskState(root: string, objects: string, concurrentReader = false): Promise<LoadedDiskState> {
  const evidence = await readDiskEvidence(objects);
  try {
    return await validateDiskState(root, objects, evidence);
  } catch (error) {
    if (concurrentReader && isRetryableDiskStateRead(error)) {
      // A writer can finish and remove its lock before the reader observes the failure.
      const latest = await readDiskEvidence(objects);
      if (evidence.size !== latest.size || [...evidence].some((name) => !latest.has(name))) {
        throw new DiskDestinationError('busy');
      }
    }
    throw error;
  }
}

async function validateDiskState(root: string, objects: string, evidence: ReadonlySet<string>): Promise<LoadedDiskState> {
  const evidencePath = join(objects, EVIDENCE_DIRECTORY);
  const slots = await Promise.all(SLOTS.map((name) => regularFile(join(root, name))));
  const candidates = (await Promise.all(SLOTS.map((name, index) => slots[index] ? readSlot(join(root, name)) : undefined)))
    .filter((candidate) => candidate !== undefined).sort((left, right) => sequence(right) - sequence(left));
  let state: StorageState | undefined;
  let witnessPending = false;
  const legacy = !!(await regularFile(join(root, STATE_FILE)));
  if (legacy) {
    // A legacy file restored after migration could have been used by an old writer.
    if (await regularFile(join(root, LEGACY_ARCHIVE))) corrupt();
    const value = await readJson(join(root, STATE_FILE)).catch((error: unknown) => {
      if (error instanceof SyntaxError) corrupt();
      throw error;
    });
    state = stateValue(value);
    if (!state || !isRecord(value) || !diskCounter(value.retiredCount)
      || value.retiredCount > Math.max(0, state.adopted.length - 1)) corrupt();
    // During migration the original stays authoritative until it is archived.
    // Any visible slots/witness must match the one deterministic migration state.
    const migrationWitness = evidenceName(migratedDiskState(state));
    if (candidates.length !== slots.filter(Boolean).length
      || candidates.some((candidate) => evidenceName(candidate) !== migrationWitness)
      || (evidence.size > 0 && (evidence.size !== 1 || !evidence.has(migrationWitness)
        || !(await regularFile(join(evidencePath, migrationWitness)))))) corrupt();
  } else {
    const [newest, previous] = candidates;
    if (!newest) corrupt();
    state = newest;
    if (previous && (previous.deletionEpoch > state.deletionEpoch
      || previous.adopted.some((name, index) => state?.adopted[index] !== name))) corrupt();
    let witness = evidenceName(state);
    for (const name of evidence) {
      const match = EVIDENCE.exec(name);
      if (!match) corrupt();
      const version = Number(match[1]);
      const epoch = Number(match[2]);
      if (!diskCounter(version) || !diskCounter(epoch) || version > state.adopted.length || epoch > state.deletionEpoch
        || (version === state.adopted.length && epoch === state.deletionEpoch && name !== witness)) corrupt();
    }
    if (!evidence.has(witness)) {
      // The only permitted gap is the next slot, durable before its witness.
      const priorWitnesses = [];
      if (state.adopted.length) priorWitnesses.push(evidenceName({ ...state, adopted: state.adopted.slice(0, -1) }));
      if (state.deletionEpoch) priorWitnesses.push(evidenceName({ ...state, deletionEpoch: state.deletionEpoch - 1 }));
      const prior = priorWitnesses.filter((name) => evidence.has(name));
      if (prior.length !== 1) corrupt();
      witness = prior[0]!;
      witnessPending = true;
    }
    if (!(await regularFile(join(evidencePath, witness)))) corrupt();
  }
  const active = state.adopted.at(-1);
  if (active && !(await regularFile(join(objects, active)))) corrupt();
  return { state, legacy, witnessPending };
}

export function migratedDiskState(state: StorageState): StorageState {
  // A legacy pending stage has no independent deletion witness.
  return { ...state, deletionEpoch: state.deletionEpoch + 1 };
}

export async function writeDiskState(
  root: string, objects: string, state: StorageState, checkWriter: () => Promise<void>,
  ensureSpace: (size: number) => Promise<void>, initialize = false,
): Promise<void> {
  if (!diskCounter(sequence(state))) corrupt();
  const record = { ...state, sequence: sequence(state), checksum: checksum(state) };
  await ensureSpace(Buffer.byteLength(JSON.stringify(record)) * (initialize ? 2 : 1) + 4);
  const targets = initialize ? SLOTS : [SLOTS[record.sequence % 2]!];
  for (const name of targets) await writeJson(join(root, name), record, checkWriter);
  await writeDiskWitness(root, objects, state, checkWriter);
}

export async function writeDiskWitness(root: string, objects: string, state: StorageState, checkWriter: () => Promise<void>): Promise<void> {
  // Re-sync the slots before advancing the independent rollback witness, including after an interrupted write.
  await checkWriter();
  await syncDirectory(root);
  const evidencePath = join(objects, EVIDENCE_DIRECTORY);
  await checkWriter();
  await mkdir(evidencePath).catch((error: unknown) => { if (errno(error) !== 'EEXIST') throw error; });
  const initial = await directory(evidencePath);
  if ((await directory(objects)).dev !== initial.dev) corrupt();
  await syncDirectory(objects);
  await writeJson(join(evidencePath, evidenceName(state)), null, async () => {
    await checkWriter();
    const current = await directory(evidencePath);
    if (current.dev !== initial.dev || current.ino !== initial.ino) corrupt();
  });
}

export async function archiveLegacyDiskState(root: string, checkWriter: () => Promise<void>): Promise<void> {
  const original = join(root, STATE_FILE);
  if (!(await regularFile(original))) return;
  await checkWriter();
  await rename(original, join(root, LEGACY_ARCHIVE));
  await syncDirectory(root);
}

export async function selectDiskVault(path: string, owner: Omit<DiskIdentity, 'vaultId'>): Promise<DiskIdentity> {
  try {
    if (!isAbsolute(path) || !validAccount({ ...owner })) throw new DiskDestinationError('destination_unavailable');
    const selected = await realpath(path);
    const selectedInfo = await directory(selected);
    const parent = join(selected, DISK_BACKUP_DIRECTORY);
    const root = join(parent, owner.userId);
    await mkdir(parent).catch((error: unknown) => { if (errno(error) !== 'EEXIST') throw error; });
    const parentInfo = await directory(parent);
    const guard = async () => {
      const current = await directory(selected);
      const currentParent = await directory(parent);
      if (current.dev !== selectedInfo.dev || current.ino !== selectedInfo.ino
        || currentParent.dev !== parentInfo.dev || currentParent.ino !== parentInfo.ino
        || currentParent.dev !== selectedInfo.dev) throw new DiskDestinationError('destination_unavailable');
    };
    // Publish a complete vault directory in one rename. The final path is never
    // created by backup or restore, even if a mount point still exists.
    const existing = await directory(root).catch((error: unknown) => {
      if (errno(error) !== 'ENOENT') throw error;
      return undefined;
    });
    if (!existing) {
      await requireFreeSpace(selected, 4096);
      const identity = { ...owner, vaultId: randomUUID() };
      const temporary = join(parent, `.init-${identity.vaultId}`);
      await guard();
      await mkdir(temporary, { mode: 0o700 });
      const objects = join(temporary, OBJECTS_DIRECTORY);
      const initialState = { adopted: [], deletionEpoch: 0 };
      try {
        await mkdir(objects);
        await mkdir(join(temporary, PARTS_DIRECTORY));
        await writeDiskState(temporary, objects, initialState, guard, (size) => requireFreeSpace(selected, size), true);
        await writeJson(join(temporary, MARKER), { ...identity, formatVersion: 1, createdAt: new Date().toISOString() }, guard);
        await guard();
        await rename(temporary, root).catch((error: unknown) => {
          if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(String(errno(error)))) throw error;
        });
        await syncDirectory(parent);
      } finally {
        const evidence = join(objects, EVIDENCE_DIRECTORY);
        await unlinkIfPresent(join(evidence, evidenceName(initialState))).catch(() => undefined);
        await rmdir(evidence).catch(() => undefined);
        for (const file of [...SLOTS, MARKER]) await unlinkIfPresent(join(temporary, file)).catch(() => undefined);
        for (const dir of [OBJECTS_DIRECTORY, PARTS_DIRECTORY]) await rmdir(join(temporary, dir)).catch(() => undefined);
        await rmdir(temporary).catch(() => undefined);
      }
    }
    await guard();
    await directory(root);
    const marker = await readMarker(root);
    assertIdentity(marker, owner);
    await connectDiskVault(path, marker);
    return marker;
  } catch (error) {
    throw diskIoError(error);
  }
}
