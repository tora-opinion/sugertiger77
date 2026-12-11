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
    expect(files).toContain('!renderer/dev-mock.js');
    expect(files.filter((rule): rule is string => typeof rule === 'string')
      .filter((rule) => rule === 'renderer/**' || rule === '!renderer/dev-mock.js')
      .at(-1)).toBe('!renderer/dev-mock.js');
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

  it('pins every action to the approved full commit SHA and release comment', () => {
    const expectedPins = [
      'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0',
      'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2',
      'actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2',
    ];
    const jobs = record(workflow.jobs);
    const uses: string[] = [];
    const collect = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) collect(item);
        return;
      }
      if (typeof value !== 'object' || value === null) return;
      const object = value as Record<string, unknown>;
      if (typeof object.uses === 'string') uses.push(object.uses);
      for (const nested of Object.values(object)) collect(nested);
    };
    collect(jobs);
    expect(uses).toHaveLength(expectedPins.length);
    for (const use of uses) expect(use).toMatch(/^[^@]+@[0-9a-f]{40}$/);
    for (const pin of expectedPins) expect(workflowSource).toContain(`uses: ${pin}`);
    expect(workflowSource.match(/^\s*uses:/gm)).toHaveLength(expectedPins.length);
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
    expect(workflowSource).not.toMatch(/\bnpm\s+install\b/);
    expect(workflowSource).toContain('--publish');

    const jobs = record(workflow.jobs);
    const build = record(jobs.build);
    expect(build['runs-on']).toBe('${{ matrix.os }}');
    expect(record(workflow.permissions).contents).toBe('read');
    expect(record(build.permissions).contents).toBe('read');
    const strategy = record(build.strategy);
    const matrix = record(strategy.matrix);
    expect(matrix.os).toEqual(['windows-latest', 'macos-latest']);
    const steps = build.steps as Array<Record<string, unknown>>;
    const dependencyInstallSteps = steps.filter((step) => typeof step.run === 'string' && /^npm\s+ci\b/.test(step.run));
    expect(dependencyInstallSteps.map((step) => step.name)).toEqual([
      'Install core dependencies', 'Install client dependencies', 'Install desktop dependencies',
    ]);
    expect(dependencyInstallSteps.every((step) => !/\bnpm\s+install\b/.test(step.run as string))).toBe(true);
    const checkout = steps.find((step) => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@'));
    expect(record(checkout?.with)['persist-credentials']).toBe(false);
    const packageSteps = steps.filter((step) => typeof step.run === 'string' && step.run.includes('dist:'));
    expect(packageSteps).toHaveLength(2);
    for (const step of packageSteps) expect(step.run).toContain('--publish never');
    const upload = steps.find((step) => typeof step.uses === 'string' && step.uses.startsWith('actions/upload-artifact@'));
    expect(upload).toBeDefined();
    expect(upload?.if).toBeUndefined();
    expect(record(upload?.with).path).toBe('packages/r2-vault/desktop/release/*');

    const release = record(jobs.release);
    expect(release['runs-on']).toBe('ubuntu-latest');
    expect(release.needs).toBe('build');
    expect(release.if).toContain("github.event_name == 'push'");
    expect(release.if).toContain("refs/tags/r2vault-v");
    expect(record(release.permissions).contents).toBe('write');
    const writeJobs = Object.entries(jobs).filter(([, job]) => record(record(job).permissions).contents === 'write');
    expect(writeJobs.map(([name]) => name)).toEqual(['release']);
    const releaseSteps = release.steps as Array<Record<string, unknown>>;
    const download = releaseSteps.find((step) => typeof step.uses === 'string' && step.uses.startsWith('actions/download-artifact@'));
    expect(download).toBeDefined();
    expect(record(download?.with)['merge-multiple']).toBe(true);
    expect(record(download?.with).pattern).toBe('r2-vault-*');
    const createRelease = releaseSteps.find((step) => typeof step.run === 'string');
    expect(createRelease).toBeDefined();
    expect(createRelease?.run).toContain('gh release create "$TAG" --repo "$GITHUB_REPOSITORY" --draft --verify-tag');
    expect(createRelease?.run).toContain('find packages/r2-vault/desktop/release -type f');
    expect(createRelease?.run).toContain("-name '*.exe'");
    expect(createRelease?.run).toContain("-name '*.dmg'");
    expect(createRelease?.run).toContain("-name '*.zip'");
    expect(createRelease?.run).toContain("-name '*.blockmap'");
    expect(createRelease?.run).toContain("-name 'latest*.yml'");
    expect(createRelease?.run).toContain('${#assets[@]} == 0');
    expect(record(createRelease?.env).TAG).toBe('${{ github.ref_name }}');
    expect(record(createRelease?.env).GH_TOKEN).toBe('${{ secrets.GITHUB_TOKEN }}');
    expect(releaseSteps.some((step) => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@'))).toBe(false);
    expect(releaseSteps.every((step) => typeof step.run !== 'string' || !/\bnpm\b/.test(step.run))).toBe(true);
    expect(releaseSteps.every((step) => {
      const env = typeof step.env === 'object' && step.env !== null ? step.env as Record<string, unknown> : {};
      return !Object.keys(env).some((name) => name !== 'GH_TOKEN' && securityEnvNames.test(name));
    })).toBe(true);

    const runs: string[] = [];
    const collectRuns = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) collectRuns(item);
        return;
      }
      if (typeof value !== 'object' || value === null) return;
      const object = value as Record<string, unknown>;
      if (typeof object.run === 'string') runs.push(object.run);
      for (const nested of Object.values(object)) collectRuns(nested);
    };
    collectRuns(jobs);
    expect(runs.every((run) => !run.includes('${{'))).toBe(true);
  });
});
