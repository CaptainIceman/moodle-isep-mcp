vi.mock('../src/database/keyring.js', () => ({ databaseKey: () => 'a'.repeat(64) }));
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from '../src/database/cipher.js';
import { accountPath, courseFilter, mark, openDatabase, reconcile } from '../src/database/store.js';
import { syncDatabase, plan } from '../src/database/sync.js';
import { resumoAcademico } from '../src/database/summary.js';
import { grades } from '../src/moodle/academic.js';
import { connect, textOf } from './helpers/mcp.js';
import { mockFetch, json } from './helpers/mockFetch.js';
import { SITE_INFO, COURSES } from './fixtures/courses.js';
import { ASSIGNMENTS, NOW } from './fixtures/deadlines.js';

const course = COURSES[0]!;
const api: Record<string, unknown> = {
  core_enrol_get_users_courses: [course],
  mod_assign_get_assignments: ASSIGNMENTS,
  mod_assign_get_submission_status: {
    lastattempt: { submission: { status: 'submitted', timemodified: 1000 } },
  },
  core_course_get_contents: [
    {
      id: 2,
      modules: [
        { id: 12, name: 'Quiz', modname: 'quiz', instance: 50 },
        {
          id: 18,
          name: 'File',
          modname: 'resource',
          contents: [
            { type: 'file', filename: 'f.pdf', fileurl: 'https://example.test/secret?token=abc' },
          ],
        },
      ],
    },
  ],
  mod_quiz_get_user_attempts: { attempts: [{ id: 1, attempt: 1, state: 'finished' }] },
  gradereport_user_get_grade_items: {
    usergrades: [
      {
        userid: 4242,
        courseid: 101,
        gradeitems: [
          { id: 17, itemmodule: 'quiz', iteminstance: 50, gradeformatted: '12', graderaw: 12 },
          { id: 18, itemmodule: 'assign', iteminstance: 1, gradeformatted: '0', graderaw: 0 },
        ],
      },
    ],
  },
  mod_forum_get_forums_by_courses: [{ id: 22, course: 101, name: 'Avisos', type: 'news' }],
  mod_forum_get_forum_discussions: {
    discussions: [
      { id: 99, discussion: 55, name: 'D', created: 1, timemodified: 2, message: '<p>Texto</p>' },
    ],
  },
};
const info = { ...SITE_INFO, functions: Object.keys(api).map((name) => ({ name })) };
function fixture(overrides: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = {
    ...api,
    core_webservice_get_site_info: info,
    ...overrides,
  };
  return mockFetch([], (r) => json(data[r.body.get('wsfunction') ?? '']));
}

