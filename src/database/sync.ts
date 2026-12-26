import type { DatabaseSync } from 'node:sqlite';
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
import { loadManifest, manifestKey } from '../sync/manifest.js';
import { htmlToText } from '../util/html.js';
import { mark, reconcile, sources, type Source, type Status, type Row } from './store.js';

export interface Selection {
  cadeira?: string;
  categorias?: Source[];
  modo?: 'auto' | 'completa' | 'parcial';
}
type Result = { source: Source; course_id: number | null; status: Status; changes: number };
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
  root: string,
  selection: Selection,
  now = new Date(),
) {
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
      .filter((c) => c.visible === 1)
      .map(({ id, shortname, fullname }) => ({ id, shortname, fullname }));
    const changes = reconcile(db, 'courses', null, courses, date);
    results.push({ source: 'courses', course_id: null, status: 'success', changes });
  } catch (e) {
    mark(db, 'courses', null, 'error', date);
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
    async function collect(source: Source) {
      const rows: Row[] = [];
      let partial = false;
      switch (source) {
        case 'assignments': {
          const res = await client.call(
            'mod_assign_get_assignments',
            { courseids: [course_id] },
            AssignmentsResponse,
          );
          const tasks = res.courses.find((c) => c.id === course_id)?.assignments;
          if (!tasks || res.warnings?.length) throw new Error('Trabalhos incompletos');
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
              id: a.id,
              course_id,
              name: a.name,
              description: a.intro ? htmlToText(a.intro) : null,
              opens_at: iso(a.allowsubmissionsfromdate),
              due_date: iso(a.duedate),
              cutoff_date: iso(a.cutoffdate),
            };
            if (s.estado === 'desconhecido') partial = true;
            else
              Object.assign(row, {
                submission_status: s.estado,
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
            const row: Row = { id: q.questionario_id, course_id, name: q.titulo };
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
            const table =
              item.itemmodule === 'assign'
                ? 'assignments'
                : item.itemmodule === 'quiz'
                  ? 'quizzes'
                  : null;
            const ref = item.iteminstance;
            if (table && !ref) partial = true;
            if (table && ref) {
              const lookup = db.prepare(
                'SELECT id FROM ' + table + ' WHERE course_id=? AND id=? AND removed_at IS NULL',
              );
              if (!lookup.get(course_id, ref)) await run(table);
              if (!lookup.get(course_id, ref)) {
                partial = true;
                continue;
              }
            }
            const visible = visibleMark(item, item.gradeformatted) !== null;
            rows.push({
              id: item.id,
              course_id,
              assignment_id: table === 'assignments' ? (ref ?? null) : null,
              quiz_id: table === 'quizzes' ? (ref ?? null) : null,
              name: htmlToText(item.itemname || 'Total da cadeira'),
              grade: visible ? (item.graderaw ?? null) : null,
              max_grade: item.grademax ?? null,
              weight: item.weightraw ?? null,
              graded_at: visible ? iso(item.gradedategraded) : null,
            });
          }
          break;
        }
        case 'materials': {
          const manifest = await loadManifest(root);
          for (const section of normalizeContents(await getContents()))
            for (const m of section.modulos)
              for (const f of m.ficheiros) {
                const key = manifestKey(course_id, m.contextid ?? 'm' + m.id, f.caminho, f.nome);
                const local = manifest.files[key];
                rows.push({
                  course_id,
                  file_key: key,
                  name: f.nome,
                  section: section.nome,
                  file_type: f.mimetype,
                  file_size: f.tamanho,
                  local_path: local?.localPath ?? null,
                  sha256: local?.sha256 ?? null,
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
      const changes = reconcile(db, source, course_id, rows, date, partial);
      results.push({ source, course_id, status: partial ? 'partial' : 'success', changes });
    }
    async function run(source: Source) {
      if (done.has(source)) return;
      done.add(source);
      try {
        await collect(source);
      } catch (e) {
        mark(db, source, course_id, 'error', date);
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
    for (const source of plan([...scheduled])) await run(source);
  }
  const partial = results.some((r) => r.status !== 'success');
  if (full && !selection.cadeira) mark(db, 'full', null, partial ? 'partial' : 'success', date);
  return { completa: full, resultados_parciais: partial, resultados: results };
}
