import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { extractCliCommands, isSubcommandCandidate, parseFlagToken } from './doc-parser.js';
import { normalizeHelpFingerprint, parseHelpOutput, stripAnsi } from './help-parser.js';
import { extractFencedBlocks } from './markdown.js';
import { createRunner, withTempDir, type ExampleInvocation, type Runner } from './runner.js';
import {
  DEFAULT_TIMEOUT_MS,
  FlagDriftError,
  ROOT_SCOPE,
  type CliSpec,
  type DriftReport,
  type Finding,
  type FindingDetails,
  type FindingKind,
  type HelpFlagGroup,
  type LogicalCommand,
  type ParsedHelp,
  type ProcessResult,
  type ReportSummary,
  type SourceLocation,
} from './types.js';

const UNKNOWN_SUBCOMMAND_RE =
  /\b(?:unknown|unrecognized|invalid|unexpected)\s+(?:sub)?command\b|\bno such (?:sub)?command\b|\bis not a .*command\b/i;

const OUTPUT_SNIPPET_LIMIT = 400;

const CONTROL_PROBE_FLAG = '--flagdrift-nonexistent-xyz';

const KIND_ORDER: Record<FindingKind, number> = {
  'phantom-subcommand': 0,
  'phantom-flag': 1,
  'undocumented-flag': 2,
  'example-failed': 3,
  'not-in-help': 4,
  'unverifiable': 5,
  'low-confidence': 6,
};

export interface AnalyzeOptions {
  cliSpec: CliSpec;
  docFiles: string[];
  runExamples: boolean;
  strict?: boolean;
  probe?: boolean;
  lenient?: boolean;
  failOnUnverified?: boolean;
  requireCoverage?: boolean;
  ignoreFlags?: Set<string>;
  runner?: Runner;
  timeoutMs?: number;
  displayDocs?: string[];
}

const LONG_DOC_FLAG_RE = /(?<![A-Za-z0-9_-])--[a-zA-Z0-9][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*(?![A-Za-z0-9_-])/g;
const SHORT_DOC_FLAG_RE = /(?<![A-Za-z0-9_/-])-[a-zA-Z0-9?](?![A-Za-z0-9_-])/g;

/**
 * Collects flag tokens mentioned anywhere in scanned markdown (prose, tables,
 * inline code, or fenced blocks) for the `--strict` undocumented-flag check.
 */
export function collectDocumentedFlags(markdown: string): Set<string> {
  const found = new Set<string>();
  for (const match of markdown.matchAll(LONG_DOC_FLAG_RE)) {
    found.add(match[0]);
  }
  for (const match of markdown.matchAll(SHORT_DOC_FLAG_RE)) {
    found.add(match[0]);
  }
  return found;
}

interface HelpScopeEntry {
  scopeKey: string;
  help: ParsedHelp;
}

function getHelpText(result: ProcessResult): string {
  return result.stdout.trim().length > 0 ? result.stdout : result.stderr;
}

function formatSpawnFailure(label: string, result: ProcessResult, timeoutMs: number): string {
  if (result.timedOut) {
    return `${label} timed out after ${timeoutMs}ms.`;
  }
  if (result.error) {
    return `Failed to execute ${label}: ${result.error.message}`;
  }
  const snippet = truncateSnippet(getHelpText(result));
  if (snippet.length > 0) {
    return `${label} failed (exit ${result.exitCode ?? 'unknown'}): ${snippet}`;
  }
  return `${label} failed with exit code ${result.exitCode ?? 'unknown'}.`;
}

function truncateSnippet(raw: string): string {
  const cleaned = stripAnsi(raw).trim();
  if (cleaned.length <= OUTPUT_SNIPPET_LIMIT) return cleaned;
  return `${cleaned.slice(0, OUTPUT_SNIPPET_LIMIT)}...`;
}

function buildExampleInvocation(cmd: LogicalCommand, cliSpec: CliSpec): ExampleInvocation {
  // Preserve only leading KEY=val env assignments (never runner prefixes like `npx` or `python -m`).
  const envOverrides: Record<string, string> = {};
  for (const token of cmd.tokens.slice(0, cmd.matchedPrefixLength)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) break;
    const eqIdx = token.indexOf('=');
    envOverrides[token.slice(0, eqIdx)] = token.slice(eqIdx + 1);
  }

  return {
    executable: cliSpec.executable,
    args: [...cliSpec.baseArgs, ...cmd.tokens.slice(cmd.matchedPrefixLength)],
    envOverrides,
  };
}

function getCliNames(cliSpec: CliSpec): string[] {
  const names = new Set<string>();
  for (const seq of cliSpec.aliasSequences) {
    const last = seq[seq.length - 1];
    if (last !== undefined) {
      names.add(path.basename(last));
      names.add(last);
    }
  }
  return [...names];
}

