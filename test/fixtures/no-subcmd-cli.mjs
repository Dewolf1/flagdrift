#!/usr/bin/env node
const args = process.argv.slice(2);

if (args.includes('--help')) {
  process.stdout.write(`Usage: singlecli [options] <input>

Options:
  -f, --format <fmt>  Output format
  -h, --help          Show help
`);
  process.exit(0);
}

// If invoked with a positional arg and without --help, prove it wasn't probed as a subcommand.
process.exit(0);

