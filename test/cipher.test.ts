import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../src/database/store.js';
import { downloadDatabase } from '../src/database/downloads.js';
import { databaseKey } from '../src/database/keyring.js';
vi.mock('../src/database/keyring.js', () => ({ databaseKey: vi.fn() }));

describe.skipIf(!process.getBuiltinModule?.('node:sqlite'))('SQLCipher storage', () => {
  let dir: string, path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mcp-cipher-'));
    path = join(dir, 'private.sqlite');
    vi.mocked(databaseKey).mockReset().mockReturnValue(randomBytes(32).toString('hex'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  it('encrypts the header and data, reopens with the key and rejects wrong or missing credentials', () => {
    const db = openDatabase(path);
    db.exec("INSERT INTO preferences VALUES('test','private academic data')");
    db.close();
    const bytes = readFileSync(path);
    expect(bytes.includes('SQLite format 3')).toBe(false);
    expect(bytes.includes('private academic data')).toBe(false);
    const plain = new (process.getBuiltinModule('node:sqlite')!.DatabaseSync)(path, {
      readOnly: true,
    });
    try {
      expect(() => plain.prepare('SELECT * FROM preferences').all()).toThrow();
    } finally {
      plain.close();
    }
    vi.mocked(databaseKey).mockReturnValueOnce(randomBytes(32).toString('hex'));
    expect(() => openDatabase(path)).toThrow(/SQLCipher/);
    expect(databaseKey).toHaveBeenLastCalledWith(path, false);
    vi.mocked(databaseKey).mockImplementationOnce(() => {
      throw new Error('locked');
    });
    expect(() => downloadDatabase(path, true)).toThrow('locked');
    expect(readFileSync(path)).toEqual(bytes);
    const reader = downloadDatabase(path, true)!;
    try {
      expect(reader.prepare('SELECT value FROM preferences').get()?.value).toBe(
        'private academic data',
      );
      expect(() => reader.exec('DELETE FROM preferences')).toThrow();
    } finally {
      reader.close();
    }
  });
  it('never creates a plaintext fallback when the keyring is unavailable', () => {
    vi.mocked(databaseKey).mockImplementationOnce(() => {
      throw new Error('locked');
    });
    expect(() => openDatabase(path)).toThrow('locked');
    expect(existsSync(path)).toBe(false);
    expect(existsSync(path + '.init.lock')).toBe(false);
  });
  it('preserves unrelated SQLite files', () => {
    const db = new (process.getBuiltinModule('node:sqlite')!.DatabaseSync)(path);
    db.exec('CREATE TABLE other(id INTEGER)');
    db.close();
    const original = readFileSync(path);
    expect(() => openDatabase(path)).toThrow();
    expect(readFileSync(path)).toEqual(original);
  });
});
