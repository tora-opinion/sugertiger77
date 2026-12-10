import { stat } from 'node:fs/promises';
import type {
  Classification,
  FileEntry,
  LlmClient,
  LlmClassifyRequest,
  Platform,
  UserRules,
  Verdict,
} from 'r2-vault-contracts';
import type { Classifier, ClassifierOptions } from './index.js';
import { CLASSIFIER_RULES } from './rules/index.js';
import { isSafeLlmClassifyRequest, projectLlmClassifyRequest } from './llm-metadata.js';
import {
  fileExtension,
  globMatchNormalizedPath,
  isPathWithin,
  normalizeClassifierPath,
  parentPath,
  pathSegments,
} from './paths.js';

const SECRET_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.kdbx', '.jks', '.keystore', '.ppk']);
const SECRET_FILE_NAMES = new Set([
  'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', '.npmrc', '.netrc', '.git-credentials', 'credentials.json',
]);
const PERSONAL_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.bmp', '.tif', '.tiff', '.webp', '.heic', '.heif', '.avif',
  '.raw', '.cr2', '.cr3', '.nef', '.arw', '.dng', '.orf', '.rw2', '.psd',
  '.mp4', '.mov', '.m4v', '.avi', '.mkv', '.wmv', '.webm', '.mpeg', '.mpg', '.mts', '.m2ts',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp', '.rtf', '.pdf', '.csv',
]);
const SOURCE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rs', '.go', '.java', '.c', '.cc', '.cpp',
  '.h', '.hh', '.hpp', '.cs', '.swift', '.kt', '.kts', '.rb', '.php', '.vue', '.svelte', '.html',
  '.css', '.scss', '.sass', '.sql', '.sh', '.ps1', '.toml', '.yaml', '.yml', '.xml',
]);
const INSTALL_BODY_PATTERNS = [
  '**/steamapps/common/**', '**/Epic Games/**', '**/GOG Galaxy/Games/**', '**/Riot Games/**',
  '**/Battle.net/**', '**/Program Files/**', '**/Program Files (x86)/**', '/Applications/**',
] as const;
const EXPLICIT_SAVE_OR_CONFIG_PATTERNS = [
  '**/Documents/My Games/**', '**/Saved Games/**', '**/AppData/LocalLow/*/*/*.sav',
  '**/AppData/LocalLow/*/*/SaveGames/**', '**/steam/userdata/*/*/remote/**',
  '**/steamapps/userdata/*/*/remote/**', '**/Epic/LocalData/**', '**/GOG.com/Galaxy/storage/**',
  '**/Steam/config/**',
  '**/AppData/Roaming/Steam/config/**', '**/AppData/Local/EpicGamesLauncher/Saved/Config/**',
  '**/AppData/Local/GOG.com/Galaxy/config/**', '**/AppData/Roaming/Battle.net/**',
  '**/AppData/Roaming/EA Desktop/**', '**/AppData/Local/Ubisoft Game Launcher/**',
] as const;
const DEFINITE_GENERATED_DIRECTORY_NAMES = new Set([
  'dist', 'target', 'coverage', '.next', '.nuxt', '.output', '.turbo', '.vite',
  '.pytest_cache', '__pycache__',
]);
const AMBIGUOUS_GENERATED_DIRECTORY_NAMES = new Set(['build', 'out', 'bin', 'obj']);
const REPO_NONPERSONAL_DIRECTORY_NAMES = new Set([
  ...DEFINITE_GENERATED_DIRECTORY_NAMES,
  ...AMBIGUOUS_GENERATED_DIRECTORY_NAMES,
  'node_modules', '.git',
]);
const HEURISTIC_DIRECTORY_NAMES = new Set([
  'node_modules', '.npm', '.cache', 'pip-cache', 'pip cache', 'package cache',
]);
const BROWSER_CACHE_DIRECTORY_NAMES = new Set([
  'cache', 'caches', 'code cache', 'gpu cache', 'gpucache', 'service worker', 'shadercache', 'shader cache',
  'http-cache', 'http cache', 'cache2', 'startupcache',
]);
const INSTALL_EMBEDDED_SAVE_EXTENSIONS = new Set(['.sav', '.save', '.sgm', '.srm', '.ess', '.sl2']);
const INSTALL_EMBEDDED_CONFIG_EXTENSIONS = new Set(['.ini', '.cfg', '.conf']);
const INSTALL_EMBEDDED_SAVE_DIRECTORY_NAMES = new Set([
  'save', 'saves', 'savegame', 'savegames', 'savedgames', 'profiles', 'playerprofiles',
]);
const LLM_BATCH_SIZE = 100;
const LLM_TIMEOUT_MS = 30_000;

