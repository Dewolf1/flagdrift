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

const OPENING_FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function isClosingFence(line: string, fenceChar: '`' | '~', minLength: number): boolean {
  const match = /^ {0,3}(`+|~+)[ \t]*$/.exec(line);
  if (!match) return false;
  const run = match[1];
  if (!run || run[0] !== fenceChar) return false;
  return run.length >= minLength;
}

/**
 * Extracts fenced code blocks (backticks and tildes) from Markdown content.
 * Prose, headings, inline code spans, lists, and tables outside fences are ignored.
 */
export function extractFencedBlocks(file: string, content: string): FencedBlock[] {
  const normalized = content.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  const lines = normalized.split('\n');
  const blocks: FencedBlock[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    const openMatch = OPENING_FENCE_RE.exec(line);
    if (!openMatch) {
      i += 1;
      continue;
    }

    const fenceToken = openMatch[1];
    const infoRaw = openMatch[2] ?? '';
    if (!fenceToken) {
      i += 1;
      continue;
    }

    const fenceChar = fenceToken[0] as '`' | '~';
    // Per CommonMark, backtick info strings cannot contain backticks.
    if (fenceChar === '`' && infoRaw.includes('`')) {
      i += 1;
      continue;
    }

    const infoLang = (infoRaw.trim().split(/\s+/)[0] ?? '').toLowerCase();
    const startLine = i + 1;
    const bodyLines: string[] = [];

    let j = i + 1;
    while (j < lines.length) {
      const bodyLine = lines[j] ?? '';
      if (isClosingFence(bodyLine, fenceChar, fenceToken.length)) {
        break;
      }
      bodyLines.push(bodyLine);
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
  }

  return blocks;
}

/**
 * Returns true when a fenced block's info string indicates shell/CLI commands or is untagged.
 * Untagged blocks containing pasted `--help` headers (`Usage:`, `Available Commands`, `Flags:`)
 * are treated as pasted output and skipped.
 */
export function isShellBlock(block: FencedBlock): boolean {
  if (!SHELL_INFO_LANGS.has(block.infoLang)) return false;
  if (block.infoLang === '' && block.lines.some((line) => PASTED_HELP_LINE_RE.test(line))) {
    return false;
  }
  return true;
}

