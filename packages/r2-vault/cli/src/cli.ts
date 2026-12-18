import { isAbsolute } from 'node:path';
import { AI_ADDON_PRICE_JPY, PAID_PLAN_IDS, PLAN_PRICE_JPY } from 'r2-vault-contracts';
import type { PaidPlanId, PlanId } from 'r2-vault-contracts';
import { DiskPlanNotAllowedError, isDiskVaultId, VaultServiceError, type AccountInfo, type BackupDestination, type BackupResult, type PlanReport, type RestoreRequest, type RestoreResult, type RunStatus, type VaultConfig, type VaultService } from 'r2-vault-client';
import { CliArgumentError, normalizeApiUrl, type ParsedCliArgs, parseCliArguments } from './args.js';
import { PromptInterruptedError, type Output, type Prompter } from './io.js';

export const CLI_VERSION = '0.1.0';

export interface CliDependencies {
  service?: VaultService;
  /** 明示された R2VAULT_API_URL。--api-url が指定された場合はそちらを優先する */
  apiUrlOverride?: string;
  allowApiUrlOverride?: boolean;
  prompter: Prompter;
  output: Output;
  abortSignal?: AbortSignal;
  now?: () => Date;
  openExternal?: (url: string) => Promise<void>;
}

const AI_ADDON_GUIDANCE = `AI 分類は別オプション（月 ¥${AI_ADDON_PRICE_JPY}、Plus 以上で追加可）。`;
const HELP = `r2vault ${CLI_VERSION} — PC のファイルを暗号化してバックアップ

使い方: r2vault [共通オプション] <コマンド> [引数]

コマンド:
  signup                              アカウント登録と鍵作成
  login                               ログイン
  logout                              ログアウト
  whoami                              アカウント、契約と使用量を表示
  plan                                バックアップ対象を確認（dry-run）
  backup                              バックアップを実行
  restore <destDir>                   ファイルを復元
  versions                            保存されている世代を一覧表示
  disk-vaults                         この端末に登録済みのディスク保管庫を表示
  status                              保存先と最後のバックアップ結果を表示
  config get [key]                    設定を表示
  config set <key> <value>            設定を変更
  billing checkout <plus|pro|ultra> [--ai]  Checkout URL を取得（--ai で AI 分類も申し込み）
  billing ai on|off                   AI 分類オプションを追加・解除
  billing portal                      顧客ポータル URL を取得
  account delete                      アカウントとデータを削除

共通オプション:
  --api-url <url>    開発用 API URL（R2VAULT_DEV=1 の場合。R2VAULT_API_URL でも指定可）
  --data-dir <path>  データ保存先（R2VAULT_HOME でも指定可）
  --json             JSON 形式で出力
  --yes              確認プロンプトを省略（一部の確認は必須）
  --verbose          エラー時にスタックを表示
  -h, --help         このヘルプ
  -v, --version      バージョン

restore オプション: --as-of <ISO8601|7d> --prefix <path>
  同名のファイルは上書きせず、未復元として終了コード 1 を返します。
restore / versions オプション: --disk-path <path>（以前に設定したディスクを読む）
  --vault-id <id>   同じパスの保管庫を区別（--disk-path と併用）
config set destination cloud | config set destination disk <path>
${AI_ADDON_GUIDANCE}
billing checkout / portal のオプション: --open（HTTPS URL のみブラウザーで開く）
config set include|exclude add|delete <glob>  glob を追加・削除（get で一覧）
`;
const BILLING_CHECKOUT_USAGE = '料金プランは plus、pro、ultra です。使い方: r2vault billing checkout <plus|pro|ultra> [--ai]';

export async function runCli(argv: string[], dependencies: CliDependencies): Promise<number> {
  let parsed: ParsedCliArgs | undefined;
  try {
    parsed = parseCliArguments(argv);
    if (parsed.options.help) {
      dependencies.output.stdout.write(HELP);
      return 0;
    }
    if (parsed.options.version) {
      dependencies.output.stdout.write(`${CLI_VERSION}\n`);
      return 0;
    }
    return await execute(parsed, dependencies);
  } catch (error) {
    return reportError(error, dependencies, parsed, argv.includes('--json'));
  }
}