const PERSONAL_HOME_FOLDERS = ['documents', 'desktop', 'pictures', 'videos', 'music'] as const;
const BROWSER_PROFILE_MARKERS = [
  'google/chrome', 'microsoft/edge', 'firefox/profiles',
  'brave-browser', 'opera software/opera stable', 'application support/opera',
] as const;

interface LlmGroup {
  key: string;
  ext: string;
  parentDir: string;
  indices: number[];
  size: number;
}

type LlmOutcome = { verdict: Verdict; confidence: number; detail: string; reason: 'llm' | 'low-confidence' };

export function createClassifierImpl(opts: ClassifierOptions): Classifier {
  const platform = opts.platform;
  const home = normalizeClassifierPath(opts.homeDir, platform);
  const userRules = sanitizeUserRules(opts.userRules);
  const repoFsCache = new Map<string, Promise<boolean>>();

  return {
    async classify(entries: FileEntry[]): Promise<Classification[]> {
      const decisions: Array<Classification | null> = entries.map(() => null);
      const normalizedPaths = entries.map((entry) => normalizeClassifierPath(entry.path, platform));
      const repoRoots = findRepoRoots(normalizedPaths);

      for (let index = 0; index < entries.length; index += 1) {
        const path = normalizedPaths[index] ?? '';
        const userDecision = classifyUserRule(path, userRules, platform);
        if (userDecision !== null) {
          decisions[index] = makeClassification(
            entries[index]!.path,
            userDecision,
            'user-rule',
            'ユーザーが指定したルールに一致',
            1,
            userDecision === 'keep' && isSecret(path),
          );
          continue;
        }

        if (isSecret(path)) {
          decisions[index] = makeClassification(entries[index]!.path, 'keep', 'secret', '認証情報や秘密鍵を含む可能性があるため保護', 0.97, true);
          continue;
        }

        if (isTemporaryFile(path)) {
          if (isKnownDisposableTempLocation(path, platform)) {
            decisions[index] = makeClassification(entries[index]!.path, 'skip', 'heuristic', 'キャッシュ、一時ファイル、または再生成できるデータ', 0.92, false);
          } else {
            decisions[index] = makeClassification(
              entries[index]!.path,
              'review',
              'low-confidence',
              '拡張子だけでは一時ファイルか判断できないため確認が必要',
              0.35,
              false,
            );
          }
          continue;
        }

        const personalFolder = isInPersonalHomeFolder(path, home);
        const inInstallBody = matchesAnyInstallBody(path, platform);
        if (personalFolder && !inInstallBody && !isEditorRecoveryFile(path)) {
          decisions[index] = makeClassification(entries[index]!.path, 'keep', 'personal-file', 'ホームフォルダー内の個人ファイル', 0.94, false);
          continue;
        }

        const ext = fileExtension(path);
        const sourceCandidate = SOURCE_EXTENSIONS.has(ext);
        const segments = pathSegments(path);
        const mayNeedRepoContext = sourceCandidate || segments.some((segment) => REPO_NONPERSONAL_DIRECTORY_NAMES.has(segment));
        let repoRoot = findContainingRepoRoot(path, repoRoots);
        if (mayNeedRepoContext && repoRoot === null) {
          const filesystemRepoRoot = await findFilesystemRepoRoot(entries[index]!.path, platform, repoFsCache);
          if (filesystemRepoRoot !== null) {
            repoRoots.add(filesystemRepoRoot);
            repoRoot = filesystemRepoRoot;
          }
        }
        const inRepo = repoRoot !== null;
        const definiteGeneratedInRepo = inRepo && hasDirectoryWithinRepo(path, repoRoots, DEFINITE_GENERATED_DIRECTORY_NAMES);
        const ambiguousGeneratedInRepo = inRepo && hasDirectoryWithinRepo(path, repoRoots, AMBIGUOUS_GENERATED_DIRECTORY_NAMES);
        const nonPersonalRepoPath = inRepo && hasDirectoryWithinRepo(path, repoRoots, REPO_NONPERSONAL_DIRECTORY_NAMES);
        if (!inInstallBody && !nonPersonalRepoPath && PERSONAL_EXTENSIONS.has(ext)) {
          decisions[index] = makeClassification(entries[index]!.path, 'keep', 'personal-file', '写真・動画・書類などの個人ファイル', 0.9, false);
          continue;
        }
        if (!inInstallBody && sourceCandidate && inRepo && !nonPersonalRepoPath) {
          decisions[index] = makeClassification(entries[index]!.path, 'keep', 'personal-file', 'Gitリポジトリ内のソースコード', 0.91, false);
          continue;
        }

        if (inInstallBody && isInstallEmbeddedUserData(path)) {
          decisions[index] = makeClassification(
            entries[index]!.path,
            'review',
            'low-confidence',
            'インストール先内だがセーブまたはユーザー設定の可能性があるため確認が必要',
            0.42,
            false,
          );
          continue;
        }

        const rule = findRule(path, platform);
        if (rule !== null) {
          decisions[index] = makeClassification(entries[index]!.path, rule.verdict, 'rule-db', rule.detail, 0.9, false);
          continue;
        }

        if (isEditorRecoveryFile(path)) {
          decisions[index] = makeClassification(
            entries[index]!.path,
            'review',
            'low-confidence',
            'エディターの未保存ファイルの可能性があるため確認が必要',
            0.35,
            false,
          );
          continue;
        }

        if (isHeuristicSkip(path, home, definiteGeneratedInRepo, platform)) {
          decisions[index] = makeClassification(entries[index]!.path, 'skip', 'heuristic', 'キャッシュ、一時ファイル、または再生成できるデータ', 0.92, false);
          continue;
        }

        if (ambiguousGeneratedInRepo) {
          decisions[index] = makeClassification(
            entries[index]!.path,
            'review',
            'low-confidence',
            '生成物か手動管理のファイルか判断できないため確認が必要',
            0.4,
            false,
          );
        }
      }

      const undecidedGroups = groupUndecided(entries, normalizedPaths, decisions);
      if (opts.llm !== undefined) {
        for (let offset = 0; offset < undecidedGroups.length; offset += LLM_BATCH_SIZE) {
          const batch = undecidedGroups.slice(offset, offset + LLM_BATCH_SIZE);
          const outcomes = await classifyBatch(opts.llm, batch, opts.homeDir);
          for (const [batchIndex, group] of batch.entries()) {
            const outcome = outcomes.get(batchIndex) ?? fallbackLlmOutcome();
            for (const index of group.indices) {
              decisions[index] = makeClassification(entries[index]!.path, outcome.verdict, outcome.reason, outcome.detail, outcome.confidence, false);
            }
          }
        }
      }

      return decisions.map((decision, index) => decision ?? makeClassification(
        entries[index]!.path,
        'review',
        'low-confidence',
        '保存先かどうか判断できないため確認が必要',
        0.35,
        false,
      ));
    },
  };
}

