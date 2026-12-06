import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// npm publish runs prepublishOnly: a publish from a stale dist or with failing
// tests stops there (O3 W7). The repository is the public one of this package.
const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')) as {
  scripts?: Record<string, string>;
  repository?: { url?: string };
};

describe('package.json', () => {
  it('builds and tests before npm publish', () => {
    const steps = (pkg.scripts?.['prepublishOnly'] ?? '').split('&&').map((s) => s.trim());
    expect(steps).toEqual(['npm run typecheck', 'npm test', 'npm run build']);
  });

  it('names its public repository', () => {
    expect(pkg.repository?.url).toBe('git+https://github.com/purple-computer/purpleume-js-sdk.git');
  });
});