async function execute(parsed: ParsedCliArgs, deps: CliDependencies): Promise<number> {
  const { command, positionals, options } = parsed;
  validateCommandArguments(parsed, deps.now?.() ?? new Date());
  if (!deps.allowApiUrlOverride && (options.apiUrl !== undefined
    || (command === 'config' && positionals[0] === 'set' && positionals[1] === 'api-url'))) {
    throw new CliArgumentError('API URL の変更は R2VAULT_DEV=1 の場合に利用できます。');
  }
  const requestedApiUrl = deps.allowApiUrlOverride ? options.apiUrl ?? deps.apiUrlOverride : undefined;
  const apiUrlOverride = requestedApiUrl === undefined ? undefined : normalizeApiUrl(requestedApiUrl);
  const service = deps.service;
  if (!service) throw new Error('サービスを初期化できませんでした。');
  if (apiUrlOverride !== undefined) await applyApiUrlOverride(service, apiUrlOverride, deps.output.stderr);

  switch (command) {
    case 'signup':
      requireCount(positionals, 0);
      return signup(service, options.json, deps);
    case 'login':
      requireCount(positionals, 0);
      return login(service, options.json, deps);
    case 'logout':
      requireCount(positionals, 0);
      await service.signOut();
      writeData(deps.output, options.json, { loggedOut: true }, 'ログアウトしました。');
      return 0;
    case 'whoami': {
      requireCount(positionals, 0);
      const account = await service.getAccount();
      writeData(deps.output, options.json, { ...account, planSummary: accountPlanSummary(account) }, formatAccount(account));
      return 0;
    }
    case 'plan': {
      requireCount(positionals, 0);
      const report = await service.plan({ signal: deps.abortSignal });
      writeData(deps.output, options.json, report, formatPlan(report));
      return 0;
    }
    case 'backup': {
      requireCount(positionals, 0);
      const progress = progressWriter(deps);
      let result: BackupResult;
      try {
        result = await service.backup({ signal: deps.abortSignal, onProgress: progress.onProgress });
      } finally {
        progress.finish();
      }
      writeData(deps.output, options.json, result, formatBackup(result));
      if (result.failed.length > 0) return 1;
      return result.deferredUploads ? 4 : 0;
    }
    case 'restore': {
      requireCount(positionals, 1);
      if (!positionals[0]) throw new CliArgumentError('復元先ディレクトリを指定してください。');
      const request: RestoreRequest = { destDir: positionals[0]! };
      if (options.diskPath !== undefined) request.diskPath = options.diskPath;
      if (options.vaultId !== undefined) request.vaultId = options.vaultId;
      if (options.asOf !== undefined) request.asOf = parseAsOf(options.asOf, deps.now?.() ?? new Date());
      if (options.prefix !== undefined) {
        if (!options.prefix) throw new CliArgumentError('--prefix にパスを指定してください。');
        request.pathPrefix = options.prefix.replaceAll('\\', '/');
      }
      const result = await service.restore(request, { signal: deps.abortSignal });
      writeData(deps.output, options.json, result, formatRestore(result));
      if (result.cancelled) return 130;
      return result.errors.length > 0 || result.skipped.some((file) => file.reason === 'conflict') ? 1 : 0;
    }
    case 'versions': {
      const files = options.vaultId === undefined ? await service.listVersions(options.diskPath)
        : await service.listVersions(options.diskPath, options.vaultId);
      const lines = files.flatMap(({ path, versions }) => [
        path,
        ...versions.map((entry) => `  ${entry.uploadedAt}  ${formatBytes(entry.size)}${entry.current ? '（最新版）' : ''}`),
      ]);
      writeData(deps.output, options.json, files, lines.length ? lines.join('\n') : '保存されている世代はありません。');
      return 0;
    }
    case 'disk-vaults': {
      const vaults = await service.listDiskVaults();
      const label = vaults.map(({ path, account, vaultId, connected, hasKey }) =>
        `${path}  ${account}  ${vaultId}  ${connected ? '接続済み' : '未接続'}${hasKey ? '' : '（端末に暗号鍵なし）'}`).join('\n');
      writeData(deps.output, options.json, vaults, label || '登録済みのディスク保管庫はありません。');
      return 0;
    }
    case 'status': {
      requireCount(positionals, 0);
      const status = await service.getStatus();
      let account: AccountInfo | undefined;
      try {
        if (status.destination.kind === 'cloud' && await service.getSession()) account = await service.getAccount();
      } catch {
        // Account data is optional for the locally stored backup status.
      }
      const result = account ? { ...status, planSummary: accountPlanSummary(account) } : status;
      writeData(deps.output, options.json, result, formatStatus(status, account));
      return 0;
    }
    case 'config':
      return configure(service, positionals, options, deps.output);
    case 'billing':
      return billing(service, positionals, options, deps);
    case 'account':
      if (positionals.length !== 1 || positionals[0] !== 'delete') throw new CliArgumentError();
      return deleteAccount(service, options.yes, options.json, deps);
    default:
      throw new CliArgumentError();
  }
}