function scopeLabel(scopePath: string[]): string {
  return scopePath.length === 0 ? ROOT_SCOPE : scopePath.join(' ');
}

function kebabToCamel(flag: string): string {
  if (!flag.startsWith('--')) return flag;
  const isNeg = flag.startsWith('--no-');
  const body = isNeg ? flag.slice(5) : flag.slice(2);
  const camel = body.replace(/-([a-z])/g, (_m, ch: string) => ch.toUpperCase());
  return isNeg ? `--no-${camel}` : `--${camel}`;
}

function camelToKebab(flag: string): string {
  if (!flag.startsWith('--')) return flag;
  const isNeg = flag.startsWith('--no-');
  const body = isNeg ? flag.slice(5) : flag.slice(2);
  const kebab = body.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
  return isNeg ? `--no-${kebab}` : `--${kebab}`;
}

function lookupInHelp(help: ParsedHelp, flag: string): HelpFlagGroup | undefined {
  const exact = help.flagMap.get(flag);
  if (exact) return exact;
  if (!flag.startsWith('--')) return undefined;
  const camel = kebabToCamel(flag);
  if (camel !== flag) {
    const match = help.flagMap.get(camel);
    if (match) return match;
  }
  const kebab = camelToKebab(flag);
  if (kebab !== flag) {
    const match = help.flagMap.get(kebab);
    if (match) return match;
  }
  return undefined;
}

function findFlagInChain(
  flag: string,
  chain: HelpScopeEntry[],
): { scopeKey: string; group: HelpFlagGroup } | null {
  for (const entry of chain) {
    const group = lookupInHelp(entry.help, flag);
    if (group) {
      return { scopeKey: entry.scopeKey, group };
    }
  }
  return null;
}

function markDocumented(
  documented: Map<string, Set<string>>,
  scopeKey: string,
  canonical: string,
): void {
  let set = documented.get(scopeKey);
  if (!set) {
    set = new Set<string>();
    documented.set(scopeKey, set);
  }
  set.add(canonical);
}

function addDedupedFinding(
  map: Map<string, Finding>,
  kind: FindingKind,
  scope: string,
  target: string,
  message: string,
  location?: SourceLocation,
  details?: FindingDetails,
): void {
  const key = `${kind}\0${scope}\0${target}`;
  const existing = map.get(key);
  if (existing) {
    if (
      location &&
      !existing.locations.some(
        (loc) =>
          loc.file === location.file &&
          loc.line === location.line &&
          loc.command === location.command,
      )
    ) {
      existing.locations.push(location);
    }
    return;
  }
  const finding: Finding = {
    kind,
    scope,
    target,
    message,
    locations: location ? [location] : [],
  };
  if (details !== undefined) {
    finding.details = details;
  }
  map.set(key, finding);
}

function isIgnoredFlag(flag: string, ignoreFlags: Set<string>): boolean {
  if (ignoreFlags.size === 0) return false;
  if (ignoreFlags.has(flag)) return true;
  if (!flag.startsWith('--')) return false;
  const camel = kebabToCamel(flag);
  if (ignoreFlags.has(camel)) return true;
  const kebab = camelToKebab(flag);
  if (ignoreFlags.has(kebab)) return true;
  return false;
}

function summarize(findings: Finding[], ignored: number): ReportSummary {
  let phantomFlags = 0;
  let undocumentedFlags = 0;
  let phantomSubcommands = 0;
  let failedExamples = 0;
  let lowConfidence = 0;
  let notInHelp = 0;
  let unverifiable = 0;
  let verifiable = 0;

  for (const finding of findings) {
    switch (finding.kind) {
      case 'phantom-flag':
        phantomFlags += 1;
        if (finding.details?.exitCode !== undefined && finding.details.exitCode !== 0) {
          verifiable += 1;
        }
        break;
      case 'undocumented-flag':
        undocumentedFlags += 1;
        break;
      case 'phantom-subcommand':
        phantomSubcommands += 1;
        break;
      case 'example-failed':
        failedExamples += 1;
        break;
      case 'low-confidence':
        lowConfidence += 1;
        break;
      case 'not-in-help':
        notInHelp += 1;
        verifiable += 1;
        break;
      case 'unverifiable':
        unverifiable += 1;
        break;
    }
  }

  return {
    total: phantomFlags + undocumentedFlags + phantomSubcommands + failedExamples,
    phantomFlags,
    undocumentedFlags,
    phantomSubcommands,
    failedExamples,
    lowConfidence,
    notInHelp,
    unverifiable,
    verifiable,
    ignored,
  };
}

