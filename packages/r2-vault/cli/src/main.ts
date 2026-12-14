#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { allowsDevelopmentApiUrl, createFileSecretStore, createVaultService } from 'r2-vault-client';
import { normalizeApiUrl, parseCliArguments, resolveDataDir } from './args.js';
import { runCli } from './cli.js';
import { createNodeOutput, createNodePrompter } from './io.js';

async function openExternal(url: string): Promise<void> {
  const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, [url], { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const output = createNodeOutput();
  const prompter = createNodePrompter();
  let parsed;
  try {
    parsed = parseCliArguments(argv);
  } catch {
    return runCli(argv, { output, prompter });
  }

  if (parsed.options.help || parsed.options.version) return runCli(argv, { output, prompter });

  const dataDir = resolveDataDir(parsed.options, process.env, process.platform, homedir());
  const allowApiUrlOverride = allowsDevelopmentApiUrl(process.env.R2VAULT_DEV);
  const configuredApiUrl = allowApiUrlOverride ? parsed.options.apiUrl ?? process.env.R2VAULT_API_URL : undefined;
  let apiUrl: string | undefined;
  try {
    apiUrl = configuredApiUrl ? normalizeApiUrl(configuredApiUrl) : undefined;
  } catch {
    output.stderr.write('API URL を確認してください。\n');
    return 2;
  }
  const platform = process.platform === 'win32' || process.platform === 'darwin' ? process.platform : undefined;
  const service = createVaultService({
    dataDir,
    secrets: createFileSecretStore(join(dataDir, 'secrets')),
    allowApiUrlOverride,
    ...(apiUrl ? { defaultApiUrl: apiUrl } : {}),
    ...(platform ? { platform } : {}),
    homeDir: homedir(),
  });
  const controller = new AbortController();
  const onSigint = (): void => controller.abort();
  process.on('SIGINT', onSigint);
  try {
    return await runCli(argv, {
      service,
      allowApiUrlOverride,
      apiUrlOverride: apiUrl,
      output,
      prompter,
      abortSignal: controller.signal,
      openExternal,
    });
  } finally {
    process.off('SIGINT', onSigint);
  }
}

main().then((exitCode) => {
  process.exitCode = exitCode;
}).catch(() => {
  process.stderr.write('起動に失敗しました。設定とローカル環境を確認してください。\n');
  process.exitCode = 1;
});
