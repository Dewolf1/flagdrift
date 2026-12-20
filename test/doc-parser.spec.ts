import { describe, expect, it } from 'vitest';
import { extractCliCommands, isSubcommandCandidate, parseFlagToken } from '../src/doc-parser.js';
import { extractFencedBlocks } from '../src/markdown.js';
import type { CliSpec } from '../src/types.js';

const spec: CliSpec = {
  raw: './bin/mytool',
  executable: '/repo/bin/mytool',
  baseArgs: [],
  pathDir: '/repo/bin',
  aliasSequences: [['./bin/mytool'], ['bin/mytool'], ['mytool']],
};

describe('extractCliCommands', () => {
  it('handles line continuations, prompts, transcript output lines, and chained segments', () => {
    const md = [
      '```bash',
      '# Comment referencing mytool --ignored',
      'mytool build \\',
      '  --watch \\',
      '  --target linux # trailing comment --also-ignored',
      'npm install && CI=1 ./bin/mytool --verbose | grep ok',
      '```',
      '',
      '```console',
      '$ mytool --output out.txt',
      'Usage: mytool --not-a-command',
      '$ mytool check --strict',
      '```',
      '',
      '```ts',
      'mytool --wrong-lang',
      '```',
    ].join('\n');

    const blocks = extractFencedBlocks('README.md', md);
    const cmds = extractCliCommands(blocks, spec);

    expect(cmds).toHaveLength(4);
    expect(cmds[0]?.line).toBe(3);
    expect(cmds[0]?.tokens).toEqual(['mytool', 'build', '--watch', '--target', 'linux']);
    expect(cmds[1]?.line).toBe(6);
    expect(cmds[1]?.tokens).toEqual(['CI=1', './bin/mytool', '--verbose']);
    expect(cmds[1]?.matchedPrefixLength).toBe(2);
    expect(cmds[2]?.line).toBe(10);
    expect(cmds[2]?.tokens).toEqual(['mytool', '--output', 'out.txt']);
    expect(cmds[3]?.line).toBe(12);
    expect(cmds[3]?.tokens).toEqual(['mytool', 'check', '--strict']);
  });

  it('matches runner prefixes like npx, pnpm exec, uv run, and python -m', () => {
    const md = [
      '```bash',
      'npx mytool --verbose',
      'CI=1 npx --yes mytool --output out.txt',
      'python -m mytool check',
      'python3 -m mytool build',
      'pnpm exec mytool --no-color',
      '```',
    ].join('\n');

    const blocks = extractFencedBlocks('README.md', md);
    const cmds = extractCliCommands(blocks, spec);
    expect(cmds).toHaveLength(5);
    expect(cmds[0]?.tokens.slice(cmds[0].matchedPrefixLength)).toEqual(['--verbose']);
    expect(cmds[1]?.tokens.slice(cmds[1].matchedPrefixLength)).toEqual(['--output', 'out.txt']);
    expect(cmds[2]?.tokens.slice(cmds[2].matchedPrefixLength)).toEqual(['check']);
    expect(cmds[3]?.tokens.slice(cmds[3].matchedPrefixLength)).toEqual(['build']);
    expect(cmds[4]?.tokens.slice(cmds[4].matchedPrefixLength)).toEqual(['--no-color']);
  });

  it('skips intentionally invalid example lines marked with cross-mark comments', () => {
    const md = [
      '```bash',
      'mytool foo:10 # ❌ partial name won\'t work',
      'mytool --bad-example # ✗ invalid',
      'mytool --verbose # ✅ valid',
      '```',
    ].join('\n');

    const blocks = extractFencedBlocks('README.md', md);
    const cmds = extractCliCommands(blocks, spec);
    expect(cmds).toHaveLength(1);
    expect(cmds[0]?.tokens).toEqual(['mytool', '--verbose']);
  });

  it('strips unquoted shell redirections while preserving quoted < / > and placeholders', () => {
    const md = [
      '```sh',
      'mytool --help > out.txt',
      'mytool build >> build.log 2>&1',
      'mytool check < input.txt 2> err.log',
      'mytool --msg "a > b" --filter \'x < y\' --out <file>',
      'mytool --verbose >"quoted file.txt" --strict',
      'mytool run &> all.log',
      '```',
    ].join('\n');

    const blocks = extractFencedBlocks('README.md', md);
    const cmds = extractCliCommands(blocks, spec);

    expect(cmds).toHaveLength(6);
    expect(cmds[0]?.tokens).toEqual(['mytool', '--help']);
    expect(cmds[1]?.tokens).toEqual(['mytool', 'build']);
    expect(cmds[2]?.tokens).toEqual(['mytool', 'check']);
    expect(cmds[3]?.tokens).toEqual(['mytool', '--msg', 'a > b', '--filter', 'x < y', '--out', '<file>']);
    expect(cmds[4]?.tokens).toEqual(['mytool', '--verbose', '--strict']);
    expect(cmds[5]?.tokens).toEqual(['mytool', 'run']);
  });
});

describe('token classifiers', () => {
  it('classifies long flags, short tokens, terminator, and negative numbers', () => {
    expect(parseFlagToken('--output=out.txt')).toEqual({
      kind: 'long',
      flag: '--output',
      hasInlineValue: true,
    });
    expect(parseFlagToken('--verbose')).toEqual({
      kind: 'long',
      flag: '--verbose',
      hasInlineValue: false,
    });
    expect(parseFlagToken('-vo')).toEqual({
      kind: 'short',
      raw: '-vo',
      hasInlineValue: false,
    });
    expect(parseFlagToken('--')).toBeNull();
    expect(parseFlagToken('-')).toBeNull();
    expect(parseFlagToken('-1')).toBeNull();
    expect(parseFlagToken('-3.14')).toBeNull();
  });

  it('distinguishes subcommand candidates from paths, placeholders, and numbers', () => {
    expect(isSubcommandCandidate('build')).toBe(true);
    expect(isSubcommandCandidate('db:migrate')).toBe(true);
    expect(isSubcommandCandidate('./src/index.ts')).toBe(false);
    expect(isSubcommandCandidate('README.md')).toBe(false);
    expect(isSubcommandCandidate('<command>')).toBe(false);
    expect(isSubcommandCandidate('[options]')).toBe(false);
    expect(isSubcommandCandidate('123')).toBe(false);
    expect(isSubcommandCandidate('https://example.com')).toBe(false);
  });
});

