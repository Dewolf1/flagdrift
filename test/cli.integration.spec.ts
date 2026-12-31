import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { analyzeDrift } from '../src/analyzer.js';
import { resolveCliSpec } from '../src/cli-spec.js';
import { createRunner, spawnWithTimeout } from '../src/runner.js';
import type { DriftReport } from '../src/types.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..');
const CLI_ENTRY = path.join(REPO_ROOT, 'dist/cli.js');
const MOCK_CLI = path.join(REPO_ROOT, 'test/fixtures/mock-cli.mjs');
const ALT_CLI = path.join(REPO_ROOT, 'test/fixtures/alt-help-cli.mjs');
const NO_SUBCMD_CLI = path.join(REPO_ROOT, 'test/fixtures/no-subcmd-cli.mjs');
const SLOW_CLI = path.join(REPO_ROOT, 'test/fixtures/slow-cli.mjs');

async function withWorkspace(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'flagdrift-it-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runFlagdrift(args: string[], cwd: string) {
  return spawnWithTimeout(process.execPath, [CLI_ENTRY, ...args], {
    cwd,
    timeoutMs: 10_000,
  });
}

describe('flagdrift end-to-end', () => {
  it('filters docs before checking examples and reports only matching exclusions', async () => {
    await withWorkspace(async (dir) => {
      await mkdir(path.join(dir, 'docs', 'archive'), { recursive: true });
      const drift = '```sh\nmock-cli.mjs --removed\n```\n';
      await writeFile(path.join(dir, 'CHANGELOG.md'), drift);
      await writeFile(path.join(dir, 'docs', 'archive', 'old.md'), drift);
      await writeFile(path.join(dir, 'docs', 'release notes.markdown'), drift);
      await writeFile(path.join(dir, 'guide.md'), '```sh\nmock-cli.mjs --verbose\n```\n');
      const args = [
        '--cli', `node "${MOCK_CLI}"`, '--docs', '.', '--docs', 'docs',
        '--exclude', 'CHANGELOG.md', '--exclude', 'docs/archive/**', '--exclude=release *.markdown',
      ];
      const result = await runFlagdrift([...args, '--json'], dir);
      expect(result.exitCode, result.stderr).toBe(0);
      const report = JSON.parse(result.stdout) as DriftReport;
      expect(report.docs).toEqual(['guide.md']);
      expect(report.coverage).toMatchObject({ docsTotal: 1, checkedExamples: 1 });
      expect(report.excludedPaths).toEqual([
        'CHANGELOG.md', path.join('docs', 'archive'), path.join('docs', 'release notes.markdown'),
      ]);
    });
  });

  it('still reports drift for a retained document when no exclusion matches', async () => {
    await withWorkspace(async (dir) => {
      await writeFile(path.join(dir, 'guide.md'), '```sh\nmock-cli.mjs --removed\n```\n');
      const result = await runFlagdrift(
        ['--cli', `node "${MOCK_CLI}"`, '--docs', '.', '--exclude', 'guides/**', '--json', '--no-probe'],
        dir,
      );
      expect(result.exitCode, result.stderr).toBe(1);
      const report = JSON.parse(result.stdout) as DriftReport;
      expect(report).not.toHaveProperty('excludedPaths');
      expect(report.summary.phantomFlags).toBe(1);
    });
  });

  it('rejects a blank pattern as a usage error', async () => {
    await withWorkspace(async (dir) => {
      const result = await runFlagdrift(['--cli', 'unused-cli', '--docs', '.', '--exclude=  '], dir);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toMatch(/--exclude.*non-empty/);
    });
  });

  it('exits 2 before running the target when all Markdown is excluded', async () => {
    await withWorkspace(async (dir) => {
      await writeFile(path.join(dir, 'CHANGELOG.md'), '# old flags');
      const args = ['--cli', 'unused-cli', '--docs', '.', '--exclude', '**/*.md'];
      const result = await runFlagdrift([...args, '--json'], dir);
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe('');
      expect(JSON.parse(result.stderr).error).toMatch(/Markdown.*--exclude/);
      const text = await runFlagdrift(args, dir);
      expect(text.exitCode).toBe(2);
      expect(text.stderr).toMatch(/Markdown.*--exclude/);
    });
  });

  it('exits 0 for clean docs via ./bin/mytool and ignores prose, inline code, and non-shell blocks', async () => {
    await withWorkspace(async (dir) => {
      const binDir = path.join(dir, 'bin');
      await mkdir(binDir, { recursive: true });
      const binPath = path.join(binDir, 'mytool');
      await copyFile(MOCK_CLI, binPath);
      await chmod(binPath, 0o755);

      const readme = path.join(dir, 'README.md');
      await writeFile(
        readme,
        [
          '# Mock CLI',
          '',
          'In prose we mention `--prose-phantom` and `mytool deploy --also-prose`.',
          '',
          '```bash',
          './bin/mytool -vo out.txt --no-color --config out.txt',
          'mytool --verbose build --watch --target web',
          '```',
          '',
          '```js',
          '// Not a shell block',
          'mytool --js-phantom',
          '```',
        ].join('\n'),
        'utf8',
      );

      const docsDir = path.join(dir, 'docs');
      await mkdir(docsDir, { recursive: true });
      await writeFile(
        path.join(docsDir, 'check.md'),
        ['```sh', 'mytool --config out.txt check --strict', '```'].join('\n'),
        'utf8',
      );

      const res = await runFlagdrift(
        ['--cli', './bin/mytool', '--docs', readme, '--docs', docsDir, '--json'],
        dir,
      );
      expect(res.exitCode, res.stderr).toBe(0);
      const report = JSON.parse(res.stdout) as DriftReport;
      expect(report.summary.total).toBe(0);
      expect(report.ranExamples).toBe(false);
      expect(report.strict).toBe(false);
      expect(report.docs).toHaveLength(2);
    });
  });

  it('reports only phantom flags and subcommands by default, and undocumented flags with --strict', async () => {
    await withWorkspace(async (dir) => {
      const readme = path.join(dir, 'README.md');
      await writeFile(
        readme,
        [
          '```sh',
          'mock-cli.mjs --verbose --ghost-flag',
          'mock-cli.mjs build --watch --bad-build-flag',
          'mock-cli.mjs deploy --env prod',
          '```',
        ].join('\n'),
        'utf8',
      );

      const defaultRes = await runFlagdrift(
        ['--cli', `node ${MOCK_CLI}`, '--docs', readme, '--json'],
        dir,
      );
      expect(defaultRes.exitCode, defaultRes.stderr).toBe(1);
      const defaultReport = JSON.parse(defaultRes.stdout) as DriftReport;
      expect(defaultReport.strict).toBe(false);
      expect(defaultReport.summary.phantomSubcommands).toBe(1);
      expect(defaultReport.summary.phantomFlags).toBe(2);
      expect(defaultReport.summary.undocumentedFlags).toBe(0);

      const strictRes = await runFlagdrift(
        ['--cli', `node ${MOCK_CLI}`, '--docs', readme, '--strict', '--json'],
        dir,
      );
      expect(strictRes.exitCode, strictRes.stderr).toBe(1);
      const strictReport = JSON.parse(strictRes.stdout) as DriftReport;
      expect(strictReport.strict).toBe(true);
      expect(strictReport.summary.phantomSubcommands).toBe(1);
      expect(strictReport.summary.phantomFlags).toBe(2);
      expect(strictReport.summary.undocumentedFlags).toBe(4);

      const targets = strictReport.findings.map((f) => `${f.kind}:${f.scope}:${f.target}`);
      expect(targets).toContain('phantom-subcommand:<root>:deploy');
      expect(targets).toContain('phantom-flag:<root>:--ghost-flag');
      expect(targets).toContain('phantom-flag:build:--bad-build-flag');
      expect(targets).toContain('undocumented-flag:<root>:--output');
      expect(targets).toContain('undocumented-flag:<root>:--color');
      expect(targets).toContain('undocumented-flag:<root>:--config');
      expect(targets).toContain('undocumented-flag:build:--target');
    });
  });

  it('does not execute examples without --run, and runs in isolated temp dir with --run', async () => {
    await withWorkspace(async (dir) => {
      const binDir = path.join(dir, 'bin');
      await mkdir(binDir, { recursive: true });
      const binPath = path.join(binDir, 'mytool');
      await copyFile(MOCK_CLI, binPath);
      await chmod(binPath, 0o755);

      const readme = path.join(dir, 'README.md');
      await writeFile(
        readme,
        [
          '```bash',
          'DEMO_GREETING="hello world" ./bin/mytool --output sentinel.txt --verbose --color --config sentinel.txt',
          'mytool check --strict',
          'mytool build --watch --target fail',
          '```',
        ].join('\n'),
        'utf8',
      );

      const dryRes = await runFlagdrift(['--cli', './bin/mytool', '--docs', readme], dir);
      expect(dryRes.exitCode, dryRes.stderr).toBe(0);
      expect(existsSync(path.join(dir, 'sentinel.txt'))).toBe(false);
      expect(dryRes.stdout).toMatch(/skipped; pass --run/);

      const runRes = await runFlagdrift(
        ['--cli', './bin/mytool', '--docs', readme, '--run', '--json'],
        dir,
      );
      expect(runRes.exitCode, runRes.stderr).toBe(1);
      expect(existsSync(path.join(dir, 'sentinel.txt'))).toBe(false);

      const report = JSON.parse(runRes.stdout) as DriftReport;
      expect(report.ranExamples).toBe(true);
      expect(report.summary.failedExamples).toBe(1);
      const failure = report.findings.find((f) => f.kind === 'example-failed');
      expect(failure).toBeTruthy();
      expect(failure?.details?.exitCode).toBe(3);
      expect(failure?.details?.output ?? '').toMatch(/simulated build failure/);
    });
  });

  it('detects phantom subcommand when CLI echoes root help to stderr with exit 0', async () => {
    await withWorkspace(async (dir) => {
      const binDir = path.join(dir, 'bin');
      await mkdir(binDir, { recursive: true });
      const binPath = path.join(binDir, 'altcli');
      await copyFile(ALT_CLI, binPath);
      await chmod(binPath, 0o755);

      const readme = path.join(dir, 'README.md');
      await writeFile(
        readme,
        [
          '```bash',
          'altcli --name demo --dry',
          'altcli b --minify',
          'altcli nonexistent',
          '```',
        ].join('\n'),
        'utf8',
      );

      const res = await runFlagdrift(['--cli', './bin/altcli', '--docs', readme, '--json'], dir);
      expect(res.exitCode, res.stderr).toBe(1);
      const report = JSON.parse(res.stdout) as DriftReport;
      expect(report.summary.phantomSubcommands).toBe(1);
      expect(report.summary.phantomFlags).toBe(0);
      expect(report.summary.undocumentedFlags).toBe(0);
    });
  });

  it('does not treat positional arguments as subcommands when root --help declares none', async () => {
    await withWorkspace(async (dir) => {
      const readme = path.join(dir, 'README.md');
      await writeFile(
        readme,
        ['```bash', 'no-subcmd-cli.mjs --format json myfile', '```'].join('\n'),
        'utf8',
      );

      const res = await runFlagdrift(
        ['--cli', `node ${NO_SUBCMD_CLI}`, '--docs', readme, '--json'],
        dir,
      );
      expect(res.exitCode, res.stderr).toBe(0);
      const report = JSON.parse(res.stdout) as DriftReport;
      expect(report.summary.total).toBe(0);
    });
  });

  it('returns exit 2 for usage errors, unknown flags (including --include-prose), and missing paths', async () => {
    await withWorkspace(async (dir) => {
      const missingArgs = await runFlagdrift([], dir);
      expect(missingArgs.exitCode).toBe(2);

      const deferredFlag = await runFlagdrift(
        ['--cli', `node ${MOCK_CLI}`, '--docs', 'README.md', '--include-prose'],
        dir,
      );
      expect(deferredFlag.exitCode).toBe(2);

      const missingDocs = await runFlagdrift(
        ['--cli', `node ${MOCK_CLI}`, '--docs', path.join(dir, 'missing.md'), '--json'],
        dir,
      );
      expect(missingDocs.exitCode).toBe(2);
      const errJson = JSON.parse(missingDocs.stderr) as { error: string };
      expect(errJson.error).toMatch(/not found/i);

      const missingCli = await runFlagdrift(
        ['--cli', './does-not-exist', '--docs', path.join(dir, 'README.md')],
        dir,
      );
      expect(missingCli.exitCode).toBe(2);
    });
  });

  it('ignores flags listed in --ignore-flag and .flagdriftignore', async () => {
    await withWorkspace(async (dir) => {
      const readme = path.join(dir, 'README.md');
      await writeFile(
        readme,
        '```sh\nmock-cli.mjs --verbose --ignored-by-file --ignored-by-flag\n```\n',
        'utf8',
      );
      await writeFile(
        path.join(dir, '.flagdriftignore'),
        '# known hidden flags\n--ignored-by-file\n\n',
        'utf8',
      );

      const res = await runFlagdrift(
        ['--cli', `node ${MOCK_CLI}`, '--docs', readme, '--ignore-flag', '--ignored-by-flag', '--json'],
        dir,
      );
      expect(res.exitCode, res.stderr).toBe(0);
      const report = JSON.parse(res.stdout) as DriftReport;
      expect(report.summary.total).toBe(0);
      expect(report.summary.ignored).toBe(2);
    });
  });

  it('supports --no-probe to disable probing missing flags', async () => {
    await withWorkspace(async (dir) => {
      const readme = path.join(dir, 'README.md');
      await writeFile(readme, '```sh\nmock-cli.mjs --ghost\n```\n', 'utf8');

      const res = await runFlagdrift(
        ['--cli', `node ${MOCK_CLI}`, '--docs', readme, '--no-probe', '--json'],
        dir,
      );
      expect(res.exitCode, res.stderr).toBe(1);
      const report = JSON.parse(res.stdout) as DriftReport;
      expect(report.probed).toBe(false);
      expect(report.summary.phantomFlags).toBe(1);
      expect(report.findings[0]?.details).toBeUndefined();
    });
  });

  it('reports phantom-flag by default, unverifiable with --lenient, and exit 1 with --lenient --fail-on-unverified', async () => {
    await withWorkspace(async (dir) => {
      const shortCli = path.join(dir, 'short-cli.mjs');
      await writeFile(
        shortCli,
        `#!/usr/bin/env node
if (process.argv.includes('--help')) {
  process.stdout.write('Options:\\n  --real  Real flag\\n');
  process.exit(0);
}
process.exit(2);
`,
        'utf8',
      );
      await chmod(shortCli, 0o755);

      const readme = path.join(dir, 'README.md');
      await writeFile(readme, '```sh\nshort-cli.mjs --maybe\n```\n', 'utf8');

      const defaultRes = await runFlagdrift(['--cli', shortCli, '--docs', readme], dir);
      expect(defaultRes.exitCode, defaultRes.stderr).toBe(1);
      expect(defaultRes.stdout).toContain('may be hidden; add to .flagdriftignore if intentional');

      const lenientRes = await runFlagdrift(
        ['--cli', shortCli, '--docs', readme, '--lenient'],
        dir,
      );
      expect(lenientRes.exitCode, lenientRes.stderr).toBe(0);
      expect(lenientRes.stdout).toContain('No confirmed drift (1 unverified)');

      const strictRes = await runFlagdrift(
        ['--cli', shortCli, '--docs', readme, '--lenient', '--fail-on-unverified'],
        dir,
      );
      expect(strictRes.exitCode, strictRes.stderr).toBe(1);
      expect(strictRes.stdout).toContain('No confirmed drift (1 unverified)');
    });
  });

  it.each([
    { flags: [], exitCode: 0 },
    { flags: ['--require-coverage'], exitCode: 2 },
    { flags: ['--strict'], exitCode: 1 },
    { flags: ['--strict', '--require-coverage'], exitCode: 2 },
  ])('prints the zero-coverage message with $flags and exits $exitCode', async ({ flags, exitCode }) => {
    await withWorkspace(async (dir) => {
      const readme = path.join(dir, 'README.md');
      await writeFile(readme, '# Docs without CLI examples\n', 'utf8');
      const args = ['--cli', `node "${MOCK_CLI}"`, '--docs', readme, ...flags];
      const result = await runFlagdrift(args, dir);
      expect(result.exitCode, result.stderr).toBe(exitCode);
      expect(result.stdout).toContain('Nothing to check: no CLI invocations found in docs');
      if (flags.includes('--strict')) {
        expect(result.stdout).toContain('Undocumented flags');
        expect(result.stdout).toContain('--config');
      }
    });
  });

  it.each(['0', '-1', 'abc', '1.5', ''])(
    'rejects --timeout=%j with exit 2 and a clear message, in text and JSON',
    async (value) => {
      await withWorkspace(async (dir) => {
        const readme = path.join(dir, 'README.md');
        await writeFile(readme, '# Docs\n', 'utf8');
        const args = ['--cli', `node "${MOCK_CLI}"`, '--docs', readme, `--timeout=${value}`];

        const text = await runFlagdrift(args, dir);
        expect(text.exitCode).toBe(2);
        expect(text.stderr).toContain(`Invalid --timeout value "${value}"`);

        const json = await runFlagdrift([...args, '--json'], dir);
        expect(json.exitCode).toBe(2);
        const errJson = JSON.parse(json.stderr) as { error: string };
        expect(errJson.error).toContain(`Invalid --timeout value "${value}"`);
      });
    },
  );

  it('uses --timeout for each run of the CLI', async () => {
    await withWorkspace(async (dir) => {
      const readme = path.join(dir, 'README.md');
      await writeFile(readme, '```sh\nslow-cli.mjs\n```\n', 'utf8');

      const result = await runFlagdrift(
        ['--cli', `node "${SLOW_CLI}"`, '--docs', readme, '--timeout', '200', '--json'],
        dir,
      );
      expect(result.exitCode).toBe(2);
      const errJson = JSON.parse(result.stderr) as { error: string };
      expect(errJson.error).toMatch(/timed out after 200ms/);
    });
  });

  it('fails with runtime error when root --help times out', async () => {
    await withWorkspace(async (dir) => {
      const readme = path.join(dir, 'README.md');
      await writeFile(readme, '```sh\nslow-cli.mjs\n```\n', 'utf8');

      await expect(
        analyzeDrift({
          cliSpec: resolveCliSpec(`node ${SLOW_CLI}`),
          docFiles: [readme],
          runExamples: false,
          runner: createRunner(150),
          timeoutMs: 150,
        }),
      ).rejects.toThrow(/timed out after 150ms/);
    });
  });
});

