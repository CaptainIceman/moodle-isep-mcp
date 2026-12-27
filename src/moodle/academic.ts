import { z } from 'zod';
import { mapLimit } from '../util/mapLimit.js';
import { fromUnix, toLisbonIso, toUnix } from '../util/dates.js';
import { htmlToText } from '../util/html.js';
import type { AllowedFunction, MoodleClient } from './client.js';
import type { CourseSummary } from './courses.js';
import { MoodleError, TokenInvalidError } from './errors.js';
import { CourseContents, type SiteInfo } from './schemas.js';

const id = z.number().int();
const time = id.nonnegative();
const warnings = z.array(z.object({ warningcode: z.string().optional() })).optional();
const Submission = z.object({
  status: z.string(),
  timemodified: time.optional(),
  userid: id.optional(),
});
const Status = z.object({
  warnings,
  lastattempt: z
    .object({
      submissionsenabled: z.boolean().optional(),
      submission: Submission.nullish(),
      teamsubmission: Submission.nullish(),
      extensionduedate: z
        .union([time, z.string().regex(/^\d+$/).transform(Number).pipe(time)])
        .nullish(),
      submissiongroupmemberswhoneedtosubmit: z.array(id).optional(),
    })
    .nullish(),
});
export const State = z.enum(['entregue', 'rascunho', 'por_entregar', 'desconhecido']);
export type State = z.infer<typeof State>;
const iso = (seconds?: number) => (seconds ? toLisbonIso(fromUnix(seconds)) : null);

export function available(info: SiteInfo, fn: AllowedFunction) {
  return info.functions.some((f) => f.name === fn);
}
function requireFunction(info: SiteInfo, fn: AllowedFunction) {
  if (!available(info, fn))
    throw new MoodleError('O token não autoriza ' + fn + '.', 'unavailablefunction');
}
function checkWarnings(response: { warnings?: unknown[] | undefined }) {
  if (response.warnings?.length)
    throw new MoodleError('O Moodle não confirmou todos os dados pedidos.', 'incomplete');
}

export async function submissionStates(
  client: MoodleClient,
  info: SiteInfo,
  ids: number[],
  now: Date,
) {
  const unique = [...new Set(ids)];
  const results = await mapLimit(unique, 3, async (assignid) => {
    if (!available(info, 'mod_assign_get_submission_status')) return null;
    try {
      const response = await client.call('mod_assign_get_submission_status', { assignid }, Status);
      checkWarnings(response);
      return response.lastattempt ?? null;
    } catch (error) {
      if (error instanceof TokenInvalidError) throw error;
      if (error instanceof MoodleError) return null;
      throw error;
    }
  });
  const attempts = new Map(unique.map((key, i) => [key, results[i]]));
  const effectiveDate = (key: number, due: number) => attempts.get(key)?.extensionduedate || due;
  const state = (key: number, due: number) => {
    const last = attempts.get(key);
    const own = last?.submission;
    const sub =
      last?.teamsubmission ??
      (own?.userid === undefined || own.userid === info.userid ? own : null);
    const status = last?.submissionsenabled === false ? undefined : sub?.status;
    let estado: State = 'desconhecido';
    if (status === 'submitted' && !last?.submissiongroupmemberswhoneedtosubmit?.length)
      estado = 'entregue';
    if (status === 'draft') estado = 'rascunho';
    if (status === 'new' || status === 'reopened') estado = 'por_entregar';
    const extension = last?.extensionduedate ?? 0;
    const deadline = effectiveDate(key, due);
    const reference = estado === 'entregue' ? sub?.timemodified : toUnix(now);
    const atrasado =
      estado === 'desconhecido' || !deadline || !reference ? null : reference > deadline;
    return { estado, atrasado, prazo: iso(deadline), prorrogacao: iso(extension) };
  };
  return {
    state,
    effectiveDate,
    submittedAt: (key: number) => {
      const last = attempts.get(key);
      const t = (last?.teamsubmission ?? last?.submission)?.timemodified;
      return t ? new Date(t * 1000).toISOString() : null;
    },
  };
}

