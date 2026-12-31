import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { createDocExcluder } from './exclude.js';
import { FlagDriftError } from './types.js';

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'dist-test']);
const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown']);

async function walkMarkdownFiles(
  dirPath: string,
  results: Set<string>,
  visitedDirs: Set<string>,
  skip: (file: string, directory: boolean) => boolean,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch (error) {
    throw new FlagDriftError(
      `Failed to read docs directory "${dirPath}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    const target = entry.isSymbolicLink() ? await stat(fullPath).catch(() => undefined) : entry;
    if (!target) continue;

    if (target.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name) || skip(fullPath, true)) continue;
      let canonical: string;
      try {
        canonical = await realpath(fullPath);
      } catch {
        continue;
      }
      if (visitedDirs.has(canonical)) continue;
      visitedDirs.add(canonical);
      await walkMarkdownFiles(fullPath, results, visitedDirs, skip);
    } else if (target.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (MARKDOWN_EXTENSIONS.has(ext) && !skip(fullPath, false)) {
        results.add(fullPath);
      }
    }
  }
}

export async function resolveDocFiles(
  docArgs: string[],
  exclude: string[] = [],
  onExcluded?: (file: string) => void,
): Promise<string[]> {
  if (docArgs.length === 0) {
    throw new FlagDriftError('At least one --docs <path> argument is required.');
  }

  const found = new Set<string>();
  const excluded = new Set<string>();
  const matches = createDocExcluder(exclude, docArgs);
  function skip(file: string, directory: boolean): boolean {
    if (!matches(file, directory)) return false;
    excluded.add(file);
    return true;
  }

  for (const rawArg of docArgs) {
    const resolved = path.resolve(rawArg);
    let stats;
    try {
      stats = await stat(resolved);
    } catch (error) {
      throw new FlagDriftError(
        `Docs path not found: "${rawArg}" (${error instanceof Error ? error.message : String(error)})`,
      );
    }

    if (stats.isDirectory()) {
      if (skip(resolved, true)) continue;
      const visitedDirs = new Set<string>();
      try {
        visitedDirs.add(await realpath(resolved));
      } catch {
        visitedDirs.add(resolved);
      }
      await walkMarkdownFiles(resolved, found, visitedDirs, skip);
    } else if (stats.isFile()) {
      if (!skip(resolved, false)) found.add(resolved);
    } else {
      throw new FlagDriftError(`Unsupported docs path type: "${rawArg}"`);
    }
  }

  const files = [...found].sort((a, b) => a.localeCompare(b));
  if (files.length === 0) {
    if (excluded.size > 0) {
      throw new FlagDriftError('No Markdown files remain after applying --exclude patterns.');
    }
    throw new FlagDriftError('No Markdown files found in the provided --docs paths.');
  }
  if (onExcluded) [...excluded].sort((a, b) => a.localeCompare(b)).forEach(onExcluded);
  return files;
}
