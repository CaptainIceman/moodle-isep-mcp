import { databaseKey } from './keyring.js';

import { closeSync, existsSync, mkdirSync, openSync, readSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { createRequire } from 'node:module';
import type Database from '@signalapp/sqlcipher';

const load = createRequire(import.meta.url);
type Value = string | number | null;
function bind(args: Value[] | [Record<string, Value>]) {
  const first = args[0];
  if (typeof first === 'object' && first !== null) return first;
  return args as Value[];
}

// Keep the existing positional query API. Cache statements for the connection's lifetime.
function connect(path: string, key?: string) {
  const driver = load('@signalapp/sqlcipher') as typeof import('@signalapp/sqlcipher');
  const db: Database = new driver.Database(path, { cacheStatements: true });
  try {
    if (key !== undefined && !/^[a-f0-9]{64}$/.test(key)) throw new Error();
    if (key) db.exec(`PRAGMA key = "x'${key}'"`);
    if (!db.prepare('PRAGMA cipher_version').get()?.cipher_version) throw new Error();
    db.exec('PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=3000');
    db.prepare('SELECT count(*) FROM sqlite_schema').get();
  } catch {
    db.close();
    throw new Error(
      'Não foi possível abrir a base SQLCipher. Verifica a chave e a integridade do ficheiro.',
    );
  }
  return {
    exec: (sql: string) => db.exec(sql),
    close: () => db.close(),
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      return {
        get: (...args: Value[]) => stmt.get(args),
        all: (...args: Value[] | [Record<string, Value>]) => stmt.all(bind(args)),
        run: (...args: Value[]) => stmt.run(args),
      };
    },
  };
}
export type DatabaseSync = ReturnType<typeof connect>;

function header(path: string) {
  const fd = openSync(path, 'r');
  try {
    const bytes = Buffer.alloc(16);
    if (!readSync(fd, bytes, 0, 16, 0)) return 'empty';
    return bytes.toString('latin1') === 'SQLite format 3\0' ? 'plain' : 'cipher';
  } finally {
    closeSync(fd);
  }
}

export function openCipher(path: string, readOnly = false) {
  if (path === ':memory:') return connect(path);
  const initial = existsSync(path) ? header(path) : 'empty';
  if (initial === 'plain') throw new Error('Base SQLite sem cifragem. O ficheiro foi preservado.');
  if (readOnly) {
    const db = connect(path, databaseKey(path, false));
    db.exec('PRAGMA query_only=ON');
    return db;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (initial === 'cipher') return connect(path, databaseKey(path, false));
  const lock = path + '.init.lock';
  closeSync(openSync(lock, 'wx', 0o600));
  try {
    const kind = existsSync(path) ? header(path) : 'empty';
    if (kind === 'plain') throw new Error('Base SQLite sem cifragem.');
    const key = databaseKey(path, kind === 'empty');
    if (!existsSync(path)) closeSync(openSync(path, 'wx', 0o600));
    return connect(path, key);
  } finally {
    unlinkSync(lock);
  }
}
