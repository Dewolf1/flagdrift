export const DEFAULT_TIMEOUT_MS = 5000;
export const MAX_OUTPUT_BYTES = 1024 * 1024;
export const ROOT_SCOPE = '<root>';

export type FindingKind =
  | 'phantom-flag'
  | 'undocumented-flag'
  | 'phantom-subcommand'
  | 'example-failed'
  | 'low-confidence'
  | 'not-in-help'
  | 'unverifiable';

export interface SourceLocation {
  file: string;
  line: number;
  command: string;
}

export interface FindingDetails {
  exitCode?: number | null;
  signal?: string | null;
  timedOut?: boolean;
  output?: string;
}

export interface Finding {
  kind: FindingKind;
  scope: string;
  target: string;
  message: string;
  locations: SourceLocation[];
  details?: FindingDetails;
}

export interface CoverageStats {
  checkedFlags: number;
  checkedExamples: number;
  docsTotal: number;
  docsWithZeroMatches: number;
}

export interface ReportSummary {
  /** Total drift issues that fail CI (exit 1). Excludes lowConfidence, notInHelp, unverifiable, and ignored. */
  total: number;
  phantomFlags: number;
  undocumentedFlags: number;
  phantomSubcommands: number;
  failedExamples: number;
  lowConfidence: number;
  notInHelp: number;
  unverifiable: number;
  verifiable: number;
  ignored: number;
}

export interface DriftReport {
  schemaVersion: 1;
  cli: string;
  docs: string[];
  excludedPaths?: string[];
  ranExamples: boolean;
  strict: boolean;
  probed: boolean;
  lenient: boolean;
  failOnUnverified: boolean;
  requireCoverage: boolean;
  coverage: CoverageStats;
  summary: ReportSummary;
  findings: Finding[];
}

export interface CliSpec {
  raw: string;
  executable: string;
  baseArgs: string[];
  pathDir: string | null;
  /**
   * Candidate invocation token sequences, ordered longest-first so multi-token
   * forms like `["node", "./dist/cli.js"]` match before single-token aliases.
   */
  aliasSequences: string[][];
}

export interface FencedBlock {
  file: string;
  startLine: number;
  endLine: number;
  infoLang: string;
  lines: string[];
}

export interface LogicalCommand {
  file: string;
  line: number;
  rawLine: string;
  blockIndex: number;
  /** Raw tokens of the segment invoking the target CLI, after prompt/env stripping. */
  tokens: string[];
  /** Number of leading tokens that matched the target CLI alias sequence. */
  matchedPrefixLength: number;
}

export interface ExtractedInvocation {
  file: string;
  line: number;
  rawCommand: string;
  blockIndex: number;
  /** Rewritten command tokens with leading CLI alias replaced by resolved executable + baseArgs. */
  runnableCommand: string;
  /** Subcommand path tokens before flags (only populated if root CLI declares subcommands). */
  subcommandPath: string[];
  /** Tokens after the subcommand path, stopping at `--`. */
  flagTokens: string[];
  /** All flags parsed from the invocation (normalized long flags + raw short clusters). */
  longFlags: string[];
  shortTokens: string[];
}

export interface HelpFlagGroup {
  /** All normalized flag spellings belonging to this option (e.g. `['-v', '--verbose']`). */
  flags: string[];
  /** Canonical display label (prefers first long flag, else first short flag). */
  canonical: string;
  /** True when the option declaration advertises a value placeholder (`<arg>`, `=VAL`, etc.). */
  takesValue: boolean;
  /** True for meta options like `--help` / `--version` (excluded from undocumented-flag failures). */
  isMeta: boolean;
}

export interface HelpSubcommand {
  name: string;
  aliases: string[];
}

export interface ParsedHelp {
  rawText: string;
  normalizedFingerprint: string;
  flagGroups: HelpFlagGroup[];
  /** Fast lookup from any exact flag spelling (`-v`, `--verbose`, `--no-color`) to its group. */
  flagMap: Map<string, HelpFlagGroup>;
  subcommands: HelpSubcommand[];
  /** Fast lookup from subcommand name or alias to canonical subcommand name. */
  subcommandMap: Map<string, string>;
  hasSubcommandSection: boolean;
  /** True when the Commands section declares a catch-all variadic positional (e.g. `[...filters]`). */
  hasCatchAllPositional: boolean;
  /** True when Usage declares a delegated child command positional (e.g. `Usage: tool run [OPTIONS] [COMMAND]`). */
  delegatesCommand: boolean;
}

export interface ProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: Error;
}

export interface ParsedArgs {
  cli: string;
  docs: string[];
  ignoreFlags: string[];
  run: boolean;
  strict: boolean;
  json: boolean;
  help: boolean;
  version: boolean;
}

export class FlagDriftError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FlagDriftError';
  }
}

