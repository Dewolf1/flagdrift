#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { analyzeDrift } from './analyzer.js';
import { resolveCliSpec } from './cli-spec.js';
import { resolveDocFiles } from './docs.js';
import { loadIgnoredFlags } from './ignore.js';
import { formatJsonError, formatJsonReport, formatTextReport } from './reporter.js';
import { DEFAULT_TIMEOUT_MS, FlagDriftError } from './types.js';

const USAGE_TEXT = `Usage: flagdrift --cli <cmd> --docs <path> [--docs <path> ...] [--exclude <pattern> ...] [--ignore-flag <flag> ...] [--probe | --no-probe] [--lenient] [--fail-on-unverified] [--require-coverage] [--strict] [--run] [--timeout <ms>] [--json]

Fail CI when Markdown docs disagree with what a CLI actually accepts.

Options:
  --cli <cmd>           Target CLI executable or command (e.g. "./bin/mytool")
  --docs <path>         Markdown file or directory to inspect (repeatable)
  --exclude <pattern>   Skip matching files or directories (repeatable; supports *, ? and **)
  --ignore-flag <flag>  Ignore a flag in drift checks (repeatable; also reads .flagdriftignore)
  --probe               Probe missing flags via \`<cli> <sub> <flag> [placeholder] --help\` (default: on)
  --no-probe            Disable probing missing flags against the CLI binary
  --lenient             Report missing flags as non-failing "unverifiable" when control probe exits 0
  --fail-on-unverified  Exit 1 when any flag is unverifiable (use with --lenient)
  --require-coverage    Exit 2 when zero CLI invocations are found in scanned docs
  --strict              Also report undocumented flags missing from all scanned markdown
  --run                 Execute matching example commands inside a temp dir (see --timeout)
  --timeout <ms>        Time limit for each run of the CLI: --help, probes and --run examples (default: 5000)
  --json                Output machine-readable JSON to stdout
  -h, --help            Show this help message
  -v, --version         Show version number

Exit codes:
  0  Clean (no drift found)
  1  Drift found (or failed --run example, or --fail-on-unverified with unverified flags)
  2  Usage or runtime error (or --require-coverage with zero invocations)
`;

function readPackageVersion(): string {
  try {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(currentDir, '../package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Normalizes `--ignore-flag --foo` to `--ignore-flag=--foo` so `node:util parseArgs`
 * does not reject dash-prefixed flag names as ambiguous option arguments.
 */
function normalizeIgnoreFlagArgs(argv: string[]): string[] {
  const result: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) continue;
    if (token === '--') {
      result.push(...argv.slice(i));
      break;
    }
    if (token === '--ignore-flag' && i + 1 < argv.length) {
      const value = argv[i + 1];
      if (value !== undefined) {
        result.push(`--ignore-flag=${value}`);
        i += 1;
        continue;
      }
    }
    result.push(token);
  }
  return result;
}

/** Parses `--timeout <ms>`: a positive whole number of milliseconds, or the default when absent. */
function parseTimeoutOption(value: string | undefined): number {
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  const trimmed = value.trim();
  const timeoutMs = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new FlagDriftError(
      `Invalid --timeout value "${value}": expected a positive whole number of milliseconds (e.g. 10000).`,
    );
  }
  return timeoutMs;
}

function resolveProbeOption(argv: string[]): boolean {
  let probe = true;
  for (const token of argv) {
    if (token === '--') break;
    if (token === '--no-probe') probe = false;
    else if (token === '--probe') probe = true;
  }
  return probe;
}

export async function runCli(argv: string[]): Promise<number> {
  let jsonMode = argv.includes('--json');

  try {
    const { values } = parseArgs({
      args: normalizeIgnoreFlagArgs(argv),
      strict: true,
      allowPositionals: false,
      options: {
        cli: { type: 'string' },
        docs: { type: 'string', multiple: true },
        exclude: { type: 'string', multiple: true },
        'ignore-flag': { type: 'string', multiple: true },
        probe: { type: 'boolean', default: true },
        'no-probe': { type: 'boolean', default: false },
        lenient: { type: 'boolean', default: false },
        'fail-on-unverified': { type: 'boolean', default: false },
        'require-coverage': { type: 'boolean', default: false },
        strict: { type: 'boolean', default: false },
        run: { type: 'boolean', default: false },
        timeout: { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    });

    jsonMode = values.json;
    const probe = resolveProbeOption(argv);

    if (values.help) {
      process.stdout.write(USAGE_TEXT);
      return 0;
    }

    if (values.version) {
      process.stdout.write(`${readPackageVersion()}\n`);
      return 0;
    }

    const timeoutMs = parseTimeoutOption(values.timeout);

    if (!values.cli) {
      throw new FlagDriftError('Missing required option: --cli <cmd>');
    }

    if (!values.docs || values.docs.length === 0) {
      throw new FlagDriftError('Missing required option: --docs <path>');
    }

    const cliSpec = resolveCliSpec(values.cli);
    const excludedPaths: string[] = [];
    const docFiles = await resolveDocFiles(values.docs, values.exclude, (file) => excludedPaths.push(file));
    const ignoreFlags = await loadIgnoredFlags(values['ignore-flag'] ?? [], process.cwd());
    const displayPath = (file: string) => {
      const rel = path.relative(process.cwd(), file);
      return rel.length > 0 && !rel.startsWith('..') ? rel : file;
    };

    const report = await analyzeDrift({
      cliSpec,
      docFiles,
      displayDocs: docFiles.map(displayPath),
      ignoreFlags,
      strict: values.strict,
      probe,
      lenient: values.lenient,
      failOnUnverified: values['fail-on-unverified'],
      requireCoverage: values['require-coverage'],
      runExamples: values.run,
      timeoutMs,
    });

    if (excludedPaths.length > 0) report.excludedPaths = excludedPaths.map(displayPath);

    if (jsonMode) {
      process.stdout.write(formatJsonReport(report));
    } else {
      process.stdout.write(formatTextReport(report));
    }

    if (
      values['require-coverage'] &&
      report.coverage.checkedFlags === 0 &&
      report.coverage.checkedExamples === 0
    ) {
      return 2;
    }
    if (report.summary.total > 0) {
      return 1;
    }
    if (values['fail-on-unverified'] && report.summary.unverifiable > 0) {
      return 1;
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (jsonMode) {
      process.stderr.write(formatJsonError(message));
    } else {
      process.stderr.write(`flagdrift: ${message}\n`);
    }
    return 2;
  }
}

const isDirectExecution = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isDirectExecution) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
