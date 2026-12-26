import { TokenInvalidError, MoodleError } from './errors.js';
import { formatLisbon, fromUnix, timeLeft, toLisbonIso, toUnix } from '../util/dates.js';
import type { MoodleClient } from './client.js';
import type { CourseSummary } from './courses.js';
import {
  type AssignmentsResponse,
  type CalendarEvent,
  AssignmentsResponse as AssignmentsSchema,
  CalendarEventsResponse,
} from './schemas.js';

export interface Deadline {
  cadeira: string;
  cadeira_id: number;
  titulo: string;
  tipo: string;
  /** ISO 8601 with the Europe/Lisbon offset. */
  data: string;
  /** Human-readable Lisbon date, e.g. "ter, 24/11/2026 às 23:59". */
  data_legivel: string;
  falta: string;
  discrepancia?: string;
  timestamp: number;
}

const EVENT_PAGE_SIZE = 50; // Moodle's maximum for this function
const MAX_EVENT_PAGES = 20;

const MODULE_TYPES: Record<string, string> = {
  assign: 'entrega',
  quiz: 'teste',
  workshop: 'workshop',
  forum: 'fórum',
  lesson: 'lição',
  choice: 'escolha',
  feedback: 'inquérito',
};

interface RawItem {
  courseId: number;
  title: string;
  type: string;
  discrepancia?: string;
  time: number;
}

/**
 * Merges assignments and calendar action events into one list in [from, to]
 * (Unix seconds), sorted by date. Pure function: no I/O.
 *
 * - Assignments contribute their duedate and, if set and different, their cutoffdate.
 * - Only matching course, activity, event kind and time are duplicates.
 */
export function mergeDeadlines(
  assignments: AssignmentsResponse,
  events: CalendarEvent[],
  courses: CourseSummary[],
  from: number,
  to: number,
  now: Date,
): Deadline[] {
  const inRange = (t: number): boolean => t > 0 && t >= from && t <= to;
  const courseById = new Map(courses.map((c) => [c.id, c]));
  const items: RawItem[] = [];
  const knownAssignments = new Map<string, number>();

  for (const course of assignments.courses) {
    if (!courseById.has(course.id)) continue;
    for (const a of course.assignments) {
      knownAssignments.set([course.id, a.id, 'due'].join(':'), a.duedate);
      knownAssignments.set([course.id, a.id, 'cutoff'].join(':'), a.cutoffdate);
      if (inRange(a.duedate)) {
        items.push({ courseId: course.id, title: a.name, type: 'entrega', time: a.duedate });
      }
      if (a.cutoffdate > 0 && a.cutoffdate !== a.duedate && inRange(a.cutoffdate)) {
        items.push({
          courseId: course.id,
          title: a.name,
          type: 'data limite (cutoff)',
          time: a.cutoffdate,
        });
      }
    }
  }

  for (const e of events) {
    const courseId = e.course?.id ?? e.courseid;
    if (courseId == null || !courseById.has(courseId) || !inRange(e.timesort)) continue;
    const assignment = e.modulename === 'assign';
    const kind = ['cutoffdate', 'close'].includes(e.eventtype) ? 'cutoff' : e.eventtype;
    const expected = assignment
      ? knownAssignments.get([courseId, e.instance, kind].join(':'))
      : undefined;
    if (expected === e.timesort) continue;
    const discrepancia =
      expected === undefined
        ? undefined
        : expected
          ? 'Calendário diverge do trabalho (' + formatLisbon(fromUnix(expected)) + ')'
          : 'Trabalho sem data correspondente';
    items.push({
      ...(discrepancia ? { discrepancia } : {}),
      courseId,
      title: e.name,
      type:
        assignment && kind === 'cutoff'
          ? 'data limite (cutoff)'
          : assignment && kind && kind !== 'due'
            ? kind
            : (e.modulename && MODULE_TYPES[e.modulename]) || e.modulename || 'evento',
      time: e.timesort,
    });
  }

  return items
    .sort((a, b) => a.time - b.time || a.title.localeCompare(b.title, 'pt'))
    .map((i) => {
      const date = fromUnix(i.time);
      const course = courseById.get(i.courseId);
      return {
        cadeira: course?.shortname ?? String(i.courseId),
        cadeira_id: i.courseId,
        titulo: i.title,
        tipo: i.type,
        data: toLisbonIso(date),
        data_legivel: formatLisbon(date),
        falta: timeLeft(date, now),
        ...(i.discrepancia ? { discrepancia: i.discrepancia } : {}),
        timestamp: i.time,
      };
    });
}

/** Fetches every action event in [from, to], following Moodle's pagination. */
export async function fetchActionEvents(client: MoodleClient, from: number, to: number) {
  return (await calendarPage(client, from, to)).events;
}
async function calendarPage(client: MoodleClient, from: number, to: number, start?: number) {
  const all: CalendarEvent[] = [];
  let after = start;
  const seen = new Set<number>(start === undefined ? [] : [start]);
  for (let page = 0; page < MAX_EVENT_PAGES; page++) {
    const res = await client.call(
      'core_calendar_get_action_events_by_timesort',
      {
        timesortfrom: from,
        timesortto: to,
        limitnum: EVENT_PAGE_SIZE,
        ...(after !== undefined ? { aftereventid: after } : {}),
      },
      CalendarEventsResponse,
    );
    const fresh = res.events.filter((e) => !seen.has(e.id));
    if (res.events.length && !fresh.length) return { events: all, repeated: true, next: undefined };
    for (const e of fresh) {
      seen.add(e.id);
      all.push(e);
    }
    const last = res.events.at(-1)?.id ?? res.lastid ?? undefined;
    if (res.events.length < EVENT_PAGE_SIZE || last === undefined)
      return { events: all, repeated: false, next: undefined };
    after = last;
  }
  return { events: all, repeated: false, next: after };
}

/** Deadlines in the next `days` days for the given courses. */
export async function getDeadlines(
  client: MoodleClient,
  courses: CourseSummary[],
  days: number,
  now: Date,
  range?: { from: number; to: number },
  after?: number,
) {
  const from = range?.from ?? toUnix(now);
  const to = range?.to ?? from + days * 86400;
  const missing: string[] = [];
  if (!courses.length)
    return { from, to, deadlines: [], missing, repeated: false, next: undefined };
  // Keep authentication errors fatal even when the other source succeeds.
  function recover<T>(source: string, fallback: T) {
    return (error: unknown) => {
      if (error instanceof TokenInvalidError) throw error;
      missing.push(source);
      return fallback;
    };
  }
  const [assignments, page] = await Promise.all([
    client
      .call(
        'mod_assign_get_assignments',
        { courseids: courses.map((c) => c.id) },
        AssignmentsSchema,
      )
      .catch(recover('trabalhos', { courses: [] })),
    calendarPage(client, from, to, after).catch(
      recover('calendario', { events: [], next: undefined, repeated: false }),
    ),
  ]);
  if (missing.length === 2)
    throw new MoodleError('Não foi possível consultar os trabalhos nem o calendário.', 'deadlines');
  return {
    from,
    to,
    missing,
    repeated: page.repeated,
    next: page.next,
    deadlines: mergeDeadlines(assignments, page.events, courses, from, to, now),
  };
}
