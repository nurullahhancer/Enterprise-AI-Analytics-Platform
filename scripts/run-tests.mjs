import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vitestEntry = path.join(projectRoot, 'node_modules', 'vitest', 'vitest.mjs');
const vitestArgs = process.argv.slice(2);

// The integration suite starts real Express/database/crypto flows. A single
// worker avoids CPU/SQLite contention that can make otherwise sub-second
// requests hit their timeout on developer laptops and Windows CI agents.
if (!vitestArgs.some((argument) => argument.startsWith('--maxWorkers'))) {
  vitestArgs.push('--maxWorkers=1');
}

const result = spawnSync(
  process.execPath,
  [vitestEntry, 'run', ...vitestArgs],
  {
    cwd: projectRoot,
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_ENV: 'test',
      DB_PATH: ':memory:',
      DATABASE_URL: '',
      DOTENV_CONFIG_PATH: path.join(projectRoot, '.__test_no_env__'),
      ML_INTERNAL_API_KEY: 'ci-ml-key-9F4k2L8m7Q1v6Z3p5R0x8N2w'
    }
  }
);

if (result.error) throw result.error;
process.exit(result.status ?? 1);
