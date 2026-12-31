import { describe, expect, it } from 'vitest';
import { formatJsonReport, formatTextReport } from '../src/reporter.js';
import type { DriftReport } from '../src/types.js';

const sampleDriftReport: DriftReport = {
  schemaVersion: 1,
  cli: './bin/demo',
  docs: ['README.md'],
  ranExamples: false,
  strict: true,
  probed: true,
  lenient: false,
  failOnUnverified: false,
  requireCoverage: false,
  coverage: {
    checkedFlags: 12,
    checkedExamples: 4,
    docsTotal: 1,
    docsWithZeroMatches: 0,
  },
  summary: {
    total: 3,
    phantomSubcommands: 1,
    phantomFlags: 1,
    undocumentedFlags: 1,
    failedExamples: 0,
    lowConfidence: 0,
    notInHelp: 0,
    unverifiable: 0,
    verifiable: 1,
    ignored: 0,
  },
  findings: [
    {
      kind: 'phantom-subcommand',
      scope: '<root>',
      target: 'deploy',
      message: "Subcommand 'deploy' is missing from --help.",
      locations: [{ file: 'README.md', line: 12, command: 'demo deploy' }],
    },
    {
      kind: 'phantom-flag',
      scope: '<root>',
      target: '--dry-run',
      message: 'Flag --dry-run is missing from --help.',
      locations: [{ file: 'README.md', line: 8, command: 'demo --dry-run' }],
    },
    {
      kind: 'undocumented-flag',
      scope: '<root>',
      target: '--config',
      message: 'Flag -c, --config is missing from fenced code blocks.',
      locations: [],
    },
  ],
};

describe('reporter', () => {
  it('lists skipped paths separately from the scanned docs only when there are exclusions', () => {
    const report = { ...sampleDriftReport, excludedPaths: ['CHANGELOG.md', 'docs/archive'] };
    expect(formatTextReport(report, { color: false })).toContain(
      '(README.md)\nExcluded (2)  CHANGELOG.md, docs/archive',
    );
    expect(formatTextReport(sampleDriftReport)).not.toContain('Excluded');
    expect(JSON.parse(formatJsonReport(sampleDriftReport))).not.toHaveProperty('excludedPaths');
  });

  it('renders a plain diff-style report without ANSI codes when color is disabled', () => {
    const out = formatTextReport(sampleDriftReport, { color: false });
    expect(out).not.toMatch(/\u001b\[/);
    expect(out).toContain('flagdrift  ./bin/demo  (README.md)');
    expect(out).toContain('- [<root>] deploy');
    expect(out).toContain('- [<root>] --dry-run');
    expect(out).toContain('+ [<root>] --config');
    expect(out).toContain('README.md:8');
    expect(out).toContain('Checked 12 flags in 4 examples.');
    expect(out).toContain('Drift summary: 3 issues');
  });

  it('adds ANSI color escapes when color is enabled', () => {
    const out = formatTextReport(sampleDriftReport, { color: true });
    expect(out).toMatch(/\u001b\[31m-\u001b\[0m/);
    expect(out).toMatch(/\u001b\[33m\+\u001b\[0m/);
  });

  it('emits valid machine-readable JSON without ANSI codes', () => {
    const out = formatJsonReport(sampleDriftReport);
    expect(out).not.toMatch(/\u001b\[/);
    const parsed = JSON.parse(out) as DriftReport;
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.summary).toEqual(sampleDriftReport.summary);
    expect(parsed.findings).toHaveLength(3);
  });

  it('prints "No confirmed drift (N unverified)" when only unverifiable findings exist', () => {
    const report: DriftReport = {
      ...sampleDriftReport,
      summary: {
        total: 0,
        phantomSubcommands: 0,
        phantomFlags: 0,
        undocumentedFlags: 0,
        failedExamples: 0,
        lowConfidence: 0,
        notInHelp: 0,
        unverifiable: 2,
        verifiable: 0,
        ignored: 0,
      },
      findings: [
        {
          kind: 'unverifiable',
          scope: '<root>',
          target: '--a',
          message: 'Flag --a is unverifiable.',
          locations: [{ file: 'README.md', line: 1, command: 'demo --a' }],
        },
        {
          kind: 'unverifiable',
          scope: '<root>',
          target: '--b',
          message: 'Flag --b is unverifiable.',
          locations: [{ file: 'README.md', line: 2, command: 'demo --b' }],
        },
      ],
    };
    const out = formatTextReport(report, { color: false });
    expect(out).toContain('No confirmed drift (2 unverified)');
    expect(out).not.toContain('No drift found.');
  });

  it('distinguishes no invocations from a flagless example with strict findings', () => {
    const report: DriftReport = {
      ...sampleDriftReport,
      coverage: { checkedFlags: 0, checkedExamples: 0, docsTotal: 1, docsWithZeroMatches: 1 },
      summary: {
        ...sampleDriftReport.summary,
        total: 1,
        phantomSubcommands: 0,
        phantomFlags: 0,
        verifiable: 0,
      },
      findings: sampleDriftReport.findings.filter((item) => item.kind === 'undocumented-flag'),
    };
    const out = formatTextReport(report, { color: false });
    expect(out).toContain('+ [<root>] --config');
    expect(out).toContain('Nothing to check: no CLI invocations found in docs');
    expect(out).toContain('Drift summary: 1 issue');

    report.coverage.checkedExamples = 1;
    report.coverage.docsWithZeroMatches = 0;
    expect(formatTextReport(report, { color: false })).not.toContain('Nothing to check');
  });

  it('prints "Nothing to check: no CLI invocations found in docs" when coverage is zero', () => {
    const report: DriftReport = {
      ...sampleDriftReport,
      coverage: {
        checkedFlags: 0,
        checkedExamples: 0,
        docsTotal: 1,
        docsWithZeroMatches: 1,
      },
      summary: {
        total: 0,
        phantomSubcommands: 0,
        phantomFlags: 0,
        undocumentedFlags: 0,
        failedExamples: 0,
        lowConfidence: 0,
        notInHelp: 0,
        unverifiable: 0,
        verifiable: 0,
        ignored: 0,
      },
      findings: [],
    };
    const out = formatTextReport(report, { color: false });
    expect(out).toContain('Nothing to check: no CLI invocations found in docs');
    expect(out).not.toContain('ok  No drift found.');
  });
});

