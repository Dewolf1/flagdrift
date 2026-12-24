import { describe, expect, it } from 'vitest';
import { extractFencedBlocks, isShellBlock } from '../src/markdown.js';

describe('extractFencedBlocks', () => {
  it('extracts backtick and tilde fences with exact line numbers and ignores prose', () => {
    const md = [
      '# Title',
      'Prose mentioning `--ghost` and inline `--inline-flag` must be ignored.',
      '',
      '```bash',
      'mytool --verbose',
      '```',
      '',
      '~~~console',
      '$ mytool build',
      '~~~',
      '',
      '```json',
      '{ "flag": "--not-shell" }',
      '```',
    ].join('\n');

    const blocks = extractFencedBlocks('README.md', md);
    expect(blocks).toHaveLength(3);

    expect(blocks[0]?.infoLang).toBe('bash');
    expect(blocks[0]?.startLine).toBe(4);
    expect(blocks[0]?.endLine).toBe(6);
    expect(blocks[0]?.lines).toEqual(['mytool --verbose']);
    expect(isShellBlock(blocks[0]!)).toBe(true);

    expect(blocks[1]?.infoLang).toBe('console');
    expect(blocks[1]?.startLine).toBe(8);
    expect(blocks[1]?.lines).toEqual(['$ mytool build']);
    expect(isShellBlock(blocks[1]!)).toBe(true);

    expect(blocks[2]?.infoLang).toBe('json');
    expect(isShellBlock(blocks[2]!)).toBe(false);
  });

  it('handles longer closing fences, info attributes, and unclosed fences at EOF', () => {
    const md = [
      '````sh title="demo"',
      '```not-a-close',
      'mytool --ok',
      '````',
      '',
      '```',
      'mytool --at-eof',
    ].join('\n');

    const blocks = extractFencedBlocks('guide.md', md);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]?.infoLang).toBe('sh');
    expect(blocks[0]?.lines).toEqual(['```not-a-close', 'mytool --ok']);
    expect(blocks[1]?.infoLang).toBe('');
    expect(blocks[1]?.lines).toEqual(['mytool --at-eof']);
  });

  it('skips untagged fenced blocks containing pasted Usage:/Available Commands/Flags: help output', () => {
    const md = [
      '```',
      'vultr-cli is a command line interface for the Vultr API',
      '',
      'Usage:',
      '  vultr-cli [command]',
      '',
      'Available Commands:',
      '  account   Commands related to account information',
      '```',
      '',
      '```',
      'vultr-cli account info',
      '```',
    ].join('\n');

    const blocks = extractFencedBlocks('README.md', md);
    expect(blocks).toHaveLength(2);
    expect(isShellBlock(blocks[0]!)).toBe(false);
    expect(isShellBlock(blocks[1]!)).toBe(true);
  });
  it('extracts backtick and tilde fences indented inside list items with stripped indentation', () => {
    const md = [
      '1. Step one',
      '    ```sh',
      '    mytool --bogus',
      '      --nested-arg',
      '    ```',
      '',
      '- Outer',
      '  - Inner',
      '      ~~~bash',
      '      mytool --ok',
      '      ~~~',
    ].join('\n');

    const blocks = extractFencedBlocks('README.md', md);
    expect(blocks).toHaveLength(2);

    expect(blocks[0]?.infoLang).toBe('sh');
    expect(blocks[0]?.startLine).toBe(2);
    expect(blocks[0]?.endLine).toBe(5);
    expect(blocks[0]?.lines).toEqual(['mytool --bogus', '  --nested-arg']);

    expect(blocks[1]?.infoLang).toBe('bash');
    expect(blocks[1]?.startLine).toBe(9);
    expect(blocks[1]?.endLine).toBe(11);
    expect(blocks[1]?.lines).toEqual(['mytool --ok']);
  });

  it('extracts fenced blocks inside single and nested blockquotes with accurate line numbers', () => {
    const md = [
      '> Note:',
      '> ```sh',
      '> mytool --quoted',
      '> ```',
      '',
      '> > ~~~console',
      '> > $ mytool --deep',
      '> > ~~~',
    ].join('\n');

    const blocks = extractFencedBlocks('guide.md', md);
    expect(blocks).toHaveLength(2);

    expect(blocks[0]?.infoLang).toBe('sh');
    expect(blocks[0]?.startLine).toBe(2);
    expect(blocks[0]?.endLine).toBe(4);
    expect(blocks[0]?.lines).toEqual(['mytool --quoted']);

    expect(blocks[1]?.infoLang).toBe('console');
    expect(blocks[1]?.startLine).toBe(6);
    expect(blocks[1]?.endLine).toBe(8);
    expect(blocks[1]?.lines).toEqual(['$ mytool --deep']);
  });

  it('does not treat standalone 4-space indented code blocks outside lists as fenced blocks', () => {
    const md = [
      'Regular paragraph.',
      '',
      '    ```sh',
      '    mytool --indented-code-block',
      '    ```',
    ].join('\n');

    expect(extractFencedBlocks('README.md', md)).toEqual([]);
  });
});
