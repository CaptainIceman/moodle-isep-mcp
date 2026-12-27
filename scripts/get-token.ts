import { saveToken } from '../src/util/tokenStore.js';
import { tempPathFor } from '../src/util/atomicWrite.js';
import { parseEnv } from 'node:util';
import { envPath } from '../src/util/envPath.js';
/**
 * Interactive helper: asks for the student number and password, calls
 * POST /login/token.php (service=moodle_mobile_app) and stores only the
 * `token` in the system keyring.
 *
 * - The password is read without echo and is never stored or logged.
 * - The `privatetoken` in the response is discarded.
 * - The token is never printed.
 */
import {
  mkdirSync,
  renameSync,
  unlinkSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const localOnly = process.argv.includes('--local');
const ENV_PATH = envPath(ROOT, localOnly);
const EXAMPLE_PATH = resolve(ROOT, '.env.example');
const DEFAULT_URL = 'https://moodle.isep.ipp.pt';

export class TokenRequestError extends Error {
  override name = 'TokenRequestError';
}

/** Calls login/token.php and returns only the token. */
export async function requestToken(
  baseUrl: string,
  username: string,
  password: string,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const url = new URL('/login/token.php', baseUrl);
  if (url.protocol !== 'https:') throw new TokenRequestError('MOODLE_URL tem de ser https://');

  let res: Response;
  try {
    res = await fetchFn(url, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username, password, service: 'moodle_mobile_app' }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new TokenRequestError('Não foi possível contactar o Moodle. Verifica a ligação.');
  }

  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (body && typeof body.token === 'string' && /^[A-Za-z0-9]+$/.test(body.token)) {
    return body.token; // privatetoken deliberately ignored
  }
  const code = body && typeof body.errorcode === 'string' ? body.errorcode : `HTTP ${res.status}`;
  if (code === 'invalidlogin') {
    throw new TokenRequestError(
      'Login inválido. Usa o número de aluno (não o email institucional) e a tua password.',
    );
  }
  throw new TokenRequestError(`O Moodle recusou o pedido (${code}).`);
}

/** Sets KEY=value in .env content, replacing an existing line or appending one. */
export function upsertEnvVar(content: string, key: string, value: string): string {
  const line = `${key}=${value}`;
  const re = new RegExp(`^[ \t]*${key}[ \t]*=.*$`, 'm');
  if (re.test(content)) return content.replace(re, line);
  const sep = content === '' || content.endsWith('\n') ? '' : '\n';
  return `${content}${sep}${line}\n`;
}

/** Reads a value from .env content (simple KEY=value lines). */
export function readEnvVar(content: string, key: string): string | undefined {
  const m = new RegExp(`^[ \t]*${key}[ \t]*=[ \t]*(.*)[ \t]*$`, 'm').exec(content);
  const v = m?.[1]?.trim();
  return v ? v : undefined;
}

/** Reads a line from a TTY without echoing it. */
function readHidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    return Promise.reject(new TokenRequestError('Corre este comando num terminal interativo.'));
  }
  process.stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding('utf8');
  return new Promise((resolvePromise, reject) => {
    let value = '';
    const done = (fn: () => void): void => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stdout.write('\n');
      fn();
    };
    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done(() => resolvePromise(value));
        if (ch === '\u0003') return done(() => reject(new TokenRequestError('Cancelado.')));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

export function persistToken(path: string, existing: string, baseUrl: string, token: string) {
  const clean = existing.replace(/^[ \t]*(?:export[ \t]+)?MOODLE_TOKEN[ \t]*=.*(?:\r?\n|$)/gm, '');
  const content = upsertEnvVar(clean, 'MOODLE_URL', baseUrl);
  if (
    content.includes(token) ||
    parseEnv(content).MOODLE_TOKEN !== undefined ||
    parseEnv(content).MOODLE_URL !== baseUrl
  )
    throw new TokenRequestError('Verifica o formato do .env.');
  mkdirSync(dirname(path), { recursive: true });
  const tmp = tempPathFor(path);
  writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
  try {
    saveToken(path, baseUrl, token);
    renameSync(tmp, path);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

async function main(): Promise<void> {
  const existing = existsSync(ENV_PATH)
    ? readFileSync(ENV_PATH, 'utf8')
    : existsSync(EXAMPLE_PATH)
      ? readFileSync(EXAMPLE_PATH, 'utf8')
      : '';
  const config = parseEnv(existing);
  if (process.argv.includes('--migrate')) {
    if (!config.MOODLE_URL || !config.MOODLE_TOKEN)
      throw new TokenRequestError('Falta o token ou o URL no ficheiro de configuração.');
    persistToken(ENV_PATH, existing, config.MOODLE_URL, config.MOODLE_TOKEN);
    process.stdout.write('Token transferido e verificado.\n');
    return;
  }
  const baseUrl = process.env.MOODLE_URL ?? config.MOODLE_URL ?? DEFAULT_URL;

  process.stdout.write(`Obter token do Moodle (${baseUrl})\n`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const username = (await rl.question('Número de aluno: ')).trim();
  rl.close();
  if (!/^\d+$/.test(username)) {
    throw new TokenRequestError('Usa o número de aluno (só dígitos), não o email.');
  }
  const password = await readHidden('Password (não é mostrada): ');

  const token = await requestToken(baseUrl, username, password);

  persistToken(ENV_PATH, existing, baseUrl, token);
  process.stdout.write('Token guardado no gestor de credenciais.\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => {
    // Error messages here never contain the password or the token.
    process.stderr.write(`${e instanceof TokenRequestError ? e.message : 'Erro inesperado.'}\n`);
    process.exit(1);
  });
}
