import { z } from 'zod';
/*
 * Local sync state. Keyed by courseid:contextid:filepath:filename, never by the
 * file URL (which would carry the token once a download is made).
 */

export const DownloadEntry = z.object({
  courseid: z.number().int(),
  filename: z.string(),
  section: z.string().optional(),
  timemodified: z.number().int(),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  filesize: z.number().int().nullable(),
  /** Relative to the sync root, with "/" separators. */
  localPath: z.string(),
  syncedAt: z.string(),
  status: z.literal('removido_no_moodle').optional(),
});
export type ManifestEntry = z.infer<typeof DownloadEntry>;
export type DownloadState = { files: Record<string, ManifestEntry> };
export const emptyManifest = (): DownloadState => ({ files: {} });
export function manifestKey(
  courseid: number,
  contextid: number | string,
  filepath: string,
  filename: string,
): string {
  return `${courseid}:${contextid}:${filepath}:${filename}`;
}

export type SyncAction = 'novo' | 'atualizado' | null;

/**
 * Decides whether a remote file must be downloaded:
 * not in the manifest or missing locally → 'novo'; timemodified changed → 'atualizado'.
 */
export function decide(
  entry: DownloadState['files'][string] | undefined,
  remoteTimemodified: number,
  localExists: boolean,
): SyncAction {
  if (!entry || !localExists) return 'novo';
  if (entry.timemodified !== remoteTimemodified) return 'atualizado';
  return null;
}

/**
 * Marks entries of `courseid` that were not seen in this sync as removed on
 * Moodle. Files are never deleted. Returns the local paths now marked.
 */
export function markRemoved(
  manifest: DownloadState,
  courseid: number,
  seen: Set<string>,
): string[] {
  const removed: string[] = [];
  for (const [key, entry] of Object.entries(manifest.files)) {
    if (entry.courseid !== courseid || seen.has(key)) continue;
    entry.status = 'removido_no_moodle';
    removed.push(entry.localPath);
  }
  return removed.sort();
}
