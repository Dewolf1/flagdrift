import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { FlagDriftError, type CliSpec } from './types.js';

/**
 * Quote-aware shell-like tokenizer for splitting `--cli` strings and Markdown
 * command lines without invoking a shell.
 */
export function tokenizeWords(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === undefined) continue;

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < input.length) {
        const next = input[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '\\' && i + 1 < input.length) {
      const next = input[i + 1];
      if (next !== undefined) {
        current += next;
        inToken = true;
        i += 1;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (inToken) {
    tokens.push(current);
  }

  return tokens;
}

/** Safely single-quote a token for POSIX `/bin/sh`. */
export function shellQuote(token: string): string {
  if (/^[a-zA-Z0-9_./:@%+=,-]+$/.test(token)) {
    return token;
  }
  return `'${token.replaceAll("'", "'\\''")}'`;
}

function isPathLike(token: string): boolean {
  return token.includes('/') || token.includes('\\') || token.startsWith('.');
}

function stripLeadingDotSlash(value: string): string {
  return value.startsWith('./') ? value.slice(2) : value;
}

function assertNotDirectory(targetPath: string, raw: string): void {
  const stats = statSync(targetPath);
  if (stats.isDirectory()) {
    throw new FlagDriftError(`--cli target is a directory, not an executable: ${raw}`);
  }
}

function pushUniqueSequence(target: string[][], seen: Set<string>, seq: string[]): void {
  if (seq.length === 0 || seq.some((part) => part.length === 0)) return;
  const key = seq.join('\0');
  if (seen.has(key)) return;
  seen.add(key);
  target.push(seq);
}

/**
 * Resolves a `--cli` string into an executable, base args, optional directory to
 * prepend to `PATH`, and invocation aliases for matching commands in Markdown.
 */
export function resolveCliSpec(rawCli: string): CliSpec {
  const trimmed = rawCli.trim();
  if (trimmed.length === 0) {
    throw new FlagDriftError('--cli must not be empty.');
  }

  const aliasSequences: string[][] = [];
  const seenAliases = new Set<string>();

  // First check whether the literal value refers to an existing file (preserves spaces in path).
  if (existsSync(trimmed)) {
    const resolved = path.resolve(trimmed);
    assertNotDirectory(resolved, trimmed);

    const stripped = stripLeadingDotSlash(trimmed);
    const base = path.basename(trimmed);
    pushUniqueSequence(aliasSequences, seenAliases, [trimmed]);
    pushUniqueSequence(aliasSequences, seenAliases, [stripped]);
    pushUniqueSequence(aliasSequences, seenAliases, [resolved]);
    pushUniqueSequence(aliasSequences, seenAliases, [base]);

    return {
      raw: trimmed,
      executable: resolved,
      baseArgs: [],
      pathDir: path.dirname(resolved),
      aliasSequences: sortLongestFirst(aliasSequences),
    };
  }

  const tokens = tokenizeWords(trimmed);
  const first = tokens[0];
  if (!first) {
    throw new FlagDriftError('--cli must not be empty.');
  }

  const rest = tokens.slice(1);
  let executable = first;
  const baseArgs = [...rest];
  let pathDir: string | null = null;

  // Handle single path-like executable that does not exist.
  if (rest.length === 0 && isPathLike(first)) {
    throw new FlagDriftError(`--cli executable not found: ${first}`);
  }

  // Resolve explicit path executable (e.g., `./wrapper --flag`).
  if (isPathLike(first)) {
    const resolvedExe = path.resolve(first);
    if (!existsSync(resolvedExe)) {
      throw new FlagDriftError(`--cli executable not found: ${first}`);
    }
    assertNotDirectory(resolvedExe, first);
    executable = resolvedExe;
    pathDir = path.dirname(resolvedExe);
  }

  // Resolve runtime wrapper pattern like `node ./dist/cli.js`.
  const firstBase = path.basename(first);
  if ((firstBase === 'node' || firstBase === 'node.exe') && rest.length >= 1) {
    const rawScript = rest[0];
    if (rawScript !== undefined && isPathLike(rawScript)) {
      const resolvedScript = path.resolve(rawScript);
      if (!existsSync(resolvedScript)) {
        throw new FlagDriftError(`--cli script not found: ${rawScript}`);
      }
      assertNotDirectory(resolvedScript, rawScript);
      executable = process.execPath;
      baseArgs[0] = resolvedScript;
      pathDir = path.dirname(resolvedScript);

      const strippedScript = stripLeadingDotSlash(rawScript);
      const scriptBase = path.basename(rawScript);
      pushUniqueSequence(aliasSequences, seenAliases, ['node', rawScript]);
      pushUniqueSequence(aliasSequences, seenAliases, ['node', strippedScript]);
      pushUniqueSequence(aliasSequences, seenAliases, ['node', resolvedScript]);
      pushUniqueSequence(aliasSequences, seenAliases, [rawScript]);
      pushUniqueSequence(aliasSequences, seenAliases, [strippedScript]);
      pushUniqueSequence(aliasSequences, seenAliases, [resolvedScript]);
      if (scriptBase !== 'index.js' && scriptBase !== 'cli.js' && scriptBase !== 'main.js') {
        pushUniqueSequence(aliasSequences, seenAliases, [scriptBase]);
      }
    }
  }

  pushUniqueSequence(aliasSequences, seenAliases, tokens);
  if (isPathLike(first)) {
    const strippedFirst = stripLeadingDotSlash(first);
    const resolvedFirst = path.resolve(first);
    pushUniqueSequence(aliasSequences, seenAliases, [strippedFirst, ...rest]);
    pushUniqueSequence(aliasSequences, seenAliases, [resolvedFirst, ...rest]);
    if (rest.length === 0) {
      pushUniqueSequence(aliasSequences, seenAliases, [path.basename(first)]);
    }
  } else if (rest.length === 0) {
    pushUniqueSequence(aliasSequences, seenAliases, [first]);
  }

  return {
    raw: trimmed,
    executable,
    baseArgs,
    pathDir,
    aliasSequences: sortLongestFirst(aliasSequences),
  };
}

function sortLongestFirst(sequences: string[][]): string[][] {
  return [...sequences].sort((a, b) => b.length - a.length);
}

