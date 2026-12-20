import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveDocFiles } from '../src/docs.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'flagdrift-docs-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveDocFiles symlink handling', () => {
  it('follows symlinked Markdown files and symlinked subdirectories', async () => {
    const root = makeTempDir();
    const docsDir = path.join(root, 'docs');
    const externalDir = path.join(root, 'external');
    mkdirSync(docsDir);
    mkdirSync(externalDir);

    const realFile = path.join(root, 'real.md');
    const nestedFile = path.join(externalDir, 'guide.markdown');
    writeFileSync(realFile, '# real\n');
    writeFileSync(nestedFile, '# nested\n');

    symlinkSync(realFile, path.join(docsDir, 'linked.md'));
    symlinkSync(externalDir, path.join(docsDir, 'linked-dir'));

    const files = await resolveDocFiles([docsDir]);
    expect(files).toEqual(
      [path.join(docsDir, 'linked-dir', 'guide.markdown'), path.join(docsDir, 'linked.md')].sort((a, b) =>
        a.localeCompare(b),
      ),
    );
  });

  it('skips broken symlinks gracefully without crashing', async () => {
    const root = makeTempDir();
    const docsDir = path.join(root, 'docs');
    mkdirSync(docsDir);

    const validFile = path.join(docsDir, 'valid.md');
    writeFileSync(validFile, '# ok\n');
    symlinkSync(path.join(root, 'does-not-exist.md'), path.join(docsDir, 'broken.md'));

    const files = await resolveDocFiles([docsDir]);
    expect(files).toEqual([validFile]);
  });

  it('prevents infinite recursion on directory symlink cycles', async () => {
    const root = makeTempDir();
    const docsDir = path.join(root, 'docs');
    const subDir = path.join(docsDir, 'sub');
    mkdirSync(subDir, { recursive: true });

    const mdFile = path.join(subDir, 'page.md');
    writeFileSync(mdFile, '# cycle test\n');
    symlinkSync(docsDir, path.join(subDir, 'loop'));

    const files = await resolveDocFiles([docsDir]);
    expect(files).toEqual([mdFile]);
  });
});
