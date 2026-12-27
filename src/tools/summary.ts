import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DatabaseSync } from '../database/cipher.js';
import { existsSync } from 'node:fs';
import type { z } from 'zod';
import { accountPath, openDatabase } from '../database/store.js';
import {
  consultarNovidades,
  newsFilters,
  newsOutput,
  resumoAcademico,
  summaryFilters,
  summaryOutput,
} from '../database/summary.js';
import { MoodleError } from '../moodle/errors.js';
import { ok, safely, UNTRUSTED_NOTE, type ToolContext } from './common.js';

async function withSnapshot<T>(
  ctx: ToolContext,
  write: boolean,
  query: (db: DatabaseSync, now: Date) => T,
) {
  const info = await ctx.courses.siteInfo();
  const path = accountPath(ctx.config.moodleUrl, info.userid);
  if (!existsSync(path)) throw new MoodleError('Executa sincronizar_dados primeiro.', 'nosync');
  const db = openDatabase(path);
  try {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    if (!db.prepare('SELECT 1 FROM sync_status WHERE last_success IS NOT NULL LIMIT 1').get())
      throw new MoodleError('Executa sincronizar_dados primeiro.', 'nosync');
    const result = query(db, ctx.now?.() ?? new Date());
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}

function warnings(data: { fontes_incompletas: string[]; dados_desatualizados: boolean }) {
  const lines: string[] = [];
  if (data.fontes_incompletas.length)
    lines.push('Dados incompletos em ' + data.fontes_incompletas.join(', ') + '.');
  if (data.dados_desatualizados)
    lines.push('Há dados com mais de 24 horas. Executa sincronizar_dados.');
  return lines;
}
function newsLines(data: z.infer<z.ZodObject<typeof newsOutput>>['novidades']) {
  return data.map((n) => [n.created_at, n.cadeira, n.title, n.message].filter(Boolean).join(' · '));
}

export function registerSummary(server: McpServer, ctx: ToolContext) {
  server.registerTool(
    'consultar_novidades',
    {
      title: 'Consultar novidades',
      description:
        'Consulta notificações locais, das mais recentes para as mais antigas. Filtra por cadeira, tipo, dias, apenas_nao_lidas ou depois_id. Para continuar, usa proximo_antes_id em antes_id. Só usa marcar_como_lidas se o utilizador pedir. ' +
        UNTRUSTED_NOTE,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      inputSchema: newsFilters,
      outputSchema: newsOutput,
    },
    safely(async (args: z.infer<z.ZodObject<typeof newsFilters>>) =>
      withSnapshot(ctx, args.marcar_como_lidas, (db, now) => {
        const data = consultarNovidades(db, args, now);
        const lines = newsLines(data.novidades);
        if (!lines.length) lines.push('Sem novidades para estes filtros.');
        if (data.proximo_antes_id !== null)
          lines.push('Continua com antes_id=' + data.proximo_antes_id);
        return ok([...lines, ...warnings(data)].join('\n'), data);
      }),
    ),
  );
  server.registerTool(
    'resumo_academico',
    {
      title: 'Resumo académico',
      description:
        'Resume os dados locais da última sincronização. Inclui prazos, atrasos confirmados, notas, materiais, avisos e novidades por ler. Por defeito, 7 dias e 5 itens por secção. ' +
        UNTRUSTED_NOTE,
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: summaryFilters,
      outputSchema: summaryOutput,
    },
    safely(async (args: z.infer<z.ZodObject<typeof summaryFilters>>) =>
      withSnapshot(ctx, false, (db, now) => {
        const data = resumoAcademico(db, args, now);
        const lines = ['Resumo académico · ' + args.dias + ' dia(s)', ...warnings(data)];
        for (const [label, section] of [
          ['Próximas 24 horas', data.proximas_24h],
          ['Restantes dias', data.proximos_dias],
          ['Em atraso', data.em_atraso],
          ['Notas recentes', data.notas_recentes],
          ['Materiais recentes', data.materiais_recentes],
          ['Avisos', data.avisos],
        ] as const) {
          lines.push(label + ' (' + section.total + ')');
          for (const item of section.itens)
            lines.push(
              [
                item.cadeira,
                item.nome,
                item.data,
                item.estado,
                item.autor,
                item.nota === undefined
                  ? null
                  : String(item.nota) + (item.maximo === null ? '' : ' / ' + item.maximo),
              ]
                .filter(Boolean)
                .join(' · '),
            );
        }
        lines.push('Por ler (' + data.nao_lidas + ')', ...newsLines(data.novidades));
        return ok(lines.join('\n'), data);
      }),
    ),
  );
}