function validateCommandArguments(parsed: ParsedCliArgs, now: Date): void {
  const { command, positionals, options } = parsed;
  if (!command || !['signup', 'login', 'logout', 'whoami', 'plan', 'backup', 'restore', 'versions', 'disk-vaults', 'status', 'config', 'billing', 'account'].includes(command)) {
    throw new CliArgumentError();
  }
  if (options.diskPath !== undefined && !isAbsolute(options.diskPath)) throw new CliArgumentError('--disk-path には絶対パスを指定してください。');
  if (options.vaultId !== undefined && (options.diskPath === undefined || !isDiskVaultId(options.vaultId))) {
    throw new CliArgumentError('--vault-id には --disk-path と保管庫 ID を指定してください。');
  }

  switch (command) {
    case 'signup':
    case 'login':
    case 'logout':
    case 'whoami':
    case 'plan':
    case 'backup':
    case 'status':
    case 'versions':
    case 'disk-vaults':
      requireCount(positionals, 0);
      return;
    case 'restore':
      requireCount(positionals, 1);
      if (!positionals[0]) throw new CliArgumentError('復元先ディレクトリを指定してください。');
      if (options.asOf !== undefined) parseAsOf(options.asOf, now);
      if (options.prefix !== undefined && !options.prefix) throw new CliArgumentError('--prefix にパスを指定してください。');
      return;
    case 'config':
      validateConfigArguments(positionals, options);
      return;
    case 'billing':
      parseBillingArguments(positionals);
      return;
    case 'account':
      if (positionals.length !== 1 || positionals[0] !== 'delete') throw new CliArgumentError();
      return;
  }
}

function validateConfigArguments(args: string[], options: ParsedCliArgs['options']): void {
  if (args.length < 1 || args.length > 4) throw new CliArgumentError();
  const action = args[0];
  if (action === 'get') {
    if (args.length > 2 || options.remove) throw new CliArgumentError();
    if (args[1] !== undefined) validateConfigKey(args[1]);
    return;
  }
  if (action !== 'set' || args.length < 2) throw new CliArgumentError();

  const key = args[1]!;
  if (key === 'destination') {
    parseDestination(args, options.remove);
    return;
  }
  if (key === 'retention') {
    if (args.length !== 3 || options.remove || (args[2] !== '0' && args[2] !== '7')) {
      throw new CliArgumentError('retention は 0 または 7 を指定してください。');
    }
    return;
  }
  if (key === 'roots') {
    if (args.length !== 3 || options.remove) throw new CliArgumentError('roots は all またはカンマ区切りの絶対パスを指定してください。');
    const roots = args[2] === 'all' ? 'all' : args[2]!.split(',').map((part) => part.trim());
    if (roots !== 'all' && roots.some((part) => part.length === 0 || !isAbsolute(part))) {
      throw new CliArgumentError('roots は all またはカンマ区切りの絶対パスを指定してください。');
    }
    return;
  }
  if (key === 'api-url') {
    if (args.length !== 3 || options.remove) throw new CliArgumentError('api-url の値を指定してください。');
    normalizeApiUrl(args[2]!);
    return;
  }
  if (key === 'include' || key === 'exclude') {
    if (args.length === 3 && args[2] === 'list' && !options.remove) return;
    let glob: string | undefined;
    if (args.length === 4 && (args[2] === 'add' || args[2] === 'delete') && !options.remove) {
      glob = args[3];
    } else if (args.length === 3 && args[2] !== 'add' && args[2] !== 'delete') {
      glob = args[2];
    }
    if (!glob || glob.length === 0 || (options.remove && args.length !== 3)) {
      throw new CliArgumentError(`${key} は glob の追加または削除を指定してください。`);
    }
    return;
  }
  validateConfigKey(key);
  throw new CliArgumentError();
}

function validateConfigKey(key: string): void {
  if (!['retention', 'roots', 'exclude', 'include', 'api-url', 'destination'].includes(key)) {
    throw new CliArgumentError('設定キーは retention、roots、exclude、include、api-url、destination です。');
  }
}

function parseDestination(args: string[], remove: boolean): BackupDestination {
  if (!remove && args[2] === 'cloud' && args.length === 3) return { kind: 'cloud' };
  if (!remove && args[2] === 'disk' && args.length === 4 && isAbsolute(args[3]!)) return { kind: 'disk', path: args[3]! };
  throw new CliArgumentError('config set destination cloud または config set destination disk <絶対パス> を指定してください。');
}

function parseBillingArguments(args: string[]): ['checkout', PaidPlanId] | ['portal'] | ['ai', 'on' | 'off'] {
  if (args[0] === 'checkout') {
    if (args.length !== 2 || !PAID_PLAN_IDS.includes(args[1] as PaidPlanId)) {
      throw new CliArgumentError(BILLING_CHECKOUT_USAGE);
    }
    return ['checkout', args[1] as PaidPlanId];
  }
  if (args[0] === 'ai') {
    if (args.length !== 2 || (args[1] !== 'on' && args[1] !== 'off')) {
      throw new CliArgumentError('使い方: r2vault billing ai on|off');
    }
    return ['ai', args[1]];
  }
  if (args[0] === 'portal' && args.length === 1) return ['portal'];
  throw new CliArgumentError();
}

async function applyApiUrlOverride(
  service: VaultService,
  apiUrl: string,
  stderr: Output['stderr'],
): Promise<void> {
  const config = await service.getConfig();
  if (config.apiUrl === apiUrl) return;
  await service.signOut();
  await service.updateConfig({ apiUrl });
  stderr.write('API URL を切り替えました。\n');
}

