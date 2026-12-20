import { tokenizeWords } from './cli-spec.js';
import { isShellBlock } from './markdown.js';
import type { CliSpec, FencedBlock, LogicalCommand } from './types.js';

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PROMPT_PREFIX_RE = /^\$\s+/;
const RUNNER_PREFIXES: string[][] = [
  ['npx', '--yes'],
  ['npx', '-y'],
  ['npx'],
  ['pnpm', 'exec'],
  ['bunx'],
  ['uvx'],
  ['uv', 'run'],
  ['python3', '-m'],
  ['python', '-m'],
];
const LONG_FLAG_RE = /^--[a-zA-Z0-9][a-zA-Z0-9._-]*(?:=.*)?$/;
const SHORT_TOKEN_RE = /^-[a-zA-Z0-9?]+(?:=.*)?$/;
const NEGATIVE_NUMBER_RE = /^-\d+(?:\.\d+)?$/;
const URL_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const PLACEHOLDER_RE = /^(?:<.*>|\[.*\]|\.\.\.|\$.*)$/;

function hasTrailingContinuation(line: string): boolean {
  let backslashes = 0;
  for (let i = line.length - 1; i >= 0 && line[i] === '\\'; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

interface JoinedLine {
  line: number;
  text: string;
}

/** Joins trailing backslash line continuations while keeping the opening line number. */
function joinContinuationLines(block: FencedBlock): JoinedLine[] {
  const joined: JoinedLine[] = [];
  let idx = 0;

  while (idx < block.lines.length) {
    const startLine = block.startLine + 1 + idx;
    let current = block.lines[idx] ?? '';
    let nextIdx = idx + 1;

    while (hasTrailingContinuation(current) && nextIdx < block.lines.length) {
      const nextLine = (block.lines[nextIdx] ?? '').trimStart();
      current = `${current.slice(0, -1)}${nextLine}`;
      nextIdx += 1;
    }

    joined.push({ line: startLine, text: current });
    idx = nextIdx;
  }

  return joined;
}

/**
 * Strips unquoted trailing `# ...` comments and splits a shell line into command
 * segments on unquoted `&&`, `||`, `;`, `|`, and `&`.
 */
function splitShellSegments(line: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let trailingComment = '';

  const flush = (): void => {
    const trimmed = current.trim();
    if (trimmed.length > 0) {
      segments.push(trimmed);
    }
    current = '';
  };

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === undefined) continue;

    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }

    if (quote === '"') {
      current += ch;
      if (ch === '\\' && i + 1 < line.length) {
        current += line[i + 1] ?? '';
        i += 1;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }

    if (ch === '\\' && i + 1 < line.length) {
      current += ch;
      current += line[i + 1] ?? '';
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }

    // Inline comment only when preceded by whitespace (or at start of segment).
    if (ch === '#' && (current.length === 0 || /\s/.test(current[current.length - 1] ?? ''))) {
      trailingComment = line.slice(i + 1);
      break;
    }

    const next = line[i + 1];
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      flush();
      i += 1;
      continue;
    }

    if (ch === ';') {
      flush();
      continue;
    }

    if (ch === '|') {
      const prev = i > 0 ? line[i - 1] : undefined;
      if (prev === '>') {
        current += ch;
      } else {
        flush();
      }
      continue;
    }

    if (ch === '&') {
      const prev = i > 0 ? line[i - 1] : undefined;
      if (prev === '>' || prev === '<' || next === '>') {
        current += ch;
      } else {
        flush();
      }
      continue;
    }

    current += ch;
  }

  // Skip examples explicitly annotated as invalid (e.g. `# ❌`).
  if (/[❌✗]/.test(trailingComment)) {
    return [];
  }

  flush();
  return segments;
}

/**
 * Strips unquoted shell redirection operators (e.g. >, >>, 2>, 2>&1, &>, <)
 * and their targets from a command segment while leaving quoted arguments
 * and <placeholder> tokens intact.
 */
