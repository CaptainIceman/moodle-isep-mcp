import { createHash, randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
const load = createRequire(import.meta.url);
export function databaseKey(path: string, create: boolean) {
  const { Entry } = load('@napi-rs/keyring') as typeof import('@napi-rs/keyring');
  const absolute = resolve(path);
  const id = createHash('sha256')
    .update(process.platform === 'win32' ? absolute.toLowerCase() : absolute)
    .digest('hex');
  const entry = new Entry('moodle-isep-mcp.sqlcipher', id, { linux: { store: 'secret-service' } });
  let key = entry.getPassword();
  if (key === null && create) {
    key = randomBytes(32).toString('hex');
    entry.setPassword(key);
    if (entry.getPassword() !== key)
      throw new Error('Não foi possível confirmar a chave SQLCipher.');
  }
  if (!key || !/^[a-f0-9]{64}$/.test(key))
    throw new Error(
      'Chave SQLCipher indisponível no gestor de credenciais. O ficheiro foi preservado.',
    );
  return key;
}
