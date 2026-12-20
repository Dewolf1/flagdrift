import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('action.yml docs input parsing', () => {
  it('preserves spaces within a path while splitting multi-line docs input on newlines', () => {
    const actionYml = readFileSync(path.resolve('action.yml'), 'utf8');
    const loopMatch = actionYml.match(/while IFS= read -r line[\s\S]*?done <<< "\$INPUT_DOCS"/);
    expect(loopMatch).not.toBeNull();

    const script = [
      'set -euo pipefail',
      'args=()',
      loopMatch![0],
      'printf "%s\n" "${args[@]}"',
    ].join('\n');

    const output = execFileSync('bash', ['-c', script], {
      env: {
        ...process.env,
        INPUT_DOCS: '  README.md  \n\ndocs/getting started.md\r\n  docs/my guide/intro.md  ',
      },
      encoding: 'utf8',
    });

    expect(output.trim().split('\n')).toEqual([
      '--docs',
      'README.md',
      '--docs',
      'docs/getting started.md',
      '--docs',
      'docs/my guide/intro.md',
    ]);
  });
});
