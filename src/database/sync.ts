import type { DatabaseSync } from './cipher.js';
import {
  available,
  GradeItems,
  quizzes,
  submissionStates,
  visibleMark,
} from '../moodle/academic.js';
import type { MoodleClient } from '../moodle/client.js';
import { resolveCourse } from '../moodle/courses.js';
import { TokenInvalidError } from '../moodle/errors.js';
import { discussionPage } from '../moodle/forums.js';
import { normalizeContents } from '../moodle/materials.js';
import {
  type CourseSection,
  AssignmentsResponse,
  CourseContents,
  ForumsResponse,
  UserCourses,
  type SiteInfo,
  type Forum,
} from '../moodle/schemas.js';
import { manifestKey } from '../sync/manifest.js';
import { htmlToText } from '../util/html.js';
import {
  activityType,
  courseFilter,
  mark,
  reconcile,
  sources,
  type Source,
  type Status,
  type Row,
} from './store.js';

export interface Selection {
  cadeira?: string;
  categorias?: Source[];
  modo?: 'auto' | 'completa' | 'parcial';
}
type Result = {
  source: Source;
  course_id: number | null;
  status: Status;
  changes: number;
  access_warnings?: number;
};
function isAccessWarning(w: unknown) {
  return (
    typeof w === 'object' &&
    w !== null &&
    'warningcode' in w &&
    (w.warningcode === '1' || w.warningcode === 1) &&
    'message' in w &&
    w.message === 'No access rights in module context'
  );
}
const iso = (s?: number | null) => (s ? new Date(s * 1000).toISOString() : null);

export function plan(selected: Source[]) {
  const set = new Set(selected);
  if (set.has('assignments') || set.has('quizzes')) set.add('grades');
  if (set.has('forums')) set.add('discussions');
  set.delete('courses');
  return sources.filter((s) => set.has(s));
}