describe('relational database', () => {
  let db: DatabaseSync, dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'moodle-rel-'));
    db = openDatabase(':memory:');
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  it('upgrades existing materials and enforces page numbering per file', () => {
    const path = join(dir, 'old.sqlite');
    const old = openDatabase(path);
    old.exec(`DROP TABLE page_search;
      DROP TABLE document_pages;
      ALTER TABLE materials DROP COLUMN index_status;
      ALTER TABLE materials DROP COLUMN indexed_hash;
      ALTER TABLE materials DROP COLUMN indexed_at;
      PRAGMA user_version=7;
      INSERT INTO courses(id,fullname,shortname) VALUES(1,'Course','C');
      INSERT INTO materials(id,course_id,file_key,name) VALUES(1,1,'key','a.pdf');`);
    old.close();
    const upgraded = openDatabase(path);
    try {
      expect(upgraded.prepare('SELECT name,index_status FROM materials').get()).toEqual({
        name: 'a.pdf',
        index_status: 'pending',
      });
      const add = upgraded.prepare(
        'INSERT INTO document_pages(material_id,page_number,content) VALUES(1,?,?)',
      );
      add.run(1, 'Slide');
      expect(() => add.run(1, 'Duplicate')).toThrow();
      expect(() => add.run(0, 'Invalid')).toThrow();
      upgraded.exec('DELETE FROM materials');
      expect(upgraded.prepare('SELECT * FROM document_pages').all()).toEqual([]);
    } finally {
      upgraded.close();
    }
  });
  it('filters active deadlines, honours extensions and enforces activity rules', () => {
    db.exec(`INSERT INTO courses(id,fullname,shortname) VALUES(1,'Course','C');
 INSERT INTO activities(id,course_id,type,moodle_id,name,status,due_date,extension_date) VALUES
 (1,1,'assignment',1,'A','por_entregar','2001-01-01','2999-01-01'),
 (2,1,'quiz',2,'Q','finished','2999-01-01',NULL),
 (3,1,'assignment',3,'B','entregue','2999-01-01',NULL),
 (4,1,'test',4,'T',NULL,'2001-01-01',NULL);`);
    expect(db.prepare('SELECT id FROM pending_activities ORDER BY id').all()).toEqual([
      { id: 1 },
      { id: 4 },
    ]);
    expect(db.prepare('SELECT id,deadline FROM upcoming_deadlines').all()).toEqual([
      { id: 1, deadline: '2999-01-01' },
    ]);
    expect(() => db.exec('UPDATE activities SET attempts_count=1 WHERE id=1')).toThrow();
    expect(() => db.exec('UPDATE activities SET attempts_count=-1 WHERE id=2')).toThrow();
    expect(() => db.exec("UPDATE activities SET opens_at='2025-01-01' WHERE id=1")).toThrow();
    reconcile(db, 'grades', 1, [{ id: 2, activity_id: 1, name: 'A', grade: 14 }], 'today');
    expect(db.prepare('SELECT name FROM grades').get()?.name).toBeNull();
    db.exec("UPDATE courses SET removed_at='today'");
    expect(db.prepare('SELECT * FROM pending_activities').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM course_grades').all()).toEqual([]);
  });
  it('tracks elapsed time and actual changes on repeat sync', async () => {
    const { ctx } = await connect(fixture().fetch);
    for (const count of [1, 0]) {
      await syncDatabase(db, ctx.client, info, { modo: 'completa' }, NOW);
      const metrics = db
        .prepare("SELECT duration_ms,changes_count FROM sync_status WHERE source='courses'")
        .get();
      expect(metrics?.changes_count).toBe(count);
      expect(metrics?.duration_ms).toBeGreaterThanOrEqual(0);
    }
    expect(
      db.prepare("SELECT changes_count FROM sync_status WHERE source='full'").get()?.changes_count,
    ).toBe(0);
  });
  it('enforces nine tables, mandatory activity references and unique Moodle activities', () => {
    expect(
      db
        .prepare(
          "SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' AND name NOT LIKE 'sqlite_%'",
        )
        .all(),
    ).toHaveLength(10);
    db.exec(
      "INSERT INTO courses(id,fullname,shortname) VALUES(1,'A','a'),(2,'B','b'); INSERT INTO activities(id,course_id,type,moodle_id,name) VALUES(3,1,'quiz',1,'Q'),(4,1,'assignment',1,'A')",
    );
    expect(() => db.exec("INSERT INTO grades(activity_id,name) VALUES(999,'G')")).toThrow();
    expect(() =>
      db.exec(
        "INSERT INTO activities(course_id,type,moodle_id,name) VALUES(1,'quiz',1,'Duplicate')",
      ),
    ).toThrow();
    db.exec(
      "INSERT INTO grades(activity_id,name) VALUES(3,'Exam');INSERT INTO preferences VALUES('language','pt'); INSERT INTO notifications(event_key,type,title,message,created_at) VALUES('e','notice','Hi','msg','2026-01-01')",
    );
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
  it('scopes grade removals via activities and restores manual items without duplicates', () => {
    db.exec("INSERT INTO courses(id,fullname,shortname) VALUES(1,'A','a'),(2,'B','b')");
    expect(
      db
        .prepare('PRAGMA table_info(grades)')
        .all()
        .map((r) => r.name),
    ).not.toContain('course_id');
    expect(() => db.exec("INSERT INTO grades(name) VALUES('X')")).toThrow();
    const row = { id: 1, activity_id: null, name: 'AC', grade: 15 };
    reconcile(db, 'grades', 1, [row], 'a');
    reconcile(db, 'grades', 2, [{ ...row, id: 2 }], 'a');
    expect(reconcile(db, 'grades', 1, [row], 'b')).toBe(0);
    reconcile(db, 'grades', 1, [], 'c');
    const active = () =>
      db
        .prepare(
          'SELECT course_id FROM activities a JOIN grades g ON g.activity_id=a.id WHERE a.removed_at IS NULL AND g.removed_at IS NULL ORDER BY course_id',
        )
        .all();
    expect(active()).toEqual([{ course_id: 2 }]);
    reconcile(db, 'grades', 1, [row], 'd');
    expect(active()).toEqual([{ course_id: 1 }, { course_id: 2 }]);
    expect(db.prepare('SELECT * FROM activities').all()).toHaveLength(2);
  });
  it('unifies six sources with overlapping IDs and reflects restorations', () => {
    db.exec(`
      INSERT INTO courses(id,fullname,shortname,removed_at) VALUES(7,'Course','C','a'),(8,'Active','A',NULL);
      INSERT INTO activities(id,course_id,type,name,removed_at) VALUES(7,7,'manual','Task','b');
      INSERT INTO grades(id,activity_id,name,removed_at) VALUES(7,7,'Mark','c');
      INSERT INTO materials(id,course_id,file_key,name,removed_at) VALUES(7,7,'key','File','d');
      INSERT INTO forums(id,course_id,name,type,removed_at) VALUES(7,7,'Forum','news','e');
      INSERT INTO discussions(id,forum_id,title,removed_at) VALUES(7,7,'Topic','f');
    `);
    const rows = db.prepare('SELECT * FROM removed_items ORDER BY removed_at').all();
    expect(rows.map((r) => r.name)).toEqual(['Course', 'Task', 'Mark', 'File', 'Forum', 'Topic']);
    expect(rows.every((r) => r.course_id === 7 && r.id === 7)).toBe(true);
    reconcile(db, 'courses', null, [{ id: 7, fullname: 'Course', shortname: 'C' }], 'now', true);
    expect(db.prepare('SELECT * FROM removed_items').all()).toHaveLength(5);
    expect(() => db.exec('DELETE FROM removed_items')).toThrow();
  });
  it('keeps global and local status unique and preserves last_success', () => {
    db.exec("INSERT INTO courses(id,fullname,shortname) VALUES(1,'A','a')");
    for (const id of [null, 1]) {
      mark(db, 'grades', id, 'success', 'first');
      mark(db, 'grades', id, 'error', 'second');
    }
    const list = db.prepare('SELECT * FROM sync_status').all();
    expect(list).toHaveLength(2);
    expect(list.every((r) => r.last_success === 'first' && r.last_attempt === 'second')).toBe(true);
  });
  it('does not remove on partial data and rolls back an invalid batch', () => {
    const row = { id: 1, fullname: 'A', shortname: 'A' };
    reconcile(db, 'courses', null, [row], 'a');
    reconcile(db, 'courses', null, [], 'b', true);
    expect(() =>
      reconcile(
        db,
        'courses',
        null,
        [
          { ...row, fullname: 'changed' },
          { ...row, id: 2, fullname: null },
        ],
        'c',
      ),
    ).toThrow();
    expect(db.prepare('SELECT * FROM courses').get()).toMatchObject({
      fullname: 'A',
      removed_at: null,
    });
    expect(reconcile(db, 'courses', null, [], 'd')).toBe(1);
    expect(reconcile(db, 'courses', null, [row], 'e')).toBe(1);
  });
  it('syncs relationships and avoids duplicated dependencies and unnecessary writes', async () => {
    expect(plan(['assignments', 'quizzes', 'forums'])).toEqual([
      'assignments',
      'quizzes',
      'grades',
      'forums',
      'discussions',
    ]);
    const { fetch, requests } = fixture();
    const { ctx } = await connect(fetch);
    const run = (now: Date) => syncDatabase(db, ctx.client, info, {}, now);
    const result = await run(NOW);
    expect(result.resultados).toHaveLength(7);
    expect(result.resultados_parciais).toBe(false);
    expect(
      requests.filter((r) => r.body.get('wsfunction') === 'gradereport_user_get_grade_items'),
    ).toHaveLength(1);
    expect(
      db
        .prepare(
          'SELECT type,moodle_id,grade FROM grades g JOIN activities a ON a.id=g.activity_id WHERE g.id=17',
        )
        .get(),
    ).toMatchObject({
      type: 'quiz',
      moodle_id: 50,
      grade: 12,
    });
    expect(
      db
        .prepare(
          'SELECT type,moodle_id,grade FROM grades g JOIN activities a ON a.id=g.activity_id WHERE g.id=18',
        )
        .get(),
    ).toMatchObject({
      type: 'assignment',
      moodle_id: 1,
      grade: 0,
    });
    expect(
      db.prepare("SELECT attempts_count FROM activities WHERE type='quiz'").get()?.attempts_count,
    ).toBe(1);
    expect(db.prepare('SELECT content FROM discussions').get()?.content).toBe('Texto');
    expect(JSON.stringify(db.prepare('SELECT * FROM materials').all())).not.toContain('secret');
    const partial = await run(new Date(+NOW + 86400000));
    expect(partial.completa).toBe(false);
    expect(partial.resultados.every((r) => !r.changes)).toBe(true);
    const weekly = await run(new Date(+NOW + 7 * 86400000));
    expect(weekly.completa).toBe(true);
    expect(weekly.resultados.every((r) => !r.changes)).toBe(true);
  });
  it('keeps data when a category fails and never logs API error details in SQLite', async () => {
    const { ctx } = await connect(fixture().fetch);
    await syncDatabase(db, ctx.client, info, {}, NOW);
    const fail = await connect(
      fixture({
        gradereport_user_get_grade_items: {
          exception: 'x',
          errorcode: 'denied',
          message: 'secret',
        },
      }).fetch,
    );
    const res = await syncDatabase(
      db,
      fail.ctx.client,
      info,
      { categorias: ['grades'] },
      new Date(+NOW + 1000),
    );
    expect(res.resultados_parciais).toBe(true);
    const status = db.prepare("SELECT * FROM sync_status WHERE source='grades'").get();
    expect(status).toMatchObject({ status: 'error', last_success: NOW.toISOString() });
    expect(JSON.stringify(status)).not.toContain('secret');
    expect(db.prepare('SELECT * FROM grades').all()).toHaveLength(2);
  });
  it('switches academic years at Lisbon midnight and supports year and course exceptions', () => {
    const old = { ...course, fullname: 'Course 2025/2026' };
    const current = { ...course, id: 102, shortname: 'NEW 2026/27' };
    const next = { ...course, id: 103, fullname: 'Course 2027-2028' };
    const spaces = [old, current, next, COURSES[3]!];
    const selected = (time = '2026-08-31T23:00:00Z') =>
      spaces.filter(courseFilter(db, new Date(time))).map((c) => c.id);
    expect(selected('2026-08-31T22:59:59Z')).toEqual([101, 104]);
    expect(selected()).toEqual([102, 104]);
    db.exec(`INSERT INTO preferences VALUES('included_courses','[101]')`);
    expect(selected()).toEqual([101, 102, 104]);
    db.exec(
      `DELETE FROM preferences; INSERT INTO preferences VALUES('included_academic_years','["2025/2026"]')`,
    );
    expect(selected()).toEqual([101, 102, 104]);
    db.exec(`INSERT INTO preferences VALUES('excluded_courses','[101]')`);
    expect(selected()).toEqual([102, 104]);
  });
  it('keeps excluded courses and their data without fetching their contents', async () => {
    const { fetch, requests } = fixture();
    const { ctx } = await connect(fetch);
    await syncDatabase(db, ctx.client, info, {}, NOW);
    db.prepare("INSERT INTO preferences VALUES('excluded_courses',?)").run(
      JSON.stringify([course.id]),
    );
    db.exec("UPDATE courses SET fullname='Archived'");
    requests.length = 0;
    for (const modo of ['completa', 'parcial', 'auto'] as const) {
      const result = await syncDatabase(db, ctx.client, info, { modo }, NOW);
      expect(result.resultados.map((r) => r.source)).toEqual(['courses']);
    }
    expect(requests.every((r) => r.body.get('wsfunction') === 'core_enrol_get_users_courses')).toBe(
      true,
    );
    expect(db.prepare('SELECT fullname, removed_at FROM courses').get()).toEqual({
      fullname: 'Archived',
      removed_at: null,
    });
    expect(db.prepare('SELECT * FROM grades').all()).toHaveLength(2);
  });
  it('does not re-create excluded courses after local deletion', async () => {
    const { ctx } = await connect(fixture().fetch);
    db.prepare("INSERT INTO preferences VALUES('excluded_courses',?)").run(
      JSON.stringify([course.id]),
    );
    await syncDatabase(db, ctx.client, info, { modo: 'completa' }, NOW);
    expect(db.prepare('SELECT id FROM courses').all()).toHaveLength(0);
  });
  it.each([false, 0])('skips hidden grades (%s) and resumes when visible', async (showgrades) => {
    const visible = await connect(fixture().fetch);
    await syncDatabase(db, visible.ctx.client, info, {}, NOW);
    const hidden = fixture({ core_enrol_get_users_courses: [{ ...course, showgrades }] });
    const { ctx } = await connect(hidden.fetch);
    const result = await syncDatabase(db, ctx.client, info, { modo: 'completa' }, NOW);
    expect(result.resultados.some((r) => r.source === 'grades')).toBe(false);
    expect(resumoAcademico(db, { dias: 7, limite: 5 }, NOW).fontes_incompletas).toEqual([]);
    expect(db.prepare('SELECT * FROM grades WHERE removed_at IS NULL').all()).toHaveLength(2);
    const resolved = await ctx.courses.resolve(String(course.id));
    expect((await grades(ctx.client, info, [resolved], true)).notas).toEqual([]);
    expect(hidden.requests.some((r) => r.body.get('wsfunction')?.startsWith('gradereport_'))).toBe(
      false,
    );
    const retry = await syncDatabase(db, visible.ctx.client, info, { categorias: ['grades'] }, NOW);
    expect(retry.resultados.at(-1)).toMatchObject({ source: 'grades', status: 'success' });
    expect(db.prepare("SELECT * FROM sync_status WHERE source='grades_hidden'").all()).toEqual([]);
  });
  it('updates visible assignments without removing inaccessible ones or hiding other errors', async () => {
    const initial = await connect(fixture().fetch);
    await syncDatabase(db, initial.ctx.client, info, {}, NOW);
    const warning = { warningcode: '1', message: 'No access rights in module context' };
    const run = async (response: unknown) => {
      const { ctx } = await connect(fixture({ mod_assign_get_assignments: response }).fetch);
      const data = await syncDatabase(db, ctx.client, info, { categorias: ['assignments'] }, NOW);
      return data.resultados.find((r) => r.source === 'assignments');
    };
    const original = ASSIGNMENTS.courses[0]!;
    const courses = [
      { ...original, assignments: [{ ...original.assignments[0]!, name: 'Updated' }] },
    ];
    expect(await run({ courses, warnings: [warning] })).toMatchObject({
      status: 'success',
      access_warnings: 1,
    });
    expect(
      await run({ courses: [{ ...original, assignments: [] }], warnings: [warning] }),
    ).toMatchObject({ status: 'success', changes: 0 });
    expect(
      db
        .prepare(
          "SELECT name FROM activities WHERE type='assignment' AND removed_at IS NULL ORDER BY moodle_id",
        )
        .all()
        .map((row) => row.name),
    ).toEqual(['Updated', original.assignments[1]!.name, original.assignments[2]!.name]);
    expect(
      await run({ courses, warnings: [warning, { warningcode: '1', message: 'Other' }] }),
    ).toMatchObject({ status: 'partial' });
    expect(await run({ courses: [], warnings: [warning] })).toMatchObject({ status: 'error' });
  });
  it('retries missing sources without a second full pass', async () => {
    const failure = { exception: 'moodle_exception', errorcode: 'denied', message: 'unavailable' };
    const first = await connect(fixture({ gradereport_user_get_grade_items: failure }).fetch);
    const result = await syncDatabase(db, first.ctx.client, info, {}, NOW);
    expect(result).toMatchObject({ completa: true, resultados_parciais: true });
    const { fetch, requests } = fixture();
    const { ctx } = await connect(fetch);
    const retry = await syncDatabase(db, ctx.client, info, {}, new Date(+NOW + 86400000));
    expect(retry).toMatchObject({ completa: false, resultados_parciais: false });
    expect(retry.resultados.map((r) => r.source)).not.toContain('materials');
    expect(
      requests.filter((r) => r.body.get('wsfunction') === 'gradereport_user_get_grade_items'),
    ).toHaveLength(1);
  });
  it('keeps preferences, read flags and previously known fields on partial refresh', async () => {
    const { ctx } = await connect(fixture().fetch);
    await syncDatabase(db, ctx.client, info, {}, NOW);
    db.exec(
      "UPDATE courses SET semester=1; INSERT INTO notifications(event_key,course_id,type,title,message,created_at,read_at) VALUES('key',101,'news','t','msg','now','then'); INSERT INTO preferences VALUES('language','pt')",
    );
    const next = await connect(fixture({ mod_assign_get_submission_status: {} }).fetch);
    const result = await syncDatabase(
      db,
      next.ctx.client,
      info,
      { categorias: ['assignments'] },
      new Date(+NOW + 86400000),
    );
    expect(result.resultados_parciais).toBe(true);
    expect(db.prepare('SELECT semester FROM courses').get()?.semester).toBe(1);
    expect(db.prepare('SELECT read_at FROM notifications').get()?.read_at).toBe('then');
    expect(db.prepare('SELECT value FROM preferences').get()?.value).toBe('pt');
    expect(
      db.prepare("SELECT status AS submission_status FROM activities WHERE type='assignment'").get()
        ?.submission_status,
    ).toBe('entregue');
  });
  it('starts per course and source, records real transitions once, and rolls back failed refreshes', () => {
    const date = NOW.toISOString();
    reconcile(
      db,
      'courses',
      null,
      [
        { id: 1, fullname: 'Course', shortname: 'C' },
        { id: 2, fullname: 'Other', shortname: 'O' },
      ],
      date,
    );
    const row = { name: 'Task', moodle_id: 11, due_date: '2027-01-01' };
    const count = () =>
      db
        .prepare('SELECT type FROM notifications ORDER BY id')
        .all()
        .map((r) => r.type);
    reconcile(db, 'assignments', 1, [row], date, true);
    reconcile(db, 'assignments', 1, [row, { ...row, moodle_id: 12 }], date);
    reconcile(db, 'assignments', 2, [row], date);
    const activity = db
      .prepare('SELECT id FROM activities WHERE course_id=1 AND moodle_id=11')
      .get()!.id as number;
    const grade = { id: 1, activity_id: activity, name: 'Task', grade: null, max_grade: 20 };
    reconcile(db, 'grades', 1, [grade], date);
    expect(count()).toEqual([]);
    const changed = { ...row, extension_date: '2027-01-03' };
    expect(() =>
      reconcile(db, 'assignments', 1, [changed, { moodle_id: 13, name: null }], date),
    ).toThrow();
    expect(count()).toEqual([]);
    reconcile(db, 'assignments', 1, [changed], date, true);
    reconcile(db, 'assignments', 1, [{ ...changed, due_date: '2027-01-02' }], date, true);
    expect(count()).toEqual(['deadline_changed']);
    const message = db.prepare('SELECT message FROM notifications').get()?.message;
    expect(message).toContain('2027-01-01');
    expect(message).toContain('2027-01-03');
    reconcile(db, 'assignments', 1, [changed, { ...row, moodle_id: 13 }], date);
    reconcile(
      db,
      'assignments',
      1,
      [changed, { ...row, moodle_id: 13 }, { ...row, moodle_id: 12 }],
      date,
    );
    for (const value of [0, 0, 15, 15, null])
      reconcile(db, 'grades', 1, [{ ...grade, grade: value }], date);
    expect(count()).toEqual([
      'deadline_changed',
      'activity_added',
      'activity_removed',
      'activity_restored',
      'grade_published',
      'grade_updated',
    ]);
  });
  it('notifies only news forums and catalog changes, ignoring local file metadata', async () => {
    const { ctx } = await connect(fixture().fetch);
    await syncDatabase(db, ctx.client, info, {}, NOW);
    expect(db.prepare('SELECT * FROM notifications').all()).toEqual([]);
    db.exec(`UPDATE materials SET local_path='local.pdf',sha256='hash';
 INSERT INTO materials(course_id,file_key,name,file_size,downloaded_modified) VALUES(101,'second','File',10,1);
 UPDATE materials SET modified_at='1970-01-01T00:00:01.000Z' WHERE file_key='second';
 UPDATE materials SET modified_at='2026-01-01',file_size=11 WHERE file_key='second';
 INSERT INTO forums(id,course_id,name,type) VALUES(23,101,'Chat','general');
 INSERT INTO discussions(id,forum_id,title) VALUES(100,23,'Chat'),(101,22,'Announcement');`);
    expect(
      db
        .prepare('SELECT type FROM notifications ORDER BY id')
        .all()
        .map((n) => n.type),
    ).toEqual(['material_added', 'material_updated', 'announcement_added']);
  });
  it('returns a compact local snapshot and only marks the requested page as read', async () => {
    vi.stubEnv('MOODLE_SQLITE_DIR', dir);
    try {
      const { client, ctx } = await connect(fixture().fetch, { now: () => NOW });
      const tool = (name: string, args: Record<string, unknown> = {}) =>
        client.callTool({ name, arguments: args });
      expect((await tool('resumo_academico')).isError).toBe(true);
      const file = openDatabase(accountPath(ctx.config.moodleUrl, 4242));
      try {
        await syncDatabase(file, ctx.client, info, {}, NOW);
        file.exec(`UPDATE activities SET status='entregue',submitted_at='2026-11-16' WHERE type='assignment';
 INSERT INTO activities(course_id,type,name,status,due_date) VALUES
 (101,'test','Late','por_entregar','2026-11-16T12:00:00Z'),
 (101,'test','Unknown',NULL,'2026-11-16T12:00:00Z'),
 (101,'test','Soon','rascunho','2026-11-17T14:00:00Z'),
 (101,'test','Boundary','por_entregar','2026-11-18T10:00:00Z');
 UPDATE grades SET grade=16,graded_at='2026-11-17T09:00:00Z' WHERE id=17;
 UPDATE materials SET modified_at='2026-11-16T09:00:00Z';
 UPDATE discussions SET created_at='2026-11-16T09:00:00Z';`);
      } finally {
        file.close();
      }
      const summary = await tool('resumo_academico', { cadeira: '101', limite: 1 });
      expect(summary.isError, textOf(summary)).toBeFalsy();
      expect(summary.structuredContent).toMatchObject({
        resultados_parciais: false,
        dados_desatualizados: false,
        proximas_24h: { total: 1, itens: [{ nome: 'Soon' }] },
        proximos_dias: { total: 1, itens: [{ nome: 'Boundary' }] },
        em_atraso: { total: 1, itens: [{ nome: 'Late' }] },
        notas_recentes: { itens: [{ nota: 16 }] },
        materiais_recentes: { total: 1 },
        avisos: { total: 1 },
        nao_lidas: 2,
      });
      expect(textOf(summary)).toContain('Soon');
      const page = await tool('consultar_novidades', { limite: 1, apenas_nao_lidas: true });
      expect(page.structuredContent).toMatchObject({
        novidades: [{ id: 2, type: 'material_updated', read_at: null }],
        proximo_antes_id: 2,
      });
      const next = await tool('consultar_novidades', {
        antes_id: 2,
        marcar_como_lidas: true,
        tipo: 'grade_updated',
      });
      expect(next.structuredContent).toMatchObject({
        novidades: [{ id: 1, read_at: NOW.toISOString() }],
        proximo_antes_id: null,
      });
      expect(
        (await tool('consultar_novidades', { apenas_nao_lidas: true })).structuredContent,
      ).toMatchObject({ novidades: [{ id: 2 }] });
      expect((await tool('consultar_novidades', { depois_id: 2 })).structuredContent).toMatchObject(
        { novidades: [] },
      );
      expect((await tool('resumo_academico')).structuredContent).toMatchObject({ nao_lidas: 1 });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('creates an independent file for each account and exposes the MCP tool', async () => {
    const prev = process.env.MOODLE_SQLITE_DIR;
    process.env.MOODLE_SQLITE_DIR = dir;
    try {
      const { client, ctx } = await connect(fixture().fetch);
      const response = await client.callTool({
        name: 'sincronizar_dados',
        arguments: { categorias: ['grades'] },
      });
      expect(textOf(response)).toContain('SQLite');
      expect(response.structuredContent).toMatchObject({ resultados_parciais: false });
      const site = ctx.config.moodleUrl;
      const path = accountPath(site, 4242);
      expect(path).not.toEqual(accountPath(site, 22));
      expect(path).not.toEqual(accountPath('https://other.example.test', 4242));
      const file = openDatabase(path);
      try {
        expect(file.prepare('SELECT * FROM grades').all()).toHaveLength(2);
        file.exec("UPDATE grades SET removed_at='2026-12-01T10:00:00Z'");
      } finally {
        file.close();
      }
      const query = await client.callTool({
        name: 'listar_removidos',
        arguments: { categorias: ['grades'], cadeira_id: 101, limite: 1 },
      });
      expect(query.structuredContent).toMatchObject({
        removidos: [{ source: 'grades', id: 17 }],
        proximo_inicio: 1,
      });
      expect(textOf(query)).toContain('inicio=1');
    } finally {
      if (prev === undefined) delete process.env.MOODLE_SQLITE_DIR;
      else process.env.MOODLE_SQLITE_DIR = prev;
    }
  });
});
