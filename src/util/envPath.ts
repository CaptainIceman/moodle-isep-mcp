import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

// Keep credentials out of synced Windows workspaces. Existing project
// configurations continue to take precedence unless local mode is requested.
export function envPath(root: string, localOnly = false, localAppData = process.env.LOCALAPPDATA) {
  const project = resolve(root, '.env');
  if (!localOnly && existsSync(project)) return project;
  if (!localAppData) {
    if (localOnly) throw new Error('LOCALAPPDATA unavailable');
    return project;
  }
  const local = resolve(localAppData, 'moodle-isep-mcp', '.env');
  return localOnly || existsSync(local) ? local : project;
}
