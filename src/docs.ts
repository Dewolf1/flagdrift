import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { FlagDriftError } from './types.js';

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'dist-test']);
const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown']);

async function walkMarkdownFiles(dirPath: string, results: string[]): Promise<void> {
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
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      await walkMarkdownFiles(fullPath, results);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (MARKDOWN_EXTENSIONS.has(ext)) {
        results.push(fullPath);
      }
    }
  }
}

/**
 * Expands `--docs` entries (files and/or directories) into a sorted, unique
 * list of readable Markdown file paths.
 */
export async function resolveDocFiles(docArgs: string[]): Promise<string[]> {
  if (docArgs.length === 0) {
    throw new FlagDriftError('At least one --docs <path> argument is required.');
  }

  const found = new Set<string>();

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
      const nested: string[] = [];
      await walkMarkdownFiles(resolved, nested);
      for (const file of nested) {
        found.add(file);
      }
    } else if (stats.isFile()) {
      found.add(resolved);
    } else {
      throw new FlagDriftError(`Unsupported docs path type: "${rawArg}"`);
    }
  }

  const files = [...found].sort((a, b) => a.localeCompare(b));
  if (files.length === 0) {
    throw new FlagDriftError('No Markdown files found in the provided --docs paths.');
  }
  return files;
}

