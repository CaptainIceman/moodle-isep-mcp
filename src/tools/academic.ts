import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { State, available, grades, quizzes, submissionStates } from '../moodle/academic.js';
import { MoodleError } from '../moodle/errors.js';
import { AssignmentsResponse } from '../moodle/schemas.js';
import { type ToolContext, ok, safely, UNTRUSTED_NOTE } from './common.js';

const cadeira = z.string().min(1).describe('Nome ou id da cadeira.');
const annotations = { readOnlyHint: true, openWorldHint: true };
const optionalCourse = { cadeira: cadeira.optional() };
type CourseArgs = z.infer<z.ZodObject<typeof optionalCourse>>;
const quizInput = { cadeira, questionario_id: z.number().int().positive().optional() };
async function selected(ctx: ToolContext, query?: string) {
  return query ? [await ctx.courses.resolve(query)] : ctx.courses.listCourses();
}

export function registerAcademic(server: McpServer, ctx: ToolContext) {
  server.registerTool(
    'estado_entregas',
    {
      title: 'Estado das entregas',
      description:
        'Mostra trabalhos, incluindo os sem prazo, e distingue o estado da entrega do atraso. ' +
        UNTRUSTED_NOTE,
      inputSchema: optionalCourse,
      annotations,
      outputSchema: {
        resultados_parciais: z.boolean(),
        entregas: z.array(
          z.object({
            cadeira: z.string(),
            cadeira_id: z.number(),
            trabalho_id: z.number(),
            titulo: z.string(),
            estado: State,
            atrasado: z.boolean().nullable(),
            prazo: z.string().nullable(),
            prorrogacao: z.string().nullable(),
          }),
        ),
      },
    },
    safely(async (args: CourseArgs) => {
      const courses = await selected(ctx, args.cadeira);
      const info = await ctx.courses.siteInfo();
      if (!available(info, 'mod_assign_get_assignments'))
        throw new MoodleError(
          'O token não autoriza a consulta de trabalhos.',
          'unavailablefunction',
        );
      const byId = new Map(courses.map((c) => [c.id, c.shortname]));
      const response = courses.length
        ? await ctx.client.call(
            'mod_assign_get_assignments',
            { courseids: courses.map((c) => c.id) },
            AssignmentsResponse,
          )
        : { courses: [] };
      const tasks = response.courses
        .filter((c) => byId.has(c.id))
        .flatMap((c) => c.assignments.filter((a) => a.course === c.id));
      const { state } = await submissionStates(
        ctx.client,
        info,
        tasks.map((a) => a.id),
        ctx.now?.() ?? new Date(),
      );
      const entregas = tasks.map((a) => ({
        cadeira: byId.get(a.course) ?? String(a.course),
        cadeira_id: a.course,
        trabalho_id: a.id,
        titulo: a.name,
        ...state(a.id, a.duedate),
      }));
      const partial = entregas.some((e) => e.estado === 'desconhecido');
      const lines = entregas.map(
        (e) =>
          e.cadeira +
          ' · ' +
          e.titulo +
          ' — ' +
          e.estado.replace('_', ' ') +
          ' · ' +
          (e.prazo ?? 'sem prazo') +
          (e.prorrogacao ? ' (prorrogação)' : '') +
          (e.atrasado === null
            ? ' · atraso desconhecido'
            : e.atrasado
              ? ' · com atraso'
              : ' · sem atraso'),
      );
      if (partial)
        lines.unshift('Estado desconhecido em alguns trabalhos. O Moodle não confirmou a entrega.');
      return ok(lines.join('\n') || 'Nenhum trabalho encontrado.', {
        resultados_parciais: partial,
        entregas,
      });
    }),
  );
  server.registerTool(
    'notas',
    {
      title: 'Notas',
      description:
        'Consulta as notas publicadas pelo Moodle. Sem cadeira mostra o resumo. Com cadeira procura as avaliações individuais. Não deduz médias nem notas de aprovação. ' +
        UNTRUSTED_NOTE,
      annotations,
      inputSchema: optionalCourse,
      outputSchema: {
        resumo: z.boolean(),
        notas: z.array(
          z.object({
            cadeira: z.string(),
            cadeira_id: z.number(),
            elemento: z.string(),
            nota: z.string().nullable(),
          }),
        ),
      },
    },
    safely(async (args: CourseArgs) => {
      const courses = await selected(ctx, args.cadeira);
      const data = await grades(ctx.client, await ctx.courses.siteInfo(), courses, !!args.cadeira);
      const lines = data.notas.map(
        (n) => n.cadeira + ' · ' + n.elemento + ' — ' + (n.nota ?? 'nota indisponível'),
      );
      if (!lines.length) lines.push('Sem notas visíveis.');
      if (data.resumo && args.cadeira) lines.unshift('Só está disponível o resumo da cadeira.');
      return ok(lines.join('\n'), data);
    }),
  );
  server.registerTool(
    'tentativas_questionarios',
    {
      title: 'Tentativas de questionários',
      description:
        'Lista as tuas tentativas de questionários numa cadeira, com estado e datas. Opcionalmente filtra por questionario_id. ' +
        UNTRUSTED_NOTE,
      annotations,
      inputSchema: quizInput,
      outputSchema: {
        resultados_parciais: z.boolean(),
        questionarios: z.array(
          z.object({
            questionario_id: z.number().nullable(),
            titulo: z.string(),
            tentativas: z
              .array(
                z.object({
                  numero: z.number(),
                  estado: z.string(),
                  inicio: z.string().nullable(),
                  fim: z.string().nullable(),
                }),
              )
              .nullable(),
          }),
        ),
      },
    },
    safely(async (args: z.infer<z.ZodObject<typeof quizInput>>) => {
      const course = await ctx.courses.resolve(args.cadeira);
      const questionarios = await quizzes(
        ctx.client,
        await ctx.courses.siteInfo(),
        course.id,
        args.questionario_id,
      );
      const lines = questionarios.map(
        (q) =>
          q.titulo +
          ' (' +
          (q.questionario_id ?? 'ID indisponível') +
          ') — ' +
          (q.tentativas === null
            ? 'consulta indisponível'
            : q.tentativas
                .map(
                  (a) =>
                    '#' +
                    a.numero +
                    ' ' +
                    a.estado +
                    ' ' +
                    [a.inicio, a.fim].filter(Boolean).join(' → '),
                )
                .join(', ') || 'sem tentativas'),
      );
      return ok(lines.join('\n') || 'Sem questionários visíveis.', {
        questionarios,
        resultados_parciais: questionarios.some((q) => q.tentativas === null),
      });
    }),
  );
}