async function signup(service: VaultService, json: boolean, deps: CliDependencies): Promise<number> {
  const email = (await deps.prompter.ask('メールアドレス: ')).trim();
  const password = await deps.prompter.askHidden('パスワード: ');
  const repeatedPassword = await deps.prompter.askHidden('パスワード（再入力）: ');
  if (!email || password.length === 0) throw new VaultServiceError('invalid_input', '入力を確認してください。');
  if (password !== repeatedPassword) throw new VaultServiceError('invalid_input', 'パスワードが一致しません。');
  const session = await service.signUp({ email, password });

  const { recoveryPhrase } = await service.beginKeySetup();
  deps.output.stderr.write('この24語を紙などに控えて、安全な場所に保管してください。\n');
  deps.output.stderr.write('失うと復元できません。サービス側でも復元できません。\n');
  deps.output.stderr.write(`リカバリーフレーズ: ${recoveryPhrase}\n`);

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const entered = await deps.prompter.askHidden(`フレーズを再入力してください（${attempt}/3）: `);
    if (entered === recoveryPhrase) {
      await service.confirmRecoveryPhrase(entered);
      writeData(deps.output, json, { ok: true, userId: session.userId, email: session.email, registered: true }, '登録と鍵の設定が完了しました。');
      return 0;
    }
    if (attempt < 3) deps.output.stderr.write('フレーズが一致しません。もう一度入力してください。\n');
  }
  throw new VaultServiceError('invalid_input', 'フレーズが3回一致しませんでした。ログイン後に鍵を設定してください。');
}

async function login(service: VaultService, json: boolean, deps: CliDependencies): Promise<number> {
  const email = (await deps.prompter.ask('メールアドレス: ')).trim();
  const password = await deps.prompter.askHidden('パスワード: ');
  if (!email || password.length === 0) throw new VaultServiceError('invalid_input', '入力を確認してください。');
  await service.signIn({ email, password });
  if (!(await service.hasKey())) {
    const phrase = await deps.prompter.askHidden('リカバリーフレーズ（24語）: ');
    await service.restoreKeyFromPhrase(phrase);
  }
  writeData(deps.output, json, { loggedIn: true }, 'ログインしました。');
  return 0;
}

async function deleteAccount(service: VaultService, yes: boolean, json: boolean, deps: CliDependencies): Promise<number> {
  const session = await service.getSession();
  if (!session) throw new VaultServiceError('not_signed_in', 'ログインが必要です。');
  if (!yes && !(await deps.prompter.confirm('アカウントとバックアップデータを削除します。続けますか？'))) {
    writeData(deps.output, json, { deleted: false }, '退会を中止しました。');
    return 0;
  }
  const password = await deps.prompter.askHidden('パスワードで再認証: ');
  if (password.length === 0) throw new VaultServiceError('invalid_input', 'パスワードを入力してください。');
  const confirmation = await deps.prompter.ask(`確認のためメールアドレス「${session.email}」を入力してください: `);
  if (confirmation !== session.email) throw new VaultServiceError('invalid_input', '確認用メールアドレスが一致しません。');
  await service.deleteAccount(password);
  writeData(deps.output, json, { deleted: true }, 'アカウントとデータを削除しました。');
  return 0;
}

