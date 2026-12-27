import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';

/** Temp file name in the same directory, so rename() is atomic (same filesystem). */
export function tempPathFor(target: string): string {
  return join(dirname(target), `.${basename(target)}.${randomBytes(4).toString('hex')}.part`);
}
