import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const packageDir = resolve(import.meta.dirname, '..');
const configPath = resolve(packageDir, 'electron-builder.yml');
const args = process.argv.slice(2);
const explicitWindows = args.includes('--win');
const explicitMac = args.includes('--mac');
const buildsWindows = explicitWindows || (!explicitMac && process.platform === 'win32');
const buildsMac = explicitMac || (!explicitWindows && process.platform === 'darwin');

const certificatePresent = Boolean(process.env.WIN_CSC_LINK || process.env.CSC_LINK);
const azureAuth = ['AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET'];
const azureDetails = [
  'AZURE_SIGN_PUBLISHER_NAME',
  'AZURE_SIGN_ENDPOINT',
  'AZURE_SIGN_ACCOUNT_NAME',
  'AZURE_SIGN_PROFILE_NAME',
];
const hasSomeAzureValues = [...azureAuth, ...azureDetails].some((name) => Boolean(process.env[name]));
const hasAllAzureValues = [...azureAuth, ...azureDetails].every((name) => Boolean(process.env[name]));
const appleIdCredentials = ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'];
const appleApiCredentials = ['APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER'];
const hasSomeAppleCredentials = [...appleIdCredentials, ...appleApiCredentials].some((name) => Boolean(process.env[name]));
const hasAppleIdCredentials = appleIdCredentials.every((name) => Boolean(process.env[name]));
const hasAppleApiCredentials = appleApiCredentials.every((name) => Boolean(process.env[name]));

if (buildsWindows && !certificatePresent && hasSomeAzureValues && !hasAllAzureValues) {
  process.stderr.write('Azure Trusted Signing configuration is incomplete; provide all required AZURE_* values.\n');
  process.exit(2);
}
if (buildsMac && hasSomeAppleCredentials && !hasAppleIdCredentials && !hasAppleApiCredentials) {
  process.stderr.write('Apple notarization configuration is incomplete; provide one complete credential set.\n');
  process.exit(2);
}

let effectiveConfigPath = configPath;
let temporaryConfigPath;

const needsDynamicConfig =
  (buildsWindows && !certificatePresent && hasAllAzureValues) || buildsMac;

if (needsDynamicConfig) {
  const yaml = require('js-yaml');
  const baseConfig = await readFile(configPath, 'utf8');
  const config = yaml.load(baseConfig);
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    process.stderr.write('electron-builder configuration is invalid.\n');
    process.exit(2);
  }

  if (buildsWindows && !certificatePresent && hasAllAzureValues) {
    config.win.azureSignOptions = {
      publisherName: process.env.AZURE_SIGN_PUBLISHER_NAME,
      endpoint: process.env.AZURE_SIGN_ENDPOINT,
      codeSigningAccountName: process.env.AZURE_SIGN_ACCOUNT_NAME,
      certificateProfileName: process.env.AZURE_SIGN_PROFILE_NAME,
    };
  }
  if (buildsMac) {
    config.mac.notarize = hasAppleIdCredentials || hasAppleApiCredentials;
  }

  temporaryConfigPath = join(tmpdir(), `r2-vault-builder-${randomUUID()}.yml`);
  await writeFile(temporaryConfigPath, yaml.dump(config, { lineWidth: -1 }), 'utf8');
  effectiveConfigPath = temporaryConfigPath;
}

try {
  const builderCli = require.resolve('electron-builder/out/cli/cli.js');
  const localBinDir = resolve(packageDir, 'node_modules', '.bin');
  const env = {
    ...process.env,
    PATH: `${localBinDir}${delimiter}${process.env.PATH ?? ''}`,
  };
  const result = spawnSync(process.execPath, [builderCli, ...args, '--config', effectiveConfigPath], {
    cwd: packageDir,
    env,
    stdio: 'inherit',
  });
  if (result.error) {
    process.stderr.write('Unable to start electron-builder. Install desktop package dependencies first.\n');
    process.exitCode = 1;
  } else {
    process.exitCode = result.status ?? 1;
  }
} finally {
  if (temporaryConfigPath) {
    await rm(temporaryConfigPath, { force: true });
  }
}