function sanitizeUserRules(rules: UserRules | undefined): UserRules | undefined {
  if (rules === undefined || typeof rules !== 'object' || rules === null) return undefined;
  return {
    include: Array.isArray(rules.include) ? rules.include.filter((item): item is string => typeof item === 'string') : [],
    exclude: Array.isArray(rules.exclude) ? rules.exclude.filter((item): item is string => typeof item === 'string') : [],
  };
}

function classifyUserRule(path: string, rules: UserRules | undefined, platform: Platform): 'keep' | 'skip' | null {
  if (rules === undefined) return null;
  if (rules.include.some((pattern) => globMatchNormalizedPath(path, pattern, platform))) return 'keep';
  if (rules.exclude.some((pattern) => globMatchNormalizedPath(path, pattern, platform))) return 'skip';
  return null;
}

function isSecret(path: string): boolean {
  const segments = pathSegments(path);
  const basename = segments.at(-1) ?? '';
  const ext = fileExtension(path);
  if (SECRET_FILE_NAMES.has(basename)) return true;
  if (basename.startsWith('.env')) return true;
  if (SECRET_EXTENSIONS.has(ext)) return true;
  if (segments.includes('.ssh') || segments.includes('.gnupg')) return true;
  if (hasPathSequence(segments, ['.aws', 'credentials']) || hasPathSequence(segments, ['.aws', 'config']) ||
    hasPathSequence(segments, ['.kube', 'config']) || hasPathSequence(segments, ['.docker', 'config.json'])) {
    return true;
  }
  if (!isBrowserProfilePath(path)) return false;
  return basename === 'login data' || basename === 'logins.json' || basename === 'key4.db' ||
    basename === 'cookies.sqlite' || basename === 'cookies';
}