async function configure(
  service: VaultService,
  args: string[],
  options: ParsedCliArgs['options'],
  output: Output,
): Promise<number> {
  if (args.length < 1 || args.length > 4) throw new CliArgumentError();
  const action = args[0];
  if (action === 'get') {
    if (args.length > 2 || options.remove) throw new CliArgumentError();
    const config = await service.getConfig();
    const key = args[1];
    if (!key) {
      writeData(output, options.json, config, formatConfig(config));
      return 0;
    }
    const value = getConfigValue(config, key);
    writeData(output, options.json, { key, value }, formatConfigValue(key, value));
    return 0;
  }
  if (action !== 'set' || args.length < 2) throw new CliArgumentError();

  const key = args[1]!;
  if (key === 'destination') {
    const updated = await service.updateConfig({ destination: parseDestination(args, options.remove) });
    const status = await service.getStatus();
    writeData(output, options.json, { key, value: updated.destination, status: status.destination }, formatDestinationStatus(status.destination));
    return 0;
  }
  const config = await service.getConfig();
  if (key === 'retention') {
    if (args.length !== 3 || options.remove || (args[2] !== '0' && args[2] !== '7')) throw new CliArgumentError('retention は 0 または 7 を指定してください。');
    const updated = await service.updateConfig({ retentionDays: Number(args[2]) as 0 | 7 });
    writeData(output, options.json, { key, value: updated.retentionDays }, `保持日数を ${updated.retentionDays} 日に設定しました。`);
    return 0;
  }
  if (key === 'roots') {
    if (args.length !== 3 || options.remove) throw new CliArgumentError('roots は all またはカンマ区切りの絶対パスを指定してください。');
    const value = args[2] === 'all' ? 'all' : args[2]!.split(',').map((part) => part.trim());
    if (value !== 'all' && (value.length === 0 || value.some((part) => part.length === 0 || !isAbsolute(part)))) {
      throw new CliArgumentError('roots は all またはカンマ区切りの絶対パスを指定してください。');
    }
    const updated = await service.updateConfig({ roots: value });
    writeData(output, options.json, { key, value: updated.roots }, `対象ルートを ${formatRoots(updated.roots)} に設定しました。`);
    return 0;
  }
  if (key === 'api-url') {
    if (args.length !== 3 || options.remove) throw new CliArgumentError('api-url の値を指定してください。');
    const value = normalizeApiUrl(args[2]!);
    const updated = await service.updateConfig({ apiUrl: value });
    writeData(output, options.json, { key, value: updated.apiUrl }, `API URL を ${updated.apiUrl} に設定しました。`);
    return 0;
  }
  if (key === 'include' || key === 'exclude') {
    if (args.length === 3 && args[2] === 'list' && !options.remove) {
      const value = config[key];
      writeData(output, options.json, { key, value }, formatConfigValue(key, value));
      return 0;
    }
    let remove = options.remove;
    let glob: string | undefined;
    if (args.length === 4 && (args[2] === 'add' || args[2] === 'delete') && !options.remove) {
      remove = args[2] === 'delete';
      glob = args[3];
    } else if (args.length === 3 && args[2] !== 'add' && args[2] !== 'delete') {
      glob = args[2];
    }
    if (!glob || glob.length === 0 || (options.remove && args.length !== 3)) {
      throw new CliArgumentError(`${key} は glob の追加または削除を指定してください。`);
    }
    const current = config[key];
    const value = remove ? current.filter((entry) => entry !== glob) : current.includes(glob) ? current : [...current, glob];
    const updated = await service.updateConfig({ [key]: value });
    writeData(output, options.json, { key, value: updated[key] }, `${key} を更新しました（${updated[key].length} 件）。`);
    return 0;
  }
  validateConfigKey(key);
  throw new CliArgumentError();
}

async function billing(
  service: VaultService,
  args: string[],
  options: ParsedCliArgs['options'],
  deps: CliDependencies,
): Promise<number> {
  const [kind, value] = parseBillingArguments(args);
  if (kind === 'ai') {
    const result = await service.setAiAddon(value === 'on');
    writeData(deps.output, options.json, result, formatAiAddon(result.aiAddon));
    return 0;
  }
  const url = options.ai
    ? await service.getBillingUrl(kind, value, { aiAddon: true })
    : await service.getBillingUrl(kind, value);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new VaultServiceError('internal', '請求ページのURLを確認できませんでした。');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new VaultServiceError('internal', '請求ページのURLを確認できませんでした。');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    if (options.open) throw new VaultServiceError('invalid_input', '--open は安全な HTTPS URL でのみ使えます。');
  }
  writeData(deps.output, options.json, { url }, `請求ページ: ${url}`);
  if (options.open) {
    if (parsed.protocol !== 'https:') throw new VaultServiceError('invalid_input', '--open は HTTPS URL でのみ使えます。');
    if (!deps.openExternal) throw new Error('ブラウザーを開けませんでした。');
    await deps.openExternal(url);
  }
  return 0;
}

function requireCount(args: string[], count: number): void {
  if (args.length !== count) throw new CliArgumentError();
}

function parseAsOf(value: string, now: Date): string {
  const relative = /^(\d+)d$/i.exec(value);
  if (relative) {
    const days = Number(relative[1]);
    if (!Number.isSafeInteger(days) || days < 1) throw new CliArgumentError('--as-of は ISO8601 または 1d 以上の日数で指定してください。');
    const date = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    if (!Number.isFinite(date.getTime())) throw new CliArgumentError('--as-of の値が大きすぎます。');
    return date.toISOString();
  }
  const iso = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/i;
  const time = Date.parse(value);
  if (!iso.test(value) || !Number.isFinite(time)) throw new CliArgumentError('--as-of は ISO8601 または 1d 以上の日数で指定してください。');
  return new Date(time).toISOString();
}

function getConfigValue(config: VaultConfig, key: string): unknown {
  switch (key) {
    case 'retention': return config.retentionDays;
    case 'roots': return config.roots;
    case 'exclude': return config.exclude;
    case 'include': return config.include;
    case 'api-url': return config.apiUrl;
    case 'destination': return config.destination;
    default: validateConfigKey(key); throw new CliArgumentError();
  }
}

