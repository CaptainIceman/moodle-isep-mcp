#!/usr/bin/env node
import { envPath as findEnv } from './util/envPath.js';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ConfigError, loadStoredConfig } from './config.js';
import { createContext, createServer } from './server.js';
import { logger } from './util/logger.js';
import { redactError } from './util/redact.js';

/*
 * IMPORTANT: with the stdio transport, stdout carries the MCP protocol.
 * Never write to stdout here (no console.log); use `logger`, which writes to stderr.
 */

const envPath = findEnv(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
if (existsSync(envPath)) process.loadEnvFile(envPath);

async function main(): Promise<void> {
  const config = loadStoredConfig(envPath);
  const server = createServer(createContext(config));
  await server.connect(new StdioServerTransport());
  logger.info('moodle-isep MCP server running on stdio');
}

main().catch((e: unknown) => {
  if (e instanceof ConfigError) {
    process.stderr.write(`${e.message}\n`);
  } else {
    logger.error('fatal', { error: redactError(e) });
  }
  process.exit(1);
});
