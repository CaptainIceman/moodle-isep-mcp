import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const load = createRequire(import.meta.url);
function credential(path: string, site: string) {
  const url = new URL(site);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new Error('Invalid Moodle URL');
  const file = resolve(path);
  const id = createHash('sha256')
    .update(
      JSON.stringify([
        process.platform === 'win32' ? file.toLowerCase() : file,
        url.href.replace(/\/+$/, ''),
      ]),
    )
    .digest('hex');
  const { Entry } = load('@napi-rs/keyring') as typeof import('@napi-rs/keyring');
  return new Entry('moodle-isep-mcp.token', id, { linux: { store: 'secret-service' } });
}

export function readToken(path: string, site: string) {
  return credential(path, site).getPassword();
}

export function saveToken(path: string, site: string, token: string) {
  if (!/^[a-zA-Z0-9]+$/.test(token)) throw new Error('Invalid token');
  credential(path, site).setPassword(token);
  if (readToken(path, site) !== token) throw new Error('Credential verification failed');
}
