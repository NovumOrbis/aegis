import { rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
// Remove stale test outputs from earlier builds before compiling runtime files.
rmSync(new URL('../dist/', import.meta.url), { recursive: true, force: true });
const result = spawnSync(process.execPath, [new URL('../node_modules/typescript/bin/tsc', import.meta.url).pathname, '-p', 'tsconfig.build.json'], { stdio: 'inherit' });
process.exit(result.status ?? 1);
