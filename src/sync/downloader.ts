import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, mkdir, unlink, utimes } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable, Transform } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import type { MoodleClient } from '../moodle/client.js';
import { MoodleError } from '../moodle/errors.js';
import { tempPathFor } from '../util/atomicWrite.js';

export class FileTooLargeError extends MoodleError {
  override name = 'FileTooLargeError';
  constructor(limitBytes: number) {
    super(`Ficheiro maior do que o limite de ${limitBytes} bytes.`, 'filetoolarge');
  }
}

/** Fails the stream as soon as more than `max` bytes have gone through. */
function byteLimit(max: number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      seen += chunk.length;
      if (seen > max) cb(new FileTooLargeError(max));
      else cb(null, chunk);
    },
  });
}

export interface DownloadOptions {
  maxBytes: number;
  publish?: (tmp: string, hash: string) => Promise<void>;
  /** Unix seconds; sets the local mtime to Moodle's timemodified. */
  timemodified?: number;
}

/**
 * Streams a Moodle file to `dest` atomically: data goes to a temp file in the
 * same directory and is published only when complete. A failed or
 * interrupted download never leaves a half-written file at `dest`.
 * All network access goes through MoodleClient.fetchFile (allowlisted host,
 * rate limit, token handling).
 */
export async function downloadFile(
  client: MoodleClient,
  fileurl: string,
  dest: string,
  opts: DownloadOptions,
): Promise<number> {
  const res = await client.fetchFile(fileurl);
  if (!res.body) throw new MoodleError('Resposta sem conteúdo.', 'emptybody');
  // Only create folders once Moodle actually answered with a file.
  await mkdir(dirname(dest), { recursive: true });

  const tmp = tempPathFor(dest);
  const hash = createHash('sha256');
  let bytes = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hash.update(chunk);
      bytes += chunk.length;
      cb(null, chunk);
    },
  });
  try {
    await pipeline(
      Readable.fromWeb(res.body as unknown as NodeReadableStream),
      byteLimit(opts.maxBytes),
      counter,
      createWriteStream(tmp, { flags: 'wx' }),
    );
    if (opts.timemodified) {
      const t = new Date(opts.timemodified * 1000);
      await utimes(tmp, t, t);
    }
    if (opts.publish) await opts.publish(tmp, hash.digest('hex'));
    else await publishNew(tmp, dest);
    return bytes;
  } catch (e) {
    await unlink(tmp).catch(() => undefined);
    throw e;
  }
}

export async function matchesFile(path: string, hash: string) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex') === hash;
}

// A hard link publishes a complete file exclusively, even if another writer
// created the destination during the download.
export async function publishNew(tmp: string, dest: string) {
  await link(tmp, dest);
  await unlink(tmp);
}

/** Runs `fn` over `items` with at most `limit` in flight; keeps result order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = await fn(items[i] as T, i);
      } catch (e) {
        next = items.length;
        throw e;
      }
    }
  };
  const workers = await Promise.allSettled(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  for (const w of workers) if (w.status === 'rejected') throw w.reason;
  return results;
}
