import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { analyzeDrift } from '../src/analyzer.js';
import { parseHelpOutput } from '../src/help-parser.js';
import type { Runner } from '../src/runner.js';
import type { CliSpec, HelpFlagGroup, HelpSubcommand } from '../src/types.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..');
const HELP_DIR = path.join(REPO_ROOT, 'fixtures/help');
const DOCS_DIR = path.join(REPO_ROOT, 'fixtures/docs');

interface ExpectedHelp {
  source: string;
  hasSubcommandSection: boolean;
  subcommands: HelpSubcommand[];
  flags: HelpFlagGroup[];
}

interface ExpectedDoc {
  helpFixture: string;
  cliName: string;
  strict?: boolean;
  exitCode: number;
  phantomFlags: string[];
  undocumentedFlags: string[];
  phantomSubcommands: string[];
}

const HELP_FIXTURES: Array<{ name: string; cliNames: string[] }> = [
  { name: 'commander', cliNames: ['demo'] },
  { name: 'argparse', cliNames: ['demo'] },
  { name: 'clap', cliNames: ['uv'] },
  { name: 'cobra', cliNames: ['gh'] },
];

const DOC_FIXTURES = [
  'clean',
  'phantom-flag',
  'undocumented-flag',
  'prose-only-mention',
  'flag-in-comment-or-string',
];

function createFixtureRunner(rootHelpText: string): Runner {
  return {
    timeoutMs: 5000,
    async runHelp(_cliSpec, subcommandPath) {
      if (subcommandPath.length === 0) {
        return {
          exitCode: 0,
          signal: null,
          stdout: rootHelpText,
          stderr: '',
          timedOut: false,
        };
      }
      return {
        exitCode: 2,
        signal: null,
        stdout: '',
        stderr: `Unknown command: ${subcommandPath.join(' ')}\n`,
        timedOut: false,
      };
    },
    async runExample() {
      throw new Error('Examples must never execute without --run');
    },
  };
}

describe('help output fixtures', () => {
  for (const fixture of HELP_FIXTURES) {
    it(`parses ${fixture.name}.txt to match ${fixture.name}.expected.json`, () => {
      const rawHelp = readFileSync(path.join(HELP_DIR, `${fixture.name}.txt`), 'utf8');
      const expected = JSON.parse(
        readFileSync(path.join(HELP_DIR, `${fixture.name}.expected.json`), 'utf8'),
      ) as ExpectedHelp;

      const parsed = parseHelpOutput(rawHelp, fixture.cliNames);

      expect(parsed.hasSubcommandSection).toBe(expected.hasSubcommandSection);
      expect(parsed.subcommands).toEqual(expected.subcommands);
      expect(parsed.flagGroups).toEqual(expected.flags);
    });
  }
});

describe('doc drift fixtures', () => {
  for (const name of DOC_FIXTURES) {
    it(`evaluates ${name}.md to match ${name}.expected.json`, async () => {
      const docPath = path.join(DOCS_DIR, `${name}.md`);
      const expected = JSON.parse(
        readFileSync(path.join(DOCS_DIR, `${name}.expected.json`), 'utf8'),
      ) as ExpectedDoc;
      const helpText = readFileSync(path.resolve(DOCS_DIR, expected.helpFixture), 'utf8');

      const cliSpec: CliSpec = {
        raw: expected.cliName,
        executable: expected.cliName,
        baseArgs: [],
        pathDir: null,
        aliasSequences: [[expected.cliName]],
      };

      const report = await analyzeDrift({
        cliSpec,
        docFiles: [docPath],
        strict: expected.strict ?? false,
        runExamples: false,
        runner: createFixtureRunner(helpText),
      });

      const actualExitCode = report.summary.total === 0 ? 0 : 1;
      const phantomFlags = report.findings
        .filter((f) => f.kind === 'phantom-flag')
        .map((f) => f.target)
        .sort();
      const undocumentedFlags = report.findings
        .filter((f) => f.kind === 'undocumented-flag')
        .map((f) => f.target)
        .sort();
      const phantomSubcommands = report.findings
        .filter((f) => f.kind === 'phantom-subcommand')
        .map((f) => f.target)
        .sort();

      expect(actualExitCode).toBe(expected.exitCode);
      expect(phantomFlags).toEqual([...expected.phantomFlags].sort());
      expect(undocumentedFlags).toEqual([...expected.undocumentedFlags].sort());
      expect(phantomSubcommands).toEqual([...expected.phantomSubcommands].sort());
    });
  }
});

