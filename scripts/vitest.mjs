// Launches Vitest with uppercase drive letters on Windows.
//
// VS Code terminals often start in `c:\…` while Vite resolves module ids as `C:/…`.
// The same module then loads twice, test files get a different `vitest` instance from the
// runner, and every suite fails with "Vitest failed to find the current suite".
// Changing the cwd inside vitest.config.ts is too late, so we fix it before Vitest starts.
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const upperDrive = (p) => (process.platform === 'win32' && /^[a-z]:/.test(p) ? p[0].toUpperCase() + p.slice(1) : p)

const cwd = upperDrive(process.cwd())
const vitestBin = upperDrive(fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url)))
const result = spawnSync(process.execPath, [vitestBin, ...process.argv.slice(2)], { cwd, stdio: 'inherit' })
process.exit(result.status ?? 1)
