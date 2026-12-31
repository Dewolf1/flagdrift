import path from 'node:path';
import type { DriftReport, Finding, FindingKind } from './types.js';

const SECTION_META: Record<
  FindingKind,
  { title: string; symbol: string; colorCode: string }
> = {
  'phantom-subcommand': { title: 'Phantom subcommands', symbol: '-', colorCode: '31' },
  'phantom-flag': { title: 'Phantom flags', symbol: '-', colorCode: '31' },
  'undocumented-flag': { title: 'Undocumented flags', symbol: '+', colorCode: '33' },
  'example-failed': { title: 'Failed examples', symbol: 'x', colorCode: '31' },
  'not-in-help': { title: 'Not in --help (possibly hidden)', symbol: '?', colorCode: '36' },
  'unverifiable': { title: 'Unverifiable (CLI short-circuits on --help)', symbol: '?', colorCode: '33' },
  'low-confidence': { title: 'Low-confidence matches (not phantom)', symbol: '~', colorCode: '34' },
};

const SECTION_ORDER: FindingKind[] = [
  'phantom-subcommand',
  'phantom-flag',
  'undocumented-flag',
  'example-failed',
  'not-in-help',
  'unverifiable',
  'low-confidence',
];

export interface TextReportOptions {
  color?: boolean;
}

function defaultColorEnabled(): boolean {
  return (
    Boolean(process.stdout.isTTY) &&
    !process.env.NO_COLOR &&
    process.env.TERM !== 'dumb'
  );
}

function paint(text: string, code: string, enabled: boolean): string {
  return enabled ? `\u001b[${code}m${text}\u001b[0m` : text;
}

function formatDisplayPath(file: string): string {
  const rel = path.relative(process.cwd(), file);
  if (rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel;
  }
  return file;
}

function normalizeReportPaths(report: DriftReport): DriftReport {
  return {
    ...report,
    findings: report.findings.map((finding) => ({
      ...finding,
      locations: finding.locations.map((loc) => ({
        ...loc,
        file: formatDisplayPath(loc.file),
      })),
    })),
  };
}

export function formatJsonReport(report: DriftReport): string {
  return `${JSON.stringify(normalizeReportPaths(report), null, 2)}\n`;
}

export function formatJsonError(message: string): string {
  return `${JSON.stringify({ schemaVersion: 1, error: message }, null, 2)}\n`;
}

export function formatTextReport(
  report: DriftReport,
  options: TextReportOptions = {},
): string {
  const color = options.color ?? defaultColorEnabled();
  const normalized = normalizeReportPaths(report);
  const docsLabel = normalized.docs.join(', ');
  let header = `${paint('flagdrift', '1', color)}  ${normalized.cli}  ${paint(`(${docsLabel})`, '2', color)}`;

  if (normalized.excludedPaths?.length) {
    header += `\nExcluded (${normalized.excludedPaths.length})  ${normalized.excludedPaths.join(', ')}`;
  }

  const { coverage } = normalized;
  const coverageLine = `Checked ${coverage.checkedFlags} flag${coverage.checkedFlags === 1 ? '' : 's'} in ${coverage.checkedExamples} example${coverage.checkedExamples === 1 ? '' : 's'}.`;

  const coverageLines = [paint(coverageLine, '2', color)];
  if (coverage.checkedFlags === 0 && coverage.checkedExamples === 0) {
    coverageLines.push(paint('Nothing to check: no CLI invocations found in docs', '33', color));
    // Strict mode can still report flags missing from the documentation.
    if (normalized.findings.length === 0) return [header, ...coverageLines, ''].join('\n');
  }

  if (normalized.findings.length === 0) {
    const ignoredNote =
      normalized.summary.ignored > 0
        ? ` (${normalized.summary.ignored} ignored)`
        : '';
    const suffix = normalized.ranExamples
      ? ''
      : paint('  (examples skipped; pass --run to execute)', '2', color);
    const status = `${paint('ok', '32', color)}  No drift found.${ignoredNote}${suffix}`;
    return [header, ...coverageLines, status, ''].join('\n');
  }

  const byKind = new Map<FindingKind, Finding[]>();
  for (const finding of normalized.findings) {
    let list = byKind.get(finding.kind);
    if (!list) {
      list = [];
      byKind.set(finding.kind, list);
    }
    list.push(finding);
  }

  const lines: string[] = [header, ''];

  for (const kind of SECTION_ORDER) {
    const items = byKind.get(kind);
    if (!items || items.length === 0) continue;

    const meta = SECTION_META[kind];
    lines.push(`${paint(meta.title, `1;${meta.colorCode}`, color)} ${paint(`(${items.length})`, '2', color)}`);

    for (const item of items) {
      const marker = paint(meta.symbol, meta.colorCode, color);
      const scopeTag = paint(`[${item.scope}]`, '2', color);
      lines.push(`  ${marker} ${scopeTag} ${paint(item.target, '1', color)}  ${item.message}`);
      for (const loc of item.locations) {
        lines.push(`      ${paint(`${loc.file}:${loc.line}`, '36', color)}  ${paint(loc.command, '2', color)}`);
      }
      if (item.details?.output) {
        const firstLines = item.details.output.split(/\r?\n/).slice(0, 3);
        for (const outLine of firstLines) {
          lines.push(`      ${paint('|', '2', color)} ${outLine}`);
        }
      }
    }
    lines.push('');
  }

  const { summary } = normalized;
  const parts = [
    `${summary.total} issue${summary.total === 1 ? '' : 's'}`,
    `${summary.phantomSubcommands} phantom subcommand${summary.phantomSubcommands === 1 ? '' : 's'}`,
    `${summary.phantomFlags} phantom flag${summary.phantomFlags === 1 ? '' : 's'}`,
  ];
  if (normalized.strict || summary.undocumentedFlags > 0) {
    parts.push(
      `${summary.undocumentedFlags} undocumented flag${summary.undocumentedFlags === 1 ? '' : 's'}`,
    );
  }
  if (normalized.ranExamples) {
    parts.push(
      `${summary.failedExamples} failed example${summary.failedExamples === 1 ? '' : 's'}`,
    );
  }
  if (summary.notInHelp > 0) {
    parts.push(`${summary.notInHelp} not in --help`);
  }
  if (summary.unverifiable > 0) {
    parts.push(`${summary.unverifiable} unverifiable`);
  }
  if (summary.verifiable > 0 || summary.unverifiable > 0) {
    parts.push(`${summary.verifiable} verifiable`);
  }
  if (summary.lowConfidence > 0) {
    parts.push(`${summary.lowConfidence} low-confidence`);
  }
  if (summary.ignored > 0) {
    parts.push(`${summary.ignored} ignored`);
  }
  lines.push(paint('----------------------------------------------------------------', '2', color));
  lines.push(...coverageLines);
  if (summary.total === 0) {
    if (summary.unverifiable > 0) {
      lines.push(
        `${paint('!', '33', color)}  No confirmed drift (${summary.unverifiable} unverified)`,
      );
    } else {
      lines.push(
        `${paint('ok', '32', color)}  No drift found. ${paint(`(${parts.slice(1).join(', ')})`, '2', color)}`,
      );
    }
  } else {
    lines.push(`${paint('Drift summary:', '1', color)} ${parts.join(', ')}.`);
  }
  if (!normalized.ranExamples) {
    lines.push(paint('Example execution skipped; pass --run to execute.', '2', color));
  }

  return `${lines.join('\n')}\n`;
}
