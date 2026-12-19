import { describe, expect, it } from 'vitest';
import { parseHelpOutput } from '../src/help-parser.js';

describe('parseHelpOutput', () => {
  it('parses aliases, --[no-]flag expansion, value-taking flags, meta flags, and subcommands', () => {
    const help = `
Usage: mytool [options] <command>

Options:
  -o, --output <file>   Write output file
  -v, --verbose         Verbose mode
  --[no-]color          Toggle color
  --port=PORT           Port number
  -h, --help            Show help
  -V, --version         Show version

Commands:
  build, b              Build project
  check                 Validate project
`;

    const parsed = parseHelpOutput(help, ['mytool']);
    expect(parsed.hasSubcommandSection).toBe(true);
    expect(parsed.subcommandMap.get('build')).toBe('build');
    expect(parsed.subcommandMap.get('b')).toBe('build');
    expect(parsed.subcommandMap.get('check')).toBe('check');

    const outputGroup = parsed.flagMap.get('-o');
    expect(outputGroup).toBeTruthy();
    expect(outputGroup?.canonical).toBe('--output');
    expect(outputGroup?.takesValue).toBe(true);
    expect(outputGroup?.isMeta).toBe(false);

    const verboseGroup = parsed.flagMap.get('-v');
    expect(verboseGroup).toBeTruthy();
    expect(verboseGroup?.takesValue).toBe(false);
    expect(verboseGroup?.isMeta).toBe(false);

    expect(parsed.flagMap.get('--color')).toBe(parsed.flagMap.get('--no-color'));
    expect(parsed.flagMap.get('--port')?.takesValue).toBe(true);
    expect(parsed.flagMap.get('--help')?.isMeta).toBe(true);
    expect(parsed.flagMap.get('--version')?.isMeta).toBe(true);
  });

  it('parses ANSI-colored yargs-style output with [string] and [boolean] tags', () => {
    const help = `\u001b[1mUsage:\u001b[0m altcli [cmd]

Commands:
  altcli build, b [options]  Build artifacts

Options:
  --name   Project name  [string]
  --dry    Dry run mode  [boolean]
  -h, --help  Show help  [boolean]
`;

    const parsed = parseHelpOutput(help, ['altcli']);
    expect(parsed.subcommandMap.get('build')).toBe('build');
    expect(parsed.subcommandMap.get('b')).toBe('build');
    expect(parsed.flagMap.get('--name')?.takesValue).toBe(true);
    expect(parsed.flagMap.get('--dry')?.takesValue).toBe(false);
    expect(parsed.flagMap.get('--help')?.isMeta).toBe(true);
  });

  it('detects title-case optionator value types like String, Object, Array, and Int', () => {
    const help = `Options:
  --parser String          Specify the parser
  --rule Object            Specify rules
  --fix-type Array         Types of fixes
  --max-warnings Int       Max warnings
  --concurrency Int|String Thread count
  --fix                    Auto fix
`;

    const parsed = parseHelpOutput(help, ['eslint']);
    expect(parsed.flagMap.get('--parser')?.takesValue).toBe(true);
    expect(parsed.flagMap.get('--rule')?.takesValue).toBe(true);
    expect(parsed.flagMap.get('--fix-type')?.takesValue).toBe(true);
    expect(parsed.flagMap.get('--max-warnings')?.takesValue).toBe(true);
    expect(parsed.flagMap.get('--concurrency')?.takesValue).toBe(true);
    expect(parsed.flagMap.get('--fix')?.takesValue).toBe(false);
  });

  it('registers --no- negations explicitly cited in option descriptions (same line and wrapped)', () => {
    const help = `Options:
  --isolate               Run in isolation. To disable isolation, use --no-isolate (default: true)
  --fileParallelism       Run files in parallel. Use --no-file-parallelism to disable
  -E, --encoding=ENCODING
      Specify encoding. Reverted to auto mode via the --no-encoding flag.
`;

    const parsed = parseHelpOutput(help, ['tool']);
    expect(parsed.flagMap.get('--no-isolate')).toBe(parsed.flagMap.get('--isolate'));
    expect(parsed.flagMap.get('--no-file-parallelism')).toBe(parsed.flagMap.get('--fileParallelism'));
    expect(parsed.flagMap.get('--no-encoding')).toBe(parsed.flagMap.get('--encoding'));
  });

  it('detects catch-all variadic positional entries in Commands sections', () => {
    const help = `Commands:
  run [...filters]
  [...filters]
`;

    const parsed = parseHelpOutput(help, ['vitest']);
    expect(parsed.hasCatchAllPositional).toBe(true);
    expect(parsed.subcommandMap.get('run')).toBe('run');
  });

  it('discovers prose-referenced subcommands when no Commands section exists', () => {
    const help = `Usage: bat [OPTIONS] [FILE]...
       bat <COMMAND>

Options:
  -A, --show-all  Show non-printable chars

You can use 'bat cache' to customize syntaxes and themes. See 'bat cache --help'
for more information
`;

    const parsed = parseHelpOutput(help, ['bat']);
    expect(parsed.hasSubcommandSection).toBe(true);
    expect(parsed.subcommandMap.get('cache')).toBe('cache');
    expect(parsed.hasCatchAllPositional).toBe(true);
    expect(parsed.delegatesCommand).toBe(false);
  });

  it('marks subcommand help with [COMMAND] placeholder and no Commands section as delegating', () => {
    const help = `Run a command or script

Usage: uv run [OPTIONS] [COMMAND]

Options:
      --with <WITH>  Include package
  -v, --verbose      Verbose output
`;

    const parsed = parseHelpOutput(help, ['uv']);
    expect(parsed.hasSubcommandSection).toBe(false);
    expect(parsed.delegatesCommand).toBe(true);
  });

  it('ignores prose bullets inside option descriptions (fd --help regression)', () => {
    const help = `Options:
  -i, --ignore-case
          Perform a case-insensitive search.

  -x, --exec <cmd>...
          Execute a command for each search result in parallel.
            - find *.h and *.cpp files and run "clang-format -i .." for each of
              them
            - convert all *.jpg files to *.png files

  -d, --max-depth <depth>
          Limit the directory traversal to a given depth.
`;

    const parsed = parseHelpOutput(help, ['fd']);
    expect(parsed.flagMap.get('-i')?.canonical).toBe('--ignore-case');
    expect(parsed.flagMap.get('-i')?.takesValue).toBe(false);
    expect(parsed.flagMap.get('-x')?.takesValue).toBe(true);
    expect(parsed.flagMap.get('-d')?.takesValue).toBe(true);
  });
});

