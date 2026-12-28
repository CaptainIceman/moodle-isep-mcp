import { accountPath } from '../database/store.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { MoodleError } from '../moodle/errors.js';
import { type SyncSummary, syncCourses } from '../sync/sync.js';
import { type ToolContext, ok, safely } from './common.js';

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

/** Lists returned to the model are capped; totals are always exact. */
const MAX_LIST = 200;
const MAX_TEXT_LINES = 25;

export const sincronizarInput = {
  cadeira: z
    .string()
    .min(1)
    .optional()
    .describe('Opcional: id, nome curto ou parte do nome. Sem cadeira, sincroniza todas.'),
  dry_run: z
    .boolean()
    .default(false)
    .describe('true = só mostra o que faria, sem descarregar nem escrever nada.'),
};

export const sincronizarOutput = {
  indexacao: z.object({ indexed: z.number(), needs_ocr: z.number(), error: z.number() }).optional(),
  pasta: z.string(),
  dry_run: z.boolean(),
  cadeiras: z.number(),
  totais: z.object({
    novos: z.number(),
    atualizados: z.number(),
    ignorados: z.number(),
    erros: z.number(),
    removidos: z.number(),
    links: z.number(),
  }),
  novos: z.array(z.string()),
  atualizados: z.array(z.string()),
  ignorados: z.array(z.object({ ficheiro: z.string(), motivo: z.string() })),
  erros: z.array(z.object({ item: z.string(), erro: z.string() })),
  conflitos: z.array(z.object({ original: z.string(), moodle: z.string() })),
  removidos: z.array(z.string()),
  listas_truncadas: z.boolean(),
};

class SyncBusyError extends MoodleError {
  override name = 'SyncBusyError';
  constructor() {
    super('Já está a decorrer uma sincronização. Espera que termine.', 'syncbusy');
  }
}

function section(title: string, items: string[]): string[] {
  if (items.length === 0) return [];
  const shown = items.slice(0, MAX_TEXT_LINES).map((i) => `  - ${i}`);
  const more = items.length > MAX_TEXT_LINES ? [`  … e mais ${items.length - MAX_TEXT_LINES}`] : [];
  return [`${title} (${items.length}):`, ...shown, ...more];
}

export function summaryText(s: SyncSummary): string {
  const head = s.dry_run
    ? `Simulação: nada foi descarregado nem escrito. Pasta: ${s.pasta}`
    : `Sincronização concluída em ${s.pasta}`;
  const counts =
    `${s.cadeiras} cadeira(s): ${s.novos.length} novos, ${s.atualizados.length} atualizados, ` +
    `${s.ignorados.length} ignorados, ${s.erros.length} erros, ` +
    `${s.removidos.length} removidos no Moodle (mantidos localmente), ${s.links} links não descarregados.`;
  return [
    head,
    counts,
    ...(s.indexacao
      ? [
          `Documentos indexados: ${s.indexacao.indexed}. Sem texto: ${s.indexacao.needs_ocr}. Falhas de indexação: ${s.indexacao.error}.`,
        ]
      : []),
    ...section(s.dry_run ? 'Seriam descarregados (novos)' : 'Novos', s.novos),
    ...section(s.dry_run ? 'Seriam atualizados' : 'Atualizados', s.atualizados),
    ...section(
      'Ignorados',
      s.ignorados.map((i) => `${i.ficheiro} — ${i.motivo}`),
    ),
    ...section(
      'Erros',
      s.erros.map((e) => `${e.item} — ${e.erro}`),
    ),
    ...section(
      'Conflitos (original preservado → Moodle)',
      s.conflitos.map((c) => c.original + ' → ' + c.moodle),
    ),
    ...section('Removidos no Moodle', s.removidos),
  ].join('\n');
}

function toOutput(s: SyncSummary) {
  const cap = <T>(xs: T[]): T[] => xs.slice(0, MAX_LIST);
  return {
    pasta: s.pasta,
    indexacao: s.indexacao,
    dry_run: s.dry_run,
    cadeiras: s.cadeiras,
    totais: {
      novos: s.novos.length,
      atualizados: s.atualizados.length,
      ignorados: s.ignorados.length,
      erros: s.erros.length,
      removidos: s.removidos.length,
      links: s.links,
    },
    novos: cap(s.novos),
    atualizados: cap(s.atualizados),
    ignorados: cap(s.ignorados),
    erros: cap(s.erros),
    conflitos: cap(s.conflitos),
    removidos: cap(s.removidos),
    listas_truncadas: [s.novos, s.atualizados, s.ignorados, s.erros, s.removidos, s.conflitos].some(
      (l) => l.length > MAX_LIST,
    ),
  };
}

let running = false;

export async function sincronizarFicheiros(
  ctx: ToolContext,
  args: { cadeira?: string; dry_run: boolean },
  extra?: Extra,
) {
  if (process.env.MOODLE_SQLITE_PATH === 'off')
    throw new Error('A sincronização de ficheiros requer SQLCipher.');
  if (running) throw new SyncBusyError();
  running = true;
  try {
    const all = await ctx.courses.listCourses();
    const courses = args.cadeira ? [await ctx.courses.resolve(args.cadeira)] : all;
    const progressToken = extra?._meta?.progressToken;

    const summary = await syncCourses(ctx.client, courses, {
      databasePath: accountPath(ctx.config.moodleUrl, (await ctx.courses.siteInfo()).userid),
      root: ctx.config.downloadDir,
      maxFileBytes: ctx.config.maxFileBytes,
      dryRun: args.dry_run,
      allCourses: all,
      ...(ctx.now ? { now: ctx.now } : {}),
      onProgress: async (done, total, message) => {
        if (progressToken === undefined || !extra) return;
        await extra
          .sendNotification({
            method: 'notifications/progress',
            params: { progressToken, progress: done, total, message },
          })
          .catch(() => undefined);
      },
    });
    return ok(summaryText(summary), toOutput(summary));
  } finally {
    running = false;
  }
}

export function registerSincronizarFicheiros(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'sincronizar_ficheiros',
    {
      title: 'Sincronizar ficheiros',
      description:
        'Descarrega para a pasta local os materiais (recursos e pastas) das cadeiras, só o que é novo ou mudou. ' +
        'Não escreve nada no Moodle e nunca apaga ficheiros locais. Sem cadeira, sincroniza todas (pode demorar). ' +
        'Usa quando a utilizadora pede para descarregar ou atualizar os materiais. ' +
        'Indexa o texto de PDFs e PowerPoints (.pptx) para pesquisar_materiais. ' +
        'Usa dry_run: true para simular sem descarregar nem indexar.',
      inputSchema: sincronizarInput,
      outputSchema: sincronizarOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    safely((args: { cadeira?: string | undefined; dry_run: boolean }, extra: Extra) =>
      sincronizarFicheiros(
        ctx,
        args.cadeira ? { cadeira: args.cadeira, dry_run: args.dry_run } : { dry_run: args.dry_run },
        extra,
      ),
    ),
  );
}