const Mark = z.object({
  itemhidden: z.boolean().optional(),
  gradehiddenbydate: z.boolean().optional(),
  gradeneedsupdate: z.boolean().optional(),
  gradeishidden: z.boolean().optional(),
  hidden: z.boolean().optional(),
});
export const GradeItems = z.object({
  warnings,
  usergrades: z.array(
    z.object({
      userid: id,
      courseid: id,
      gradeitems: z.array(
        Mark.extend({
          id: id.optional(),
          itemmodule: z.string().nullish(),
          iteminstance: id.nullish(),
          graderaw: z.number().nullish(),
          grademax: z.number().nullish(),
          weightraw: z.number().nullish(),
          gradedategraded: time.nullish(),
          itemname: z.string().nullish(),
          itemtype: z.string().optional(),
          gradeformatted: z.string().nullish(),
        }),
      ),
    }),
  ),
});
const Overview = z.object({
  warnings,
  grades: z.array(
    Mark.extend({ courseid: id, grade: z.union([z.string(), z.number()]).nullish() }),
  ),
});
export function visibleMark(item: z.infer<typeof Mark>, value: string | number | null | undefined) {
  if (
    item.itemhidden ||
    item.gradehiddenbydate ||
    item.gradeneedsupdate ||
    item.gradeishidden ||
    item.hidden ||
    value == null
  )
    return null;
  const text = htmlToText(String(value)).trim();
  return !text || /^[-–—]+$/.test(text) ? null : text;
}

export async function grades(
  client: MoodleClient,
  info: SiteInfo,
  courses: CourseSummary[],
  details: boolean,
) {
  const userid = info.userid;
  courses = courses.filter((c) => c.showgrades !== false);
  if (!courses.length) return { resumo: !details, notas: [] };
  const course = courses[0];
  if (details && course && available(info, 'gradereport_user_get_grade_items')) {
    const response = await client.call(
      'gradereport_user_get_grade_items',
      { courseid: course.id, userid },
      GradeItems,
    );
    checkWarnings(response);
    const own = response.usergrades.find((g) => g.userid === userid && g.courseid === course.id);
    if (!own) throw new MoodleError('Relatório individual indisponível.', 'nogrades');
    return {
      resumo: false,
      notas: own.gradeitems.map((item) => ({
        cadeira: course.shortname,
        cadeira_id: course.id,
        elemento:
          htmlToText(item.itemname || '') ||
          (item.itemtype === 'course' ? 'Total da cadeira' : 'Elemento sem nome'),
        nota: visibleMark(item, item.gradeformatted),
      })),
    };
  }
  requireFunction(info, 'gradereport_overview_get_course_grades');
  const response = await client.call(
    'gradereport_overview_get_course_grades',
    { userid },
    Overview,
  );
  checkWarnings(response);
  const byId = new Map(courses.map((c) => [c.id, c]));
  return {
    resumo: true,
    notas: response.grades.flatMap((item) => {
      const c = byId.get(item.courseid);
      return c
        ? [
            {
              cadeira: c.shortname,
              cadeira_id: c.id,
              elemento: 'Total da cadeira',
              nota: visibleMark(item, item.grade),
            },
          ]
        : [];
    }),
  };
}

const Attempts = z.object({
  warnings,
  attempts: z.array(
    z.object({
      id,
      userid: id.optional(),
      quiz: id.optional(),
      attempt: id,
      state: z.string(),
      timestart: time.optional(),
      timefinish: time.optional(),
    }),
  ),
});
export async function quizzes(
  client: MoodleClient,
  info: SiteInfo,
  courseid: number,
  quizId?: number,
  cachedSections?: z.infer<typeof CourseContents>,
) {
  requireFunction(info, 'mod_quiz_get_user_attempts');
  requireFunction(info, 'core_course_get_contents');
  const sections =
    cachedSections ?? (await client.call('core_course_get_contents', { courseid }, CourseContents));
  const modules = sections
    .filter((s) => s.uservisible)
    .flatMap((s) => s.modules)
    .filter((m) => m.uservisible && m.modname === 'quiz' && (!quizId || m.instance === quizId));
  if (quizId && !modules.length)
    throw new MoodleError('Questionário não encontrado nesta cadeira.', 'noquiz');
  return mapLimit(modules, 3, async (m) => {
    const quizid = m.instance;
    const base = { questionario_id: quizid ?? null, titulo: m.name };
    if (!quizid) return { ...base, tentativas: null };
    try {
      const res = await client.call(
        'mod_quiz_get_user_attempts',
        { quizid, userid: info.userid, status: 'all' },
        Attempts,
      );
      checkWarnings(res);
      return {
        ...base,
        tentativas: res.attempts
          .filter(
            (a) =>
              (a.userid === undefined || a.userid === info.userid) &&
              (a.quiz === undefined || a.quiz === quizid),
          )
          .map((a) => ({
            numero: a.attempt,
            estado: a.state,
            inicio: iso(a.timestart),
            fim: iso(a.timefinish),
          })),
      };
    } catch (error) {
      if (error instanceof TokenInvalidError) throw error;
      if (error instanceof MoodleError) return { ...base, tentativas: null };
      throw error;
    }
  });
}
