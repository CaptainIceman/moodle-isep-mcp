import { it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { persistToken } from '../scripts/get-token.js';
import { saveToken, readToken } from '../src/util/tokenStore.js';
import { loadStoredConfig } from '../src/config.js';
vi.mock('../src/util/tokenStore.js', () => ({ saveToken: vi.fn(), readToken: vi.fn() }));

it('removes the token only after successful storage and never falls back to the environment', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-token-'));
  const path = join(dir, '.env');
  const url = 'https://moodle.example.test';
  const token = 'fictionalToken123';
  const initial =
    'MOODLE_URL=' + url + '\r\nMOODLE_TOKEN=' + token + '\r\nMOODLE_CACHE_TTL_S=2\r\n';
  try {
    writeFileSync(path, initial);
    vi.mocked(saveToken).mockImplementationOnce(() => {
      throw new Error('locked');
    });
    expect(() => persistToken(path, initial, url, token)).toThrow('locked');
    expect(readFileSync(path, 'utf8')).toBe(initial);
    expect(readdirSync(dir)).toEqual(['.env']);
    persistToken(path, initial, url, token);
    expect(saveToken).toHaveBeenCalledWith(path, url, token);
    expect(readFileSync(path, 'utf8')).toBe(initial.replace('MOODLE_TOKEN=' + token + '\r\n', ''));
    vi.stubEnv('MOODLE_URL', url);
    vi.stubEnv('MOODLE_TOKEN', 'ignored');
    vi.mocked(readToken).mockReturnValueOnce(null).mockReturnValueOnce(token);
    expect(() => loadStoredConfig(path)).toThrow(/get-token/);
    expect(loadStoredConfig(path).token).toBe(token);
    expect(readToken).toHaveBeenCalledWith(path, url);
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
