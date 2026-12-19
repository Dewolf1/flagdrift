import type { HelpFlagGroup, HelpSubcommand, ParsedHelp } from './types.js';

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;

const SUBCOMMAND_HEADING_RE =
  /^ {0,2}(?:available |core |additional |management |common |main |plumbing |porcelain )?(?:sub)?commands\s*:?[ \t]*$/i;

const GENERIC_HEADING_RE =
  /^[A-Za-z][A-Za-z0-9 _/-]*:[ \t]*$|^(?:OPTIONS|FLAGS|ARGUMENTS|USAGE|EXAMPLES|NOTES|ENVIRONMENT|GLOBAL OPTIONS|GLOBAL FLAGS|COMMON OPTIONS|INHERITED FLAGS|LOCAL FLAGS|LEARN MORE|ALIASES|JSON FIELDS)[ \t]*$/;

const NON_OPTION_HEADING_RE =
  /^(?:ARGUMENTS|USAGE|EXAMPLES|NOTES|ENVIRONMENT|LEARN MORE|ALIASES|JSON FIELDS|HELP TOPICS|POSITIONAL ARGUMENTS|DISCUSSION|SEE ALSO|EXIT CODES|AUTHORS|ENVIRONMENT VARIABLES)\s*:?[ \t]*$/i;

// Option lines must start with `-<flagchar>`, `--<flagchar>`, or `--[no-]`, never prose bullets (`- text`).
const OPTION_LINE_RE = /^([ \t]+)(-[a-zA-Z0-9?][^\r\n]*|--\[no-\][a-zA-Z0-9][^\r\n]*|--[a-zA-Z0-9][^\r\n]*)$/;
const SUBCOMMAND_LINE_RE = /^[ \t]+([a-zA-Z0-9][a-zA-Z0-9:._-]*)(.*)$/;
const CATCH_ALL_POSITIONAL_RE = /^(?:\[\.\.\.[a-zA-Z0-9_-]+\]|\[[a-zA-Z0-9_-]+\.\.\.\]|<[a-zA-Z0-9_-]+>\.\.\.|<\.\.\.[a-zA-Z0-9_-]+>)$/;
const EXPLICIT_NEGATION_RE = /\b(?:use|via(?: the)?)\s+(--no-[a-zA-Z0-9][a-zA-Z0-9_-]*)\b/gi;
const PROSE_SUBCOMMAND_HELP_RE = /['"`]([a-zA-Z0-9._-]+)\s+([a-zA-Z][a-zA-Z0-9_-]*)\s+--help['"`]/g;
const USAGE_COMMAND_TOKEN_RE = /(?:\[(?:COMMAND|CMD)\](?:\.\.\.)?|<(?:COMMAND|CMD)>(?:\.\.\.)?)/;
const USAGE_FILE_VARIADIC_RE = /(?:\[(?:FILE|FILES|PATH|PATHS|SRC|ARGS)\]\.\.\.|<(?:FILE|FILES|PATH|PATHS|SRC|ARGS)>\.\.\.)/i;

const YARGS_VALUE_TYPE_RE = /\[(string|number|array|choices:)/i;
const VALUE_PLACEHOLDER_RE = /<[^>]+>|\[(?![ \t]*(?:boolean|default:|required|optional|deprecated|global)\b)[^\]]+\]|=[^\s,|/]+|\b[A-Z][A-Z0-9_-]{1,}\b|\b(?:String|Object|Array|Int|Number|Float|RegExp|Function|Any|string|strings|stringArray|stringSlice|int|int8|int16|int32|int64|ints|uint|uint8|uint16|uint32|uint64|float|float32|float64|duration|bytes|ip|ipNet|ipMask|expression|fields|query|filter|value|path|file|dir|url|uri|host|port|pattern|regex|regexp|glob|format|name|key|list|map|json|yaml|number)\b/;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

export function normalizeHelpFingerprint(rawText: string): string {
  return stripAnsi(rawText)
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\s+/g, ' ').toLowerCase())
    .filter((line) => line.length > 0)
    .join('\n');
}

