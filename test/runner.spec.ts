import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { spawnWithTimeout, withTempDir } from '../src/runner.js';

describe('runner', () => {
  it('kills processes that exceed timeout', async () => {
    const start = Date.now();
    const result = await spawnWithTimeout(
      process.execPath,
      ['-e', 'setTimeout(() => console.log("late"), 10000)'],
      { timeoutMs: 150 },
    );
    const elapsed = Date.now() - start;

    expect(result.timedOut).toBe(true);
    expect(elapsed).toBeLessThan(3000);
  });

  it('cleans up temporary directory even when callback throws', async () => {
    let capturedDir = '';
    await expect(
      withTempDir(async (dir) => {
        capturedDir = dir;
        expect(existsSync(dir)).toBe(true);
        throw new Error('boom');
      }),
    ).rejects.toThrow(/boom/);
    expect(capturedDir).not.toBe('');
    expect(existsSync(capturedDir)).toBe(false);
  });
});