function isBrowserProfilePath(path: string): boolean {
  return BROWSER_PROFILE_MARKERS.some((marker) => path.includes(marker));
}

function isInPersonalHomeFolder(path: string, home: string): boolean {
  return PERSONAL_HOME_FOLDERS.some((folder) => isPathWithin(path, appendPath(home, folder)));
}

function matchesAnyInstallBody(path: string, platform: Platform): boolean {
  return INSTALL_BODY_PATTERNS.some((pattern) => globMatchNormalizedPath(path, pattern, platform));
}

function isInstallEmbeddedUserData(path: string): boolean {
  const segments = pathSegments(path);
  const ext = fileExtension(path);
  return INSTALL_EMBEDDED_SAVE_EXTENSIONS.has(ext) ||
    INSTALL_EMBEDDED_CONFIG_EXTENSIONS.has(ext) ||
    segments.some((segment) => INSTALL_EMBEDDED_SAVE_DIRECTORY_NAMES.has(segment));
}

function findRule(path: string, platform: Platform): (typeof CLASSIFIER_RULES)[number] | null {
  const installRule = CLASSIFIER_RULES.find((rule) => rule.id === 'install-bodies');
  if (installRule !== undefined && installRule.patterns.some((pattern) => globMatchNormalizedPath(path, pattern, platform)) &&
    !hasExplicitSaveOrConfigRule(path, platform)) {
    return installRule;
  }
  for (const rule of CLASSIFIER_RULES) {
    if (rule.platform !== 'any' && rule.platform !== platform) continue;
    if (rule.id === 'common-save-locations' && hasHeuristicDirectory(path)) continue;
    if (rule.patterns.some((pattern) => globMatchNormalizedPath(path, pattern, platform))) return rule;
  }
  return null;
}

function hasHeuristicDirectory(path: string): boolean {
  return pathSegments(path).some((segment) =>
    HEURISTIC_DIRECTORY_NAMES.has(segment) || BROWSER_CACHE_DIRECTORY_NAMES.has(segment) || segment === 'temp' || segment === 'tmp');
}

function hasExplicitSaveOrConfigRule(path: string, platform: Platform): boolean {
  return EXPLICIT_SAVE_OR_CONFIG_PATTERNS.some((pattern) => globMatchNormalizedPath(path, pattern, platform));
}

function isHeuristicSkip(path: string, home: string, definiteGeneratedInRepo: boolean, platform: Platform): boolean {
  if (isKnownDisposableTempLocation(path, platform)) return true;
  const ext = fileExtension(path);
  if (isPathWithin(path, appendPath(home, 'downloads')) && ['.exe', '.msi', '.dmg', '.pkg'].includes(ext)) return true;
  return definiteGeneratedInRepo;
}

function isKnownDisposableTempLocation(path: string, platform: Platform): boolean {
  const segments = pathSegments(path);
  if (segments.includes('node_modules')) return true;
  if (hasPathSequence(segments, ['.m2', 'repository']) || hasPathSequence(segments, ['.yarn', 'cache'])) return true;
  if (hasPathSequence(segments, ['pip', 'cache']) || hasPathSequence(segments, ['.cargo', 'registry']) ||
    hasPathSequence(segments, ['.gradle', 'caches'])) return true;
  if (segments.some((segment) => HEURISTIC_DIRECTORY_NAMES.has(segment))) return true;
  if (isBrowserProfilePath(path) && segments.some((segment) => BROWSER_CACHE_DIRECTORY_NAMES.has(segment))) return true;
  if (hasPathSequence(segments, ['library', 'caches']) || hasPathSequence(segments, ['appdata', 'local', 'temp'])) return true;
  return isRootLevelTempPath(segments, platform);
}

