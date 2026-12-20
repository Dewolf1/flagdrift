import type { FencedBlock } from './types.js';

const SHELL_INFO_LANGS = new Set([
  '',
  'sh',
  'bash',
  'shell',
  'zsh',
  'console',
  'shellsession',
  'terminal',
  'posix',
  'fish',
]);

const PASTED_HELP_LINE_RE = /^[ \t]*(?:Usage:|Available Commands:?|Flags:?)(?:[ \t]|$)/;

const BLOCKQUOTE_MARKER_RE = /^ {0,3}> ?/;
const LIST_ITEM_RE = /^( *)(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/;
const FENCE_AFTER_PREFIX_RE = /^( *)(`{3,}|~{3,})(.*)$/;

function stripBlockquotes(line: string): { depth: number; rest: string } {
  let depth = 0;
  let rest = line;
  while (true) {
    const match = BLOCKQUOTE_MARKER_RE.exec(rest);
    if (!match) break;
    depth += 1;
    rest = rest.slice(match[0].length);
  }
  return { depth, rest };
}

function stripContainerPrefix(line: string, bqDepth: number, indentSpaces: number): string {
  let rest = line;
  for (let k = 0; k < bqDepth; k += 1) {
    const match = BLOCKQUOTE_MARKER_RE.exec(rest);
    if (!match) break;
    rest = rest.slice(match[0].length);
  }
  if (indentSpaces > 0) {
    let removed = 0;
    while (removed < indentSpaces && removed < rest.length && rest[removed] === ' ') {
      removed += 1;
    }
    rest = rest.slice(removed);
  }
  return rest;
}

function isClosingFence(line: string, fenceChar: '`' | '~', minLength: number): boolean {
  const match = /^ {0,3}(`+|~+)[ \t]*$/.exec(line);
  if (!match) return false;
  const run = match[1];
  if (!run || run[0] !== fenceChar) return false;
  return run.length >= minLength;
}

/**
 * Extracts fenced code blocks (backticks and tildes) from Markdown content,
 * including blocks nested inside list items and blockquotes.
 * Prose, headings, inline code spans, indented code blocks, lists, and tables
 * outside fences are ignored.
 */
export function extractFencedBlocks(file: string, content: string): FencedBlock[] {
  const normalized = content.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  const lines = normalized.split('\n');
  const blocks: FencedBlock[] = [];

  let listContextDepth: number | null = null;
  let listMinIndent = 0;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    const { depth: bqDepth, rest } = stripBlockquotes(line);

    const openMatch = FENCE_AFTER_PREFIX_RE.exec(rest);
    if (openMatch) {
      const indentLen = openMatch[1]?.length ?? 0;
      const fenceToken = openMatch[2];
      const infoRaw = openMatch[3] ?? '';

      const allowedIndent =
        indentLen <= 3 ||
        (listContextDepth === bqDepth && indentLen >= listMinIndent);

      if (allowedIndent && fenceToken) {
        const fenceChar = fenceToken[0] as '`' | '~';
        if (!(fenceChar === '`' && infoRaw.includes('`'))) {
          const infoLang = (infoRaw.trim().split(/\s+/)[0] ?? '').toLowerCase();
          const startLine = i + 1;
          const bodyLines: string[] = [];

          let j = i + 1;
          while (j < lines.length) {
            const rawBodyLine = lines[j] ?? '';
            const stripped = stripContainerPrefix(rawBodyLine, bqDepth, indentLen);
            if (isClosingFence(stripped, fenceChar, fenceToken.length)) {
              break;
            }
            bodyLines.push(stripped);
            j += 1;
          }

          const endLine = j < lines.length ? j + 1 : lines.length;
          blocks.push({
            file,
            startLine,
            endLine,
            infoLang,
            lines: bodyLines,
          });

          i = j < lines.length ? j + 1 : lines.length;
          continue;
        }
      }
    }

    if (rest.trim().length > 0) {
      const listMatch = LIST_ITEM_RE.exec(rest);
      if (listMatch) {
        listContextDepth = bqDepth;
        listMinIndent = (listMatch[1]?.length ?? 0) + 1;
      } else if (listContextDepth !== null) {
        const leadingSpaces = /^ */.exec(rest)?.[0].length ?? 0;
        if (bqDepth !== listContextDepth || leadingSpaces < listMinIndent) {
          listContextDepth = null;
          listMinIndent = 0;
        }
      }
    }

    i += 1;
  }

  return blocks;
}

export function isShellBlock(block: FencedBlock): boolean {
  if (!SHELL_INFO_LANGS.has(block.infoLang)) return false;
  if (block.infoLang === '' && block.lines.some((line) => PASTED_HELP_LINE_RE.test(line))) {
    return false;
  }
  return true;
}