function stripShellRedirections(segment: string): string {
  let out = '';
  let quote: "'" | '"' | null = null;
  let i = 0;

  const consumeWord = (start: number): number => {
    let j = start;
    let q: "'" | '"' | null = null;
    while (j < segment.length) {
      const c = segment[j];
      if (c === undefined) break;
      if (q === "'") {
        if (c === "'") q = null;
        j += 1;
        continue;
      }
      if (q === '"') {
        if (c === '\\' && j + 1 < segment.length) {
          j += 2;
          continue;
        }
        if (c === '"') q = null;
        j += 1;
        continue;
      }
      if (c === '\\' && j + 1 < segment.length) {
        j += 2;
        continue;
      }
      if (c === "'" || c === '"') {
        q = c;
        j += 1;
        continue;
      }
      if (/\s/.test(c)) break;
      j += 1;
    }
    return j;
  };

  while (i < segment.length) {
    const ch = segment[i];
    if (ch === undefined) break;

    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
      i += 1;
      continue;
    }

    if (quote === '"') {
      out += ch;
      if (ch === '\\' && i + 1 < segment.length) {
        out += segment[i + 1] ?? '';
        i += 2;
        continue;
      }
      if (ch === '"') quote = null;
      i += 1;
      continue;
    }

    if (ch === '\\' && i + 1 < segment.length) {
      out += ch;
      out += segment[i + 1] ?? '';
      i += 2;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    const atWordStart = i === 0 || /\s/.test(segment[i - 1] ?? '');
    const rest = segment.slice(i);

    const redirMatch = atWordStart
      ? /^(?:\d+(?:>>|>\||>&|>|<<<|<<-|<<|<&|<>|<)|&>>|&>|>>|>\||>&|>|<<<|<<-|<<|<&|<>|<)/.exec(rest)
      : /^(?:&>>|&>|>>|>\||>&|>|<<<|<<-|<<|<&|<>|<)/.exec(rest);

    if (redirMatch) {
      const op = redirMatch[0];
      const placeholderMatch = op === '<' ? /^<[^<>\s]+>(?=$|\s)/.exec(rest) : null;
      if (placeholderMatch) {
        out += placeholderMatch[0];
        i += placeholderMatch[0].length;
        continue;
      }

      i += op.length;
      while (i < segment.length && /\s/.test(segment[i] ?? '')) {
        i += 1;
      }
      i = consumeWord(i);
      if (out.length > 0 && !/\s$/.test(out)) {
        out += ' ';
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out.trim();
}

function matchRunnerPrefixLength(tokens: string[]): number {
  for (const prefix of RUNNER_PREFIXES) {
    if (prefix.length >= tokens.length) continue;
    let matches = true;
    for (let i = 0; i < prefix.length; i += 1) {
      if (tokens[i] !== prefix[i]) {
        matches = false;
        break;
      }
    }
    if (matches) return prefix.length;
  }
  return 0;
}

function matchAliasLength(tokens: string[], aliasSequences: string[][]): number {
  for (const seq of aliasSequences) {
    if (seq.length > tokens.length) continue;
    let matches = true;
    for (let i = 0; i < seq.length; i += 1) {
      if (tokens[i] !== seq[i]) {
        matches = false;
        break;
      }
    }
    if (matches) return seq.length;
  }
  return 0;
}

/**
 * Extracts all logical command segments that invoke the target CLI from shell
 * (or untagged) fenced code blocks.
 */
export function extractCliCommands(blocks: FencedBlock[], cliSpec: CliSpec): LogicalCommand[] {
  const commands: LogicalCommand[] = [];

  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
    const block = blocks[blockIndex];
    if (!block || !isShellBlock(block)) continue;

    const joinedLines = joinContinuationLines(block);
    // If a block uses `$ ` prompts (transcript style), only inspect prompted lines so
    // stdout lines like `Usage: mytool --foo` are not mistaken for command invocations.
    const hasPrompts = joinedLines.some((entry) => PROMPT_PREFIX_RE.test(entry.text.trimStart()));

    for (const entry of joinedLines) {
      let text = entry.text.trimStart();
      if (text.length === 0 || text.startsWith('#')) continue;

      if (hasPrompts) {
        if (!PROMPT_PREFIX_RE.test(text)) continue;
        text = text.replace(PROMPT_PREFIX_RE, '');
      } else if (PROMPT_PREFIX_RE.test(text)) {
        text = text.replace(PROMPT_PREFIX_RE, '');
      }

      const segments = splitShellSegments(text);
      for (const segment of segments) {
        const tokens = tokenizeWords(stripShellRedirections(segment));
        if (tokens.length === 0) continue;

        let envEnd = 0;
        while (envEnd < tokens.length && ENV_ASSIGNMENT_RE.test(tokens[envEnd] ?? '')) {
          envEnd += 1;
        }

        const afterEnv = tokens.slice(envEnd);
        let matchedLen = matchAliasLength(afterEnv, cliSpec.aliasSequences);
        let runnerLen = 0;
        if (matchedLen === 0) {
          runnerLen = matchRunnerPrefixLength(afterEnv);
          if (runnerLen > 0) {
            matchedLen = matchAliasLength(afterEnv.slice(runnerLen), cliSpec.aliasSequences);
          }
        }
        if (matchedLen === 0) continue;

        commands.push({
          file: block.file,
          line: entry.line,
          rawLine: segment,
          blockIndex,
          tokens,
          matchedPrefixLength: envEnd + runnerLen + matchedLen,
        });
      }
    }
  }

  return commands;
}

/** Returns true if a token looks like a flag placeholder or non-subcommand argument. */
export function isSubcommandCandidate(token: string): boolean {
  if (token.length === 0) return false;
  if (token.startsWith('-')) return false;
  if (token.includes('/') || token.includes('\\')) return false;
  if (token.includes('.')) return false;
  if (URL_RE.test(token)) return false;
  if (PLACEHOLDER_RE.test(token)) return false;
  if (/^\d+$/.test(token)) return false;
  return /^[a-zA-Z][a-zA-Z0-9:_-]*$/.test(token);
}

/** Classifies a single argument token as a normalized long flag, short token, or null. */
export function parseFlagToken(
  token: string,
): { kind: 'long'; flag: string; hasInlineValue: boolean } | { kind: 'short'; raw: string; hasInlineValue: boolean } | null {
  if (token === '--' || token === '-') return null;
  if (NEGATIVE_NUMBER_RE.test(token)) return null;

  if (token.startsWith('--')) {
    if (!LONG_FLAG_RE.test(token)) return null;
    const eqIdx = token.indexOf('=');
    const flag = eqIdx === -1 ? token : token.slice(0, eqIdx);
    return { kind: 'long', flag, hasInlineValue: eqIdx !== -1 };
  }

  if (token.startsWith('-') && SHORT_TOKEN_RE.test(token)) {
    const eqIdx = token.indexOf('=');
    const raw = eqIdx === -1 ? token : token.slice(0, eqIdx);
    return { kind: 'short', raw, hasInlineValue: eqIdx !== -1 };
  }

  return null;
}

