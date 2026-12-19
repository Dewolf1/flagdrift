#!/usr/bin/env node
const args = process.argv.slice(2);

const ANSI_HELP = `\u001b[1mUsage:\u001b[0m altcli [command] [options]

\u001b[36mCommands:\u001b[0m
  altcli build, b [options]  Build artifacts

\u001b[36mOptions:\u001b[0m
  --name   Project name  [string]
  --dry    Dry run mode  [boolean]
  -h, --help  Show help  [boolean]
`;

const BUILD_HELP = `Usage: altcli build [options]

Options:
  --minify  Minify output  [boolean]
  -h, --help  Show help  [boolean]
`;

if (args[0] === 'build' || args[0] === 'b') {
  if (args.includes('--help')) {
    process.stderr.write(BUILD_HELP);
    process.exit(0);
  }
}

if (args.includes('--help')) {
  // Intentionally echoes root help to stderr with exit 0 even for unknown subcommands!
  process.stderr.write(ANSI_HELP);
  process.exit(0);
}

process.stdout.write('alt ok\n');