function isTemporaryFile(path: string): boolean {
  const ext = fileExtension(path);
  return ext === '.tmp' || ext === '.temp';
}

function isRootLevelTempPath(segments: readonly string[], platform: Platform): boolean {
  const rootChildIndex = platform === 'win32' && /^[a-z]:$/.test(segments[0] ?? '') ? 1 : 0;
  return segments.some((segment, index) => (segment === 'temp' || segment === 'tmp') && index === rootChildIndex);
}

function isEditorRecoveryFile(path: string): boolean {
  const basename = pathSegments(path).at(-1) ?? '';
  return basename.startsWith('.#') || /(?:\.sw[opn]|\.(?:bak|backup|bkp)\d*|\.orig|\.rej|~)$/.test(basename);
}

function appendPath(root: string, child: string): string {
  return `${root.replace(/\/$/, '')}/${child}`;
}

function hasPathSequence(segments: readonly string[], sequence: readonly string[]): boolean {
  for (let index = 0; index <= segments.length - sequence.length; index += 1) {
    if (sequence.every((segment, offset) => segments[index + offset] === segment)) return true;
  }
  return false;
}

function findRepoRoots(paths: readonly string[]): Set<string> {
  const roots = new Set<string>();
  for (const path of paths) {
    const segments = pathSegments(path);
    const gitIndex = segments.indexOf('.git');
    if (gitIndex < 0) continue;
    const root = pathFromSegments(path, segments.slice(0, gitIndex));
    roots.add(root);
  }
  return roots;
}

function findContainingRepoRoot(path: string, roots: ReadonlySet<string>): string | null {
  for (const root of roots) {
    if (root !== '.' && isPathWithin(path, root)) return root;
  }
  return null;
}

function hasDirectoryWithinRepo(
  path: string,
  roots: ReadonlySet<string>,
  directoryNames: ReadonlySet<string>,
): boolean {
  const segments = pathSegments(path);
  for (const root of roots) {
    if (root === '.' || !isPathWithin(path, root)) continue;
    const rootDepth = pathSegments(root).length;
    if (segments.slice(rootDepth).some((segment) => directoryNames.has(segment))) return true;
  }
  return false;
}

async function findFilesystemRepoRoot(
  originalPath: string,
  platform: Platform,
  cache: Map<string, Promise<boolean>>,
): Promise<string | null> {
  if (process.platform !== platform) return null;
  const originalParents = parentDirectories(originalPath, platform);
  for (const directory of originalParents) {
    const normalizedDirectory = normalizeClassifierPath(directory, platform);
    const cached = cache.get(normalizedDirectory);
    if (cached !== undefined) {
      if (await cached) return normalizedDirectory;
      continue;
    }
    const result = stat(`${directory.replace(/[\\/]+$/, '')}/.git`)
      .then((info) => info.isDirectory() || info.isFile())
      .catch(() => false);
    cache.set(normalizedDirectory, result);
    if (await result) return normalizedDirectory;
  }
  return null;
}

function parentDirectories(path: string, platform: Platform): string[] {
  const slashPath = path.replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/$/, '');
  const segments = slashPath.split('/').filter(Boolean);
  if (segments.length === 0) return [];
  const isDrivePath = platform === 'win32' && /^[A-Za-z]:$/.test(segments[0] ?? '');
  const parents: string[] = [];
  let count = segments.length - 1;
  while (count >= (isDrivePath ? 1 : 0)) {
    const parts = segments.slice(0, count);
    let parent = (slashPath.startsWith('/') ? '/' : '') + parts.join('/');
    if (isDrivePath && parts.length === 1) parent += '/';
    if (!parent && slashPath.startsWith('/')) parent = '/';
    if (parent) parents.push(parent);
    count -= 1;
  }
  return parents;
}

function pathFromSegments(path: string, segments: readonly string[]): string {
  const drive = /^([a-z]:)\//.exec(path)?.[1];
  const absolute = path.startsWith('/');
  const bodySegments = drive !== undefined && segments[0] === drive ? segments.slice(1) : segments;
  const body = bodySegments.join('/');
  if (drive !== undefined) return `${drive}/${body}`.replace(/\/$/, '') || `${drive}/`;
  if (absolute) return `/${body}`.replace(/\/$/, '') || '/';
  return body || '.';
}