export async function analyzeDrift(options: AnalyzeOptions): Promise<DriftReport> {
  const {
    cliSpec,
    docFiles,
    runExamples,
    strict = false,
    probe = true,
    lenient = false,
    failOnUnverified = false,
    requireCoverage = false,
    ignoreFlags = new Set<string>(),
  } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const runner = options.runner ?? createRunner(timeoutMs);
  const cliNames = getCliNames(cliSpec);

  // Step 0: Run root `<cli> --help` (fatal exit 2 on error, timeout, or unusable output).
  const rootResult = await runner.runHelp(cliSpec, []);
  if (rootResult.error || rootResult.timedOut) {
    throw new FlagDriftError(formatSpawnFailure(`${cliSpec.raw} --help`, rootResult, timeoutMs));
  }

  const rootHelpText = getHelpText(rootResult);
  if (rootHelpText.trim().length === 0) {
    throw new FlagDriftError(formatSpawnFailure(`${cliSpec.raw} --help`, rootResult, timeoutMs));
  }

  const rootHelp = parseHelpOutput(rootHelpText, cliNames);
  if (
    rootResult.exitCode !== 0 &&
    rootHelp.flagGroups.length === 0 &&
    rootHelp.subcommands.length === 0
  ) {
    throw new FlagDriftError(formatSpawnFailure(`${cliSpec.raw} --help`, rootResult, timeoutMs));
  }

  // Step 1: Parse Markdown files (fenced code blocks for phantom checks;
  // full markdown text collected so `--strict` counts mentions anywhere).
  const commandsByFileBlock = new Map<string, LogicalCommand[]>();
  const allCommands: LogicalCommand[] = [];
  const markdownFlagMentions = new Set<string>();
  let docsWithZeroMatches = 0;

  for (const file of docFiles) {
    let content: string;
    try {
      content = await readFile(file, 'utf8');
    } catch (error) {
      throw new FlagDriftError(
        `Failed to read doc file "${file}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (strict) {
      for (const token of collectDocumentedFlags(content)) {
        markdownFlagMentions.add(token);
      }
    }

    const blocks = extractFencedBlocks(file, content);
    const commands = extractCliCommands(blocks, cliSpec);
    if (commands.length === 0) {
      docsWithZeroMatches += 1;
    }
    for (const cmd of commands) {
      allCommands.push(cmd);
      const groupKey = `${cmd.file}\0${cmd.blockIndex}`;
      let list = commandsByFileBlock.get(groupKey);
      if (!list) {
        list = [];
        commandsByFileBlock.set(groupKey, list);
      }
      list.push(cmd);
    }
  }

  // Cache `<cli> <sub...> --help` calls to avoid duplicate spawns.
  const helpResultCache = new Map<string, { result: ProcessResult; parsed: ParsedHelp; text: string }>();
  const fetchSubHelp = async (
    subPath: string[],
  ): Promise<{ result: ProcessResult; parsed: ParsedHelp; text: string }> => {
    const cacheKey = subPath.join('\0');
    const cached = helpResultCache.get(cacheKey);
    if (cached) return cached;

    const label = `${cliSpec.raw} ${subPath.join(' ')} --help`;
    const result = await runner.runHelp(cliSpec, subPath);
    if (result.error || result.timedOut) {
      throw new FlagDriftError(formatSpawnFailure(label, result, timeoutMs));
    }

    const text = getHelpText(result);
    const parsed = parseHelpOutput(text, cliNames);
    const entry = { result, parsed, text };
    helpResultCache.set(cacheKey, entry);
    return entry;
  };

  const helpArgsCache = new Map<string, ParsedHelp | null>();
  const fetchHelpArgs = async (args: string[]): Promise<ParsedHelp | null> => {
    if (!runner.runHelpArgs) return null;
    const key = args.join('\0');
    if (helpArgsCache.has(key)) return helpArgsCache.get(key) ?? null;

    const result = await runner.runHelpArgs(cliSpec, args);
    if (result.error || result.timedOut) {
      helpArgsCache.set(key, null);
      return null;
    }
    const text = getHelpText(result);
    if (text.trim().length === 0) {
      helpArgsCache.set(key, null);
      return null;
    }
    const parsed = parseHelpOutput(text, cliNames);
    helpArgsCache.set(key, parsed);
    return parsed;
  };

  /**
   * When a documented flag is dotted (e.g. `--browser.headless`), check any
   * nested help advertised by root `--help` (`--help --<parent>` or `--help --expand-help`).
   */
  const findDottedFlagInExpandedHelp = async (
    flag: string,
  ): Promise<{ scopeKey: string; group: HelpFlagGroup } | null> => {
    if (!flag.includes('.')) return null;
    const segments = flag.slice(2).split('.');

    // Try deepest advertised parent first (`--help --a.b`, then `--help --a`).
    for (let len = segments.length - 1; len >= 1; len -= 1) {
      const parentFlag = `--${segments.slice(0, len).join('.')}`;
      if (rootHelp.rawText.includes(`--help ${parentFlag}`)) {
        const nested = await fetchHelpArgs(['--help', parentFlag]);
        const match = nested ? lookupInHelp(nested, flag) : undefined;
        if (match) return { scopeKey: ROOT_SCOPE, group: match };
      }
    }

    if (rootHelp.rawText.includes('--expand-help')) {
      const expanded = await fetchHelpArgs(['--help', '--expand-help']);
      const match = expanded ? lookupInHelp(expanded, flag) : undefined;
      if (match) return { scopeKey: ROOT_SCOPE, group: match };
    }

    return null;
  };

  interface FlagProbeOutcome {
    status: 'accepted' | 'rejected' | 'unverifiable';
    timedOut: boolean;
    exitCode: number | null;
    usedPlaceholder: boolean;
    output: string;
  }

  // Control probe cache per subcommand path: true if CLI short-circuits on `--help` (exits 0 on unknown flag).
  const controlProbeCache = new Map<string, boolean>();
  const cliShortCircuitsOnHelp = async (subPath: string[]): Promise<boolean> => {
    const key = subPath.join('\0');
    const cached = controlProbeCache.get(key);
    if (cached !== undefined) return cached;
    if (!runner.runHelpArgs) return false;

    const controlRes = await runner.runHelpArgs(cliSpec, [
      ...subPath,
      CONTROL_PROBE_FLAG,
      '--help',
    ]);
    const shortCircuits =
      !controlRes.error && !controlRes.timedOut && controlRes.exitCode === 0;
    controlProbeCache.set(key, shortCircuits);
    return shortCircuits;
  };

  const flagProbeCache = new Map<string, FlagProbeOutcome>();
  const probeMissingFlag = async (
    subPath: string[],
    flag: string,
    hasInlineValue: boolean,
  ): Promise<FlagProbeOutcome | null> => {
    if (!probe || !runner.runHelpArgs) return null;
    const cacheKey = `${subPath.join('\0')}\0${flag}\0${hasInlineValue ? '1' : '0'}`;
    const cached = flagProbeCache.get(cacheKey);
    if (cached) return cached;

    // Control probe first: if the CLI exits 0 even for a nonexistent flag with --help,
    // it short-circuits on --help and probe results are unverifiable.
    if (await cliShortCircuitsOnHelp(subPath)) {
      const outcome: FlagProbeOutcome = {
        status: 'unverifiable',
        timedOut: false,
        exitCode: 0,
        usedPlaceholder: false,
        output: `CLI exited 0 on control flag ${CONTROL_PROBE_FLAG} --help`,
      };
      flagProbeCache.set(cacheKey, outcome);
      return outcome;
    }

    const firstToken = hasInlineValue ? `${flag}=placeholder` : flag;
    const firstArgs = [...subPath, firstToken, '--help'];
    const firstRes = await runner.runHelpArgs(cliSpec, firstArgs);
    if (firstRes.timedOut) {
      const outcome: FlagProbeOutcome = {
        status: 'rejected',
        timedOut: true,
        exitCode: firstRes.exitCode,
        usedPlaceholder: hasInlineValue,
        output: `probe timed out after ${timeoutMs}ms`,
      };
      flagProbeCache.set(cacheKey, outcome);
      return outcome;
    }

    if (!firstRes.error && firstRes.exitCode === 0) {
      const outcome: FlagProbeOutcome = {
        status: 'accepted',
        timedOut: false,
        exitCode: 0,
        usedPlaceholder: hasInlineValue,
        output: truncateSnippet(getHelpText(firstRes)),
      };
      flagProbeCache.set(cacheKey, outcome);
      return outcome;
    }

    // Retry with a placeholder value in case the missing flag is value-taking.
    if (!hasInlineValue && !firstRes.error) {
      const secondArgs = [...subPath, flag, 'placeholder', '--help'];
      const secondRes = await runner.runHelpArgs(cliSpec, secondArgs);
      if (secondRes.timedOut) {
        const outcome: FlagProbeOutcome = {
          status: 'rejected',
          timedOut: true,
          exitCode: secondRes.exitCode,
          usedPlaceholder: true,
          output: `probe timed out after ${timeoutMs}ms`,
        };
        flagProbeCache.set(cacheKey, outcome);
        return outcome;
      }
      if (!secondRes.error && secondRes.exitCode === 0) {
        const outcome: FlagProbeOutcome = {
          status: 'accepted',
          timedOut: false,
          exitCode: 0,
          usedPlaceholder: true,
          output: truncateSnippet(getHelpText(secondRes)),
        };
        flagProbeCache.set(cacheKey, outcome);
        return outcome;
      }
      const outcome: FlagProbeOutcome = {
        status: 'rejected',
        timedOut: false,
        exitCode: secondRes.exitCode,
        usedPlaceholder: true,
        output: truncateSnippet(
          secondRes.stderr.trim().length > 0 ? secondRes.stderr : secondRes.stdout,
        ),
      };
      flagProbeCache.set(cacheKey, outcome);
      return outcome;
    }

    const outcome: FlagProbeOutcome = {
      status: 'rejected',
      timedOut: false,
      exitCode: firstRes.exitCode,
      usedPlaceholder: hasInlineValue,
      output: truncateSnippet(
        firstRes.error
          ? firstRes.error.message
          : firstRes.stderr.trim().length > 0
            ? firstRes.stderr
            : firstRes.stdout,
      ),
    };
    flagProbeCache.set(cacheKey, outcome);
    return outcome;
  };

  const findingMap = new Map<string, Finding>();
  const inspectedScopes = new Map<string, ParsedHelp>([[ROOT_SCOPE, rootHelp]]);
  const documentedFlags = new Map<string, Set<string>>();
  const ignoredSeen = new Set<string>();
  let checkedFlags = 0;

  const trackIgnored = (scopeKey: string, flag: string): void => {
    ignoredSeen.add(`${scopeKey}\0${flag}`);
  };

  interface RecordFlagResult {
    group: HelpFlagGroup | null;
    unknownOrHiddenFlag: string | null;
  }

  const recordMissingFlag = async (
    flag: string,
    hasInlineValue: boolean,
    scopePath: string[],
    activeScope: string,
    location: SourceLocation,
  ): Promise<RecordFlagResult> => {
    const probed = await probeMissingFlag(scopePath, flag, hasInlineValue);
    if (probed?.status === 'unverifiable') {
      const details: FindingDetails = {
        exitCode: probed.exitCode,
        timedOut: false,
        output: probed.output,
      };
      if (lenient) {
        const message =
          activeScope === ROOT_SCOPE
            ? `Flag ${flag} is missing from --help and unverifiable because this CLI short-circuits on --help.`
            : `Flag ${flag} is missing from '${activeScope} --help' and unverifiable because this CLI short-circuits on --help.`;
        addDedupedFinding(findingMap, 'unverifiable', activeScope, flag, message, location, details);
      } else {
        const message =
          activeScope === ROOT_SCOPE
            ? `Flag ${flag} is missing from --help (may be hidden; add to .flagdriftignore if intentional).`
            : `Flag ${flag} is missing from '${activeScope} --help' (may be hidden; add to .flagdriftignore if intentional).`;
        addDedupedFinding(findingMap, 'phantom-flag', activeScope, flag, message, location, details);
      }
      return { group: null, unknownOrHiddenFlag: flag };
    }

    if (probed?.status === 'accepted') {
      const details: FindingDetails = {
        exitCode: probed.exitCode,
        timedOut: false,
      };
      const via = probed.usedPlaceholder ? ` (with placeholder value)` : '';
      const message =
        activeScope === ROOT_SCOPE
          ? `Flag ${flag} is not in --help (possibly hidden), but probe exited 0${via}.`
          : `Flag ${flag} is not in '${activeScope} --help' (possibly hidden), but probe exited 0${via}.`;
      addDedupedFinding(findingMap, 'not-in-help', activeScope, flag, message, location, details);
      return { group: null, unknownOrHiddenFlag: flag };
    }

    const details: FindingDetails | undefined = probed
      ? {
          exitCode: probed.exitCode,
          timedOut: probed.timedOut,
          ...(probed.output.length > 0 ? { output: probed.output } : {}),
        }
      : undefined;
    const message = probed?.timedOut
      ? activeScope === ROOT_SCOPE
        ? `Flag ${flag} is missing from --help and probe timed out after ${timeoutMs}ms.`
        : `Flag ${flag} is missing from '${activeScope} --help' and probe timed out after ${timeoutMs}ms.`
      : activeScope === ROOT_SCOPE
        ? `Flag ${flag} is documented in fenced code blocks but missing from --help.`
        : `Flag ${flag} is documented for subcommand '${activeScope}' but missing from --help.`;
    addDedupedFinding(findingMap, 'phantom-flag', activeScope, flag, message, location, details);
    return { group: null, unknownOrHiddenFlag: flag };
  };

  const recordFlag = async (
    flagToken: ReturnType<typeof parseFlagToken>,
    chain: HelpScopeEntry[],
    scopePath: string[],
    activeScope: string,
    location: SourceLocation,
  ): Promise<RecordFlagResult> => {
    if (!flagToken) return { group: null, unknownOrHiddenFlag: null };

    if (flagToken.kind === 'long') {
      const match =
        findFlagInChain(flagToken.flag, chain) ??
        (await findDottedFlagInExpandedHelp(flagToken.flag));
      if (match) {
        markDocumented(documentedFlags, match.scopeKey, match.group.canonical);
        return { group: match.group, unknownOrHiddenFlag: null };
      }

      if (isIgnoredFlag(flagToken.flag, ignoreFlags)) {
        trackIgnored(activeScope, flagToken.flag);
        return { group: null, unknownOrHiddenFlag: flagToken.flag };
      }

      // Generic negation rule: `--no-X` is accepted when `--X` is a boolean flag in `--help`.
      // Report as low-confidence (non-failing), not phantom.
      if (flagToken.flag.startsWith('--no-') && flagToken.flag.length > 5) {
        const positiveFlag = `--${flagToken.flag.slice(5)}`;
        const positiveMatch =
          findFlagInChain(positiveFlag, chain) ??
          (await findDottedFlagInExpandedHelp(positiveFlag));
        if (positiveMatch && !positiveMatch.group.takesValue) {
          markDocumented(documentedFlags, positiveMatch.scopeKey, positiveMatch.group.canonical);
          const message =
            activeScope === ROOT_SCOPE
              ? `Flag ${flagToken.flag} is not listed directly in --help; accepted as negation of boolean flag ${positiveMatch.group.canonical} (low confidence).`
              : `Flag ${flagToken.flag} is not listed directly in '${activeScope} --help'; accepted as negation of boolean flag ${positiveMatch.group.canonical} (low confidence).`;
          addDedupedFinding(
            findingMap,
            'low-confidence',
            activeScope,
            flagToken.flag,
            message,
            location,
          );
          return { group: positiveMatch.group, unknownOrHiddenFlag: null };
        }
      }

      return recordMissingFlag(flagToken.flag, flagToken.hasInlineValue, scopePath, activeScope, location);
    }

    // Short flag token (single `-v`, bundled `-vo`, or attached value `-p8080`).
    const chars = flagToken.raw.slice(1);
    if (chars.length === 1) {
      const single = `-${chars}`;
      const match = findFlagInChain(single, chain);
      if (match) {
        markDocumented(documentedFlags, match.scopeKey, match.group.canonical);
        return { group: match.group, unknownOrHiddenFlag: null };
      }
      if (isIgnoredFlag(single, ignoreFlags)) {
        trackIgnored(activeScope, single);
        return { group: null, unknownOrHiddenFlag: single };
      }
      return recordMissingFlag(single, flagToken.hasInlineValue, scopePath, activeScope, location);
    }

    let lastGroup: HelpFlagGroup | null = null;
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i];
      if (ch === undefined) continue;
      const single = `-${ch}`;
      const match = findFlagInChain(single, chain);
      if (match) {
        markDocumented(documentedFlags, match.scopeKey, match.group.canonical);
        if (match.group.takesValue) {
          return {
            group: i === chars.length - 1 ? match.group : null,
            unknownOrHiddenFlag: null,
          };
        }
        if (i === chars.length - 1) lastGroup = match.group;
        continue;
      }

      const target = i === 0 ? flagToken.raw : single;
      if (isIgnoredFlag(target, ignoreFlags)) {
        trackIgnored(activeScope, target);
        return { group: null, unknownOrHiddenFlag: target };
      }
      return recordMissingFlag(target, flagToken.hasInlineValue, scopePath, activeScope, location);
    }

    return { group: lastGroup, unknownOrHiddenFlag: null };
  };

  // Step 2: Check 3 (phantom subcommands) and Check 1 (phantom flags).
  for (const cmd of allCommands) {
    const location: SourceLocation = {
      file: cmd.file,
      line: cmd.line,
      command: cmd.rawLine,
    };

    const args = cmd.tokens.slice(cmd.matchedPrefixLength);
    let currentScopePath: string[] = [];
    let currentScopeKey = ROOT_SCOPE;
    let currentHelp = rootHelp;
    const chain: HelpScopeEntry[] = [{ scopeKey: ROOT_SCOPE, help: rootHelp }];

    let stoppedFlags = false;
    let seekingSubcommand = rootHelp.hasSubcommandSection;
    let hitPhantomSubcommand = false;
    let lastUnknownOrHiddenFlag: string | null = null;

    for (let i = 0; i < args.length; i += 1) {
      const token = args[i];
      if (token === undefined) continue;

      if (!stoppedFlags && token === '--') {
        stoppedFlags = true;
        seekingSubcommand = false;
        lastUnknownOrHiddenFlag = null;
        continue;
      }

      if (!stoppedFlags) {
        const parsedFlag = parseFlagToken(token);
        if (parsedFlag) {
          checkedFlags += 1;
          const outcome = await recordFlag(
            parsedFlag,
            chain,
            currentScopePath,
            currentScopeKey,
            location,
          );
          if (outcome.unknownOrHiddenFlag !== null && !parsedFlag.hasInlineValue) {
            lastUnknownOrHiddenFlag = outcome.unknownOrHiddenFlag;
          } else {
            lastUnknownOrHiddenFlag = null;
          }
          // Skip the value token of a value-taking flag so it is neither misread
          // as a subcommand nor flagged if the value itself begins with `-`.
          if (
            outcome.group?.takesValue &&
            !parsedFlag.hasInlineValue &&
            i + 1 < args.length
          ) {
            i += 1;
          }
          continue;
        }
      }

      if (seekingSubcommand && !stoppedFlags) {
        if (!isSubcommandCandidate(token)) {
          lastUnknownOrHiddenFlag = null;
          seekingSubcommand = false;
          continue;
        }

        const canonical = currentHelp.subcommandMap.get(token);
        if (canonical !== undefined) {
          lastUnknownOrHiddenFlag = null;
          currentScopePath = [...currentScopePath, canonical];
          currentScopeKey = scopeLabel(currentScopePath);
          const subEntry = await fetchSubHelp(currentScopePath);
          currentHelp = subEntry.parsed;
          inspectedScopes.set(currentScopeKey, currentHelp);
          chain.unshift({ scopeKey: currentScopeKey, help: currentHelp });
          seekingSubcommand = currentHelp.hasSubcommandSection;
          continue;
        }

        // Cascade rule: a subcommand-like token directly after an unknown or hidden flag
        // may be that flag's value — report as low-confidence, not phantom-subcommand.
        if (lastUnknownOrHiddenFlag !== null) {
          const message = `Token '${token}' directly follows unknown or hidden flag '${lastUnknownOrHiddenFlag}' and may be its value (low confidence).`;
          addDedupedFinding(
            findingMap,
            'low-confidence',
            currentScopeKey,
            token,
            message,
            location,
          );
          lastUnknownOrHiddenFlag = null;
          continue;
        }

        // If this help declares a catch-all variadic positional (e.g. `[...filters]`),
        // unknown bare tokens are positional arguments, not phantom subcommands.
        if (currentHelp.hasCatchAllPositional) {
          seekingSubcommand = false;
          continue;
        }

        // Not listed in parent `--help`: probe `<cli> <candidate> --help` per Check 3.
        const candidatePath = [...currentScopePath, token];
        const probe = await fetchSubHelp(candidatePath);
        const probeFingerprint = normalizeHelpFingerprint(probe.text);
        const isPhantom =
          probe.result.exitCode !== 0 ||
          probe.text.trim().length === 0 ||
          UNKNOWN_SUBCOMMAND_RE.test(probe.text) ||
          probeFingerprint === currentHelp.normalizedFingerprint;

        if (isPhantom) {
          const displaySub = candidatePath.join(' ');
          const message =
            currentScopeKey === ROOT_SCOPE
              ? `Subcommand '${displaySub}' is documented in fenced code blocks but rejected or missing from --help.`
              : `Subcommand '${token}' is documented under '${currentScopeKey}' but rejected or missing from --help.`;
          addDedupedFinding(findingMap, 'phantom-subcommand', currentScopeKey, token, message, location);
          hitPhantomSubcommand = true;
          break;
        }

        // Hidden/unlisted subcommand that actually returned distinct help with exit 0.
        currentScopePath = candidatePath;
        currentScopeKey = scopeLabel(currentScopePath);
        currentHelp = probe.parsed;
        inspectedScopes.set(currentScopeKey, currentHelp);
        chain.unshift({ scopeKey: currentScopeKey, help: currentHelp });
        seekingSubcommand = currentHelp.hasSubcommandSection;
        continue;
      }

      // If this CLI/subcommand delegates trailing args to a child command
      // (e.g. `Usage: uv run [OPTIONS] [COMMAND]`), stop checking flags at the first positional.
      if (currentHelp.delegatesCommand) {
        break;
      }
    }

    // Avoid cascading phantom-flag errors when the subcommand itself does not exist.
    if (hitPhantomSubcommand) continue;
  }

  // Step 3: Check 2 (undocumented flags) only when `--strict` is enabled.
  if (strict) {
    for (const [scopeKey, help] of inspectedScopes) {
      const seenInScope = documentedFlags.get(scopeKey);
      for (const group of help.flagGroups) {
        if (group.isMeta) continue;
        if (seenInScope?.has(group.canonical)) continue;
        if (group.flags.some((flag) => markdownFlagMentions.has(flag))) continue;
        if (group.flags.some((flag) => isIgnoredFlag(flag, ignoreFlags))) {
          trackIgnored(scopeKey, group.canonical);
          continue;
        }

        const aliases = group.flags.join(', ');
        const message =
          scopeKey === ROOT_SCOPE
            ? `Flag ${aliases} appears in --help but is never mentioned in the scanned markdown.`
            : `Flag ${aliases} appears in '${scopeKey} --help' but is never mentioned in the scanned markdown.`;
        addDedupedFinding(findingMap, 'undocumented-flag', scopeKey, group.canonical, message);
      }
    }
  }

  // Step 4: Check 4 (execute matching example commands in temp dir per fenced block) ONLY with --run.
  const failedExampleFindings: Finding[] = [];
  const passedCommandLocations = new Set<string>();
  if (runExamples) {
    for (const blockCommands of commandsByFileBlock.values()) {
      await withTempDir(async (tempDir) => {
        for (const cmd of blockCommands) {
          const invocation = buildExampleInvocation(cmd, cliSpec);
          const result = await runner.runExample(invocation, tempDir, cliSpec);
          const failed = result.timedOut || result.error !== undefined || result.exitCode !== 0;
          if (!failed) {
            passedCommandLocations.add(`${cmd.file}\0${cmd.line}\0${cmd.rawLine}`);
            continue;
          }

          const output = truncateSnippet(
            result.stderr.trim().length > 0 ? result.stderr : result.stdout,
          );
          const details: FindingDetails = {
            exitCode: result.exitCode,
            signal: result.signal,
            timedOut: result.timedOut,
          };
          if (output.length > 0) {
            details.output = output;
          }

          let message: string;
          if (result.timedOut) {
            message = `Example command timed out after ${timeoutMs}ms.`;
          } else if (result.error) {
            message = `Example command failed to execute: ${result.error.message}`;
          } else {
            message = `Example command exited with code ${result.exitCode ?? 'unknown'}.`;
          }

          failedExampleFindings.push({
            kind: 'example-failed',
            scope: ROOT_SCOPE,
            target: cmd.rawLine,
            message,
            locations: [{ file: cmd.file, line: cmd.line, command: cmd.rawLine }],
            details,
          });
        }
      });
    }

    // Reclassify phantom flags whose every command actually exited 0 under `--run`
    // into the separate non-failing "not in --help (possibly hidden)" category.
    for (const finding of findingMap.values()) {
      if (finding.kind !== 'phantom-flag' || finding.locations.length === 0) continue;
      const allPassed = finding.locations.every((loc) =>
        passedCommandLocations.has(`${loc.file}\0${loc.line}\0${loc.command}`),
      );
      if (allPassed) {
        finding.kind = 'not-in-help';
        finding.message =
          finding.scope === ROOT_SCOPE
            ? `Flag ${finding.target} is not in --help (possibly hidden), but the command exited 0 under --run.`
            : `Flag ${finding.target} is not in '${finding.scope} --help' (possibly hidden), but the command exited 0 under --run.`;
      }
    }
  }

  const findings = [...findingMap.values(), ...failedExampleFindings].sort((a, b) => {
    const kindDiff = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (kindDiff !== 0) return kindDiff;
    const scopeDiff = a.scope.localeCompare(b.scope);
    if (scopeDiff !== 0) return scopeDiff;
    const targetDiff = a.target.localeCompare(b.target);
    if (targetDiff !== 0) return targetDiff;
    const aLoc = a.locations[0];
    const bLoc = b.locations[0];
    if (!aLoc || !bLoc) return 0;
    const fileDiff = aLoc.file.localeCompare(bLoc.file);
    if (fileDiff !== 0) return fileDiff;
    return aLoc.line - bLoc.line;
  });

  const displayDocs = options.displayDocs ?? docFiles.map((f) => path.relative(process.cwd(), f) || f);

  return {
    schemaVersion: 1,
    cli: cliSpec.raw,
    docs: displayDocs,
    ranExamples: runExamples,
    strict,
    probed: probe,
    lenient,
    failOnUnverified,
    requireCoverage,
    coverage: {
      checkedFlags,
      checkedExamples: allCommands.length,
      docsTotal: docFiles.length,
      docsWithZeroMatches,
    },
    summary: summarize(findings, ignoredSeen.size),
    findings,
  };
}
