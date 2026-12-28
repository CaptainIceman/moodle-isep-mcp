import { openCipher } from './cipher.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatabaseSync } from './cipher.js';
import type { CourseSummary } from '../moodle/courses.js';
import { emptyManifest, DownloadEntry, type DownloadState } from '../sync/manifest.js';
import { openDatabase } from './store.js';

export function allowedExtensions(
  db: DatabaseSync | undefined,
  key: 'allowed_installer_extensions' | 'allowed_video_extensions',
): Set<string> {
  const row = db?.prepare('SELECT value FROM preferences WHERE key=?').get(key);
  if (row) {
    try {
      const values: unknown = JSON.parse(String(row.value));
      if (Array.isArray(values) && values.every((item: unknown) => typeof item === 'string')) {
        return new Set(values.map((item: string) => item.trim().toLowerCase().replace(/^\./, '')));
      }
    } catch {
      /* Invalid preferences never enable downloads. */
    }
  }
  return new Set();
}

export function downloadDatabase(path: string, dryRun: boolean) {
  if (!dryRun) return openDatabase(path);
  if (!existsSync(path)) return;
  const db = openCipher(path, true);
  try {
    if (db.prepare('PRAGMA application_id').get()?.application_id !== 1296257106)
      throw new Error('Base de dados incompatível.');
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
    if (![7, 8, 9].includes(version)) throw new Error('Base de dados incompatível.');
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

export function readDownloads(db: DatabaseSync, root: string) {
  const manifest: DownloadState = emptyManifest();

  for (const row of db
    .prepare(
      `SELECT file_key, course_id AS courseid,name AS filename,
 file_size AS filesize,downloaded_modified AS timemodified,local_path AS localPath,
 sha256,downloaded_at AS syncedAt,removed_at FROM materials WHERE download_root=?`,
    )
    .all(resolve(root))) {
    const entry = DownloadEntry.parse({
      ...row,
      sha256: row.sha256 ?? undefined,
      status: row.removed_at === null ? undefined : 'removido_no_moodle',
    });
    manifest.files[String(row.file_key)] = entry;
  }
  return manifest;
}

export function saveDownloads(
  db: DatabaseSync,
  root: string,
  course: CourseSummary,
  manifest: DownloadState,
  date: string,
) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      'INSERT INTO courses(id,fullname,shortname) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING',
    ).run(course.id, course.fullname, course.shortname);
    const save =
      db.prepare(`INSERT INTO materials(course_id,file_key,name,file_size,download_root,local_path,sha256,downloaded_modified,downloaded_at,removed_at,section)
 VALUES(?,?,?,?,?,?,?,?,?,?,?)
 ON CONFLICT(file_key) DO UPDATE SET download_root=excluded.download_root,local_path=excluded.local_path,
 section=coalesce(excluded.section,materials.section),
 sha256=excluded.sha256,downloaded_modified=excluded.downloaded_modified,downloaded_at=excluded.downloaded_at,
 removed_at=CASE WHEN excluded.removed_at IS NOT NULL THEN coalesce(materials.removed_at,excluded.removed_at) END
 WHERE materials.course_id=excluded.course_id AND
 (download_root IS NOT excluded.download_root OR local_path IS NOT excluded.local_path OR sha256 IS NOT excluded.sha256
 OR downloaded_modified IS NOT excluded.downloaded_modified OR downloaded_at IS NOT excluded.downloaded_at
 OR (excluded.section IS NOT NULL AND section IS NOT excluded.section)
 OR (materials.removed_at IS NULL)!=(excluded.removed_at IS NULL))`);
    for (const [key, e] of Object.entries(manifest.files)) {
      if (e.courseid !== course.id) continue;
      save.run(
        course.id,
        key,
        e.filename,
        e.filesize ?? null,
        resolve(root),
        e.localPath,
        e.sha256 ?? null,
        e.timemodified,
        e.syncedAt,
        e.status ? date : null,
        e.section ?? null,
      );
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
