import { registerDocuments } from './documents.js';
import { registerSummary } from './summary.js';
import { existsSync } from 'node:fs';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { accountPath, openDatabase, sources } from '../database/store.js';
import { syncDatabase } from '../database/sync.js';
import { MoodleError } from '../moodle/errors.js';
import { type ToolContext, ok, safely, UNTRUSTED_NOTE } from './common.js';

const input = {
  modo: z.enum(['auto', 'completa', 'parcial']).default('auto'),
  cadeira: z.string().min(1).optional(),
  categorias: z.array(z.enum(sources)).min(1).optional(),
};
export function registerDatabase(server: McpServer, ctx: ToolContext) {
  if (process.env.MOODLE_SQLITE_PATH === 'off') return;
  registerSummary(server, ctx);
  registerDocuments(server, ctx);
  const source = z.enum(['courses', 'activities', 'grades', 'materials', 'forums', 'discussions']);
  const filters = {
    categorias: z.array(source).min(1).max(6).optional(),
    cadeira_id: z.number().int().positive().optional(),
    limite: z.number().int().min(1).max(100).default(50),
    inicio: z.number().int().nonnegative().default(0).describe('Número de resultados a saltar.'),
  };
  const removed = z.object({
    source,
    id: z.number().int(),
    course_id: z.number().int(),
    name: z.string(),
    removed_at: z.string(),
  });
  server.registerTool(
    'listar_removidos',
    {
      title: 'Registos removidos',
      description:
        'Lista os itens atualmente marcados como removidos no SQLite. A data indica a deteção durante a sincronização. A perda de visibilidade também pode causar uma remoção. ' +
        UNTRUSTED_NOTE,
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: filters,
      outputSchema: { removidos: z.array(removed), proximo_inicio: z.number().nullable() },
    },
    safely(async (args: z.infer<z.ZodObject<typeof filters>>) => {
      const info = await ctx.courses.siteInfo();
      const path = accountPath(ctx.config.moodleUrl, info.userid);
      if (!existsSync(path)) throw new MoodleError('Executa sincronizar_dados primeiro.', 'nosync');
      const db = openDatabase(path);
      try {
        if (!db.prepare('SELECT 1 FROM sync_status WHERE last_success IS NOT NULL LIMIT 1').get())
          throw new MoodleError('Ainda não há sincronizações concluídas.', 'nosync');
        const categories = args.categorias ?? source.options;
        const rows = db
          .prepare(
            `SELECT * FROM removed_items WHERE source IN (${categories.map(() => '?').join(',')})
        AND (? IS NULL OR course_id=?) ORDER BY removed_at DESC,source,id LIMIT ? OFFSET ?`,
          )
          .all(
            ...categories,
            args.cadeira_id ?? null,
            args.cadeira_id ?? null,
            args.limite + 1,
            args.inicio,
          );
        const removidos = z.array(removed).parse(rows.slice(0, args.limite));
        const proximo_inicio = rows.length > args.limite ? args.inicio + args.limite : null;
        const lines = removidos.map(
          (r) =>
            r.removed_at + ' · ' + r.source + ' · ' + r.name + ' (cadeira ' + r.course_id + ')',
        );
        if (!lines.length)
          lines.push('Sem registos removidos nos dados locais para esta consulta.');
        if (proximo_inicio !== null) lines.push('Continua com inicio=' + proximo_inicio);
        return ok(lines.join('\n'), { removidos, proximo_inicio });
      } finally {
        db.close();
      }
    }),
  );
  let busy = false;
  server.registerTool(
    'sincronizar_dados',
    {
      title: 'Sincronizar dados académicos',
      description:
        'Atualiza o SQLite local a partir do Moodle, sem descarregar ficheiros. Sem filtros, auto faz a primeira sincronização completa e repete-a após sete dias. A parcial inclui trabalhos, notas, fóruns e discussões por defeito.',
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      inputSchema: input,
      outputSchema: {
        completa: z.boolean(),
        resultados_parciais: z.boolean(),
        resultados: z.array(
          z.object({
            source: z.enum(sources),
            course_id: z.number().nullable(),
            status: z.enum(['success', 'partial', 'error']),
            changes: z.number(),
            access_warnings: z.number().optional(),
          }),
        ),
      },
    },
    safely(async (args: z.infer<z.ZodObject<typeof input>>) => {
      if (busy) throw new MoodleError('Sincronização já em curso.', 'busy');
      if (args.modo === 'completa' && args.categorias)
        throw new MoodleError('Escolhe categorias ou sincronização completa.', 'selection');
      busy = true;
      try {
        const info = await ctx.courses.siteInfo();
        const db = openDatabase(accountPath(ctx.config.moodleUrl, info.userid));
        try {
          const data = await syncDatabase(db, ctx.client, info, args, ctx.now?.());
          const changes = data.resultados.reduce((n, r) => n + r.changes, 0);
          const warnings = data.resultados
            .filter((r) => r.status !== 'success')
            .map(
              (r) =>
                r.source +
                ' (' +
                r.course_id +
                ') — ' +
                (r.status === 'partial' ? 'incompleta' : 'falhou'),
            );
          const restrictions = data.resultados
            .filter((r) => r.access_warnings)
            .map(
              (r) =>
                `Trabalhos (${r.course_id}) — ${r.access_warnings} aviso(s) de acesso restrito.`,
            );
          return ok(
            [changes + ' registo(s) alterado(s) no SQLite.', ...warnings, ...restrictions].join(
              '\n',
            ),
            data,
          );
        } finally {
          db.close();
        }
      } finally {
        busy = false;
      }
    }),
  );
}
