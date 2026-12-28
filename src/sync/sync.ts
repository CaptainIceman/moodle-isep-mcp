import { indexCourse } from '../documents/indexing.js';
import { courseFilter } from '../database/store.js';
import {
  allowedExtensions,
  downloadDatabase,
  readDownloads,
  saveDownloads,
} from '../database/downloads.js';
import { mkdir, lstat, readdir, rename, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { MoodleClient } from '../moodle/client.js';
import type { CourseSummary } from '../moodle/courses.js';
import { TokenInvalidError } from '../moodle/errors.js';
import { type MaterialFile, type MaterialModule, fetchMaterials } from '../moodle/materials.js';
import { formatBytes } from '../util/format.js';
import { logger } from '../util/logger.js';
import { redactError } from '../util/redact.js';
import {
  FileTooLargeError,
  downloadFile,
  mapLimit,
  matchesFile,
  publishNew,
} from './downloader.js';
import {
  type DownloadState,
  type ManifestEntry,
  decide,
  emptyManifest,
  manifestKey,
  markRemoved,
} from './manifest.js';
import {
  courseFolderName,
  filepathSegments,
  safeJoin,
  sanitizeSegment,
  sectionFolderName,
  withSuffix,
} from './paths.js';

export const MAX_CONCURRENT_DOWNLOADS = 2;
const installerSuffix = /\.(exe|msi|dmg|pkg|deb|rpm|appimage|apk|iso)[.\s]*$/i;
const videoSuffix =
  /\.(mp4|m4v|mov|avi|mkv|webm|wmv|mpg|mpeg|flv|ogv|3gp|3g2|mts|m2ts|vob|asf|f4v)[.\s]*$/i;

export interface SyncOptions {
  databasePath: string;
  root: string;
  maxFileBytes: number;
  dryRun: boolean;
  /** Every visible course, used to name course folders consistently (collisions). */
  allCourses: CourseSummary[];
  now?: () => Date;
  onProgress?: (done: number, total: number, message: string) => void | Promise<void>;
}

export interface SyncSummary {
  indexacao?: { indexed: number; needs_ocr: number; error: number };
  pasta: string;
  dry_run: boolean;
  cadeiras: number;
  novos: string[];
  atualizados: string[];
  ignorados: { ficheiro: string; motivo: string }[];
  erros: { item: string; erro: string }[];
  removidos: string[];
  conflitos: { original: string; moodle: string }[];
  links: number;
}

interface PlannedFile {
  key: string;
  file: MaterialFile;
  module: MaterialModule;
  contextid: number | string;
  localPath: string;
  action: 'novo' | 'atualizado' | null;
}

/** Course folder names, unique case-insensitively; duplicates get " (id)". */
export function assignCourseFolders(courses: CourseSummary[]): Map<number, string> {
  const names = new Map<number, string>();
  const used = new Set<string>();
  for (const c of [...courses].sort((a, b) => a.id - b.id)) {
    let name = courseFolderName(c.shortname);
    if (used.has(name.toLowerCase())) name = `${name} (${c.id})`;
    used.add(name.toLowerCase());
    names.set(c.id, name);
  }
  return names;
}

const toSegments = (localPath: string): string[] => localPath.split('/');

async function isFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * Synchronises the given courses into `root`. Incremental (manifest-driven),
 * never deletes local files, writes the manifest atomically after each course.
 */
export async function syncCourses(
  client: MoodleClient,
  courses: CourseSummary[],
  opts: SyncOptions,
): Promise<SyncSummary> {
  if (opts.dryRun) return syncLocked(client, courses, opts);
  await mkdir(opts.root, { recursive: true });
  const lock = join(opts.root, '.moodle-sync.lock');
  for (let i = 0; ; i++) {
    try {
      await mkdir(lock);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || i >= 600) throw e;
      await delay(100);
    }
  }
  try {
    return await syncLocked(client, courses, opts);
  } finally {
    await rmdir(lock);
  }
}