function formatConfigValue(key: string, value: unknown): string {
  if ((key === 'exclude' || key === 'include') && Array.isArray(value)) {
    return value.length ? `${key}:\n${value.map((item) => `  - ${String(item)}`).join('\n')}` : `${key}: (登録なし)`;
  }
  if (key === 'roots') return `roots: ${formatRoots(value as 'all' | string[])}`;
  if (key === 'schedule') return `schedule: ${JSON.stringify(value)}`;
  if (key === 'destination') return `destination: ${JSON.stringify(value)}`;
  return `${key}: ${String(value)}`;
}

function formatConfig(config: VaultConfig): string {
  return [
    `api-url: ${config.apiUrl}`,
    `retention: ${config.retentionDays}`,
    `roots: ${formatRoots(config.roots)}`,
    `exclude: ${config.exclude.length ? config.exclude.join(', ') : '(登録なし)'}`,
    `include: ${config.include.length ? config.include.join(', ') : '(登録なし)'}`,
    `schedule: ${JSON.stringify(config.schedule)}`,
    formatConfigValue('destination', config.destination),
  ].join('\n');
}

function formatRoots(roots: 'all' | string[]): string {
  return roots === 'all' ? 'all' : roots.join(', ');
}

function formatAccount(account: AccountInfo): string {
  const used = formatBytes(account.usage.bytesUsed);
  return [
    `メール: ${account.email}`,
    ...formatPlanSummary(account),
    `使用量: ${used} / ${formatBytes(account.usage.quotaBytes)}`,
    `サブスクリプション: ${account.subscriptionStatus}`,
  ].join('\n');
}

const PLAN_NAMES_JA: Record<PlanId, string> = {
  free: 'フリー',
  plus: 'プラス',
  pro: 'プロ',
  ultra: 'ウルトラ',
};

function accountPlanSummary(account: AccountInfo) {
  const legacy = account.legacyPlan !== undefined;
  const plan = account.legacyPlan === undefined ? account.plan : account.legacyPlan;
  return {
    plan,
    planName: plan === null ? '未契約' : plan === 'basic' ? 'ベーシック' : PLAN_NAMES_JA[plan],
    ...(legacy ? {} : { monthlyPriceJpy: account.plan === null ? 0 : PLAN_PRICE_JPY[account.plan] }),
    quotaBytes: account.usage.quotaBytes,
    monthlySyncLimit: account.limits.monthlySyncLimit,
    syncsUsedThisMonth: account.limits.syncsUsedThisMonth,
    ...(account.uploadOps ? { uploadOps: account.uploadOps } : {}),
    ...(account.manifestUploadOps ? { manifestUploadOps: account.manifestUploadOps } : {}),
    aiAddon: account.limits.aiAddon,
    aiAddonPriceJpy: AI_ADDON_PRICE_JPY,
    llmEnabled: account.limits.llmEnabled,
  };
}

function formatAiAddon(aiAddon: boolean): string {
  return `AI 分類オプション: ${aiAddon ? '契約中' : '未契約'}（月 ¥${AI_ADDON_PRICE_JPY}・税込）`;
}

function formatPlanSummary(account: AccountInfo): string[] {
  const summary = accountPlanSummary(account);
  const syncUsage = summary.monthlySyncLimit === null
    ? `${summary.syncsUsedThisMonth} 回（上限なし）`
    : `${summary.syncsUsedThisMonth} / ${summary.monthlySyncLimit} 回`;
  return [
    `プラン: ${summary.planName}`,
    ...(summary.monthlyPriceJpy === undefined ? [] : [`月額: ${summary.monthlyPriceJpy.toLocaleString('ja-JP')} 円`]),
    formatAiAddon(summary.aiAddon),
    `容量: ${formatBytes(summary.quotaBytes)}`,
    ...(account.legacyPlan === undefined ? [`今月の同期: ${syncUsage}`] : []),
    ...(summary.uploadOps
      ? [`今月のアップロード回数: ${summary.uploadOps.used.toLocaleString('ja-JP')} / ${summary.uploadOps.limit.toLocaleString('ja-JP')} 回`]
      : []),
    ...(summary.manifestUploadOps
      ? [`今月のマニフェスト書き込み回数: ${summary.manifestUploadOps.used.toLocaleString('ja-JP')} / ${summary.manifestUploadOps.limit.toLocaleString('ja-JP')} 回（更新: ${summary.manifestUploadOps.resetsAt}）`]
      : []),
  ];
}

function formatPlan(report: PlanReport): string {
  const verdicts = report.summary.verdicts;
  const lines = [
    `スキャン: ${report.summary.scannedFiles} 件`,
    `保存する: ${verdicts.keep} 件 / 保存しない: ${verdicts.skip} 件 / 要確認（保存扱い）: ${verdicts.review} 件`,
    `アップロード予定: ${report.summary.uploadFiles} 件、${formatBytes(report.summary.uploadBytes)}`,
    `変更なし: ${report.summary.unchangedFiles} 件 / 見つからない: ${report.summary.markMissingFiles} 件 / 保持期限切れ: ${report.summary.deleteExpiredFiles} 件`,
  ];
  if (report.topSkipReasons.length) {
    lines.push('保存しない主な理由:');
    for (const reason of report.topSkipReasons) lines.push(`  ${reason.reason}: ${reason.count} 件`);
  }
  if (report.largestReview.length) {
    lines.push('要確認ファイル（サイズ上位）:');
    for (const item of report.largestReview) lines.push(`  ${item.path} — ${formatBytes(item.size)}`);
  }
  return lines.join('\n');
}

