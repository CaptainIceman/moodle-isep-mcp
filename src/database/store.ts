import { z } from 'zod';
import { lisbonParts } from '../util/dates.js';
import type { CourseSummary } from '../moodle/courses.js';
import { openCipher } from './cipher.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from './cipher.js';
import { redact } from '../util/redact.js';
import { documentSchema, schema, searchSchema } from './schema.js';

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
export function activityType(source: Source) {
  return source === 'assignments' ? 'assignment' : source === 'quizzes' ? 'quiz' : null;
}
export type Row = Record<string, string | number | null>;
export type Status = 'success' | 'partial' | 'error';
export function accountPath(site: string, user: number, dir = process.env.MOODLE_SQLITE_DIR) {
  const base =
    process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(
    dir || join(base, 'moodle-isep-mcp', 'databases'),
    encodeURIComponent(new URL(site).host) + '_' + user + '.sqlite',
  );
}
export function openDatabase(path: string) {
  const db = openCipher(path);
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; BEGIN IMMEDIATE');
    const version = db.prepare('PRAGMA user_version').get()?.user_version;
    const app = db.prepare('PRAGMA application_id').get()?.application_id;
    if (version === 0 && app === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get())
      db.exec(schema);
    else {
      if (app !== 1296257106 || ![7, 8, 9].includes(Number(version)))
        throw new Error('Base de dados incompatível.');
      if (version === 7) db.exec(documentSchema);
      if (version === 7 || version === 8) db.exec(searchSchema);
    }
    db.exec('COMMIT');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function courseFilter(db: DatabaseSync | undefined, now: Date) {
  const read = (key: string) =>
    JSON.parse(
      String(db?.prepare('SELECT value FROM preferences WHERE key=?').get(key)?.value ?? '[]'),
    ) as unknown;
  const ids = z.array(z.number().int().positive());
  const excluded = new Set(ids.parse(read('excluded_courses')));
  const included = new Set(ids.parse(read('included_courses')));
  const years = new Set(z.array(z.string()).parse(read('included_academic_years')));
  const { year, month } = lisbonParts(now);
  const start = month >= 9 ? year : year - 1;
  return (course: CourseSummary) => {
    if (excluded.has(course.id)) return false;
    if (included.has(course.id)) return true;
    const match = /\b(20\d{2})\s*[/–-]\s*(20\d{2}|\d{2})\b/.exec(
      course.fullname + ' ' + course.shortname,
    );
    if (!match) return true;
    const first = Number(match[1]);
    if (Number(match[2]) % 100 !== (first + 1) % 100) return true;
    return first === start || (first < start && years.has(first + '/' + (first + 1)));
  };
}

export function mark(
  db: DatabaseSync,
  source: Source | 'full',
  course: number | null,
  status: Status,
  date: string,
  started = performance.now(),
  changes = 0,
) {
  db.prepare(
    `INSERT INTO sync_status(course_id,source,last_attempt,last_success,status,error_message,duration_ms,changes_count)
 VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET last_attempt=excluded.last_attempt,
 last_success=coalesce(excluded.last_success,sync_status.last_success),status=excluded.status,error_message=excluded.error_message,duration_ms=excluded.duration_ms,changes_count=excluded.changes_count`,
  ).run(
    course,
    source,
    date,
    status === 'success' ? date : null,
    status,
    status === 'success' ? null : status === 'partial' ? 'Dados incompletos' : 'Falha na recolha',
    Math.round(performance.now() - started),
    changes,
  );
}

// Identifiers come exclusively from internal row builders. Moodle values are bound.
export function reconcile(
  db: DatabaseSync,
  source: Source,
  course: number | null,
  rows: Row[],
  date: string,
  partial: boolean | 'restricted' = false,
  started = performance.now(),
  ignoredCourseIds?: ReadonlySet<number>,
) {
  if (!sources.includes(source) || (source === 'courses') !== (course === null))
    throw new Error('Invalid sync scope');
  const type = activityType(source);
  const table = type ? 'activities' : source;
  const key = type ? 'moodle_id' : source === 'materials' ? 'file_key' : 'id';
  const conflict = type ? 'course_id,type,moodle_id' : key;
  const params = course === null ? [] : type ? [course, type] : [course];
  const scope = type
    ? 'course_id=? AND type=?'
    : source === 'courses'
      ? '1'
      : source === 'grades'
        ? 'activity_id IN (SELECT id FROM activities WHERE course_id=?)'
        : source === 'discussions'
          ? 'forum_id IN (SELECT id FROM forums WHERE course_id=?)'
          : 'course_id=?';
  const clean = (v: Row[string]) =>
    typeof v === 'string' ? redact(v.replace(/https?:\/\/[^\s<>"']+/gi, '[link]')) : v;
  const seen = new Set(rows.map((r) => clean(r[key] ?? null)));
  if (seen.has(null) || seen.size !== rows.length) throw new Error('Identificadores inválidos');
  // Skipping a course by preference is not a removal on Moodle.
  if (source === 'courses' && ignoredCourseIds) {
    for (const id of ignoredCourseIds) seen.add(id);
  }
  db.exec('BEGIN IMMEDIATE');
  let changes = 0;
  try {
    for (const input of rows) {
      const row: Row = type ? { ...input, course_id: course, type } : { ...input };
      if (source === 'grades') {
        if (row.activity_id === null) {
          const item = [course, row.id ?? null, row.name ?? null];
          const result = db
            .prepare(
              `INSERT INTO activities(course_id,type,moodle_id,name) VALUES(?,'manual',?,?)
 ON CONFLICT(course_id,type,moodle_id) DO UPDATE SET name=excluded.name,removed_at=NULL
 WHERE name IS NOT excluded.name OR removed_at IS NOT NULL`,
            )
            .run(...item.map(clean));
          changes += Number(result.changes);
          const id = db
            .prepare(
              "SELECT id FROM activities WHERE course_id=? AND type='manual' AND moodle_id=?",
            )
            .get(course, row.id ?? null)?.id;
          if (typeof id !== 'number') throw new Error('Invalid grade item');
          row.activity_id = id;
        }
        const activity = db
          .prepare('SELECT name FROM activities WHERE course_id=? AND id=?')
          .get(course, row.activity_id ?? null);
        if (!activity) throw new Error('Invalid activity');
        if (clean(row.name ?? null) === activity.name) row.name = null;
      }
      const fields = Object.keys(row);
      if (fields.some((f) => !/^\w+$/.test(f))) throw new Error('Coluna inválida');
      const updated = fields.filter((f) => f !== key).concat('removed_at');
      const result = db
        .prepare(
          `INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})
 ON CONFLICT(${conflict}) DO UPDATE SET ${updated.map((f) => f + '=excluded.' + f).join(',')}
 WHERE ${updated.map((f) => f + ' IS NOT excluded.' + f).join(' OR ')}`,
        )
        .run(...Object.values(row).map(clean));
      changes += Number(result.changes);
    }
    if (!partial) {
      const existing = db
        .prepare(`SELECT ${key} AS k FROM ${table} WHERE removed_at IS NULL AND ${scope}`)
        .all(...params);
      const remove = db.prepare(`UPDATE ${table} SET removed_at=? WHERE ${key}=? AND ${scope}`);
      for (const { k } of existing)
        if ((typeof k === 'string' || typeof k === 'number') && !seen.has(k)) {
          remove.run(date, k, ...params);
          changes++;
        }
    }
    if (!partial && source === 'grades') {
      changes += Number(
        db
          .prepare(
            `UPDATE activities SET removed_at=? WHERE course_id=? AND type='manual' AND removed_at IS NULL
 AND moodle_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM grades WHERE activity_id=activities.id AND removed_at IS NULL)`,
          )
          .run(date, course).changes,
      );
    }
    mark(db, source, course, partial === true ? 'partial' : 'success', date, started, changes);
    db.exec('COMMIT');
    return changes;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
