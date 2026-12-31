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

describe('resolveDocFiles exclusions', () => {
  function writeDocs(root: string, names: string[]): string[] {
    return names.map((name) => {
      const file = path.join(root, name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, '# docs\n');
      return file;
    });
  }

  it('combines basenames, directories and path globs without excluding similarly named paths', async () => {
    const root = makeTempDir();
    const kept = writeDocs(root, ['README.md', 'docs/archive-new/guide.md', 'docs/releases/nested/v1.md']);
    writeDocs(root, ['CHANGELOG.md', 'docs/CHANGELOG.md', 'docs/archive/old.markdown',
      'docs/releases/v1.md', 'dist/ignored.md', 'node_modules/ignored.md']);

    const files = await resolveDocFiles([root], ['CHANGELOG.md', 'archive', 'docs/releases/*.md']);
    expect(files).toEqual(kept.sort((a, b) => a.localeCompare(b)));
  });

  it('matches ** at zero or more levels, ? within a name, and regex punctuation literally', async () => {
    const root = makeTempDir();
    const kept = writeDocs(root, ['releases/v10.md', 'releases/v2Xmd.md', 'docs/v1.md']);
    writeDocs(root, ['releases/v1.md', 'docs/older/releases/v2.md', 'docs/draft (a)+[1].md']);
    const files = await resolveDocFiles([root], ['**/releases/v?.md', 'draft (a)+[1].md']);
    expect(files).toEqual(kept.sort((a, b) => a.localeCompare(b)));
  });

  it('keeps overlapping inputs from reintroducing excluded documents', async () => {
    const root = makeTempDir();
    const [guide, old] = writeDocs(root, ['docs/guide.md', 'docs/archive/older/old.md']);
    const docs = path.join(root, 'docs');
    const files = await resolveDocFiles(
      [old!, path.join(docs, 'archive'), docs, root], ['.\\docs\\archive\\**'],
    );
    expect(files).toEqual([guide]);
  });

  it('skips an excluded directory alias without hiding the allowed path to its target', async () => {
    const root = makeTempDir();
    const [guide] = writeDocs(root, ['current/guide.md']);
    symlinkSync(path.join(root, 'current'), path.join(root, 'archive'), 'junction');
    const skipped: string[] = [];
    const files = await resolveDocFiles([root], ['archive/'], (file) => skipped.push(file));
    expect(files).toEqual([guide]);
    expect(skipped).toEqual([path.join(root, 'archive')]);
  });

  it('keeps literal files when an exclusion ends with a directory separator', async () => {
    const root = makeTempDir();
    const [guide, old] = writeDocs(root, ['guide.md', 'old.md']);
    const files = await resolveDocFiles([root], ['guide.md/', old!]);
    expect(files).toEqual([guide]);
  });

  it('distinguishes exclusion from missing and empty input', async () => {
    const root = makeTempDir();
    await expect(resolveDocFiles([root], ['*.md'])).rejects.toThrow(/No Markdown files found/);
    await expect(resolveDocFiles([path.join(root, 'missing.md')], ['*.md'])).rejects.toThrow(/not found/);
    const files = writeDocs(root, ['one.md', 'two.markdown']);
    await expect(resolveDocFiles(files, ['*.md', '*.markdown'])).rejects.toThrow(/--exclude/);
    await expect(resolveDocFiles(files, ['   '])).rejects.toThrow(/--exclude/);
  });
});
