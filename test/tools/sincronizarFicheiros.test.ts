vi.mock('../../src/database/keyring.js', () => ({ databaseKey: () => 'a'.repeat(64) }));
import { accountPath, openDatabase, reconcile } from '../../src/database/store.js';
import { access, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sincronizarFicheiros, summaryText } from '../../src/tools/sincronizarFicheiros.js';
import { FakeMoodle } from '../helpers/fakeMoodle.js';
import { pdf } from '../helpers/pdf.js';
import { connect, testConfig, textOf } from '../helpers/mcp.js';

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

interface Out {
  dry_run: boolean;
  cadeiras: number;
  totais: { novos: number; atualizados: number; links: number };
  novos: string[];
  listas_truncadas: boolean;
}

describe('sincronizar_ficheiros (via MCP)', () => {
  let tmp: string;
  let root: string;
  let moodle: FakeMoodle;

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'moodle-tool-'));
    vi.stubEnv('MOODLE_SQLITE_DIR', join(tmp, 'db'));
    root = join(tmp, 'MoodleISEP');
    moodle = new FakeMoodle();
    moodle.setCourse(101, [
      {
        section: 1,
        name: 'Introdução',
        modules: [
          {
            id: 11,
            name: 'Aula',
            modname: 'resource',
            contextid: 500,
            files: [{ ctx: 500, path: '/', name: 'aula01.pdf', modified: 1 }],
          },
          { id: 12, name: 'Link', modname: 'url', url: 'https://example.test/x' },
        ],
      },
    ]);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    return rm(tmp, { recursive: true, force: true });
  });

  const start = () =>
    connect(moodle.fetch().fetch, { config: { ...testConfig, downloadDir: root } });

  it('indexes distinct files once, finds the right page and drops stale matches', async () => {
    const files = moodle.courses.get(101)![0]!.modules[0]!.files!;
    const first = files[0]!;
    first.body = pdf('Arvores AVL').toString();
    files.push({ ...first, name: 'Exame.pdf' });
    const { client } = await start();
    const call = (name: string, args: Record<string, unknown>) =>
      client.callTool({ name, arguments: args });
    const sync = () => call('sincronizar_ficheiros', { cadeira: 'arqcp' });
    const find = () =>
      call('pesquisar_materiais', {
        consulta: 'árvores AVL',
        seccao: 'introducao',
        cadeira: 'ARQCP',
      });
    expect((await sync()).structuredContent).toMatchObject({ indexacao: { indexed: 2 } });
    expect((await sync()).structuredContent).toMatchObject({ indexacao: { indexed: 0 } });
    const { resultados: results } = (await find()).structuredContent as {
      resultados: { material_id: number; pagina: number; nome: string }[];
    };
    expect(results).toHaveLength(2);
    const id = results.find((r) => r.nome === 'aula01.pdf')!.material_id;
    expect(results[0]!.pagina).toBe(2);
    const read = () => call('ler_documento', { material_id: id, pagina: 2 });
    expect(textOf(await read())).toContain('Arvores AVL');
    expect(
      (await call('pesquisar_materiais', { consulta: 'exame', campo: 'nome' })).structuredContent,
    ).toMatchObject({ resultados: [{ nome: 'Exame.pdf' }] });
    first.modified++;
    first.body = pdf('Grafos').toString();
    files.pop();
    expect((await sync()).structuredContent).toMatchObject({ indexacao: { indexed: 1 } });
    expect((await find()).structuredContent).toEqual({ resultados: [] });
    expect(textOf(await read())).toContain('Grafos');
    files.pop();
    await sync();
    expect((await read()).isError).toBe(true);
  });
  it('skips installers unless their extension is explicitly allowed, including dry runs', async () => {
    const files = moodle.courses.get(101)![0]!.modules[0]!.files!;
    const extensions = ['EXE', 'msi', 'dmg', 'pkg', 'deb', 'rpm', 'AppImage', 'apk', 'iso', 'zip'];
    files.splice(
      0,
      1,
      ...extensions.map((ext) => ({ ctx: 500, path: '/', name: 'setup.' + ext, modified: 1 })),
    );
    const { client, ctx } = await start();
    const sync = async (dry_run = false) =>
      (
        await client.callTool({
          name: 'sincronizar_ficheiros',
          arguments: { cadeira: 'arqcp', dry_run },
        })
      ).structuredContent;
    expect(await sync(true)).toMatchObject({ totais: { novos: 1, ignorados: 9 } });
    expect(await sync()).toMatchObject({ totais: { novos: 1, ignorados: 9 } });
    expect(moodle.downloads).toHaveLength(1);
    const path = accountPath(ctx.config.moodleUrl, (await ctx.courses.siteInfo()).userid);
    function set(value: string) {
      const db = openDatabase(path);
      try {
        db.prepare(
          "INSERT OR REPLACE INTO preferences(key,value) VALUES('allowed_installer_extensions',?)",
        ).run(value);
      } finally {
        db.close();
      }
    }
    set('[".exe"]');
    expect(await sync(true)).toMatchObject({ totais: { novos: 1, ignorados: 8 } });
    expect(await sync()).toMatchObject({ totais: { novos: 1, ignorados: 8 } });
    set('[]');
    files[0]!.modified++;
    expect(await sync()).toMatchObject({ totais: { atualizados: 0, ignorados: 9, removidos: 0 } });
    expect(moodle.downloads).toHaveLength(2);
    expect(await readFile(join(root, 'ARQCP/01 - Introdução/setup.EXE'), 'utf8')).toBe(
      'setup.EXE@1',
    );
  });

  it('filters videos by extension and media type with independent opt-ins', async () => {
    const files = moodle.courses.get(101)![0]!.modules[0]!.files!;
    for (const name of ['lecture.MP4', 'clip.webm', 'setup.exe', 'lecture.bin']) {
      files.push({
        ctx: 500,
        path: '/',
        name,
        modified: 1,
        mimetype: name.endsWith('.bin') ? 'video/mp4' : undefined,
      });
    }
    const { client, ctx } = await start();
    const sync = async (dry_run = false) =>
      (
        await client.callTool({
          name: 'sincronizar_ficheiros',
          arguments: { cadeira: 'arqcp', dry_run },
        })
      ).structuredContent;
    expect(await sync(true)).toMatchObject({ totais: { novos: 1, ignorados: 4 } });
    expect(await sync()).toMatchObject({ totais: { novos: 1, ignorados: 4 } });
    const db = openDatabase(
      accountPath(ctx.config.moodleUrl, (await ctx.courses.siteInfo()).userid),
    );
    try {
      db.prepare("INSERT INTO preferences(key,value) VALUES('allowed_video_extensions',?)").run(
        '[".mp4",".exe"]',
      );
    } finally {
      db.close();
    }
    expect(await sync()).toMatchObject({ totais: { novos: 1, ignorados: 3 } });
    expect(await exists(join(root, 'ARQCP/01 - Introdução/lecture.MP4'))).toBe(true);
    expect(moodle.downloads).toHaveLength(2);
  });

  it('is declared as non-destructive and idempotent', async () => {
    const { client } = await start();
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'sincronizar_ficheiros')!;
    expect(tool.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    });
  });

  it('dry_run for one course reports without writing', async () => {
    const { client } = await start();
    const res = await client.callTool({
      name: 'sincronizar_ficheiros',
      arguments: { cadeira: 'arqcp', dry_run: true },
    });
    expect(res.isError).toBeFalsy();
    const data = res.structuredContent as unknown as Out;
    expect(data).toMatchObject({
      dry_run: true,
      cadeiras: 1,
      novos: ['ARQCP/01 - Introdução/aula01.pdf'],
    });
    expect(data.totais.links).toBe(1);
    expect(textOf(res)).toContain('Simulação: nada foi descarregado');
    expect(textOf(res)).toContain('Seriam descarregados (novos) (1):');
    expect(await exists(root)).toBe(false);
    expect(await exists(join(tmp, 'db'))).toBe(false);
  });

  it('syncs, then reports nothing new on the second run', async () => {
    const { client } = await start();
    const first = await client.callTool({
      name: 'sincronizar_ficheiros',
      arguments: { cadeira: 'arqcp' },
    });
    expect((first.structuredContent as unknown as Out).totais.novos).toBe(1);
    expect(await exists(join(root, 'ARQCP/01 - Introdução/aula01.pdf'))).toBe(true);

    const second = await client.callTool({
      name: 'sincronizar_ficheiros',
      arguments: { cadeira: 'arqcp' },
    });
    expect((second.structuredContent as unknown as Out).totais).toMatchObject({
      novos: 0,
      atualizados: 0,
    });
    expect(textOf(second)).toContain('1 cadeira(s): 0 novos, 0 atualizados');
  });

  it('uses only SQLCipher and preserves local edits across catalog refreshes', async () => {
    vi.stubEnv('MOODLE_SQLITE_PATH', '');
    const { client, ctx } = await start();
    const course = { cadeira: 'arqcp' };
    const path = join(root, '.moodle-sync.json');
    const sync = async (dry_run = false) => {
      const response = await client.callTool({
        name: 'sincronizar_ficheiros',
        arguments: { ...course, dry_run },
      });
      expect(response.isError).toBeFalsy();
      return response.structuredContent as unknown as Out;
    };
    expect((await sync()).totais.novos).toBe(1);
    expect((await sync()).totais).toMatchObject({ novos: 0, atualizados: 0 });
    expect(await exists(path)).toBe(false);
    const db = openDatabase(
      accountPath(ctx.config.moodleUrl, (await ctx.courses.siteInfo()).userid),
    );
    try {
      const material = db.prepare('SELECT * FROM materials').get()!;
      expect(material).toMatchObject({ downloaded_modified: 1, sha256: expect.any(String) });
      reconcile(
        db,
        'materials',
        101,
        [
          {
            course_id: 101,
            file_key: String(material.file_key),
            name: 'aula01.pdf',
            modified_at: '2025-01-01',
          },
        ],
        'today',
      );
      expect(db.prepare('SELECT downloaded_modified,sha256 FROM materials').get()).toMatchObject({
        downloaded_modified: 1,
        sha256: material.sha256,
      });
    } finally {
      db.close();
    }
    await writeFile(path, 'ignored');
    expect((await sync(true)).totais.novos).toBe(0);
    const file = join(root, 'ARQCP/01 - Introdução/aula01.pdf');
    await writeFile(file, 'local changes');
    moodle.setCourse(101, [
      {
        section: 1,
        name: 'Introdução',
        modules: [
          {
            id: 11,
            name: 'Aula',
            modname: 'resource',
            contextid: 500,
            files: [{ ctx: 500, path: '/', name: 'aula01.pdf', modified: 2 }],
          },
        ],
      },
    ]);
    await sync();
    expect(await readFile(file, 'utf8')).toBe('local changes');
  });
  it('refuses file sync with storage disabled', async () => {
    vi.stubEnv('MOODLE_SQLITE_PATH', 'off');
    const { client } = await start();
    const r = await client.callTool({ name: 'sincronizar_ficheiros', arguments: {} });
    expect(r.isError).toBe(true);
    expect(await exists(root)).toBe(false);
  });
  it('without cadeira syncs every visible course', async () => {
    const { client } = await start();
    const res = await client.callTool({ name: 'sincronizar_ficheiros', arguments: {} });
    expect((res.structuredContent as unknown as Out).cadeiras).toBe(7);
  });

  it('sends progress notifications when the client asks for them', async () => {
    const { client } = await start();
    const progress: { progress: number; total?: number; message?: string }[] = [];
    await client.callTool(
      { name: 'sincronizar_ficheiros', arguments: { cadeira: 'arqcp', dry_run: true } },
      undefined,
      { onprogress: (p) => void progress.push(p) },
    );
    expect(progress.map((p) => [p.progress, p.total])).toEqual([
      [0, 1],
      [1, 1],
    ]);
    expect(progress[0]!.message).toContain('ARQCP(85515)');
  });

  it('refuses to run two syncs at the same time', async () => {
    const { ctx } = await start();
    const args = { cadeira: 'arqcp', dry_run: true };
    const [a, b] = await Promise.allSettled([
      sincronizarFicheiros(ctx, args),
      sincronizarFicheiros(ctx, args),
    ]);
    expect(a.status).toBe('fulfilled');
    expect(b.status).toBe('rejected');
    expect(String((b as PromiseRejectedResult).reason)).toContain('Já está a decorrer');
    // and the lock is released afterwards
    await expect(sincronizarFicheiros(ctx, args)).resolves.toBeDefined();
  });
});

describe('summaryText', () => {
  it('caps long lists', () => {
    const novos = Array.from({ length: 40 }, (_, i) => `f${i}.pdf`);
    const text = summaryText({
      pasta: '/x',
      dry_run: false,
      cadeiras: 1,
      novos,
      atualizados: [],
      ignorados: [{ ficheiro: 'big.mp4', motivo: '300 MB' }],
      erros: [{ item: 'a.pdf', erro: 'HTTP 404' }],
      conflitos: [],
      removidos: ['old.pdf'],
      links: 0,
    });
    expect(text).toContain('Novos (40):');
    expect(text).toContain('… e mais 15');
    expect(text).toContain('big.mp4 — 300 MB');
    expect(text).toContain('a.pdf — HTTP 404');
    expect(text).toContain('Removidos no Moodle (1):');
  });
});
