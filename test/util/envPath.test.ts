import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { it, expect } from 'vitest';
import { envPath } from '../../src/util/envPath.js';

it('loads the Windows local token file only when the project has no .env', () => {
  const root = mkdtempSync(join(tmpdir(), 'moodle-env-'));
  try {
    const project = join(root, '.env');
    const app = join(root, 'local');
    const local = join(app, 'moodle-isep-mcp', '.env');
    expect(envPath(root, false, app)).toBe(project);
    expect(envPath(root, true, app)).toBe(local);
    mkdirSync(dirname(local), { recursive: true });
    writeFileSync(local, '');
    expect(envPath(root, false, app)).toBe(local);
    writeFileSync(project, '');
    expect(envPath(root, false, app)).toBe(project);
    expect(() => envPath(root, true, '')).toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
