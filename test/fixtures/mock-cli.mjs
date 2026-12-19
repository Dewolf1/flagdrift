#!/usr/bin/env node
import { existsSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);

const ROOT_HELP = `mockcli - sample CLI fixture

Usage: mockcli [options] <command> [command-options]

Options:
  -o, --output <file>   Write output file
  -v, --verbose         Enable verbose logging
  --[no-]color          Toggle colored output
  --config <path>       Path to config file
  -h, --help            Show help
  -V, --version         Show version

Commands:
  build                 Build the project
  check                 Validate the project
`;

const BUILD_HELP = `Usage: mockcli build [options]

Options:
  -w, --watch           Watch for changes
  --target <name>       Target platform (pass "fail" to exit 3)
  -h, --help            Show help
`;

const CHECK_HELP = `Usage: mockcli check [options]

Options:
  --strict              Enable strict validation
  -h, --help            Show help
`;

function getArgValue(flag) {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === flag && i + 1 < args.length) return args[i + 1];
    if (token.startsWith(`${flag}=`)) return token.slice(flag.length + 1);
  }
  return undefined;
}

const KNOWN_ROOT_FLAGS = new Set(['-o', '--output', '-v', '--verbose', '--color', '--no-color', '--config', '-h', '--help', '-V', '--version']);
const KNOWN_BUILD_FLAGS = new Set([...KNOWN_ROOT_FLAGS, '-w', '--watch', '--target']);
const KNOWN_CHECK_FLAGS = new Set([...KNOWN_ROOT_FLAGS, '--strict']);

function findUnknownFlag(tokens, allowed) {
  for (const tok of tokens) {
    if (tok === '--') break;
    if (!tok.startsWith('-') || tok === '-') continue;
    const flag = tok.includes('=') ? tok.slice(0, tok.indexOf('=')) : tok;
    if (!allowed.has(flag)) return flag;
  }
  return undefined;
}

if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
  process.stdout.write(ROOT_HELP);
  process.exit(0);
}

if (args[0] === 'build' && args.includes('--help')) {
  const unknown = findUnknownFlag(args.slice(1), KNOWN_BUILD_FLAGS);
  if (unknown) {
    process.stderr.write(`Unknown option: ${unknown}\n`);
    process.exit(2);
  }
  process.stdout.write(BUILD_HELP);
  process.exit(0);
}

if (args[0] === 'check' && args.includes('--help')) {
  const unknown = findUnknownFlag(args.slice(1), KNOWN_CHECK_FLAGS);
  if (unknown) {
    process.stderr.write(`Unknown option: ${unknown}\n`);
    process.exit(2);
  }
  process.stdout.write(CHECK_HELP);
  process.exit(0);
}

if (args.includes('--help') || args.includes('-h')) {
  const firstPositional = args.find((t) => !t.startsWith('-'));
  if (firstPositional && firstPositional !== 'build' && firstPositional !== 'check') {
    process.stderr.write(`Unknown command: ${firstPositional}\n`);
    process.exit(2);
  }
  const unknown = findUnknownFlag(args, KNOWN_ROOT_FLAGS);
  if (unknown) {
    process.stderr.write(`Unknown option: ${unknown}\n`);
    process.exit(2);
  }
  process.stdout.write(ROOT_HELP);
  process.exit(0);
}

// Non-help execution path (only ever reached when --run is enabled!).
const output = getArgValue('--output') ?? getArgValue('-o');
if (output) {
  writeFileSync(output, `greeting=${process.env.DEMO_GREETING ?? ''}\n`, 'utf8');
}

const target = getArgValue('--target');
if (target === 'fail') {
  process.stderr.write('simulated build failure\n');
  process.exit(3);
}

const config = getArgValue('--config');
if (args.includes('check') && config && !existsSync(config)) {
  process.stderr.write(`missing config file: ${config}\n`);
  process.exit(4);
}

process.stdout.write('ok\n');