function formatBackup(result: BackupResult): string {
  const lines = [
    `バックアップ完了: ${result.uploaded} 件を保存`,
    `保持中の旧版: ${formatBytes(result.retainedVersionBytes)}`,
    `処理時間: ${result.startedAt} 〜 ${result.finishedAt}`,
  ];
  if (result.usage) lines.push(`使用量: ${formatBytes(result.usage.bytesUsed)} / ${formatBytes(result.usage.quotaBytes)}`);
  for (const warning of result.warnings) lines.push(`注意: ${warning}`);
  if (result.deferredUploads) lines.push(result.limitScope === 'manifest' ? MANIFEST_LIMIT_NEXT : UPLOAD_LIMIT_NEXT);
  for (const failed of result.failed) lines.push(`失敗: ${failed.path} — ${failed.error}`);
  return lines.join('\n');
}

function formatRestore(result: RestoreResult): string {
  const lines = [result.cancelled ? `復元を中断しました（${result.restored} 件を復元済み）` : `復元: ${result.restored} 件`];
  for (const skipped of result.skipped) {
    lines.push(skipped.reason === 'conflict'
      ? `未復元: ${skipped.path} — 同名ファイルとの競合のため、上書きしていません。`
      : `スキップ: ${skipped.path} — ${skipped.reason}`);
  }
  for (const error of result.errors) lines.push(`失敗: ${error.path} — ${error.error}`);
  return lines.join('\n');
}

function formatStatus(status: RunStatus, account?: AccountInfo): string {
  const lines = [`実行状態: ${status.running ?? '待機中'}`, formatDestinationStatus(status.destination)];
  if (account) lines.push(...formatPlanSummary(account));
  if (status.nextRunAt) lines.push(`次回実行: ${status.nextRunAt}`);
  if (status.lastBackup) lines.push(`最後のバックアップ: ${status.lastBackup.finishedAt}（${status.lastBackup.uploaded} 件、失敗 ${status.lastBackup.failed.length} 件）`);
  else lines.push('最後のバックアップ: なし');
  return lines.join('\n');
}

function formatDestinationStatus(destination: RunStatus['destination']): string {
  if (destination.kind === 'cloud') return '保存先: クラウド';
  const lines = [`保存先: ディスク ${destination.path}（${destination.connected ? '接続済み' : '利用不可'}）`];
  if (destination.freeBytes !== null) lines.push(`空き容量: ${formatBytes(destination.freeBytes)}`);
  if (destination.sameVolume) lines.push('同じディスクだと、ディスクが壊れたときに一緒に失われます。外付けのディスクをおすすめします。');
  return lines.join('\n');
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return `${bytes} B`;
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unit = 'B';
  for (const next of units) {
    value /= 1024;
    unit = next;
    if (value < 1024) break;
  }
  return `${value.toFixed(1)} ${unit}`;
}

function writeData(output: Output, json: boolean, value: unknown, human: string): void {
  output.stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : `${human}\n`);
}

function progressWriter(deps: CliDependencies): {
  onProgress: (event: { phase: string; done: number; total: number }) => void;
  finish: () => void;
} {
  let lastPhase = '';
  let lastWrittenAt = 0;
  let wroteTty = false;
  const onProgress = (event: { phase: string; done: number; total: number }): void => {
    const label = phaseLabel(event.phase);
    const line = `バックアップ: ${label} ${event.done}/${event.total}`;
    if (deps.output.stderr.isTTY) {
      deps.output.stderr.write(`\r${line}`);
      wroteTty = true;
      lastPhase = event.phase;
      return;
    }
    const now = deps.now?.().getTime() ?? Date.now();
    if (event.phase !== lastPhase || now - lastWrittenAt >= 5000) {
      deps.output.stderr.write(`${line}\n`);
      lastWrittenAt = now;
      lastPhase = event.phase;
    }
  };
  return {
    onProgress,
    finish: () => {
      if (wroteTty) deps.output.stderr.write('\n');
    },
  };
}

function phaseLabel(phase: string): string {
  switch (phase) {
    case 'scan': return 'スキャン';
    case 'classify': return '選別';
    case 'upload': return 'アップロード';
    case 'commit': return '確定';
    case 'done': return '完了';
    default: return '処理';
  }
}

