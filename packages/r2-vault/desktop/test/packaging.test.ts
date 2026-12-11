import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

interface YamlParser {
  load(source: string): unknown;
}

const yaml = createRequire(import.meta.url)('js-yaml') as YamlParser;
const desktopDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const repoRoot = resolve(desktopDir, '..', '..', '..');
const desktopPackage = JSON.parse(readFileSync(resolve(desktopDir, 'package.json'), 'utf8')) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};
const builderSource = readFileSync(resolve(desktopDir, 'electron-builder.yml'), 'utf8');
const builderConfig = yaml.load(builderSource) as Record<string, unknown>;
const workflowSource = readFileSync(resolve(repoRoot, '.github', 'workflows', 'r2-vault-desktop.yml'), 'utf8');
const workflow = yaml.load(workflowSource) as Record<string, unknown>;

function record(value: unknown): Record<string, unknown> {
  expect(value).toBeTypeOf('object');
  expect(value).not.toBeNull();
  return value as Record<string, unknown>;
}

describe('desktop packaging configuration', () => {
  it('defines app identity, stable publish target, tag prefix, and artifact names', () => {
    expect(desktopPackage.dependencies?.['electron-updater']).toBe('6.8.11');
    expect(desktopPackage.devDependencies?.['electron-builder']).toBe('26.18.0');
    expect(builderConfig.appId).toBe('app.r2vault.desktop');
    expect(builderConfig.productName).toBe('r2-vault');
    expect(builderConfig.artifactName).toBe('r2-vault-${version}-${os}-${arch}.${ext}');

    const publish = record(builderConfig.publish);
    expect(publish.provider).toBe('github');
    expect(publish.owner).toBe('tora-opinion');
    expect(publish.repo).toBe('sugertiger77');
    expect(publish.releaseType).toBe('draft');
    expect(publish.tagNamePrefix).toBe('r2vault-v');
  });

  it('includes app output and updater runtime dependencies without a broad node_modules glob', () => {
    const files = builderConfig.files as unknown[];
    expect(files).toContain('dist/**');
    expect(files).toContain('renderer/**');
    expect(files).toContain('assets/**');
    expect(files).toContain('package.json');
    expect(files).not.toContain('node_modules/**');
    expect(builderSource).not.toMatch(/node_modules\/\*\*/);
    expect(builderSource).not.toMatch(/allowInsecureFeed|verifyUpdateCodeSignature:\s*false|forceCodeSigning:\s*true/);
  });

  it('configures an interactive NSIS installer that retains user data', () => {
    const nsis = record(builderConfig.nsis);
    expect(nsis.oneClick).toBe(false);
    expect(nsis.allowToChangeInstallationDirectory).toBe(true);
    expect(nsis.createDesktopShortcut).toBe(true);
    expect(nsis.createStartMenuShortcut).toBe(true);
    expect(nsis.deleteAppDataOnUninstall).toBe(false);

    const win = record(builderConfig.win);
    const targets = win.target as Array<Record<string, unknown>>;
    expect(targets).toContainEqual({ target: 'nsis', arch: ['x64'] });
  });

  it('builds signed-ready macOS dmg and zip targets for both architectures', () => {
    const mac = record(builderConfig.mac);
    expect(mac.hardenedRuntime).toBe(true);
    expect(mac.entitlements).toBe('build/entitlements.mac.plist');
    expect(mac.entitlementsInherit).toBe('build/entitlements.mac.plist');
    const targets = mac.target as Array<Record<string, unknown>>;
    expect(targets).toContainEqual({ target: 'dmg', arch: ['x64', 'arm64'] });
    expect(targets).toContainEqual({ target: 'zip', arch: ['x64', 'arm64'] });
  });

  it('ships generated icons in the required platform formats', () => {
    const png = readFileSync(resolve(desktopDir, 'build', 'icon.png'));
    expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(png.readUInt32BE(16)).toBe(1024);
    expect(png.readUInt32BE(20)).toBe(1024);
    expect(readFileSync(resolve(desktopDir, 'build', 'icon.ico')).readUInt16LE(2)).toBe(1);
    expect(readFileSync(resolve(desktopDir, 'build', 'icon.icns')).toString('ascii', 0, 4)).toBe('icns');
  });

  it('runs only by manual dispatch or r2vault release tags and maps secrets through expressions', () => {
    const triggers = record(workflow.on);
    expect(Object.keys(triggers).sort()).toEqual(['push', 'workflow_dispatch']);
    const push = record(triggers.push);
    expect(push.tags).toEqual(['r2vault-v*']);
    expect(push.branches).toBeUndefined();
    expect(triggers.pull_request).toBeUndefined();

    const secrets = [...workflowSource.matchAll(/\$\{\{\s*secrets\.([A-Z0-9_]+)\s*\}\}/g)];
    expect(secrets.length).toBeGreaterThan(0);
    expect(secrets.map((match) => match[1])).toContain('GITHUB_TOKEN');
    const securityEnvNames = /(?:TOKEN|PASSWORD|SECRET|CSC|APPLE_ID|APPLE_API_KEY|AZURE_)/;
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
        return;
      }
      if (typeof value !== 'object' || value === null) return;
      const object = value as Record<string, unknown>;
      if (typeof object.env === 'object' && object.env !== null) {
        for (const [name, envValue] of Object.entries(object.env as Record<string, unknown>)) {
          if (!securityEnvNames.test(name)) continue;
          expect(typeof envValue).toBe('string');
          expect(envValue).toMatch(/\$\{\{\s*(?:secrets|vars)\.[A-Z0-9_]+\s*\}\}/);
        }
      }
      for (const nested of Object.values(object)) visit(nested);
    };
    visit(workflow);
    expect(workflowSource).toContain('npm ci --ignore-scripts');
    expect(workflowSource).toContain('--publish');

    const jobs = record(workflow.jobs);
    const build = record(jobs.build);
    expect(build['runs-on']).toBe('${{ matrix.os }}');
    expect(record(workflow.permissions).contents).toBe('write');
    const strategy = record(build.strategy);
    const matrix = record(strategy.matrix);
    expect(matrix.os).toEqual(['windows-latest', 'macos-latest']);
    const steps = build.steps as Array<Record<string, unknown>>;
    expect(steps.some((step) => step.if === "github.event_name == 'workflow_dispatch'" && step.uses === 'actions/upload-artifact@v4')).toBe(true);
    expect(workflowSource).toContain("github.event_name == 'push' && 'always' || 'never'");
  });
});
