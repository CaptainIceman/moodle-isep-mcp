import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { MoodleError } from '../moodle/errors.js';
import { getDeadlines } from '../moodle/deadlines.js';
import { lisbonRange, fromUnix, toLisbonIso } from '../util/dates.js';
import { type ToolContext, UNTRUSTED_NOTE, ok, safely } from './common.js';

export const prazosInput = {
  periodo: z
    .enum(['hoje', 'amanha', 'esta_semana', 'proxima_semana', 'este_mes', 'intervalo'])
    .optional()
    .describe('Substitui dias. Para intervalo indica inicio e fim inclusivos em AAAA-MM-DD.'),
  inicio: z.iso.date().optional(),
  fim: z.iso.date().optional(),
  apos_evento: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      'Continua o calendário com os mesmos filtros. Os trabalhos voltam a ser consultados.',
    ),
  dias: z
    .number()
    .int()
    .min(1)
    .max(90)
    .default(14)
    .describe('Quantos dias para a frente procurar (1–90). Por defeito 14.'),
  cadeira: z
    .string()
    .min(1)
    .optional()
    .describe('Opcional: id, nome curto (ex.: "arqcp") ou parte do nome da cadeira.'),
};

const DeadlineOut = z.object({
  cadeira: z.string(),
  cadeira_id: z.number(),
  titulo: z.string(),
  tipo: z.string(),
  data: z.string(),
  data_legivel: z.string(),
  falta: z.string(),
  discrepancia: z.string().optional(),
  timestamp: z.number(),
});

export const prazosOutput = {
  resultados_parciais: z.boolean(),
  fontes_indisponiveis: z.array(z.string()),
  pagina_repetida: z.boolean(),
  proximo_evento: z.number().optional(),
  desde: z.string(),
  ate: z.string(),
  prazos: z.array(DeadlineOut),
};

export async function prazos(ctx: ToolContext, args: z.infer<z.ZodObject<typeof prazosInput>>) {
  if (
    args.periodo === 'intervalo' &&
    (!args.inicio ||
      !args.fim ||
      args.inicio > args.fim ||
      Date.parse(args.fim) - Date.parse(args.inicio) >= 90 * 86400000)
  )
    throw new MoodleError(
      'Indica inicio e fim por ordem cronológica, até 90 dias inclusivos.',
      'intervalo',
    );
  const now = ctx.now?.() ?? new Date();
  const courses = args.cadeira
    ? [await ctx.courses.resolve(args.cadeira)]
    : await ctx.courses.listCourses();

  const range = args.periodo ? lisbonRange(now, args.periodo, args.inicio, args.fim) : undefined;
  const { from, to, deadlines, missing, repeated, next } = await getDeadlines(
    ctx.client,
    courses,
    args.dias,
    now,
    range,
    args.apos_evento,
  );
  const partial = !!missing.length || repeated || next !== undefined;
  const window = range
    ? 'de ' + toLisbonIso(fromUnix(from)) + ' até ' + toLisbonIso(fromUnix(to))
    : 'nos próximos ' + args.dias + ' dias';
  const warning = [
    missing.length ? 'Fontes indisponíveis — ' + missing.join(', ') : '',
    repeated ? 'Página repetida no calendário.' : '',
    next !== undefined ? 'Limite do calendário atingido. Continua com apos_evento=' + next : '',
  ]
    .filter(Boolean)
    .join(' ');
  const scope = args.cadeira ? ` em ${courses[0]?.shortname}` : '';
  const text = deadlines.length
    ? `${deadlines.length} prazo(s)${scope} ${window} (hora de Lisboa):\n` +
      deadlines
        .map(
          (d) =>
            `- ${d.data_legivel} (${d.falta}) · ${d.cadeira} · ${d.tipo} · ${d.titulo}${d.discrepancia ? ' · ' + d.discrepancia : ''}`,
        )
        .join('\n')
    : partial
      ? 'Consulta incompleta. Nenhum prazo confirmado.'
      : `Sem prazos${scope} ${window}.`;

  return ok(partial ? 'Resultados parciais. ' + warning + '\n' + text : text, {
    resultados_parciais: partial,
    fontes_indisponiveis: missing,
    pagina_repetida: repeated,
    ...(next !== undefined ? { proximo_evento: next } : {}),
    desde: toLisbonIso(fromUnix(from)),
    ate: toLisbonIso(fromUnix(to)),
    prazos: deadlines,
  });
}

export function registerPrazos(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'prazos',
    {
      title: 'Prazos',
      description:
        'Lista entregas de trabalhos e outros prazos do Moodle (testes, eventos com ação) nos próximos dias, ' +
        'ordenados por data, em hora de Lisboa, com o tempo que falta. ' +
        'Usa quando a utilizadora pergunta o que tem para entregar ou quando acaba um prazo. ' +
        'Não indica se a entrega já foi submetida. ' +
        UNTRUSTED_NOTE,
      inputSchema: prazosInput,
      outputSchema: prazosOutput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safely((args: z.infer<z.ZodObject<typeof prazosInput>>) => prazos(ctx, args)),
  );
}
