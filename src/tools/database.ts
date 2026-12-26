import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { accountPath, openDatabase, sources, supported } from '../database/store.js';
import { syncDatabase } from '../database/sync.js';
import { MoodleError } from '../moodle/errors.js';
import { type ToolContext, ok, safely } from './common.js';

const input = {
  modo: z.enum(['auto', 'completa', 'parcial']).default('auto'),
  cadeira: z.string().min(1).optional(),
  categorias: z.array(z.enum(sources)).min(1).optional(),
};
export function registerDatabase(server: McpServer, ctx: ToolContext) {
  if (process.env.MOODLE_SQLITE_PATH === 'off' || !supported()) return;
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
          const data = await syncDatabase(
            db,
            ctx.client,
            info,
            ctx.config.downloadDir,
            args,
            ctx.now?.(),
          );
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
          return ok([changes + ' registo(s) alterado(s) no SQLite.', ...warnings].join('\n'), data);
        } finally {
          db.close();
        }
      } finally {
        busy = false;
      }
    }),
  );
}
