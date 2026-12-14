import { parseArgs, type ParseArgsConfig } from 'node:util';

const options = {
  'api-url': { type: 'string' },
  'data-dir': { type: 'string' },
  json: { type: 'boolean' },
  yes: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  verbose: { type: 'boolean' },
  open: { type: 'boolean' },
  ai: { type: 'boolean' },
  'as-of': { type: 'string' },
  prefix: { type: 'string' },
  'disk-path': { type: 'string' },
  'vault-id': { type: 'string' },
  remove: { type: 'boolean' },
} satisfies ParseArgsConfig['options'];

export interface CliOptions {
  apiUrl?: string;
  dataDir?: string;
  json: boolean;
  yes: boolean;
  help: boolean;
  version: boolean;
  verbose: boolean;
  open: boolean;
  ai: boolean;
  asOf?: string;
  prefix?: string;
  diskPath?: string;
  vaultId?: string;
  remove: boolean;
}

export interface ParsedCliArgs {
  command?: string;
  positionals: string[];
  options: CliOptions;
}

export class CliArgumentError extends Error {
  constructor(message = '引数を確認してください。詳しくは r2vault --help を実行してください。') {
    super(message);
    this.name = 'CliArgumentError';
  }
}

function stringOption(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value;
  throw new CliArgumentError(`${label} は1回だけ指定してください。`);
}

export function parseCliArguments(argv: string[]): ParsedCliArgs {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true, tokens: true });
  } catch {
    throw new CliArgumentError();
  }

  const values = parsed.values;
  const positionals = parsed.positionals;
  const command = positionals[0];
  const rest = positionals.slice(1);
  const used = new Set((parsed.tokens ?? []).filter((token) => token.kind === 'option').map((token) => token.name));
  const global = new Set(['api-url', 'data-dir', 'json', 'yes', 'help', 'version', 'verbose']);
  const commandOptions = new Set<string>();
  if (command === 'restore') {
    commandOptions.add('as-of');
    commandOptions.add('prefix');
  }
  if (command === 'restore' || command === 'versions') {
    commandOptions.add('disk-path');
    commandOptions.add('vault-id');
  }
  if (command === 'billing') {
    if (rest[0] === 'checkout' || rest[0] === 'portal') commandOptions.add('open');
    if (rest[0] === 'checkout') commandOptions.add('ai');
  }
  if (command === 'config') commandOptions.add('remove');
  for (const name of used) {
    if (!global.has(name) && !commandOptions.has(name)) throw new CliArgumentError();
  }

  const suppliedApiUrl = stringOption(values['api-url'], '--api-url');
  const dataDir = stringOption(values['data-dir'], '--data-dir');
  const apiUrl = suppliedApiUrl === undefined ? undefined : normalizeApiUrl(suppliedApiUrl);
  if (dataDir !== undefined && dataDir.trim().length === 0) throw new CliArgumentError('--data-dir にパスを指定してください。');

  return {
    command,
    positionals: rest,
    options: {
      apiUrl,
      dataDir,
      json: values.json === true,
      yes: values.yes === true,
      help: values.help === true,
      version: values.version === true,
      verbose: values.verbose === true,
      open: values.open === true,
      ai: values.ai === true,
      asOf: stringOption(values['as-of'], '--as-of'),
      prefix: stringOption(values.prefix, '--prefix'),
      diskPath: stringOption(values['disk-path'], '--disk-path'),
      vaultId: stringOption(values['vault-id'], '--vault-id'),
      remove: values.remove === true,
    },
  };
}

export function normalizeApiUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CliArgumentError('API URL は http または https の URL を指定してください。');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new CliArgumentError('API URL は認証情報やクエリーのない http または https の URL を指定してください。');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

export function getDefaultDataDir(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): string {
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim();
    return appData ? `${appData.replace(/[\\/]+$/, '')}\\r2-vault` : `${homeDir.replace(/[\\/]+$/, '')}\\AppData\\Roaming\\r2-vault`;
  }
  return `${homeDir.replace(/[\\/]+$/, '')}/Library/Application Support/r2-vault`;
}

export function resolveDataDir(
  options: CliOptions,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  homeDir: string,
): string {
  const configured = options.dataDir ?? env.R2VAULT_HOME;
  return configured && configured.trim().length > 0 ? configured : getDefaultDataDir(platform, env, homeDir);
}
