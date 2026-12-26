import { beforeEach, afterEach, describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { accountPath, mark, openDatabase, reconcile, supported } from '../src/database/store.js';
import { syncDatabase, plan } from '../src/database/sync.js';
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

describe.skipIf(!supported())('relational database', () => {
  let db: DatabaseSync, dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'moodle-rel-'));
    db = openDatabase(':memory:');
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  it('enforces ten tables, same-course references and mutually exclusive grade links', () => {
    expect(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all(),
    ).toHaveLength(10);
    db.exec(
      "INSERT INTO courses(id,fullname,shortname) VALUES(1,'A','a'),(2,'B','b'); INSERT INTO quizzes(id,course_id,name) VALUES(3,1,'Q'); INSERT INTO assignments(id,course_id,name) VALUES(4,1,'A')",
    );
    expect(() => db.exec("INSERT INTO grades(course_id,quiz_id,name) VALUES(2,3,'G')")).toThrow();
    expect(() =>
      db.exec("INSERT INTO grades(course_id,quiz_id,assignment_id,name) VALUES(1,3,4,'G')"),
    ).toThrow();
    db.exec(
      "INSERT INTO grades(course_id,name) VALUES(2,'Exam');INSERT INTO preferences VALUES('language','pt'); INSERT INTO notifications(type,title,message,created_at) VALUES('notice','Hi','msg','2026-01-01')",
    );
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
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
    const run = (now: Date) => syncDatabase(db, ctx.client, info, dir, {}, now);
    const result = await run(NOW);
    expect(result.resultados).toHaveLength(7);
    expect(result.resultados_parciais).toBe(false);
    expect(
      requests.filter((r) => r.body.get('wsfunction') === 'gradereport_user_get_grade_items'),
    ).toHaveLength(1);
    expect(db.prepare('SELECT quiz_id,grade FROM grades WHERE id=17').get()).toMatchObject({
      quiz_id: 50,
      grade: 12,
    });
    expect(db.prepare('SELECT assignment_id,grade FROM grades WHERE id=18').get()).toMatchObject({
      assignment_id: 1,
      grade: 0,
    });
    expect(db.prepare('SELECT attempts_count FROM quizzes').get()?.attempts_count).toBe(1);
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
    await syncDatabase(db, ctx.client, info, dir, {}, NOW);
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
      dir,
      { categorias: ['grades'] },
      new Date(+NOW + 1000),
    );
    expect(res.resultados_parciais).toBe(true);
    const status = db.prepare("SELECT * FROM sync_status WHERE source='grades'").get();
    expect(status).toMatchObject({ status: 'error', last_success: NOW.toISOString() });
    expect(JSON.stringify(status)).not.toContain('secret');
    expect(db.prepare('SELECT * FROM grades').all()).toHaveLength(2);
  });
  it('retries missing sources without a second full pass', async () => {
    const failure = { exception: 'moodle_exception', errorcode: 'denied', message: 'unavailable' };
    const first = await connect(fixture({ gradereport_user_get_grade_items: failure }).fetch);
    const result = await syncDatabase(db, first.ctx.client, info, dir, {}, NOW);
    expect(result).toMatchObject({ completa: true, resultados_parciais: true });
    const { fetch, requests } = fixture();
    const { ctx } = await connect(fetch);
    const retry = await syncDatabase(db, ctx.client, info, dir, {}, new Date(+NOW + 86400000));
    expect(retry).toMatchObject({ completa: false, resultados_parciais: false });
    expect(retry.resultados.map((r) => r.source)).not.toContain('materials');
    expect(
      requests.filter((r) => r.body.get('wsfunction') === 'gradereport_user_get_grade_items'),
    ).toHaveLength(1);
  });
  it('keeps preferences, read flags and previously known fields on partial refresh', async () => {
    const { ctx } = await connect(fixture().fetch);
    await syncDatabase(db, ctx.client, info, dir, {}, NOW);
    db.exec(
      "UPDATE courses SET is_favorite=1; INSERT INTO notifications(course_id,type,title,message,created_at,is_read) VALUES(101,'news','t','msg','now',1); INSERT INTO preferences VALUES('language','pt')",
    );
    const next = await connect(fixture({ mod_assign_get_submission_status: {} }).fetch);
    const result = await syncDatabase(
      db,
      next.ctx.client,
      info,
      dir,
      { categorias: ['assignments'] },
      new Date(+NOW + 86400000),
    );
    expect(result.resultados_parciais).toBe(true);
    expect(db.prepare('SELECT is_favorite FROM courses').get()?.is_favorite).toBe(1);
    expect(db.prepare('SELECT is_read FROM notifications').get()?.is_read).toBe(1);
    expect(db.prepare('SELECT value FROM preferences').get()?.value).toBe('pt');
    expect(db.prepare('SELECT submission_status FROM assignments').get()?.submission_status).toBe(
      'entregue',
    );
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
      } finally {
        file.close();
      }
    } finally {
      if (prev === undefined) delete process.env.MOODLE_SQLITE_DIR;
      else process.env.MOODLE_SQLITE_DIR = prev;
    }
  });
});
