import type { DatabaseSync } from './cipher.js';
import { z } from 'zod';
import { resolveCourse } from '../moodle/courses.js';
import { toLisbonIso } from '../util/dates.js';
import { sources } from './store.js';

const day = 86400000;
export const newsFilters = {
  cadeira: z.string().trim().min(1).optional(),
  tipo: z.string().trim().min(1).optional(),
  dias: z.number().int().min(1).max(365).optional(),
  apenas_nao_lidas: z.boolean().default(false),
  depois_id: z.number().int().nonnegative().optional(),
  antes_id: z.number().int().positive().optional(),
  limite: z.number().int().min(1).max(100).default(20),
  marcar_como_lidas: z.boolean().default(false),
};
export const summaryFilters = {
  cadeira: newsFilters.cadeira,
  dias: z.number().int().min(1).max(30).default(7),
  limite: z.number().int().min(1).max(20).default(5),
};
const notification = z.object({
  id: z.number(),
  course_id: z.number().nullable(),
  cadeira: z.string().nullable(),
  type: z.string(),
  title: z.string(),
  message: z.string(),
  created_at: z.string(),
  read_at: z.string().nullable(),
});
const freshness = {
  resultados_parciais: z.boolean(),
  fontes_incompletas: z.array(z.string()),
  ultima_sincronizacao: z.string().nullable(),
  dados_desatualizados: z.boolean(),
};
export const newsOutput = {
  ...freshness,
  novidades: z.array(notification),
  proximo_antes_id: z.number().nullable(),
};
const item = z.object({
  id: z.number(),
  course_id: z.number(),
  cadeira: z.string(),
  nome: z.string(),
  data: z.string(),
  estado: z.string().optional(),
  autor: z.string().nullable().optional(),
  nota: z.number().optional(),
  maximo: z.number().nullable().optional(),
});
const group = z.object({ total: z.number(), itens: z.array(item) });
export const summaryOutput = {
  ...freshness,
  proximas_24h: group,
  proximos_dias: group,
  em_atraso: group,
  materiais_recentes: group,
  avisos: group,
  notas_recentes: group,
  nao_lidas: z.number(),
  novidades: z.array(notification),
};

function courseId(db: DatabaseSync, query?: string) {
  if (!query) return null;
  const courses = z
    .array(z.object({ id: z.number(), shortname: z.string(), fullname: z.string() }))
    .parse(db.prepare('SELECT id,shortname,fullname FROM courses WHERE removed_at IS NULL').all());
  return resolveCourse(query, courses).id;
}

function coverage(db: DatabaseSync, course: number | null, now: Date) {
  const missing = new Set<string>();
  const times: string[] = [];
  const status = db
    .prepare(
      `SELECT c.id,s.source,s.status,s.last_success FROM courses c
 LEFT JOIN sync_status s ON s.course_id=c.id WHERE c.removed_at IS NULL AND (? IS NULL OR c.id=?)
 UNION ALL SELECT NULL,source,status,last_success FROM sync_status WHERE course_id IS NULL AND source='courses'`,
    )
    .all(course, course);
  const complete = new Map<number, Set<string>>();
  let courses = false;
  for (const row of status) {
    if (typeof row.last_success === 'string') times.push(row.last_success);
    if (row.id === null) {
      courses = row.status === 'success';
      continue;
    }
    const id = Number(row.id);
    const set = complete.get(id) ?? new Set<string>();
    if (row.status === 'success')
      set.add(row.source === 'grades_hidden' ? 'grades' : String(row.source));
    complete.set(id, set);
  }
  if (!courses) missing.add('courses');
  for (const set of complete.values())
    for (const source of sources) if (source !== 'courses' && !set.has(source)) missing.add(source);
  return {
    resultados_parciais: missing.size > 0,
    fontes_incompletas: [...missing],
    ultima_sincronizacao: times.sort().at(-1) ?? null,
    dados_desatualizados: !times.length || times.some((t) => now.getTime() - Date.parse(t) > day),
  };
}

