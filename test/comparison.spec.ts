import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeDrift } from '../src/analyzer.js';
import type { Runner } from '../src/runner.js';
import type { CliSpec } from '../src/types.js';

function makeRunner(helpBySubcommand: Record<string, string>): Runner {
  return {
    timeoutMs: 5000,
    async runHelp(_cliSpec, subcommandPath) {
      const key = subcommandPath.join(' ');
      const text = helpBySubcommand[key];
      if (text !== undefined) {
        return { exitCode: 0, signal: null, stdout: text, stderr: '', timedOut: false };
      }
      return {
        exitCode: 2,
        signal: null,
        stdout: '',
        stderr: `Unknown command: ${key}\n`,
        timedOut: false,
      };
    },
    async runExample() {
      throw new Error('Must not execute without --run');
    },
  };
}

const cliSpec: CliSpec = {
  raw: 'tool',
  executable: 'tool',
  baseArgs: [],
  pathDir: null,
  aliasSequences: [['tool']],
};

async function runWithDoc(md: string, helpBySubcommand: Record<string, string>, strict = true) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'flagdrift-cmp-'));
  try {
    const file = path.join(dir, 'README.md');
    await writeFile(file, md, 'utf8');
    return await analyzeDrift({
      cliSpec,
      docFiles: [file],
      strict,
      runExamples: false,
      runner: makeRunner(helpBySubcommand),
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('comparison engine edge cases', () => {
  it('handles --flag=value, short -o=value, short aliases, bundles, and attached values', async () => {
    const report = await runWithDoc(
      [
        '```bash',
        'tool --output=out.txt -v --port=8080',
        'tool -o=other.txt build --target=linux',
        'tool -vp9000',
        '```',
      ].join('\n'),
      {
        '': `Usage: tool [options] <command>
Options:
  -o, --output <file>  Output path
  -v, --verbose        Verbose logs
  -p, --port <num>     Port number
Commands:
  build                Build target
`,
        build: `Usage: tool build [options]
Options:
  --target <name>      Target platform
`,
      },
    );

    expect(report.summary.total).toBe(0);
  });

  it('handles --[no-] negations, argparse pairs, and standalone --no- flags strictly', async () => {
    const expandable = await runWithDoc(
      '```sh\ntool --no-color\n```\n',
      { '': 'Options:\n  --[no-]color  Toggle color\n' },
    );
    expect(expandable.summary.total).toBe(0);

    const paired = await runWithDoc(
      '```sh\ntool --color\n```\n',
      { '': 'Options:\n  --color, --no-color  Toggle color\n' },
    );
    expect(paired.summary.total).toBe(0);

    const noOnly = await runWithDoc(
      '```sh\ntool --color\n```\n',
      { '': 'Options:\n  --no-color  Disable color\n' },
    );
    expect(noOnly.findings.map((f) => `${f.kind}:${f.target}`)).toEqual([
      'phantom-flag:--color',
      'undocumented-flag:--no-color',
    ]);
  });

  it('skips dash-prefixed values even after entering a subcommand or with no subcommands', async () => {
    const sub = await runWithDoc(
      '```sh\ntool build --target "--not-a-flag"\n```\n',
      {
        '': 'Commands:\n  build  Build\n',
        build: 'Options:\n  --target <val>  Target\n',
      },
    );
    expect(sub.summary.total).toBe(0);

    const single = await runWithDoc(
      '```sh\ntool --pattern "--match-me"\n```\n',
      { '': 'Options:\n  --pattern <expr>  Pattern\n' },
    );
    expect(single.summary.total).toBe(0);
  });

  it('reports phantom subcommands and does not cascade phantom flags beneath them', async () => {
    const report = await runWithDoc(
      '```sh\ntool ghost --does-not-matter\n```\n',
      { '': 'Options:\n  --verbose  Verbose\nCommands:\n  build  Build\n' },
      true,
    );
    expect(report.summary.phantomSubcommands).toBe(1);
    expect(report.summary.phantomFlags).toBe(0);
    expect(report.summary.undocumentedFlags).toBe(1);
  });

  it('omits undocumented flags in default mode and counts prose/table/inline mentions in --strict', async () => {
    const md = [
      'Mention `--alpha` in inline code, --beta in prose,',
      '| `--gamma` | table |',
      '',
      '```sh',
      'tool --alpha',
      '```',
    ].join('\n');
    const help = {
      '': 'Options:\n  --alpha  A\n  --beta   B\n  --gamma  G\n  --delta  D\n',
    };

    const defaultReport = await runWithDoc(md, help, false);
    expect(defaultReport.summary.undocumentedFlags).toBe(0);
    expect(defaultReport.summary.total).toBe(0);

    const strictReport = await runWithDoc(md, help, true);
    expect(strictReport.findings.map((f) => `${f.kind}:${f.target}`)).toEqual([
      'undocumented-flag:--delta',
    ]);
  });

  it('matches camelCase and kebab-case flag spellings equivalently', async () => {
    const report = await runWithDoc(
      '```sh\ntool --detect-async-leaks --no-file-parallelism\n```\n',
      {
        '': `Options:
  --detectAsyncLeaks  Detect leaks
  --fileParallelism   Parallel files. Use --no-file-parallelism to disable
`,
      },
      false,
    );
    expect(report.summary.total).toBe(0);
  });

  it('resolves dotted flags via advertised --help --<parent> and --help --expand-help', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'flagdrift-dot-'));
    try {
      const file = path.join(dir, 'README.md');
      await writeFile(
        file,
        '```sh\ntool --browser.headless --coverage.provider=v8\n```\n',
        'utf8',
      );
      const runner: Runner = {
        timeoutMs: 5000,
        async runHelp() {
          return {
            exitCode: 0,
            signal: null,
            stdout: `For more info: tool --help --expand-help
Options:
  --browser   Browser mode. Use '--help --browser' for more info.
  --coverage  Coverage mode.
`,
            stderr: '',
            timedOut: false,
          };
        },
        async runHelpArgs(_spec, args) {
          if (args.join(' ') === '--help --browser') {
            return {
              exitCode: 0,
              signal: null,
              stdout: 'Options:\n  --browser.headless  Headless mode\n',
              stderr: '',
              timedOut: false,
            };
          }
          if (args.join(' ') === '--help --expand-help') {
            return {
              exitCode: 0,
              signal: null,
              stdout: 'Options:\n  --coverage.provider <name>  Provider\n',
              stderr: '',
              timedOut: false,
            };
          }
          return { exitCode: 2, signal: null, stdout: '', stderr: 'unknown', timedOut: false };
        },
        async runExample() {
          throw new Error('Must not execute without --run');
        },
      };

      const report = await analyzeDrift({
        cliSpec,
        docFiles: [file],
        runExamples: false,
        strict: false,
        runner,
      });
      expect(report.summary.total).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not flag unknown bare tokens as phantom subcommands when help has catch-all positional', async () => {
    const report = await runWithDoc(
      '```sh\ntool basic\ntool utils --verbose\n```\n',
      {
        '': `Commands:
  run [...filters]
  [...filters]
Options:
  --verbose  Verbose logs
`,
      },
      false,
    );
    expect(report.summary.total).toBe(0);
  });

  it('reports --no-X as low-confidence (non-phantom) when --X is boolean, and phantom when --X takes a value', async () => {
    const report = await runWithDoc(
      '```sh\ntool --no-editable --no-output\n```\n',
      {
        '': `Options:
  --editable       Install editable
  --output <file>  Output path
`,
      },
      false,
    );
    expect(report.summary.phantomFlags).toBe(1);
    expect(report.summary.lowConfidence).toBe(1);
    expect(report.summary.total).toBe(1);
    expect(report.findings.map((f) => `${f.kind}:${f.target}`)).toEqual([
      'phantom-flag:--no-output',
      'low-confidence:--no-editable',
    ]);
  });

  it('stops checking flags after first positional when Usage delegates to [COMMAND]', async () => {
    const report = await runWithDoc(
      '```sh\ntool run --verbose python -c "print(1)"\ntool run --with pkg ipython kernel install --user --name=demo\n```\n',
      {
        '': 'Commands:\n  run  Run a command\n',
        run: `Usage: tool run [OPTIONS] [COMMAND]
Options:
  -v, --verbose      Verbose output
      --with <PKG>   Extra package
`,
      },
      false,
    );
    expect(report.summary.total).toBe(0);
  });

  it('suppresses flags ignored via ignoreFlags and reclassifies passing --run flags as not-in-help', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'flagdrift-ign-'));
    try {
      const file = path.join(dir, 'README.md');
      await writeFile(
        file,
        '```sh\ntool --ignored-flag --hidden-flag\n```\n',
        'utf8',
      );
      const runner: Runner = {
        timeoutMs: 5000,
        async runHelp() {
          return {
            exitCode: 0,
            signal: null,
            stdout: 'Options:\n  --visible  Visible flag\n',
            stderr: '',
            timedOut: false,
          };
        },
        async runExample() {
          return { exitCode: 0, signal: null, stdout: 'ok\n', stderr: '', timedOut: false };
        },
      };

      const report = await analyzeDrift({
        cliSpec,
        docFiles: [file],
        ignoreFlags: new Set(['--ignored-flag']),
        runExamples: true,
        strict: false,
        runner,
      });

      expect(report.summary.total).toBe(0);
      expect(report.summary.ignored).toBe(1);
      expect(report.summary.notInHelp).toBe(1);
      expect(report.summary.phantomFlags).toBe(0);
      expect(report.findings[0]?.kind).toBe('not-in-help');
      expect(report.findings[0]?.target).toBe('--hidden-flag');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

