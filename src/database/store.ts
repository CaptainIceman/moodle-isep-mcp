import { mkdirSync, openSync, closeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { redact } from '../util/redact.js';
import { schema } from './schema.js';

export const sources = [
  'courses',
  'assignments',
  'quizzes',
  'grades',
  'materials',
  'forums',
  'discussions',
] as const;
export type Source = (typeof sources)[number];
export type Row = Record<string, string | number | null>;
export type Status = 'success' | 'partial' | 'error';
export const supported = () => !!process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
export function accountPath(site: string, user: number, dir = process.env.MOODLE_SQLITE_DIR) {
  const base =
    process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(
    dir || join(base, 'moodle-isep-mcp', 'databases'),
    encodeURIComponent(new URL(site).host) + '_' + user + '.sqlite',
  );
}
export function openDatabase(path: string) {
  const driver = process.getBuiltinModule?.('node:sqlite');
  if (!driver) throw new Error('SQLite indisponível. Usa Node.js 22.13+ ou 24.');
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, 'a', 0o600));
  }
  const db = new driver.DatabaseSync(path);
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; BEGIN IMMEDIATE');
    const version = db.prepare('PRAGMA user_version').get()?.user_version;
    const app = db.prepare('PRAGMA application_id').get()?.application_id;
    if (version === 0 && app === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get())
      db.exec(schema);
    else if (version !== 1 || app !== 1296257106) throw new Error('Base de dados incompatível.');
    db.exec('COMMIT');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function mark(
  db: DatabaseSync,
  source: Source | 'full',
  course: number | null,
  status: Status,
  date: string,
) {
  db.prepare(
    `INSERT INTO sync_status(course_id,source,last_attempt,last_success,status,error_message)
 VALUES(?,?,?,?,?,?) ON CONFLICT DO UPDATE SET last_attempt=excluded.last_attempt,
 last_success=coalesce(excluded.last_success,sync_status.last_success),status=excluded.status,error_message=excluded.error_message`,
  ).run(
    course,
    source,
    date,
    status === 'success' ? date : null,
    status,
    status === 'success' ? null : status === 'partial' ? 'Dados incompletos' : 'Falha na recolha',
  );
}

// Identifiers come exclusively from internal row builders. Moodle values are bound.
export function reconcile(
  db: DatabaseSync,
  source: Source,
  course: number | null,
  rows: Row[],
  date: string,
  partial = false,
) {
  if (!sources.includes(source) || (source === 'courses') !== (course === null))
    throw new Error('Invalid sync scope');
  const key = source === 'materials' ? 'file_key' : 'id';
  const scope =
    source === 'courses'
      ? '1'
      : source === 'discussions'
        ? 'forum_id IN (SELECT id FROM forums WHERE course_id=?)'
        : 'course_id=?';
  const clean = (v: Row[string]) =>
    typeof v === 'string' ? redact(v.replace(/https?:\/\/[^\s<>"']+/gi, '[link]')) : v;
  const seen = new Set(rows.map((r) => clean(r[key] ?? null)));
  if (seen.has(null) || seen.size !== rows.length) throw new Error('Identificadores inválidos');
  db.exec('BEGIN IMMEDIATE');
  let changes = 0;
  try {
    for (const row of rows) {
      const fields = Object.keys(row);
      if (fields.some((f) => !/^\w+$/.test(f))) throw new Error('Coluna inválida');
      const updated = fields.filter((f) => f !== key).concat('removed_at');
      const result = db
        .prepare(
          `INSERT INTO ${source} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})
 ON CONFLICT(${key}) DO UPDATE SET ${updated.map((f) => f + '=excluded.' + f).join(',')}
 WHERE ${updated.map((f) => f + ' IS NOT excluded.' + f).join(' OR ')}`,
        )
        .run(...Object.values(row).map(clean));
      changes += Number(result.changes);
    }
    if (!partial) {
      const existing = db
        .prepare(`SELECT ${key} AS k FROM ${source} WHERE removed_at IS NULL AND ${scope}`)
        .all(...(course === null ? [] : [course]));
      const remove = db.prepare(`UPDATE ${source} SET removed_at=? WHERE ${key}=?`);
      for (const { k } of existing)
        if ((typeof k === 'string' || typeof k === 'number') && !seen.has(k)) {
          remove.run(date, k);
          changes++;
        }
    }
    mark(db, source, course, partial ? 'partial' : 'success', date);
    db.exec('COMMIT');
    return changes;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
