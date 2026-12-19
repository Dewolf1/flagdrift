import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_IGNORE_FILE = '.flagdriftignore';

/**
 * Parses `.flagdriftignore` file contents: one flag per line, ignoring empty
 * lines and `#` comments (full-line or inline after whitespace).
 */
export function parseIgnoreFileContent(content: string): string[] {
  const entries: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const withoutComment = rawLine.replace(/(?:^|\s+)#.*$/, '').trim();
    if (withoutComment.length === 0) continue;
    entries.push(withoutComment);
  }
  return entries;
}

/**
 * Loads ignored flags from `.flagdriftignore` in `cwd` (if present) merged with
 * any flags passed via `--ignore-flag`.
 */
export async function loadIgnoredFlags(
  cliIgnoreFlags: string[],
  cwd: string = process.cwd(),
  ignoreFilePath?: string,
): Promise<Set<string>> {
  const ignored = new Set<string>();
  for (const flag of cliIgnoreFlags) {
    const trimmed = flag.trim();
    if (trimmed.length > 0) {
      ignored.add(trimmed);
    }
  }

  const candidate = ignoreFilePath ?? path.join(cwd, DEFAULT_IGNORE_FILE);
  if (existsSync(candidate)) {
    const content = await readFile(candidate, 'utf8');
    for (const entry of parseIgnoreFileContent(content)) {
      ignored.add(entry);
    }
  }

  return ignored;
}

