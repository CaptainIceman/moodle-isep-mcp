import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { DatabaseSync } from '../database/cipher.js';
import { safeJoin } from '../sync/paths.js';
import { extractDocument, maxBytes } from './extract.js';

async function readVerified(path: string, hash: string) {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes) return;
    const data = await file.readFile();
    if (createHash('sha256').update(data).digest('hex') === hash) return data;
  } finally {
    await file.close();
  }
}

export async function indexCourse(db: DatabaseSync, root: string, course: number) {
  const rows = db
    .prepare(
      `SELECT id,local_path,sha256 FROM materials
 WHERE course_id=? AND download_root=? AND removed_at IS NULL AND sha256 IS NOT NULL
 AND (lower(name) LIKE '%.pptx' OR lower(name) LIKE '%.pdf')
 AND (indexed_hash IS NOT sha256 OR index_status='pending')`,
    )
    .all(course, resolve(root));
  const counts = { indexed: 0, needs_ocr: 0, error: 0 };
  for (const row of rows) {
    const id = Number(row.id),
      hash = String(row.sha256),
      name = String(row.local_path);
    let data;
    try {
      data = await readVerified(safeJoin(root, ...name.split('/')), hash);
    } catch {
      /* Missing or inaccessible local copy. */
    }
    const result = data ? await extractDocument(name, data) : undefined;
    const status = result?.status ?? 'error';
    // Never keep a write lock during file I/O or parsing.
    db.exec('BEGIN IMMEDIATE');
    try {
      const update = db
        .prepare(
          `UPDATE materials SET index_status=?,indexed_hash=?,indexed_at=?
 WHERE id=? AND sha256=? AND removed_at IS NULL AND local_path=? AND download_root=?`,
        )
        .run(status, data ? hash : null, new Date().toISOString(), id, hash, name, resolve(root));
      if (update.changes) {
        db.prepare('DELETE FROM document_pages WHERE material_id=?').run(id);
        if (result && result.status !== 'error') {
          const insert = db.prepare(
            'INSERT INTO document_pages(material_id,page_number,content) VALUES(?,?,?)',
          );
          for (const page of result.pages) insert.run(id, page.pageNumber, page.content);
        }
        counts[status]++;
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return counts;
}