async function syncLocked(client: MoodleClient, courses: CourseSummary[], opts: SyncOptions) {
  const now = opts.now ?? (() => new Date());
  const summary: SyncSummary = {
    pasta: opts.root,
    dry_run: opts.dryRun,
    cadeiras: courses.length,
    novos: [],
    atualizados: [],
    ignorados: [],
    erros: [],
    removidos: [],
    conflitos: [],
    links: 0,
  };
  const folders = assignCourseFolders(opts.allCourses.length ? opts.allCourses : courses);

  const db = downloadDatabase(opts.databasePath, opts.dryRun);
  try {
    courses = courses.filter(courseFilter(db, now()));
    summary.cadeiras = courses.length;
    const manifest = db ? readDownloads(db, opts.root) : emptyManifest();
    const allowed = {
      installers: allowedExtensions(db, 'allowed_installer_extensions'),
      videos: allowedExtensions(db, 'allowed_video_extensions'),
    };
    const persist = (course: CourseSummary) => {
      if (!opts.dryRun && db) saveDownloads(db, opts.root, course, manifest, now().toISOString());
    };
    for (const [index, course] of courses.entries()) {
      await opts.onProgress?.(index, courses.length, `A sincronizar ${course.shortname}`);
      const courseDir = folders.get(course.id) ?? courseFolderName(course.shortname);
      try {
        await syncOne(client, course, courseDir, manifest, summary, opts, now, allowed);
      } catch (e) {
        if (e instanceof TokenInvalidError) {
          persist(course);
          throw e;
        }
        summary.erros.push({ item: course.shortname, erro: redactError(e) });
        logger.warn('sync failed for course', { course: course.id, error: redactError(e) });
        continue;
      }
      persist(course);
      if (db && !opts.dryRun) {
        const counts = await indexCourse(db, opts.root, course.id);
        const total = (summary.indexacao ??= { indexed: 0, needs_ocr: 0, error: 0 });
        total.indexed += counts.indexed;
        total.needs_ocr += counts.needs_ocr;
        total.error += counts.error;
      }
    }
    await opts.onProgress?.(courses.length, courses.length, 'Concluído');
    return summary;
  } finally {
    db?.close();
  }
}

