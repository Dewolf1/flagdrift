import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeDrift } from '../src/analyzer.js';
import type { Runner } from '../src/runner.js';
import type { CliSpec } from '../src/types.js';

const cliSpec: CliSpec = {
  raw: 'tool',
  executable: 'tool',
  baseArgs: [],
  pathDir: null,
  aliasSequences: [['tool']],
};

async function runProbeCase(md: string, runner: Runner, probe = true, lenient = false) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'flagdrift-probe-'));
  try {
    const file = path.join(dir, 'README.md');
    await writeFile(file, md, 'utf8');
    return await analyzeDrift({
      cliSpec,
      docFiles: [file],
      runExamples: false,
      strict: false,
      probe,
      lenient,
      timeoutMs: 150,
      runner,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeProbeRunner(
  rootHelp: string,
  handler: (args: string[]) => {
    exitCode: number | null;
    stdout?: string;
    stderr?: string;
    timedOut?: boolean;
  },
  subHelps: Record<string, string> = {},
): Runner {
  return {
    timeoutMs: 150,
    async runHelp(_spec, subPath) {
      const key = subPath.join(' ');
      if (key === '') {
        return { exitCode: 0, signal: null, stdout: rootHelp, stderr: '', timedOut: false };
      }
      const text = subHelps[key];
      if (text !== undefined) {
        return { exitCode: 0, signal: null, stdout: text, stderr: '', timedOut: false };
      }
      return { exitCode: 2, signal: null, stdout: '', stderr: `Unknown command: ${key}`, timedOut: false };
    },
    async runHelpArgs(_spec, args) {
      const res = handler(args);
      return {
        exitCode: res.exitCode,
        signal: null,
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? '',
        timedOut: res.timedOut ?? false,
      };
    },
    async runExample() {
      throw new Error('runExample must not be invoked by --probe');
    },
  };
}

describe('--probe and cascade rule', () => {
  it('classifies a hidden flag as not-in-help (non-failing) when probe exits 0', async () => {
    const runner = makeProbeRunner('Options:\n  --visible  Shown\n', (args) =>
      args.join(' ') === '--secret --help'
        ? { exitCode: 0, stdout: 'help' }
        : { exitCode: 2, stderr: 'unknown' },
    );

    const report = await runProbeCase('```sh\ntool --secret\n```\n', runner);
    expect(report.probed).toBe(true);
    expect(report.summary.total).toBe(0);
    expect(report.summary.notInHelp).toBe(1);
    expect(report.summary.phantomFlags).toBe(0);
    expect(report.findings[0]?.kind).toBe('not-in-help');
    expect(report.findings[0]?.target).toBe('--secret');
  });

  it('classifies a hidden alias as not-in-help (non-failing) when probe exits 0', async () => {
    const runner = makeProbeRunner('Options:\n  --constraints <FILE>  Constraints\n', (args) =>
      args.join(' ') === '--constraint placeholder --help'
        ? { exitCode: 0, stdout: 'help' }
        : { exitCode: 2, stderr: 'missing value' },
    );

    const report = await runProbeCase('```sh\ntool --constraint req.txt\n```\n', runner);
    expect(report.summary.total).toBe(0);
    expect(report.summary.notInHelp).toBe(1);
    expect(report.findings[0]?.kind).toBe('not-in-help');
    expect(report.findings[0]?.target).toBe('--constraint');
  });

  it('reports a genuinely unknown flag as phantom-flag when probe exits non-zero', async () => {
    const seen: string[] = [];
    const runner = makeProbeRunner('Options:\n  --visible  Shown\n', (args) => {
      seen.push(args.join(' '));
      return { exitCode: 2, stderr: 'unrecognized flag --bogus' };
    });

    const report = await runProbeCase('```sh\ntool --bogus\n```\n', runner);
    expect(seen).toEqual([
      '--flagdrift-nonexistent-xyz --help',
      '--bogus --help',
      '--bogus placeholder --help',
    ]);
    expect(report.summary.total).toBe(1);
    expect(report.summary.phantomFlags).toBe(1);
    expect(report.findings[0]?.kind).toBe('phantom-flag');
    expect(report.findings[0]?.details?.exitCode).toBe(2);
  });

  it('retries with placeholder value for value-taking hidden flags', async () => {
    const seen: string[] = [];
    const runner = makeProbeRunner('Options:\n  --visible  Shown\n', (args) => {
      seen.push(args.join(' '));
      if (args.join(' ') === '--preview-features --help') {
        return { exitCode: 2, stderr: 'value required' };
      }
      if (args.join(' ') === '--preview-features placeholder --help') {
        return { exitCode: 0, stdout: 'help' };
      }
      return { exitCode: 2 };
    });

    const report = await runProbeCase('```sh\ntool --preview-features feat\n```\n', runner);
    expect(seen).toEqual([
      '--flagdrift-nonexistent-xyz --help',
      '--preview-features --help',
      '--preview-features placeholder --help',
    ]);
    expect(report.summary.total).toBe(0);
    expect(report.summary.notInHelp).toBe(1);
    expect(report.findings[0]?.message).toMatch(/placeholder value/);
  });

  it('reports probe timeout as phantom-flag with timedOut details', async () => {
    const runner = makeProbeRunner('Options:\n  --visible  Shown\n', () => ({
      exitCode: null,
      timedOut: true,
    }));

    const report = await runProbeCase('```sh\ntool --hang\n```\n', runner);
    expect(report.summary.total).toBe(1);
    expect(report.summary.phantomFlags).toBe(1);
    expect(report.findings[0]?.kind).toBe('phantom-flag');
    expect(report.findings[0]?.details?.timedOut).toBe(true);
    expect(report.findings[0]?.message).toMatch(/timed out/);
  });

  it('skips probing when --no-probe (probe: false) is passed', async () => {
    let probeCalls = 0;
    const runner = makeProbeRunner('Options:\n  --visible  Shown\n', () => {
      probeCalls += 1;
      return { exitCode: 0 };
    });

    const report = await runProbeCase('```sh\ntool --secret\n```\n', runner, false);
    expect(probeCalls).toBe(0);
    expect(report.probed).toBe(false);
    expect(report.summary.phantomFlags).toBe(1);
  });

  it('reports a subcommand-like token immediately after an unknown or hidden flag as low-confidence', async () => {
    const runner = makeProbeRunner(
      'Options:\n  --visible  Shown\nCommands:\n  auth  Auth commands\n',
      (args) =>
        args.join(' ') === '--preview-features placeholder --help'
          ? { exitCode: 0, stdout: 'help' }
          : { exitCode: 2 },
      { auth: 'Options:\n  --token <TOK>  Token\n' },
    );

    const report = await runProbeCase(
      '```sh\ntool --preview-features auth-helper auth --token abc\n```\n',
      runner,
    );
    expect(report.summary.total).toBe(0);
    expect(report.summary.phantomSubcommands).toBe(0);
    expect(report.summary.notInHelp).toBe(1);
    expect(report.summary.lowConfidence).toBe(1);
    const cascaded = report.findings.find((f) => f.kind === 'low-confidence');
    expect(cascaded?.target).toBe('auth-helper');
    expect(cascaded?.message).toMatch(/--preview-features/);
  });

  it('reports phantom-flag by default and unverifiable in lenient mode when cac-style CLI exits 0 on control probe', async () => {
    const seen: string[] = [];
    const runner = makeProbeRunner('Options:\n  --visible  Shown\n', (args) => {
      seen.push(args.join(' '));
      // cac-style: short-circuits on --help and exits 0 for any flag, including control probe.
      return { exitCode: 0, stdout: 'Options:\n  --visible  Shown\n' };
    });

    const strictReport = await runProbeCase('```sh\ntool --shuffle\n```\n', runner, true, false);
    expect(seen).toEqual(['--flagdrift-nonexistent-xyz --help']);
    expect(strictReport.lenient).toBe(false);
    expect(strictReport.summary.total).toBe(1);
    expect(strictReport.summary.phantomFlags).toBe(1);
    expect(strictReport.summary.verifiable).toBe(0);
    expect(strictReport.summary.unverifiable).toBe(0);
    expect(strictReport.findings[0]?.kind).toBe('phantom-flag');
    expect(strictReport.findings[0]?.message).toContain(
      'may be hidden; add to .flagdriftignore if intentional',
    );

    const lenientReport = await runProbeCase('```sh\ntool --shuffle\n```\n', runner, true, true);
    expect(lenientReport.lenient).toBe(true);
    expect(lenientReport.summary.total).toBe(0);
    expect(lenientReport.summary.phantomFlags).toBe(0);
    expect(lenientReport.summary.notInHelp).toBe(0);
    expect(lenientReport.summary.verifiable).toBe(0);
    expect(lenientReport.summary.unverifiable).toBe(1);
    expect(lenientReport.findings[0]?.kind).toBe('unverifiable');
    expect(lenientReport.findings[0]?.message).toMatch(/short-circuits on --help/);
  });

  it('distinguishes hidden flag and genuine phantom on clap-style CLI whose control probe fails', async () => {
    const seen: string[] = [];
    const runner = makeProbeRunner('Options:\n  --visible  Shown\n', (args) => {
      seen.push(args.join(' '));
      if (args.includes('--flagdrift-nonexistent-xyz')) {
        return { exitCode: 2, stderr: "error: unexpected argument '--flagdrift-nonexistent-xyz'" };
      }
      if (args.includes('--hidden')) {
        return { exitCode: 0, stdout: 'Options:\n  --visible  Shown\n' };
      }
      return { exitCode: 2, stderr: "error: unexpected argument '--ghost'" };
    });

    const report = await runProbeCase('```sh\ntool --hidden --ghost\n```\n', runner);
    expect(seen[0]).toBe('--flagdrift-nonexistent-xyz --help');
    expect(report.summary.total).toBe(1);
    expect(report.summary.phantomFlags).toBe(1);
    expect(report.summary.notInHelp).toBe(1);
    expect(report.summary.verifiable).toBe(2);
    expect(report.summary.unverifiable).toBe(0);
    expect(report.findings.find((f) => f.target === '--hidden')?.kind).toBe('not-in-help');
    expect(report.findings.find((f) => f.target === '--ghost')?.kind).toBe('phantom-flag');
  });
});