export async function syncDatabase(
  db: DatabaseSync,
  client: MoodleClient,
  info: SiteInfo,
  selection: Selection,
  now = new Date(),
) {
  const started = performance.now();
  const date = now.toISOString();
  const last = db
    .prepare("SELECT last_attempt FROM sync_status WHERE source='full' AND course_id IS NULL")
    .get()?.last_attempt;
  const full =
    selection.modo === 'completa' ||
    (!selection.cadeira &&
      !selection.categorias &&
      selection.modo !== 'parcial' &&
      (!last || now.getTime() - Date.parse(String(last)) >= 7 * 86400000));
  const selected = plan(full ? [...sources] : (selection.categorias ?? ['assignments', 'forums']));
  const results: Result[] = [];
  let courses;
  const eligible = courseFilter(db, now);
  const excluded = new Set<number>();
  const hiddenGrades = new Set<number>();
  const knownCourses = new Set(
    db
      .prepare('SELECT id FROM courses WHERE removed_at IS NULL')
      .all()
      .map((row) => row.id),
  );
  try {
    courses = (
      await client.call('core_enrol_get_users_courses', { userid: info.userid }, UserCourses)
    )
      .filter((c) => {
        if (!eligible(c)) excluded.add(c.id);
        if (c.showgrades === false) hiddenGrades.add(c.id);
        return c.visible === 1 && !excluded.has(c.id);
      })
      .map(({ id, shortname, fullname }) => ({ id, shortname, fullname }));
    const changes = reconcile(db, 'courses', null, courses, date, false, started, excluded);
    results.push({ source: 'courses', course_id: null, status: 'success', changes });
  } catch (e) {
    mark(db, 'courses', null, 'error', date, started);
    throw e;
  }
  const targets = selection.cadeira ? [resolveCourse(selection.cadeira, courses)] : courses;
  for (const { id: course_id } of targets) {
    const done = new Set<Source>();
    let forums: Forum[] | undefined;
    let contents: Promise<CourseSection[]> | undefined;
    const getContents = () =>
      (contents ??= client.call(
        'core_course_get_contents',
        { courseid: course_id },
        CourseContents,
      ));
    async function collect(source: Source, start: number) {
      const rows: Row[] = [];
      let partial = false;
      let accessWarnings = 0;
      switch (source) {
        case 'assignments': {
          const res = await client.call(
            'mod_assign_get_assignments',
            { courseids: [course_id] },
            AssignmentsResponse,
          );
          const tasks = res.courses.find((c) => c.id === course_id)?.assignments;
          if (!tasks) throw new Error('Trabalhos incompletos');
          accessWarnings = res.warnings?.filter(isAccessWarning).length ?? 0;
          partial = accessWarnings !== (res.warnings?.length ?? 0);
          const { state, submittedAt } = await submissionStates(
            client,
            info,
            tasks.map((t) => t.id),
            now,
          );
          for (const a of tasks) {
            if (a.course !== course_id) throw new Error('Cadeira inválida');
            const s = state(a.id, a.duedate);
            const row: Row = {
              moodle_id: a.id,
              course_id,
              name: a.name,
              description: a.intro ? htmlToText(a.intro) : null,
              modified_at: iso(a.timemodified),
              opens_at: iso(a.allowsubmissionsfromdate),
              due_date: iso(a.duedate),
              cutoff_date: iso(a.cutoffdate),
            };
            if (s.estado === 'desconhecido') partial = true;
            else
              Object.assign(row, {
                status: s.estado,
                extension_date: s.prorrogacao ? new Date(s.prorrogacao).toISOString() : null,
                submitted_at: s.estado === 'entregue' ? submittedAt(a.id) : null,
              });
            rows.push(row);
          }
          break;
        }
        case 'quizzes': {
          const list = await quizzes(client, info, course_id, undefined, await getContents());
          for (const q of list) {
            if (!q.questionario_id) {
              partial = true;
              continue;
            }
            const row: Row = { moodle_id: q.questionario_id, course_id, name: q.titulo };
            if (!q.tentativas) partial = true;
            else {
              const latest = q.tentativas.reduce<(typeof q.tentativas)[number] | undefined>(
                (prev, a) => (!prev || a.numero > prev.numero ? a : prev),
                undefined,
              );
              row.attempts_count = q.tentativas.length;
              row.status = latest?.estado ?? 'notattempted';
            }
            rows.push(row);
          }
          break;
        }
        case 'grades': {
          if (!available(info, 'gradereport_user_get_grade_items'))
            throw new Error('Notas indisponíveis');
          const res = await client.call(
            'gradereport_user_get_grade_items',
            { courseid: course_id, userid: info.userid },
            GradeItems,
          );
          const items = res.usergrades.find(
            (g) => g.userid === info.userid && g.courseid === course_id,
          )?.gradeitems;
          if (!items || res.warnings?.length) throw new Error('Relatório incompleto');
          for (const item of items) {
            if (!item.id) {
              partial = true;
              continue;
            }
            const dependency =
              item.itemmodule === 'assign'
                ? 'assignments'
                : item.itemmodule === 'quiz'
                  ? 'quizzes'
                  : null;
            const ref = item.iteminstance;
            let activityId: number | null = null;
            if (dependency) {
              if (!ref) {
                partial = true;
                continue;
              }
              const find = () =>
                db
                  .prepare(
                    'SELECT id FROM activities WHERE course_id=? AND type=? AND moodle_id=? AND removed_at IS NULL',
                  )
                  .get(course_id, activityType(dependency), ref)?.id;
              let id = find();
              if (!id) {
                await run(dependency);
                id = find();
              }
              if (typeof id !== 'number') {
                partial = true;
                continue;
              }
              activityId = id;
            }
            const visible = visibleMark(item, item.gradeformatted) !== null;
            rows.push({
              id: item.id,
              activity_id: activityId,
              name:
                activityId !== null && !item.itemname
                  ? null
                  : htmlToText(
                      item.itemname ||
                        (item.itemtype === 'course' ? 'Total da cadeira' : 'Elemento sem nome'),
                    ),
              grade: visible ? (item.graderaw ?? null) : null,
              max_grade: item.grademax ?? null,
              weight: item.weightraw ?? null,
              graded_at: visible ? iso(item.gradedategraded) : null,
            });
          }
          break;
        }
        case 'materials': {
          for (const section of normalizeContents(await getContents()))
            for (const m of section.modulos)
              for (const f of m.ficheiros) {
                const key = manifestKey(course_id, m.contextid ?? 'm' + m.id, f.caminho, f.nome);

                rows.push({
                  course_id,
                  file_key: key,
                  name: f.nome,
                  section: section.nome,
                  file_type: f.mimetype,
                  file_size: f.tamanho,
                  modified_at: iso(f.timemodified),
                });
              }
          break;
        }
        case 'forums': {
          forums = (
            await client.call(
              'mod_forum_get_forums_by_courses',
              { courseids: [course_id] },
              ForumsResponse,
            )
          ).filter((f) => f.course === course_id);
          for (const f of forums) rows.push({ id: f.id, course_id, name: f.name, type: f.type });
          break;
        }
        case 'discussions': {
          if (!forums) await run('forums');
          if (!forums) throw new Error('Fóruns indisponíveis');
          for (const forum of forums) {
            const seen = new Set<number>();
            let start = 0;
            // Keep an upper bound even when a server ignores pagination.
            for (let batch = 0; batch < 10; batch++) {
              const page = await discussionPage(client, forum.id, 0, start);
              if (page.repeated || page.items.some((d) => seen.has(d.discussion))) {
                partial = true;
                break;
              }
              for (const d of page.items) {
                seen.add(d.discussion);
                rows.push({
                  id: d.discussion,
                  forum_id: forum.id,
                  title: d.name,
                  author: d.userfullname ?? null,
                  content: htmlToText(d.message),
                  created_at: iso(d.created),
                  modified_at: iso(d.timemodified),
                });
              }
              if (page.next === undefined) break;
              start = page.next;
              if (batch === 9) partial = true;
            }
          }
          break;
        }
        default:
          throw new Error('Categoria inválida');
      }
      // Missing entries may be inaccessible rather than deleted.
      const changes = reconcile(
        db,
        source,
        course_id,
        rows,
        date,
        partial || (accessWarnings ? 'restricted' : false),
        start,
      );
      results.push({
        source,
        course_id,
        status: partial ? 'partial' : 'success',
        changes,
        ...(accessWarnings ? { access_warnings: accessWarnings } : {}),
      });
    }
    async function run(source: Source) {
      if (done.has(source)) return;
      done.add(source);
      const start = performance.now();
      try {
        await collect(source, start);
      } catch (e) {
        mark(db, source, course_id, 'error', date, start);
        if (e instanceof TokenInvalidError) throw e;
        results.push({ source, course_id, status: 'error', changes: 0 });
      }
    }
    // Retry incomplete categories on the next automatic pass, without
    // forcing a full refresh of the other courses.
    const scheduled = new Set(selected);
    if (selection.categorias?.includes('courses') && !knownCourses.has(course_id))
      for (const source of sources) scheduled.add(source);
    if (!full && !selection.categorias && !selection.cadeira && selection.modo !== 'parcial') {
      for (const source of sources) {
        if (source === 'courses') continue;
        const row = db
          .prepare('SELECT status FROM sync_status WHERE course_id=? AND source=?')
          .get(course_id, source);
        if (row?.status !== 'success') scheduled.add(source);
      }
    }
    for (const source of plan([...scheduled])) {
      if (source === 'grades' && hiddenGrades.has(course_id)) {
        // A visibility check is not a grade refresh. Keep cached grades untouched.
        db.prepare(
          `INSERT INTO sync_status(course_id,source,last_attempt,status,changes_count)
          VALUES(?,'grades_hidden',?,'success',0)
          ON CONFLICT(course_id,source) DO UPDATE SET last_attempt=excluded.last_attempt`,
        ).run(course_id, date);
        db.prepare("DELETE FROM sync_status WHERE course_id=? AND source='grades'").run(course_id);
        continue;
      }
      if (source === 'grades')
        db.prepare("DELETE FROM sync_status WHERE course_id=? AND source='grades_hidden'").run(
          course_id,
        );
      await run(source);
    }
  }
  const partial = results.some((r) => r.status !== 'success');
  if (full && !selection.cadeira)
    mark(
      db,
      'full',
      null,
      partial ? 'partial' : 'success',
      date,
      started,
      results.reduce((n, r) => n + r.changes, 0),
    );
  return { completa: full, resultados_parciais: partial, resultados: results };
}