function readNews(
  db: DatabaseSync,
  course: number | null,
  filters: Partial<z.infer<z.ZodObject<typeof newsFilters>>>,
  now: Date,
  limit: number,
) {
  const rows = db
    .prepare(
      `SELECT n.id,n.course_id,c.shortname AS cadeira,n.type,substr(n.title,1,200) AS title,
 substr(n.message,1,500) AS message,n.created_at,n.read_at
 FROM notifications n LEFT JOIN courses c ON c.id=n.course_id
 WHERE ($course IS NULL OR n.course_id=$course) AND ($type IS NULL OR n.type=$type)
 AND ($since IS NULL OR julianday(n.created_at)>=julianday($since))
 AND ($unread=0 OR n.read_at IS NULL) AND n.id>$after AND ($before IS NULL OR n.id<$before)
 ORDER BY n.id DESC LIMIT $limit`,
    )
    .all({
      course: course,
      type: filters.tipo ?? null,
      since: filters.dias ? new Date(+now - filters.dias * day).toISOString() : null,
      unread: Number(!!filters.apenas_nao_lidas),
      after: filters.depois_id ?? 0,
      before: filters.antes_id ?? null,
      limit: limit + 1,
    });
  const novidades = z.array(notification).parse(rows.slice(0, limit));
  return {
    novidades,
    proximo_antes_id: rows.length > limit ? (novidades.at(-1)?.id ?? null) : null,
  };
}

export function consultarNovidades(
  db: DatabaseSync,
  args: z.infer<z.ZodObject<typeof newsFilters>>,
  now = new Date(),
) {
  const course = courseId(db, args.cadeira);
  const result = readNews(db, course, args, now, args.limite);
  if (args.marcar_como_lidas) {
    const mark = db.prepare('UPDATE notifications SET read_at=? WHERE id=? AND read_at IS NULL');
    for (const n of result.novidades)
      if (n.read_at === null) {
        n.read_at = now.toISOString();
        mark.run(n.read_at, n.id);
      }
  }
  return { ...coverage(db, course, now), ...result };
}

export function resumoAcademico(
  db: DatabaseSync,
  args: z.infer<z.ZodObject<typeof summaryFilters>>,
  now = new Date(),
) {
  const course = courseId(db, args.cadeira);
  // Only internal SELECTs and ordering expressions are composed here.
  function section(sql: string, from: number | null, to: number, ascending = false) {
    const rows = db
      .prepare(
        `SELECT r.*,c.shortname AS cadeira,count(*) OVER() AS total FROM (${sql}) r JOIN courses c ON c.id=r.course_id
 WHERE c.removed_at IS NULL AND (? IS NULL OR c.id=?)
 AND (? IS NULL OR julianday(r.data)>=julianday(?)) AND julianday(r.data)<julianday(?)
 ORDER BY julianday(r.data) ${ascending ? 'ASC' : 'DESC'},r.id LIMIT ?`,
      )
      .all(
        course,
        course,
        from,
        from === null ? null : new Date(from).toISOString(),
        new Date(to).toISOString(),
        args.limite,
      );
    return {
      total: Number(rows[0]?.total ?? 0),
      itens: z
        .array(item)
        .parse(rows)
        .map((r) => ({ ...r, nome: r.nome.slice(0, 160), data: toLisbonIso(new Date(r.data)) })),
    };
  }
  const pending =
    "SELECT id,course_id,name AS nome,deadline AS data,coalesce(status,'desconhecido') AS estado FROM pending_activities";
  const since = +now - args.dias * day;
  const unread = db
    .prepare('SELECT count(*) AS total FROM unread_notifications WHERE (? IS NULL OR course_id=?)')
    .get(course, course);
  return {
    ...coverage(db, course, now),
    proximas_24h: section(pending, +now, +now + day, true),
    proximos_dias: section(pending, +now + day, +now + args.dias * day, true),
    em_atraso: section(
      pending +
        " WHERE status IN ('por_entregar','rascunho','notattempted','inprogress','overdue')",
      null,
      +now,
    ),
    materiais_recentes: section(
      'SELECT id,course_id,name AS nome,modified_at AS data FROM materials WHERE removed_at IS NULL',
      since,
      +now + 1,
    ),
    avisos: section(
      "SELECT d.id,f.course_id,d.title AS nome,d.created_at AS data,d.author AS autor FROM discussions d JOIN forums f ON f.id=d.forum_id WHERE f.type='news' AND f.removed_at IS NULL AND d.removed_at IS NULL",
      since,
      +now + 1,
    ),
    notas_recentes: section(
      'SELECT id,course_id,name AS nome,graded_at AS data,grade AS nota,max_grade AS maximo FROM course_grades WHERE grade IS NOT NULL',
      since,
      +now + 1,
    ),
    nao_lidas: Number(unread?.total ?? 0),
    novidades: readNews(db, course, { apenas_nao_lidas: true }, now, args.limite).novidades,
  };
}