function groupUndecided(
  entries: readonly FileEntry[],
  normalizedPaths: readonly string[],
  decisions: readonly (Classification | null)[],
): LlmGroup[] {
  const groups = new Map<string, LlmGroup>();
  for (let index = 0; index < entries.length; index += 1) {
    if (decisions[index] !== null) continue;
    const path = normalizedPaths[index] ?? '';
    const ext = fileExtension(path);
    const normalizedParentDir = parentPath(path);
    const sourceSize = entries[index]!.size;
    const size = Number.isSafeInteger(sourceSize) && sourceSize >= 0 ? sourceSize : 0;
    const sizeBand = Math.floor(Math.log2(Math.max(1, size)));
    const key = JSON.stringify([ext, normalizedParentDir, sizeBand]);
    const existing = groups.get(key);
    if (existing !== undefined) {
      existing.indices.push(index);
      continue;
    }
    groups.set(key, {
      key,
      ext,
      size,
      parentDir: originalParentDir(entries[index]!.path),
      indices: [index],
    });
  }
  return [...groups.values()];
}

function originalParentDir(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  if (trimmed.length === 0) return '.';
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (slash < 0) return '.';
  if (slash === 0) return trimmed.slice(0, 1);
  if (slash === 2 && /^[A-Za-z]:/.test(trimmed)) return trimmed.slice(0, 3);
  return trimmed.slice(0, slash);
}

async function classifyBatch(
  llm: LlmClient,
  batch: readonly LlmGroup[],
  homeDir: string,
): Promise<Map<number, LlmOutcome>> {
  const fallback = fallbackLlmOutcome();
  const fallbackAll = (): Map<number, LlmOutcome> => new Map(batch.map((_, index) => [index, fallback]));
  let response: unknown;
  try {
    const request: LlmClassifyRequest = projectLlmClassifyRequest(
      batch.map((group) => ({ ext: group.ext, size: group.size, parentDir: group.parentDir })),
      homeDir,
    );
    if (!isSafeLlmClassifyRequest(request)) return fallbackAll();
    response = await withTimeout(Promise.resolve(llm.classify(request)), LLM_TIMEOUT_MS);
  } catch {
    return fallbackAll();
  }
  if (!isRecord(response) || !Array.isArray(response.results)) return fallbackAll();

  const outcomes = new Map<number, LlmOutcome>();
  const seen = new Set<number>();
  for (const rawResult of response.results) {
    if (!isRecord(rawResult) || !Number.isSafeInteger(rawResult.index)) continue;
    const index = rawResult.index as number;
    if (index < 0 || index >= batch.length) continue;
    if (seen.has(index)) {
      outcomes.set(index, fallback);
      continue;
    }
    seen.add(index);
    if ((rawResult.verdict !== 'keep' && rawResult.verdict !== 'skip') || typeof rawResult.confidence !== 'number' ||
      !Number.isFinite(rawResult.confidence) || rawResult.confidence < 0 || rawResult.confidence > 1) {
      outcomes.set(index, fallback);
      continue;
    }
    const confident = rawResult.confidence >= 0.7;
    outcomes.set(index, {
      verdict: confident ? rawResult.verdict : 'review',
      confidence: rawResult.confidence,
      reason: confident ? 'llm' : 'low-confidence',
      detail: confident ? 'ファイル情報をもとに自動判定' : '自動判定の確信度が低いため確認が必要',
    });
  }

  for (let index = 0; index < batch.length; index += 1) {
    if (!outcomes.has(index)) outcomes.set(index, fallback);
  }
  return outcomes;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error('LLM request timed out')), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fallbackLlmOutcome(): LlmOutcome {
  return {
    verdict: 'review', reason: 'low-confidence', confidence: 0.25,
    detail: '自動判定を利用できないため確認が必要',
  };
}

function makeClassification(
  path: string,
  verdict: Verdict,
  reason: Classification['reason'],
  detail: string,
  confidence: number,
  sensitive: boolean,
): Classification {
  return { path, verdict, reason, detail, confidence, sensitive };
}
