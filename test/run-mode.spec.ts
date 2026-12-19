import { existsSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeDrift } from '../src/analyzer.js';
import { resolveCliSpec } from '../src/cli-spec.js';
import { createRunner } from '../src/runner.js';

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'flagdrift-runsec-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('--run mode safety', () => {
  it('never interprets shell metacharacters, isolates HOME/TMPDIR, and blocks unsafe env overrides', async () => {
    await withDir(async (dir) => {
      const cliPath = path.join(dir, 'echo-cli.mjs');
      const escapedFile = path.join(dir, 'escaped');
      await writeFile(
        cliPath,
        `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--help')) {
  process.stdout.write('Options:\\n  --msg <text>  Message\\n');
  process.exit(0);
}
if (process.env.HOME === process.cwd() && process.env.TMPDIR === process.cwd()) {
  writeFileSync('isolated.ok', 'yes');
}
if (process.env.SAFE_VAR !== 'hello world') {
  process.stderr.write('missing SAFE_VAR');
  process.exit(5);
}
process.exit(0);
`,
        'utf8',
      );
      await chmod(cliPath, 0o755);

      const readme = path.join(dir, 'README.md');
      await writeFile(
        readme,
        [
          '```bash',
          `SAFE_VAR="hello world" echo-cli.mjs --msg "$(touch ${escapedFile})"`,
          `SAFE_VAR="hello world" echo-cli.mjs --msg "\`touch ${escapedFile}\`"`,
          `NODE_OPTIONS="--require /nope.js" echo-cli.mjs --msg ok`,
          '```',
        ].join('\n'),
        'utf8',
      );

      const report = await analyzeDrift({
        cliSpec: resolveCliSpec(cliPath),
        docFiles: [readme],
        runExamples: true,
        runner: createRunner(2000),
        timeoutMs: 2000,
      });

      expect(existsSync(escapedFile)).toBe(false);
      expect(existsSync(path.join(dir, 'isolated.ok'))).toBe(false);
      expect(report.summary.failedExamples).toBe(1);
      const blocked = report.findings.find((f) => f.kind === 'example-failed');
      expect(blocked?.message).toMatch(/Blocked unsafe environment variable override.*NODE_OPTIONS/);
    });
  });

  it('kills hanging example processes on timeout and reports failure', async () => {
    await withDir(async (dir) => {
      const cliPath = path.join(dir, 'hang-cli.mjs');
      await writeFile(
        cliPath,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--help')) {
  process.stdout.write('Options:\\n  --wait  Hang\\n');
  process.exit(0);
}
setTimeout(() => {}, 10000);
`,
        'utf8',
      );
      await chmod(cliPath, 0o755);

      const readme = path.join(dir, 'README.md');
      await writeFile(readme, '```sh\nhang-cli.mjs --wait\n```\n', 'utf8');

      const start = Date.now();
      const report = await analyzeDrift({
        cliSpec: resolveCliSpec(cliPath),
        docFiles: [readme],
        runExamples: true,
        runner: createRunner(150),
        timeoutMs: 150,
      });
      expect(Date.now() - start).toBeLessThan(3000);
      expect(report.summary.failedExamples).toBe(1);
      expect(report.findings[0]?.details?.timedOut).toBe(true);
    });
  });
});