function reportError(error: unknown, deps: CliDependencies, parsed?: ParsedCliArgs, forceJson = false): number {
  const options = parsed?.options;
  const json = options?.json ?? forceJson;
  if (error instanceof PromptInterruptedError) {
    deps.output.stderr.write(json ? `${JSON.stringify({ error: { code: 'cancelled', message: '処理を中断しました。' } })}\n` : '処理を中断しました。\n');
    return 130;
  }
  if (error instanceof CliArgumentError) {
    deps.output.stderr.write(json ? `${JSON.stringify({ error: { code: 'invalid_arguments', message: error.message } })}\n` : `${error.message}\n`);
    return 2;
  }
  if (error instanceof VaultServiceError) {
    const { message, next: defaultNext, exitCode } = serviceErrorText(error);
    const next = parsed?.command === 'billing' && parsed.positionals[0] === 'ai' && (error.code === 'network' || error.code === 'internal')
      ? '変更が反映されている可能性があります。r2vault whoami で契約状態を確認してください。'
      : defaultNext;
    if (json) deps.output.stderr.write(`${JSON.stringify({ error: { code: error.code, message, next, limitScope: error.limitScope } })}\n`);
    else deps.output.stderr.write(`${message}${next ? ` 次の操作: ${next}` : ''}\n`);
    return exitCode;
  }
  if (options?.verbose && error instanceof Error && error.stack) deps.output.stderr.write(`${error.stack}\n`);
  else deps.output.stderr.write('予期しないエラーが発生しました。\n');
  return 1;
}

const UPLOAD_LIMIT_NEXT = '来月1日 00:00 UTC（日本時間 09:00）からバックアップを再開できます。上位プランでは上限が増えます。';
const MANIFEST_LIMIT_NEXT = 'マニフェスト枠の更新後に、もう一度バックアップしてください。';

function serviceErrorText(error: VaultServiceError): { message: string; next?: string; exitCode: number } {
  if (error instanceof DiskPlanNotAllowedError) {
    return { message: error.message, next: '接続して契約を確認してください。', exitCode: 4 };
  }
  switch (error.code) {
    case 'not_signed_in': return { message: 'ログインしていません。', next: 'r2vault login を実行してください。', exitCode: 3 };
    case 'no_key': return { message: 'この端末に暗号鍵がありません。', next: 'r2vault login を実行してリカバリーフレーズを入力してください。', exitCode: 3 };
    case 'bad_credentials': return { message: 'メールアドレスまたはパスワードを確認してください。', exitCode: 1 };
    case 'subscription_inactive': return { message: 'サブスクリプションが有効ではありません。', next: 'r2vault billing checkout <plan> を実行してください。', exitCode: 4 };
    case 'quota_exceeded': return { message: '保存容量を超えています。', next: '不要なファイルを除外するか、プランを変更してください。', exitCode: 4 };
    case 'destination_full': return { message: '保存先ディスクの空き容量が不足しています（1 GiB の空きを残します）。', exitCode: 4 };
    case 'destination_state_corrupt': return { message: '保管庫の状態を確認できません。保管庫を保全し、復旧手順を確認してください。', exitCode: 4 };
    case 'destination_unavailable': return { message: '保存先ディスクにアクセスできません。', next: '選んだディスクとフォルダーを確認してください。', exitCode: 6 };
    case 'sync_limit_exceeded': return { message: 'Free は月1回まで。プランを上げるか来月まで待ってください。 r2vault billing checkout plus', exitCode: 4 };
    case 'upload_limit_exceeded': return error.limitScope === 'manifest'
      ? { message: '今月のマニフェスト書き込み回数の上限に達しました。', next: MANIFEST_LIMIT_NEXT, exitCode: 4 }
      : { message: '今月のアップロード回数の上限に達しました。', next: UPLOAD_LIMIT_NEXT, exitCode: 4 };
    case 'plan_not_allowed': return { message: AI_ADDON_GUIDANCE, next: 'r2vault billing ai on', exitCode: 4 };
    case 'billing_unavailable': return { message: '支払いの受付を準備中です（サーバー側の課金設定が未完了）。', next: 'しばらくしてから再実行してください。', exitCode: 4 };
    case 'payment_method_required': return { message: '支払い方法を確認してください（決済できませんでした。契約は変わっていません）。', next: 'r2vault billing portal で支払い方法を更新してから再実行してください。', exitCode: 4 };
    case 'ai_addon_period_ending': return { message: '課金期間の終わりが近いため、今は AI オプションを追加できません。', next: '次の期間が始まってから r2vault billing ai on を実行してください。', exitCode: 4 };
    case 'network': return { message: 'ネットワークに接続できませんでした。', next: '接続を確認してから再実行してください。', exitCode: 5 };
    case 'cancelled': return { message: '処理を中断しました。', exitCode: 130 };
    case 'busy': return { message: '別の処理が実行中です。', next: '完了してから再実行してください。', exitCode: 1 };
    case 'invalid_input': return { message: '入力内容を確認してください。', exitCode: 2 };
    case 'internal': return { message: '処理に失敗しました。', next: 'しばらくしてから再実行してください。', exitCode: 1 };
  }
}

export { parseAsOf };
