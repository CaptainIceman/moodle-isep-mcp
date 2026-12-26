import { execFileSync } from 'node:child_process';
import { chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { execPath } from 'node:process';

chmodSync('.githooks/pre-commit', 0o755);
execFileSync('git', ['config', '--local', 'hooks.nodeDir', dirname(execPath)]);
execFileSync('git', ['config', '--local', 'core.hooksPath', '.githooks']);