async function syncOne(
  client: MoodleClient,
  course: CourseSummary,
  courseDir: string,
  manifest: DownloadState,
  summary: SyncSummary,
  opts: SyncOptions,
  now: () => Date,
  allowed: { installers: ReadonlySet<string>; videos: ReadonlySet<string> },
): Promise<void> {
  // Fresh data on purpose: the sync never uses the cache.
  const sections = await fetchMaterials(client, course.id);

  const reserved = new Set<string>();
  const sharedPaths = new Set<string>();
  for (const entry of Object.values(manifest.files)) {
    const path = entry.localPath.toLowerCase();
    if (reserved.has(path)) sharedPaths.add(path);
    reserved.add(path);
  }
  for (const path of [...summary.novos, ...summary.atualizados]) reserved.add(path.toLowerCase());
  const directories = new Map<string, Map<string, string>>();
  async function diskName(path: string, refresh = false) {
    const parts = toSegments(path);
    const name = parts.pop() ?? 'ficheiro';
    const dir = safeJoin(opts.root, ...parts);
    let names = directories.get(dir);
    if (!names || refresh) {
      try {
        names = new Map((await readdir(dir)).map((n) => [n.toLowerCase(), n]));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        names = new Map();
      }
      directories.set(dir, names);
    }
    const actual = names.get(name.toLowerCase());
    return actual ? [...parts, actual].join('/') : undefined;
  }
  async function redirect(p: PlannedFile, original: string) {
    const parts = toSegments(p.localPath);
    const name = parts.pop() ?? 'ficheiro';
    for (let n = 1; ; n++) {
      const tag = 'm' + p.module.id + (n === 1 ? '' : '-' + n);
      const path = [...parts, withSuffix(name, tag)].join('/');
      if ((await diskName(path)) || reserved.has(path.toLowerCase())) continue;
      reserved.add(path.toLowerCase());
      p.localPath = path;
      summary.conflitos.push({ original, moodle: path });
      return;
    }
  }
  const seen = new Set<string>();
  const planned: PlannedFile[] = [];
  const sectionNames = new Map<string, string>();
  const fresh: {
    key: string;
    segments: string[];
    file: MaterialFile;
    module: MaterialModule;
    contextid: number | string;
  }[] = [];

  for (const section of sections) {
    const sectionDir = sectionFolderName(section.numero, section.nome);
    for (const module of section.modulos) {
      if (module.tipo === 'url') summary.links++;
      const contextid = module.contextid ?? `m${module.id}`;
      for (const file of module.ficheiros) {
        const key = manifestKey(course.id, contextid, file.caminho, file.nome);
        if (seen.has(key)) continue;
        seen.add(key);
        sectionNames.set(key, section.nome);
        const segments = [
          courseDir,
          sectionDir,
          ...(module.tipo === 'folder' ? [sanitizeSegment(module.nome, 'pasta')] : []),
          ...filepathSegments(file.caminho),
          sanitizeSegment(file.nome, 'ficheiro'),
        ];
        const existing = manifest.files[key];
        const path = existing?.localPath ?? segments.join('/');
        const names = [file.nome, path];
        const installer = names
          .map((name) => installerSuffix.exec(name)?.[1]?.toLowerCase())
          .find((ext) => ext && !allowed.installers.has(ext));
        const video = names
          .map((name) => videoSuffix.exec(name)?.[1]?.toLowerCase())
          .find((ext) => ext && !allowed.videos.has(ext));
        const videoType =
          file.mimetype?.toLowerCase().startsWith('video/') &&
          !allowed.videos.has(/\.([a-z0-9]+)[.\s]*$/i.exec(file.nome)?.[1]?.toLowerCase() ?? '');
        if (installer || video || videoType) {
          if (existing && !opts.dryRun) delete existing.status;
          summary.ignorados.push({
            ficheiro: path,
            motivo: installer
              ? `.${installer} bloqueado por defeito (allowed_installer_extensions)`
              : 'Vídeo bloqueado por defeito (allowed_video_extensions)',
          });
          continue;
        }
        if (existing) {
          planned.push({
            key,
            file,
            module,
            contextid,
            localPath: existing.localPath,
            action: null,
          });
        } else {
          fresh.push({ key, segments, file, module, contextid });
        }
      }
    }
  }

  // New files: pick a unique path (case-insensitive, as on macOS/Windows).
  for (const f of fresh) {
    planned.push({
      localPath: f.segments.join('/'),
      key: f.key,
      file: f.file,
      module: f.module,
      contextid: f.contextid,
      action: null,
    });
  }

  // Decide what to download.
  for (const p of planned) {
    const entry = manifest.files[p.key];
    if (entry) entry.section = sectionNames.get(p.key);
    const exists = entry ? await isFile(safeJoin(opts.root, ...toSegments(p.localPath))) : false;
    p.action = decide(entry, p.file.timemodified, exists);
    if (p.action && p.file.tamanho > opts.maxFileBytes) {
      summary.ignorados.push({
        ficheiro: p.localPath,
        motivo: `${formatBytes(p.file.tamanho)}, acima do limite de ${formatBytes(opts.maxFileBytes)}`,
      });
      p.action = null;
    }
    if (p.action) {
      const disk = await diskName(p.localPath);
      const shared = entry
        ? sharedPaths.has(p.localPath.toLowerCase())
        : reserved.has(p.localPath.toLowerCase());
      if (
        shared ||
        (disk &&
          (!exists ||
            !entry?.sha256 ||
            !(await matchesFile(safeJoin(opts.root, ...toSegments(p.localPath)), entry.sha256))))
      ) {
        await redirect(p, disk ?? p.localPath);
      }
      reserved.add(p.localPath.toLowerCase());
    }
    if (entry?.status && !opts.dryRun && !p.action) delete entry.status; // back on Moodle
  }

  const todo = planned.filter((p) => p.action);
  await mapLimit(todo, MAX_CONCURRENT_DOWNLOADS, async (p) => {
    const bucket = p.action === 'novo' ? summary.novos : summary.atualizados;
    if (opts.dryRun) {
      bucket.push(p.localPath);
      return;
    }
    try {
      const dest = safeJoin(opts.root, ...toSegments(p.localPath));
      let sha256 = '';
      const prior = manifest.files[p.key];
      const bytes = await downloadFile(client, p.file.fileurl, dest, {
        maxBytes: opts.maxFileBytes,
        async publish(tmp, hash) {
          sha256 = hash;
          const disk = await diskName(p.localPath, true);
          if (disk) {
            if (
              p.action === 'atualizado' &&
              prior?.localPath === p.localPath &&
              prior.sha256 &&
              (await isFile(dest)) &&
              (await matchesFile(dest, prior.sha256))
            ) {
              await rename(tmp, dest);
              return;
            }
            await redirect(p, disk);
          }
          try {
            await publishNew(tmp, safeJoin(opts.root, ...toSegments(p.localPath)));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            await diskName(p.localPath, true);
            await redirect(p, p.localPath);
            await publishNew(tmp, safeJoin(opts.root, ...toSegments(p.localPath)));
          }
        },
        timemodified: p.file.timemodified,
      });
      const entry: ManifestEntry = {
        courseid: course.id,

        filename: p.file.nome,
        section: sectionNames.get(p.key),
        timemodified: p.file.timemodified,
        sha256,
        filesize: bytes,
        localPath: p.localPath,
        syncedAt: now().toISOString(),
      };
      manifest.files[p.key] = entry;
      bucket.push(p.localPath);
    } catch (e) {
      if (e instanceof TokenInvalidError) throw e;
      if (e instanceof FileTooLargeError) {
        summary.ignorados.push({
          ficheiro: p.localPath,
          motivo: `maior do que o limite de ${formatBytes(opts.maxFileBytes)} (tamanho declarado: ${formatBytes(p.file.tamanho)})`,
        });
        return;
      }
      summary.erros.push({ item: p.localPath, erro: redactError(e) });
    }
  });

  if (opts.dryRun) {
    // Report what would be marked, without touching the manifest.
    const copy: DownloadState = structuredClone(manifest);
    summary.removidos.push(...markRemoved(copy, course.id, seen));
  } else {
    summary.removidos.push(...markRemoved(manifest, course.id, seen));
  }
}