/**
 * Splits an indented option line into its left-hand flag specification column
 * and optional right-hand description column (separated by 2+ spaces or a tab).
 */
function splitOptionSpecAndDesc(content: string): { spec: string; desc: string } {
  const match = /\t| {2,}/.exec(content);
  if (!match) {
    return { spec: content.trim(), desc: '' };
  }
  return {
    spec: content.slice(0, match.index).trim(),
    desc: content.slice(match.index + match[0].length).trim(),
  };
}

function parseOptionLine(content: string): HelpFlagGroup | null {
  const { spec, desc } = splitOptionSpecAndDesc(content);
  if (!spec.startsWith('-')) return null;

  // Reject lines that are only separators like `---` or template placeholders like `--<flag>`.
  if (/^-{3,}/.test(spec) || /^--<|^-[<[]/.test(spec)) return null;

  const flags: string[] = [];
  const seen = new Set<string>();
  const addFlag = (flag: string): void => {
    if (!seen.has(flag)) {
      seen.add(flag);
      flags.push(flag);
    }
  };

  // Walk the spec column left-to-right to preserve declaration order and leave behind value placeholders.
  const flagTokenRe =
    /(^|[\s,|/])(?:(--\[no-\]([a-zA-Z0-9][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*))|(--[a-zA-Z0-9][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*)|(-[a-zA-Z0-9?]))(?:\.\.\.)?(?=$|[\s,|/=<\[:])/g;

  const remainder = spec.replace(
    flagTokenRe,
    (_m, lead: string, _negFull: string | undefined, negName: string | undefined, longFlag: string | undefined, shortFlag: string | undefined) => {
      if (negName !== undefined) {
        addFlag(`--${negName}`);
        addFlag(`--no-${negName}`);
      } else if (longFlag !== undefined) {
        addFlag(longFlag);
      } else if (shortFlag !== undefined) {
        addFlag(shortFlag);
      }
      return lead;
    },
  );

  if (flags.length === 0) return null;

  const cleanedRemainder = remainder.replace(/[,|/]/g, ' ').trim();
  const takesValue =
    (cleanedRemainder.length > 0 && VALUE_PLACEHOLDER_RE.test(cleanedRemainder)) ||
    (cleanedRemainder.length === 0 && YARGS_VALUE_TYPE_RE.test(desc));

  const canonical = flags.find((flag) => flag.startsWith('--')) ?? flags[0] ?? '';
  const isMeta =
    flags.includes('--help') ||
    flags.includes('--version') ||
    (flags.length === 1 && (flags[0] === '-h' || flags[0] === '-V'));

  return { flags, canonical, takesValue, isMeta };
}

function parseSubcommandLine(line: string, cliNames: Set<string>): HelpSubcommand | null {
  const { spec } = splitOptionSpecAndDesc(line.trimStart());
  if (spec.length === 0 || spec.startsWith('-')) return null;

  // Handle yargs-style command lines like `mytool build [options]`.
  let candidateSpec = spec;
  const parts = spec.split(/\s+/);
  const firstPart = parts[0];
  const secondPart = parts[1];
  if (firstPart !== undefined && secondPart !== undefined && cliNames.has(firstPart)) {
    candidateSpec = parts.slice(1).join(' ');
  }

  // Extract leading name and optional comma/pipe aliases (e.g. `build, b` or `list | ls`).
  const firstMatch = /^([a-zA-Z][a-zA-Z0-9:_-]*(?:\s*[,|/]\s*[a-zA-Z][a-zA-Z0-9:_-]*)*)/.exec(
    candidateSpec,
  );
  if (!firstMatch || !firstMatch[1]) {
    const simple = SUBCOMMAND_LINE_RE.exec(line);
    if (!simple || !simple[1]) return null;
    if (simple[1].startsWith('<') || simple[1].startsWith('[')) return null;
    return { name: simple[1], aliases: [] };
  }

  const names = firstMatch[1]
    .split(/[,|/]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && /^[a-zA-Z][a-zA-Z0-9:_-]*$/.test(entry));

  const name = names[0];
  if (!name) return null;

  return { name, aliases: names.slice(1) };
}

/**
 * Parses CLI `--help` output across common frameworks (parseArgs, commander,
 * yargs, cobra, clap, argparse, click, hand-rolled) into normalized flag groups
 * and declared subcommands.
 */
export function parseHelpOutput(rawText: string, cliNames: Iterable<string> = []): ParsedHelp {
  const clean = stripAnsi(rawText);
  const lines = clean.split(/\r?\n/);
  const cliNameSet = new Set<string>(cliNames);

  const flagGroups: HelpFlagGroup[] = [];
  const flagMap = new Map<string, HelpFlagGroup>();
  const subcommands: HelpSubcommand[] = [];
  const subcommandMap = new Map<string, string>();
  let hasSubcommandSection = false;
  let hasCatchAllPositional = false;
  let usageHasCommandPlaceholder = false;
  let usageHasVariadicFile = false;
  let inUsageSection = false;
  let inSubcommandSection = false;
  let inNonOptionSection = false;
  let sectionOptionIndent = -1;
  let currentGroup: HelpFlagGroup | null = null;
  let currentOptionIndent = -1;

  const registerNegationsFromText = (group: HelpFlagGroup, text: string): void => {
    for (const match of text.matchAll(EXPLICIT_NEGATION_RE)) {
      const negFlag = match[1];
      if (!negFlag) continue;
      const base = negFlag.slice('--no-'.length);
      const baseKebab = base.toLowerCase();
      const matchesGroup = group.flags.some((f) => {
        if (!f.startsWith('--')) return false;
        const opt = f.slice(2);
        const optKebab = opt.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
        return optKebab === baseKebab || opt === base;
      });
      if (matchesGroup && !flagMap.has(negFlag)) {
        group.flags.push(negFlag);
        flagMap.set(negFlag, group);
      }
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }

    if (SUBCOMMAND_HEADING_RE.test(line)) {
      hasSubcommandSection = true;
      inSubcommandSection = true;
      inUsageSection = false;
      inNonOptionSection = false;
      sectionOptionIndent = -1;
      currentGroup = null;
      continue;
    }

    if (/^[ \t]*usage\s*:/i.test(line)) {
      inUsageSection = true;
      inSubcommandSection = false;
      inNonOptionSection = true;
      sectionOptionIndent = -1;
      currentGroup = null;
      if (USAGE_COMMAND_TOKEN_RE.test(line)) usageHasCommandPlaceholder = true;
      if (USAGE_FILE_VARIADIC_RE.test(line)) usageHasVariadicFile = true;
      continue;
    }

    if (inUsageSection) {
      if (/^[ \t]+/.test(line)) {
        if (USAGE_COMMAND_TOKEN_RE.test(line)) usageHasCommandPlaceholder = true;
        if (USAGE_FILE_VARIADIC_RE.test(line)) usageHasVariadicFile = true;
        continue;
      }
      inUsageSection = false;
      inNonOptionSection = false;
    }

    // Any unindented section heading leaves the subcommand section and updates option-section state.
    if (!/^[ \t]/.test(line) && GENERIC_HEADING_RE.test(trimmed)) {
      inSubcommandSection = false;
      inNonOptionSection = NON_OPTION_HEADING_RE.test(trimmed);
      sectionOptionIndent = -1;
      currentGroup = null;
      continue;
    }

    if (inSubcommandSection) {
      if (/^[ \t]+/.test(line)) {
        const { spec } = splitOptionSpecAndDesc(line.trimStart());
        if (CATCH_ALL_POSITIONAL_RE.test(spec)) {
          hasCatchAllPositional = true;
          continue;
        }
        const sub = parseSubcommandLine(line, cliNameSet);
        if (sub && !subcommandMap.has(sub.name)) {
          subcommands.push(sub);
          subcommandMap.set(sub.name, sub.name);
          for (const alias of sub.aliases) {
            if (!subcommandMap.has(alias)) {
              subcommandMap.set(alias, sub.name);
            }
          }
        }
        continue;
      }
      // Any unindented non-empty line exits the subcommand section.
      inSubcommandSection = false;
      inNonOptionSection = NON_OPTION_HEADING_RE.test(trimmed);
      sectionOptionIndent = -1;
      currentGroup = null;
      if (GENERIC_HEADING_RE.test(trimmed)) {
        continue;
      }
    }

    if (inNonOptionSection) {
      continue;
    }

    const leadingIndent = line.match(/^[ \t]*/)?.[0].length ?? 0;
    const optMatch = OPTION_LINE_RE.exec(line);
    if (!optMatch || !optMatch[2]) {
      // Continuation line of the previous option's description.
      if (currentGroup && leadingIndent > currentOptionIndent) {
        registerNegationsFromText(currentGroup, trimmed);
      } else if (leadingIndent <= currentOptionIndent) {
        currentGroup = null;
      }
      continue;
    }

    // Wrapped description lines indented deeper than the section's option column are prose, not new flags.
    if (sectionOptionIndent !== -1 && leadingIndent > sectionOptionIndent + 4) {
      if (currentGroup && leadingIndent > currentOptionIndent) {
        registerNegationsFromText(currentGroup, trimmed);
      }
      continue;
    }

    const group = parseOptionLine(optMatch[2]);
    if (!group) continue;

    if (sectionOptionIndent === -1 || leadingIndent < sectionOptionIndent) {
      sectionOptionIndent = leadingIndent;
    }

    // Merge duplicate spellings into existing group if already seen (e.g. repeated option lines).
    const existing = group.flags.map((f) => flagMap.get(f)).find((g) => g !== undefined);
    let targetGroup: HelpFlagGroup;
    if (existing) {
      for (const flag of group.flags) {
        if (!flagMap.has(flag)) {
          existing.flags.push(flag);
          flagMap.set(flag, existing);
        }
      }
      if (group.takesValue) existing.takesValue = true;
      if (group.isMeta) existing.isMeta = true;
      targetGroup = existing;
    } else {
      flagGroups.push(group);
      for (const flag of group.flags) {
        flagMap.set(flag, group);
      }
      targetGroup = group;
    }

    currentGroup = targetGroup;
    currentOptionIndent = leadingIndent;
    registerNegationsFromText(targetGroup, splitOptionSpecAndDesc(optMatch[2]).desc);
  }

  // Pick up subcommands advertised in prose like `See 'bat cache --help'` when no Commands section exists.
  if (!hasSubcommandSection && cliNameSet.size > 0) {
    for (const match of clean.matchAll(PROSE_SUBCOMMAND_HELP_RE)) {
      const cliToken = match[1];
      const subToken = match[2];
      if (!cliToken || !subToken || !cliNameSet.has(cliToken)) continue;
      if (subToken === 'help') continue;
      if (!subcommandMap.has(subToken)) {
        hasSubcommandSection = true;
        subcommands.push({ name: subToken, aliases: [] });
        subcommandMap.set(subToken, subToken);
        if (usageHasVariadicFile) {
          hasCatchAllPositional = true;
        }
      }
    }
  }

  // A CLI/subcommand whose Usage shows `[COMMAND]`/`<COMMAND>` without listing
  // subcommands delegates trailing args after the first positional to a child process.
  const delegatesCommand = usageHasCommandPlaceholder && !hasSubcommandSection;

  return {
    rawText: clean,
    normalizedFingerprint: normalizeHelpFingerprint(clean),
    flagGroups,
    flagMap,
    subcommands,
    subcommandMap,
    hasSubcommandSection,
    hasCatchAllPositional,
    delegatesCommand,
  };
}
